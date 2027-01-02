// ── 跳转定义：CodeMirror 扩展（2026-12-31 第一刀）──
//
// Ctrl/Cmd+Click → 主进程 code-index:definition → 零候选光标处浮「未找到定义」
// （诚实文案，依赖目录不在索引内同款话术），单候选直接跳，多候选光标处弹层选。
// Alt+Left 沿导航栈回退（模块级栈，跨文件跳转存活于窗口内存）。
//
// 跳转执行完全复用 openInPreviewPane 的 reveal 管线（SearchPanel 同款）——
// 同文件跳转=requestReveal 滚动+闪烁，跨文件=开页签后自动 reveal，零新导航机制。
//
// 覆盖层直接以 inline style 挂在 .cm-editor（position:relative）下——不用注入
// <style>，popout 独立文档天然各管各的。

import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet } from '@codemirror/view'
import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { openInPreviewPane, usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import { tCurrent } from '../../i18n'
import type { DefinitionCandidate } from '../../../../shared/types/code-index'

/** 导航栈（模块级 = 窗口内存；上限截断最旧条目）。 */
interface JumpEntry {
  path: string
  line: number
}
const navStack: JumpEntry[] = []
const NAV_STACK_MAX = 50

// ── 按住 Cmd/Ctrl 的悬停链接态（2026-12-31 第五刀）──
// 鼠标悬停在「可跳转的标识符」上时变色 + 下划线：只对 codeIndexDefinition
// 有候选的位置点亮——判定走与点击同一条 IPC（缓存 path:line:col → bool），
// 未命中（关键字/字符串/无定义）不点亮。装饰用 Decoration.mark 内联 token
// （与上面覆盖层同纪律：不注入 <style>，popout 各自独立）。
const LINK_MARK_STYLE = 'color:var(--pm-link);text-decoration:underline;text-underline-offset:2px;cursor:pointer;'
const LINK_CACHE_MAX = 400
const linkCache = new Map<string, boolean>()

function rememberLink(key: string, jumpable: boolean): void {
  if (linkCache.size >= LINK_CACHE_MAX) {
    const oldest = linkCache.keys().next().value
    if (typeof oldest === 'string') linkCache.delete(oldest)
  }
  linkCache.set(key, jumpable)
}

const setHoverLink = StateEffect.define<{ from: number; to: number } | null>()

const hoverLinkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(setHoverLink)) continue
      next = e.value
        ? Decoration.set([
            Decoration.mark({
              class: 'pm-def-jump-link',
              attributes: { style: LINK_MARK_STYLE },
            }).range(e.value.from, e.value.to),
          ])
        : Decoration.none
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

const OVERLAY_BASE =
  'position:absolute;z-index:60;background:var(--pm-bg);border:1px solid var(--pm-border-strong);' +
  'border-radius:6px;box-shadow:var(--pm-shadow-pop,0 6px 24px rgba(0,0,0,.18));font-size:11px;' +
  'line-height:1.4;color:var(--pm-text);padding:4px;box-sizing:border-box;overflow:auto;' +
  'min-width:240px;width:max-content;max-width:460px;'

const ROW_BASE =
  'display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:none;background:transparent;' +
  'cursor:pointer;padding:4px 7px;border-radius:4px;font-size:11px;color:var(--pm-text);box-sizing:border-box;'

/** 相对 workspaceDir 的展示路径（绝对路径穿透）。 */
function relPath(p: string, workspaceDir: string | null): string {
  if (workspaceDir && p.startsWith(workspaceDir + '/')) return p.slice(workspaceDir.length + 1)
  return p
}

function dismissOnOutside(view: EditorView, overlay: HTMLDivElement, close: () => void): () => void {
  const onDocMouseDown = (ev: MouseEvent): void => {
    // 编辑器视图销毁后 overlay 已断链：监听器自清
    if (!overlay.isConnected) {
      document.removeEventListener('mousedown', onDocMouseDown, true)
      return
    }
    const target = ev.target as Node | null
    if (target && overlay.contains(target)) return
    close()
  }
  const onScroll = (): void => {
    if (!overlay.isConnected) {
      view.scrollDOM.removeEventListener('scroll', onScroll)
      return
    }
    close() // 滚动后锚点坐标失效，宁可收起
  }
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') close()
  }
  document.addEventListener('mousedown', onDocMouseDown, true)
  view.scrollDOM.addEventListener('scroll', onScroll)
  document.addEventListener('keydown', onKey, true)
  return () => {
    document.removeEventListener('mousedown', onDocMouseDown, true)
    view.scrollDOM.removeEventListener('scroll', onScroll)
    document.removeEventListener('keydown', onKey, true)
  }
}

/** 光标处的瞬时提示（未找到定义/请求失败），1.6s 自灭。 */
function showHint(view: EditorView, pos: number, message: string): void {
  const overlay = document.createElement('div')
  overlay.style.cssText =
    OVERLAY_BASE + 'min-width:0;width:auto;max-width:440px;padding:5px 9px;color:var(--pm-text-muted);white-space:nowrap;'
  overlay.textContent = message
  view.dom.appendChild(overlay)
  positionOverlay(view, pos, overlay)
  setTimeout(() => {
    if (overlay.isConnected) overlay.remove()
  }, 1600)
}

function positionOverlay(view: EditorView, pos: number, overlay: HTMLDivElement): void {
  const coords = view.coordsAtPos(pos)
  const editorRect = view.dom.getBoundingClientRect()
  if (!coords) {
    overlay.style.left = '12px'
    overlay.style.top = '12px'
    return
  }
  const margin = 8
  // 可见盒子 = 编辑器盒 ∩ 视口（防止被 pane 的 overflow 裁掉或跑出屏幕）
  const visLeft = Math.max(margin, editorRect.left)
  const visRight = Math.min(window.innerWidth - margin, editorRect.right)
  const visTop = Math.max(margin, editorRect.top)
  const visBottom = Math.min(window.innerHeight - margin, editorRect.bottom)
  const visW = Math.max(120, visRight - visLeft)
  const visH = Math.max(80, visBottom - visTop)
  let rect = overlay.getBoundingClientRect()
  if (rect.width > visW) {
    const curMax = Number.parseFloat(overlay.style.maxWidth) || 460
    overlay.style.maxWidth = `${Math.max(120, Math.min(curMax, visW))}px`
    rect = overlay.getBoundingClientRect()
  }
  if (rect.height > visH) {
    overlay.style.maxHeight = `${Math.max(80, visH)}px`
    rect = overlay.getBoundingClientRect()
  }
  const ow = rect.width || overlay.offsetWidth
  const oh = rect.height || overlay.offsetHeight
  // 优先光标右下方，越界则向左/上翻，仍不够则夹在可见盒内。
  let vx = coords.left
  let vy = coords.bottom + 4
  if (vx + ow > visRight) vx = Math.max(visLeft, visRight - ow)
  if (vy + oh > visBottom) {
    const above = coords.top - 4 - oh
    vy = above >= visTop ? above : Math.max(visTop, Math.min(vy, visBottom - oh))
  }
  vx = Math.max(visLeft, Math.min(vx, Math.max(visLeft, visRight - ow)))
  vy = Math.max(visTop, Math.min(vy, Math.max(visTop, visBottom - oh)))
  overlay.style.left = `${vx - editorRect.left}px`
  overlay.style.top = `${vy - editorRect.top}px`
}

/** 多候选弹层：IDE 风格的紧凑列表（类型徽标 + 名字 + 相对路径:行）。 */
function showCandidates(
  view: EditorView,
  pos: number,
  workspaceDir: string | null,
  candidates: DefinitionCandidate[],
  onPick: (c: DefinitionCandidate) => void,
): void {
  const overlay = document.createElement('div')
  overlay.className = 'pm-def-jump-candidates'
  overlay.setAttribute('role', 'menu')
  overlay.style.cssText = OVERLAY_BASE
  const editorRect = view.dom.getBoundingClientRect()
  const maxW = Math.max(180, Math.min(460, Math.floor(Math.min(editorRect.width || 460, window.innerWidth) - 16)))
  overlay.style.maxWidth = `${maxW}px`
  overlay.style.maxHeight = `${Math.max(120, Math.min(300, window.innerHeight - 16))}px`
  for (const c of candidates) {
    const row = document.createElement('button')
    row.type = 'button'
    row.setAttribute('role', 'menuitem')
    row.style.cssText = ROW_BASE
    const kind = document.createElement('span')
    kind.textContent = kindLabel(c.kind)
    kind.style.cssText = 'flex:none;min-width:26px;color:var(--pm-text-faint);'
    const name = document.createElement('span')
    name.textContent = c.containerName ? `${c.name} · ${c.containerName}` : c.name
    name.style.cssText = 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
    const loc = document.createElement('span')
    loc.textContent = `${relPath(c.path, workspaceDir)}:${c.line}`
    loc.style.cssText =
      'flex:0 1 auto;max-width:55%;font-family:Menlo,Consolas,monospace;font-size:11px;color:var(--pm-text-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
    row.append(kind, name, loc)
    let picked = false
    const pick = (): void => {
      if (picked) return
      picked = true
      close()
      onPick(c)
    }
    const setActive = (on: boolean): void => {
      row.style.background = on ? 'var(--pm-hover)' : 'transparent'
    }
    row.addEventListener('mouseenter', () => setActive(true))
    row.addEventListener('mouseleave', () => setActive(false))
    row.addEventListener('focus', () => setActive(true))
    row.addEventListener('blur', () => setActive(false))
    row.addEventListener('mousedown', (ev) => {
      ev.stopPropagation()
      ev.preventDefault()
      pick()
    })
    row.addEventListener('click', (ev) => {
      ev.stopPropagation()
      pick()
    })
    overlay.appendChild(row)
  }
  view.dom.appendChild(overlay)
  positionOverlay(view, pos, overlay)
  let cleanup = (): void => undefined
  const close = (): void => {
    cleanup()
    if (overlay.isConnected) overlay.remove()
  }
  cleanup = dismissOnOutside(view, overlay, close)
}

function kindLabel(kind: string): string {
  try {
    return tCurrent(`outline.kind.${kind}`)
  } catch {
    return kind
  }
}

export interface DefinitionJumpOptions {
  /** 编辑器固定路径（PreviewContent 按 path key 子树，挂载期不变）。 */
  path: string | null | undefined
}

export function definitionJumpExtension(opts: DefinitionJumpOptions): Extension {
  let inFlight = false
  const path = opts.path
  const linkPlugin = ViewPlugin.fromClass(
    class {
      private view: EditorView
      private metaDown = false
      private lastClient: { x: number; y: number } | null = null
      private lastKey: string | null = null
      private shownRange: { from: number; to: number } | null = null
      private timer: ReturnType<typeof setTimeout> | null = null
      private seq = 0
      private disposed = false

      constructor(view: EditorView) {
        this.view = view
        window.addEventListener('keydown', this.onKeyDown, true)
        window.addEventListener('keyup', this.onKeyUp, true)
        window.addEventListener('blur', this.onBlur)
        view.dom.addEventListener('mousemove', this.onMouseMove)
        view.dom.addEventListener('mouseleave', this.onMouseLeave)
        view.dom.addEventListener('mousedown', this.onMouseDown, true)
      }

      destroy(): void {
        this.disposed = true
        this.clearTimer()
        window.removeEventListener('keydown', this.onKeyDown, true)
        window.removeEventListener('keyup', this.onKeyUp, true)
        window.removeEventListener('blur', this.onBlur)
        this.view.dom.removeEventListener('mousemove', this.onMouseMove)
        this.view.dom.removeEventListener('mouseleave', this.onMouseLeave)
        this.view.dom.removeEventListener('mousedown', this.onMouseDown, true)
      }

      private onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key !== 'Meta' && ev.key !== 'Control' && !ev.metaKey && !ev.ctrlKey) return
        this.metaDown = true
        this.evaluate()
      }

      private onKeyUp = (ev: KeyboardEvent): void => {
        // 松开 Meta/Control 的 keyup 上事件自身的修饰位随平台而异——按另一枚
        // 修饰键是否仍按着判定，避免「松开 Cmd 但 metaKey 仍为 true」的粘滞。
        const stillHeld = ev.key === 'Meta' ? ev.ctrlKey : ev.key === 'Control' ? ev.metaKey : ev.metaKey || ev.ctrlKey
        if (stillHeld) return
        this.metaDown = false
        this.clearLink()
      }

      private onBlur = (): void => {
        this.metaDown = false
        this.clearLink()
      }

      private onMouseMove = (ev: MouseEvent): void => {
        this.lastClient = { x: ev.clientX, y: ev.clientY }
        this.metaDown = ev.metaKey || ev.ctrlKey
        if (this.metaDown) this.evaluate()
        else this.clearLink()
      }

      private onMouseLeave = (): void => {
        this.lastClient = null
        this.clearLink()
      }

      private onMouseDown = (ev: MouseEvent): void => {
        if ((ev.metaKey || ev.ctrlKey) && ev.button === 0) this.clearLink()
      }

      private clearTimer(): void {
        if (this.timer) {
          clearTimeout(this.timer)
          this.timer = null
        }
      }

      private hide(): void {
        if (!this.shownRange) return
        this.shownRange = null
        if (this.view.dom.isConnected) this.view.dispatch({ effects: setHoverLink.of(null) })
      }

      private show(from: number, to: number): void {
        if (this.shownRange && this.shownRange.from === from && this.shownRange.to === to) return
        this.shownRange = { from, to }
        this.view.dispatch({ effects: setHoverLink.of({ from, to }) })
      }

      private clearLink(): void {
        this.clearTimer()
        this.seq++
        this.lastKey = null
        this.hide()
      }

      private evaluate(): void {
        if (this.disposed || !this.metaDown || !this.lastClient || !this.view.dom.isConnected) return
        const workspaceDir = (path ? workspaceRootForPath(path) : null) ?? usePreviewPaneStore.getState().workspaceDir
        if (!workspaceDir || !path) {
          this.clearLink()
          return
        }
        const pos = this.view.posAtCoords({ x: this.lastClient.x, y: this.lastClient.y })
        if (pos == null) {
          this.clearLink()
          return
        }
        const range = this.view.state.wordAt(pos) ?? (pos > 0 ? this.view.state.wordAt(pos - 1) : null)
        if (!range) {
          this.clearLink()
          return
        }
        const line = this.view.state.doc.lineAt(range.from)
        const col = range.from - line.from
        const key = `${workspaceDir}\u0000${path}\u0000${line.number}:${col}`
        if (key === this.lastKey) return
        this.lastKey = key
        const cached = linkCache.get(key)
        if (cached === true) {
          this.show(range.from, range.to)
          return
        }
        if (cached === false) {
          this.clearTimer()
          this.seq++
          this.hide()
          return
        }
        // 未决：先收起旧链接，短防抖后再问主进程（扫过一串标识符不刷 IPC）
        this.clearTimer()
        this.seq++
        this.hide()
        const seq = this.seq
        this.timer = setTimeout(() => {
          this.timer = null
          void this.resolve(workspaceDir, path, line.number, col, range.from, range.to, key, seq)
        }, 90)
      }

      private async resolve(
        workspaceDir: string,
        filePath: string,
        line: number,
        col: number,
        from: number,
        to: number,
        key: string,
        seq: number,
      ): Promise<void> {
        let jumpable: boolean
        try {
          const res = await window.electronAPI.codeIndexDefinition(workspaceDir, filePath, line, col)
          jumpable = res.candidates.length > 0
        } catch {
          return // 网络/IPC 偶发失败不缓存，下次悬停再试
        }
        rememberLink(key, jumpable)
        if (this.disposed || seq !== this.seq || !this.metaDown) return
        if (this.lastKey !== key) return
        if (jumpable && this.view.state.doc.length >= to) this.show(from, to)
        else this.hide()
      }
    },
  )
  return [
    hoverLinkField,
    linkPlugin,
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false
        if (inFlight) return false
        const workspaceDir = (path ? workspaceRootForPath(path) : null) ?? usePreviewPaneStore.getState().workspaceDir
        if (!workspaceDir || !path) return false
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (pos == null) return false
        const line = view.state.doc.lineAt(pos)
        const col = pos - line.from
        event.preventDefault()
        inFlight = true
        void window.electronAPI
          .codeIndexDefinition(workspaceDir, path, line.number, col)
          .then((res) => {
            if (!view.dom.isConnected) return
            if (!res.word) {
              showHint(view, pos, tCurrent('jump.noWord'))
              return
            }
            if (res.candidates.length === 0) {
              showHint(view, pos, tCurrent('jump.noDefinition', { word: res.word }))
              return
            }
            const pick = (c: DefinitionCandidate): void => {
              navStack.push({ path, line: line.number })
              if (navStack.length > NAV_STACK_MAX) navStack.shift()
              openInPreviewPane(c.path, { mode: 'line', line: c.line })
            }
            if (res.candidates.length === 1) pick(res.candidates[0])
            else showCandidates(view, pos, workspaceDir, res.candidates, pick)
          })
          .catch((err: unknown) => {
            if (view.dom.isConnected) showHint(view, pos, err instanceof Error ? err.message : tCurrent('jump.failed'))
          })
          .finally(() => {
            inFlight = false
          })
        return true
      },
    }),
    keymap.of([
      {
        key: 'Alt-ArrowLeft',
        run: () => {
          const entry = navStack.pop()
          if (!entry) return false // 栈空让位默认绑定
          openInPreviewPane(entry.path, { mode: 'line', line: entry.line })
          return true
        },
      },
    ]),
  ]
}

/** 测试/诊断口：清空导航栈。 */
export function resetDefinitionJumpNav(): void {
  navStack.length = 0
  linkCache.clear()
}
