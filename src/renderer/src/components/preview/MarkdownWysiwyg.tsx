// ── 预览 md 的所见即所得编辑器（2026-12-31「预览即编辑」）──
//
// Milkdown 7（ProseMirror + remark）的 React 壳。view 模式的 markdown 以富
// 文本形态直接编辑（Typora 语义），序列化结果经 props.onChange 喂回
// PreviewContent 的 updateDraft —— 草稿/自动保存/expectContent 写盘/冲突横幅
// 全部复用现有管线，本组件不碰存储。
//
// 两条防回环纪律：
// 1. `value` 变化一律忽略（自己的 onChange 会把它原样送回来）；唯一重置输入
//    是 `resetToken`（宿主在外部采用/重读时 bump），且当前序列化与 value
//    相同时跳过 replaceAll —— 干净保存后的重读不搅动光标。
// 2. `markdownUpdated` 在 init 对账落地前被闸门吞掉：mount/replaceAll 后由
//    本组件显式 getMarkdown() 对账并触发 rebase（见 PreviewContent 的
//    rebaseWysiwygText），listener 的迟到期回声只会写入等值内容，无害。
//
// 探测面走零导入 seam（preview-wysiwyg-seam.ts），与 preview-cm-seam 同款。

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Editor, rootCtx, defaultValueCtx, editorViewOptionsCtx, editorViewCtx } from '@milkdown/kit/core'
import type { MilkdownPlugin } from '@milkdown/kit/ctx'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm, taskCheckboxPlugin } from '@milkdown/kit/preset/gfm'
import { listener, listenerCtx } from '@milkdown/kit/plugin/listener'
import { history } from '@milkdown/kit/plugin/history'
import { frontmatter } from '@milkdown/kit/plugin/frontmatter'
// 手感三件（2026-12-31 二轮）：trailing 让点击文档末尾空白处继续打字（末块
// 非段落时补一个空段落，稳定不增长）；clipboard 让粘贴的 markdown 文本/富文
// 本按 markdown 解析（⌘C 复制回写 markdown 文本）。
import { trailing } from '@milkdown/kit/plugin/trailing'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { prism } from '@milkdown/plugin-prism'
import { Selection } from '@milkdown/kit/prose/state'
import { getMarkdown, replaceAll } from '@milkdown/kit/utils'
import { Milkdown, MilkdownProvider, useEditor } from '@milkdown/react'
import { localFileUrl } from '../../../../shared/preview/local-file-url'
import { hasLatexSyntax } from '../chat/lazy-latex'
import { registerPreviewWysiwyg, unregisterPreviewWysiwyg, type PreviewWysiwygInstance } from './preview-wysiwyg-seam'
import { getWysiwygViewState, rememberWysiwygViewState } from './preview-wysiwyg-view-state'

export interface MarkdownWysiwygProps {
  /** Seed text (draft ?? disk). Ignored after mount — see resetToken. */
  value: string
  /** 文件路径：选区/滚动位缓存的键（页签切回恢复离开时的位置）。 */
  path?: string
  /** Serialized markdown after every live doc change. */
  onChange: (next: string) => void
  /** Fired once per seed/reset with the editor's serialization of the seeded
   *  text; the host rebases the draft when remark normalization moved it. */
  onInitText: (serialized: string) => void
  /** ⌘S / Ctrl+S inside the editor. */
  onSave?: () => void
  /** Host-bumped only on external adoption / reload adopt. The only input
   *  that resets the live doc. */
  resetToken: number
  /** A reset found UNFLUSHED local typing in the live doc (live ≠ last
   *  emitted ≠ value). The host keeps the live text as the user's draft and
   *  raises the conflict banner — keystrokes are never silently wiped. */
  onLiveDrift: (live: string) => void
  /** ⌘/Ctrl+Click on a link: the host opens it (PreviewContent → openExternal).
   *  普通点击仍是定位光标编辑链接文字（Typora 同款）。 */
  onOpenLink?: (href: string) => void
  /** 粘贴图片落盘：宿主写盘并返回可在 markdown 里引用的路径；null = 放弃。 */
  onPasteImage?: (file: File) => Promise<string | null>
  /** LaTeX 公式插件包（惰性加载后传入；无公式的文档不给 = 不付代价）。 */
  mathPlugins?: readonly MilkdownPlugin[]
}

/** LocalImage 同款 src 重写（.pulsemind/tmp 裸路径与 file:// → local-file://）；
 *  http(s) 等其它 src 原样（返回 null = 不改写）。走 NodeView 而不是 imageAttr
 *  覆盖：preset 的 toDOM 里 `...node.attrs` 后展开，任何 attr 覆盖都会被
 *  node 自身的 src 打回去。 */
function rewriteImageSrc(raw: string): string | null {
  let resolved = raw
  if (resolved && /[/\\]\.pulsemind[/\\]tmp[/\\]/.test(resolved)) {
    if (!resolved.startsWith('local-file://')) resolved = localFileUrl(resolved)
  } else if (resolved.startsWith('file:')) {
    resolved = resolved.replace(/^file:\/{1,3}/, 'local-file:///')
  } else {
    return null
  }
  return resolved === raw ? null : resolved
}

/** image 节点的 NodeView：atom 图片按改写后的 src 渲染（local 路径才能在
 *  渲染端加载）。其余行为与默认 toDOM 一致（alt/title）。 */
function imageNodeView(node: { attrs: { src?: unknown; alt?: unknown; title?: unknown } }): { dom: HTMLElement; update: (n: unknown) => boolean } {
  const dom = document.createElement('img')
  const render = (n: { attrs: { src?: unknown; alt?: unknown; title?: unknown } }): void => {
    const raw = typeof n.attrs.src === 'string' ? n.attrs.src : ''
    dom.src = rewriteImageSrc(raw) ?? raw
    dom.alt = typeof n.attrs.alt === 'string' ? n.attrs.alt : ''
    dom.title = typeof n.attrs.title === 'string' ? n.attrs.title : ''
  }
  render(node)
  return {
    dom,
    update: (n) => {
      const t = n as { type?: { name?: string }; attrs?: { src?: unknown; alt?: unknown; title?: unknown } }
      if (t.type?.name !== 'image' || !t.attrs) return false
      render(t as { attrs: { src?: unknown; alt?: unknown; title?: unknown } })
      return true
    },
  }
}

/** 事件目标向上找最近的锚（链接点击/悬停判定共用）。 */
function anchorFromEvent(target: EventTarget | null): HTMLAnchorElement | null {
  const el = target as HTMLElement | null
  const anchor = el?.closest?.('a[href]') as HTMLAnchorElement | null | undefined
  return anchor ?? null
}

function WysiwygInner({
  value,
  path,
  onChange,
  onInitText,
  onSave,
  resetToken,
  onLiveDrift,
  onOpenLink,
  onPasteImage,
  mathPlugins,
}: MarkdownWysiwygProps): React.ReactElement {
  const onChangeRef = useRef(onChange)
  const onInitRef = useRef(onInitText)
  const onSaveRef = useRef(onSave)
  const onLiveDriftRef = useRef(onLiveDrift)
  const onOpenLinkRef = useRef(onOpenLink)
  const onPasteImageRef = useRef(onPasteImage)
  useEffect(() => {
    onChangeRef.current = onChange
    onInitRef.current = onInitText
    onSaveRef.current = onSave
    onLiveDriftRef.current = onLiveDrift
    onOpenLinkRef.current = onOpenLink
    onPasteImageRef.current = onPasteImage
  }, [onChange, onInitText, onSave, onLiveDrift, onOpenLink, onPasteImage])

  const rootRef = useRef<HTMLDivElement | null>(null)
  const pathRef = useRef(path)
  pathRef.current = path
  // 链接悬停提示：不改 ProseMirror 管的 DOM（改 a.title 会被 DOMObserver 当
  // 外部变更触发既有节点重建、悬停中元素被 detach），改由 React 层浮层显示。
  const [linkTip, setLinkTip] = useState<{ href: string; x: number; y: number } | null>(null)

  // Init gate: markdownUpdated events before the explicit reconcile are
  // creation transients — the reconcile (mounted listener) owns the first word.
  const initedRef = useRef(false)
  const focusedRef = useRef(false)
  const instanceRef = useRef<PreviewWysiwygInstance | null>(null)
  const serializedOfRef = useRef<() => string>(() => '')
  // 最后一次上报给宿主的序列化文本：与 live 不一致即「有未落账的本地击键」
  // （listener 200ms 防抖窗口内文档先于草稿变化）——reset 时据此拒绝替换。
  const lastEmittedRef = useRef<string>('')
  // 同步冲洗：实时文档 ≠ lastEmitted 时立即落账。三处调用——失焦（点菜单/
  // 点窗格其它地方）、⌘S（保存快照必须含窗口内击键）、卸载（防抖定时器随
  // 编辑器实例销毁，不冲洗 = 窗口内击键随 chunk 蒸发）。
  const flushLiveRef = useRef<() => void>(() => {})
  flushLiveRef.current = () => {
    const editor = editorInfo.get()
    if (!editor || !initedRef.current) return
    try {
      const live = editor.action(getMarkdown())
      if (live !== lastEmittedRef.current) {
        lastEmittedRef.current = live
        onChangeRef.current(live)
      }
    } catch {
      // 编辑器已销毁（卸载竞态）：无事可冲，吞掉。
    }
  }
  // 视图态缓存（选区 + 滚动位）：卸载时记、重挂载时恢复（页签切回不丢位置）。
  // 滚动位在 scroll 事件里滚动记进 ref：passive effect 的卸载 cleanup 跑在
  // DOM 摘除之后，此时再读 scroller.scrollTop 恒为 0。
  const scrollTopRef = useRef(0)
  const saveViewStateRef = useRef<() => void>(() => {})
  saveViewStateRef.current = () => {
    const p = pathRef.current
    if (!p) return
    const editor = editorInfo.get()
    if (!editor) return
    try {
      const selection = editor.action((ctx) => ctx.get(editorViewCtx).state.selection.toJSON())
      rememberWysiwygViewState(p, { selection, scrollTop: scrollTopRef.current })
    } catch {
      // 编辑器已销毁：放弃这次缓存。
    }
  }
  // 卸载冲洗必须先于 useEditor 内部的 destroy 清理执行（cleanup 按声明顺序），
  // 所以这个 effect 排在 useEditor 调用之前。
  useEffect(
    () => () => {
      flushLiveRef.current()
      saveViewStateRef.current()
    },
    [],
  )

  // 滚动位跟踪（见 saveViewStateRef 注释：卸载时 DOM 已摘，只能靠滚动中
  // 累积的 ref 记账）。
  useEffect(() => {
    const scroller = rootRef.current?.parentElement
    if (!scroller) return
    const onScroll = (): void => {
      scrollTopRef.current = scroller.scrollTop
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [])

  // 粘贴图片：捕获相位先于 ProseMirror 的 paste 处理（否则 base64/blob 会被
  // 当普通 HTML 贴入）。落盘经宿主回调，组件自己不碰存储。
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onPaste = (e: ClipboardEvent): void => {
      const handler = onPasteImageRef.current
      if (!handler) return
      const files = Array.from(e.clipboardData?.files ?? [])
      const image = files.find((f) => f.type.startsWith('image/'))
      if (!image) return
      e.preventDefault()
      e.stopPropagation()
      void (async () => {
        let inserted: string | null = null
        try {
          inserted = await handler(image)
        } catch {
          inserted = null
        }
        if (!inserted) return
        const editor = editorGetRef.current?.()
        if (!editor) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const imageType = view.state.schema.nodes.image
          if (!imageType) return
          const node = imageType.createAndFill({ src: inserted, alt: '', title: '' })
          if (!node) return
          view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView())
          view.focus()
        })
      })()
    }
    root.addEventListener('paste', onPaste, true)
    return () => root.removeEventListener('paste', onPaste, true)
  }, [])

  const editorInfo = useEditor((root) => {
    initedRef.current = false
    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root)
        ctx.set(defaultValueCtx, value)
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          nodeViews: { ...(prev.nodeViews ?? {}), image: imageNodeView },
        }))
        ctx.get(listenerCtx).markdownUpdated((_ctx, markdown) => {
          if (!initedRef.current) return
          lastEmittedRef.current = markdown
          onChangeRef.current(markdown)
        })
        ctx.get(listenerCtx).mounted((ctx) => {
          const serialized = getMarkdown()(ctx)
          initedRef.current = true
          lastEmittedRef.current = serialized
          onInitRef.current(serialized)
          instanceRef.current = {
            getMarkdown: () => serializedOfRef.current(),
            hasFocus: () => focusedRef.current,
            getSelection: () => ctx.get(editorViewCtx).state.selection.toJSON(),
          }
          registerPreviewWysiwyg(instanceRef.current)
          // 页签切回：恢复离开时的选区与滚动位（缓存失效则静默跳过）。
          const cached = pathRef.current ? getWysiwygViewState(pathRef.current) : undefined
          if (cached) {
            try {
              const view = ctx.get(editorViewCtx)
              const sel = Selection.fromJSON(view.state.doc, cached.selection as never)
              if (sel) view.dispatch(view.state.tr.setSelection(sel))
            } catch {
              // 文档已变（缓存选区越界）：保持默认光标。
            }
            if (cached.scrollTop > 0) {
              const scroller = rootRef.current?.parentElement
              if (scroller) {
                const applyScroll = (): void => {
                  if (rootRef.current?.parentElement === scroller) scroller.scrollTop = cached.scrollTop
                }
                scrollTopRef.current = cached.scrollTop
                scroller.scrollTop = cached.scrollTop
                // 首帧布局/浏览器滚动锚定与选区同步都可能再挪动 scrollTop：
                // 双 rAF 把位置钉回落点。
                requestAnimationFrame(() => {
                  applyScroll()
                  requestAnimationFrame(applyScroll)
                })
              }
            }
          }
        })
      })
      .use(commonmark)
      .use(gfm)
      // taskCheckboxPlugin 不在 gfm 数组里（独立导出，opt-in）——勾选框
      // widget（.milkdown-task-checkbox）全靠它。
      .use(taskCheckboxPlugin)
      .use(trailing)
      .use(clipboard)
      .use(prism)
      .use(history)
      .use(frontmatter)
      .use(listener)
    if (mathPlugins && mathPlugins.length > 0) editor.use(mathPlugins)
    return editor
  }, [])

  // The seam's live serializer reads through the mounted editor instance.
  const editorGet = editorInfo.get
  const editorGetRef = useRef(editorGet)
  editorGetRef.current = editorGet
  useEffect(() => {
    serializedOfRef.current = () => {
      const editor = editorGet()
      return editor ? editor.action(getMarkdown()) : ''
    }
  }, [editorGet])

  // ── resetToken: the ONLY doc-replacing input. Deferred while the chunk/
  // editor is still creating (loading flips after create). Three-way compare
  // against the live doc (2026-12-31 三轮丢字修复):
  //   live === value          → 一致，跳过（干净保存自己的重读不动光标）；
  //   live !== lastEmitted    → live 里有 listener 防抖窗口内未落账的击键——
  //                             文档才是用户的事实源，绝不 replaceAll：把 live
  //                             推回草稿并让宿主标外部改动弹冲突横幅；
  //   否则                    → 文档就是最后一次上报的状态，差异来自外部，
  //                             安全 replaceAll + 重跑 init 对账。
  // 丢字机制的实锤：打字 B 落在 A 的保存周期（写盘→adopt→重读→epoch→reset）
  // 的 200ms 防抖窗口内，旧守卫 live≠value 直接替换 = B 无声消失。 ──
  const appliedResetRef = useRef(resetToken)
  useEffect(() => {
    if (appliedResetRef.current === resetToken) return
    if (editorInfo.loading) return
    const editor = editorGet()
    if (!editor) return // create() 尚未落地：不提交，等 loading 翻转重入
    appliedResetRef.current = resetToken
    const live = editor.action(getMarkdown())
    if (live === value) return
    if (live !== lastEmittedRef.current) {
      onLiveDriftRef.current(live)
      lastEmittedRef.current = live
      return
    }
    initedRef.current = false
    editor.action(replaceAll(value))
    const serialized = editor.action(getMarkdown())
    initedRef.current = true
    lastEmittedRef.current = serialized
    onInitRef.current(serialized)
  }, [resetToken, value, editorInfo.loading, editorGet])

  // Seam cleanup (mount-scoped — the instance is recreated per editor).
  useEffect(
    () => () => {
      if (instanceRef.current) unregisterPreviewWysiwyg(instanceRef.current)
    },
    [],
  )

  return (
    <div
      ref={rootRef}
      data-pm-wysiwyg-editor
      onKeyDownCapture={(e) => {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
          e.preventDefault()
          // 保存快照必须含防抖窗口内的击键：先同步冲洗再交保存事件。
          flushLiveRef.current()
          onSaveRef.current?.()
        }
      }}
      onMouseOverCapture={(e) => {
        const anchor = anchorFromEvent(e.target)
        const href = anchor?.getAttribute('href')
        if (href) setLinkTip({ href, x: e.clientX, y: e.clientY })
      }}
      onMouseOutCapture={(e) => {
        const from = anchorFromEvent(e.target)
        if (!from) return
        const to = anchorFromEvent(e.relatedTarget)
        if (!to || to.getAttribute('href') !== from.getAttribute('href')) setLinkTip(null)
      }}
      onMouseLeave={() => setLinkTip(null)}
      onClickCapture={(e) => {
        const anchor = anchorFromEvent(e.target)
        if (!anchor) return
        // ⌘/Ctrl+Click 打开链接（普通点击仍定位光标编辑链接文字，Typora 同款）。
        if (!(e.metaKey || e.ctrlKey)) return
        const href = anchor.getAttribute('href')
        if (!href) return
        e.preventDefault()
        e.stopPropagation()
        onOpenLinkRef.current?.(href)
      }}
      onFocusCapture={() => {
        focusedRef.current = true
      }}
      onBlurCapture={() => {
        focusedRef.current = false
        // 点菜单/点窗格其它地方即失焦——同步冲洗，防抖窗口内的击键不丢。
        flushLiveRef.current()
      }}
    >
      <Milkdown />
      {linkTip && (
        <div
          data-pm-link-tip
          style={{
            position: 'fixed',
            left: linkTip.x + 8,
            top: linkTip.y + 14,
            zIndex: 10,
            pointerEvents: 'none',
            background: 'var(--pm-ink)',
            color: 'var(--pm-ink-contrast)',
            borderRadius: 4,
            padding: '2px 6px',
            fontSize: 11,
            lineHeight: 1.4,
            maxWidth: 420,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {linkTip.href}
        </div>
      )}
    </div>
  )
}

/** React.lazy entry（宿主 PreviewContent 以 React.lazy 引本文件；FileEditor 同款
 *  分包纪律：Milkdown chunk 不进入口包）。 */
export default function MarkdownWysiwyg(props: MarkdownWysiwygProps): React.ReactElement {
  // 公式插件惰性载入：文档命中 `$`/`\(`/`\[` 提示才动态 import katex 那包
  // （wysiwyg-math.ts）。无公式的文档首屏不付 KaTeX 的代价；编辑途中首次
  // 敲出 `$` 时也会触发载入（chunk 到位后换 key 重挂编辑器带上 math schema，
  // 文档重新解析出公式节点——卸载的选区/滚动缓存让重挂接回原位置）。
  const wantsMath = hasLatexSyntax(props.value)
  const [mathPlugins, setMathPlugins] = useState<readonly MilkdownPlugin[] | undefined>(undefined)
  const [mathLoading, setMathLoading] = useState(false)
  const mountedRef = useRef(true)
  useEffect(
    () => () => {
      mountedRef.current = false
    },
    [],
  )
  const requestMath = useCallback(() => {
    if (mathPlugins || mathLoading) return
    setMathLoading(true)
    import('./wysiwyg-math')
      .then((mod) => {
        if (mountedRef.current) setMathPlugins(mod.wysiwygMath)
      })
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setMathLoading(false)
      })
  }, [mathPlugins, mathLoading])
  useEffect(() => {
    if (wantsMath) requestMath()
  }, [wantsMath, requestMath])
  // 无 math 的文档首次敲出 `$`：截住实时文本作为重挂载的 seed（宿主 props.value
  // 可能还差一拍才随 draft 更新，直接用它会丢刚敲的字）。
  const liveBeforeMathRef = useRef<string | null>(null)
  const handleChange = useCallback(
    (next: string) => {
      if (!mathPlugins) {
        liveBeforeMathRef.current = next
        if (hasLatexSyntax(next)) requestMath()
      }
      props.onChange(next)
    },
    [mathPlugins, props.onChange, requestMath],
  )
  useEffect(() => {
    // 已挂上 math 编辑器（seed 已被首帧消费）——后续 value 变化走正常 reset 语义。
    if (mathPlugins) liveBeforeMathRef.current = null
  }, [mathPlugins])
  const ready = !wantsMath || !!mathPlugins
  return (
    <div className="pm-md-wysiwyg" style={{ height: '100%', overflowY: 'auto' }}>
      <MilkdownProvider>
        {ready ? (
          <WysiwygInner
            {...props}
            key={mathPlugins ? 'math' : 'plain'}
            value={mathPlugins && liveBeforeMathRef.current !== null ? liveBeforeMathRef.current : props.value}
            onChange={handleChange}
            mathPlugins={mathPlugins}
          />
        ) : (
          <div data-pm-wysiwyg-loading style={{ height: '100%' }} />
        )}
      </MilkdownProvider>
    </div>
  )
}
