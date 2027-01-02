/**
 * 预览即编辑（2026-12-31）：markdown view 态的所见即所得编辑器（Milkdown）。
 *
 * 三层，与仓库测试纪律一致：
 *   - 纯逻辑：makeRebasedDraft 的 rebase 语义（打开不假脏、EOL/BOM 保形、
 *     真实编辑后脏）+ seam 注册表；
 *   - 接线扫描：PreviewContent 的门/rebase 臂/重置令牌/横幅、MarkdownWysiwyg
 *     的防回环两纪律、依赖方向（devDeps-only）、i18n 双语、菜单与状态栏；
 *   - 浏览器内行为（序列化回环、自动保存 payload、勾选框写回）归
 *     scripts/probe-preview-wysiwyg.mjs。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  makeDraftFromDisk,
  makeRebasedDraft,
  isDirty,
  serializeDraft,
  applyEol,
  stripBom,
} from '../src/renderer/src/stores/preview-edit'
import {
  getPreviewWysiwygMarkdown,
  getPreviewWysiwygSelection,
  previewWysiwygHasFocus,
  registerPreviewWysiwyg,
  unregisterPreviewWysiwyg,
} from '../src/renderer/src/components/preview/preview-wysiwyg-seam'
import { countMarkdownWords } from '../src/renderer/src/utils/markdown-count'
import {
  getWysiwygViewState,
  rememberWysiwygViewState,
  resetWysiwygViewStateCache,
} from '../src/renderer/src/components/preview/preview-wysiwyg-view-state'

const ROOT = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

// ── 纯逻辑：rebase 语义 ────────────────────────────────────────────────

describe('makeRebasedDraft：WYSIWYG 首帧序列化的 rebase', () => {
  it('content=baseline=规整文本 → 干净（打开文件不假脏、不触发写盘）', () => {
    const disk = '# 标题\n\n正文 *em*\n'
    const normalized = '# 标题\n\n正文 _em_\n' // remark 把 * 换成 _（假想的规整）
    const entry = makeRebasedDraft(disk, normalized)
    expect(isDirty(entry)).toBe(false)
    expect(entry.content).toBe(normalized)
    expect(entry.baseline).toBe(normalized)
  })

  it('diskText 保形（expectContent 门仍是盘上原始字节），EOL/BOM 在保存时恢复', () => {
    const disk = '\uFEFF# 标题\r\n\r\n正文\r\n'
    const entry = makeRebasedDraft(disk, '# 标题\n\n正文\n')
    expect(entry.diskText).toBe(disk)
    expect(entry.eol).toBe('\r\n')
    expect(entry.bom).toBe(true)
    expect(serializeDraft(entry)).toBe('\uFEFF# 标题\r\n\r\n正文\r\n')
  })

  it('真实编辑后变脏：content 偏离规整 baseline，serializeDraft 还原整篇', () => {
    const disk = '- a\n- b\n'
    const entry = makeRebasedDraft(disk, '- a\n- b\n')
    const edited = { ...entry, content: '- a\n- b\n- c\n' }
    expect(isDirty(edited)).toBe(true)
    expect(serializeDraft(edited)).toBe('- a\n- b\n- c\n')
  })

  it('CRLF 文件 + LF 规整文本：保存整篇以 LF 规整形态 + CRLF 行尾写回', () => {
    const disk = '# t\r\nbody\r\n'
    const entry = makeRebasedDraft(disk, '# t\nbody')
    expect(isDirty(entry)).toBe(false)
    const edited = { ...entry, content: '# t\nbody\nmore' }
    expect(serializeDraft(edited)).toBe(applyEol('# t\nbody\nmore', '\r\n'))
  })

  it('与 makeDraftFromDisk 的基线一致时（无规整漂移）根本不必建草稿', () => {
    const disk = '# 标题\n\n正文\n'
    const normalized = makeDraftFromDisk(disk).baseline
    const entry = makeRebasedDraft(disk, normalized)
    expect(isDirty(entry)).toBe(false)
    expect(entry.baseline).toBe(normalized)
    // stripBom/applyEol 参与该判断（rebase 臂的免草稿短路）——保持同源。
    expect(stripBom(disk).text).toBe(disk)
  })
})

// ── seam 注册表 ────────────────────────────────────────────────────────

describe('preview-wysiwyg-seam：单槽注册表', () => {
  it('无编辑器时 getMarkdown 为 null、hasFocus 为 false', () => {
    expect(getPreviewWysiwygMarkdown()).toBeNull()
    expect(previewWysiwygHasFocus()).toBe(false)
  })

  it('register 后可取序列化文本，unregister（含异实例不误删）恢复 null', () => {
    const a = { getMarkdown: () => 'a-doc', hasFocus: () => false }
    const b = { getMarkdown: () => 'b-doc', hasFocus: () => true }
    registerPreviewWysiwyg(a)
    expect(getPreviewWysiwygMarkdown()).toBe('a-doc')
    registerPreviewWysiwyg(b)
    expect(getPreviewWysiwygMarkdown()).toBe('b-doc')
    expect(previewWysiwygHasFocus()).toBe(true)
    unregisterPreviewWysiwyg(a) // 异实例：不误删
    expect(getPreviewWysiwygMarkdown()).toBe('b-doc')
    unregisterPreviewWysiwyg(b)
    expect(getPreviewWysiwygMarkdown()).toBeNull()
  })
})

// ── 接线扫描 ───────────────────────────────────────────────────────────

describe('PreviewContent 接线：门 / rebase 臂 / 重置令牌 / 横幅', () => {
  const code = src('src/renderer/src/components/preview/PreviewContent.tsx')

  it('WYSIWYG 走 React.lazy 分包（Milkdown chunk 不进入口包）', () => {
    expect(code).toContain("import('./MarkdownWysiwyg')")
    // 与 CM 的 FileEditor 同款：不在模块顶层静态 import。
    expect(code).not.toMatch(/import\s+\{\s*MarkdownWysiwyg\s*\}\s+from\s+'\.\/MarkdownWysiwyg'/)
  })

  it('回落门：截断（2M 帽）、超大（1MB）、全空白文件不进 WYSIWYG，回落只读 MarkdownPreview', () => {
    expect(code).toContain(
      "const wysiwygActive =\n    // /\\S/.test 而不是 trim()：门在每次渲染求值，trim 会整串拷贝（≤1MB），\n    // 正则扫到首个非空白即停。\n    !editMode && kind === 'markdown' && state.status === 'ready' && !state.truncated && !oversized && /\\S/.test(state.text)",
    )
    // 回落形态保形（preview-view-cap 的钉依赖这个字面量）。
    expect(code).toContain('wysiwygEl ?? <TruncationNotice show={state.truncated}><MarkdownPreview text={state.text} /></TruncationNotice>')
  })

  it('编辑管线接线：onChange=updateDraft、⌘S 走 pulsemind-preview-save、draft 优先喂值', () => {
    expect(code).toContain('onChange={updateDraft}')
    expect(code).toContain('onInitText={rebaseWysiwygText}')
    expect(code).toContain('resetToken={wysiwygEpoch}')
    expect(code).toContain("value={state.status === 'ready' ? draft?.content ?? state.text : ''}")
    expect(code).toContain("new CustomEvent('pulsemind-preview-save', { detail: path })")
  })

  it('rebase 臂：脏草稿不碰；无漂移不建草稿；漂移落 makeRebasedDraft', () => {
    expect(code).toContain('const rebaseWysiwygText = useCallback(')
    expect(code).toContain('if (entry && isDirty(entry)) return')
    expect(code).toContain('if (!entry && serialized === makeDraftFromDisk(state.text).baseline) return')
    expect(code).toContain('st.setDraft(path, makeRebasedDraft(state.text, serialized))')
  })

  it('重置令牌只认 clean-or-absent 草稿（打字中绝不重置文档）', () => {
    expect(code).toContain('const [wysiwygEpoch, setWysiwygEpoch] = useState(0)')
    expect(code).toContain('if (!entry || !isDirty(entry)) setWysiwygEpoch((e) => e + 1)')
  })

  it('冲突横幅在 WYSIWYG 的 md 分支在场（外部改动必须可见）', () => {
    expect(code).toContain('{wysiwygActive && externalChange && <ConflictBanner path={path} diskText={state.text} />}')
  })

  it('丢字修复接线：防抖窗口击键经 onLiveDrift 按用户内容落草稿并标外部改动', () => {
    expect(code).toContain('onLiveDrift={keepLiveOverExternal}')
    expect(code).toContain('const keepLiveOverExternal = useCallback(')
    expect(code).toContain('st.setDraft(path, { ...entry, content: live })')
    expect(code).toContain('st.markExternalChange(path)')
  })

  it('差异审阅的只读 merge 视图原样（FileEditor×3 计数不变）', () => {
    expect(code.split('viewDiffBase={viewDiffBase}').length - 1).toBe(3)
    expect(code).toContain('<FileEditor value={state.text} path={path} readOnly viewDiffBase={viewDiffBase} />')
  })
})

describe('MarkdownWysiwyg 接线：防回环两纪律与探测面', () => {
  const code = src('src/renderer/src/components/preview/MarkdownWysiwyg.tsx')

  it('init 对账前闸门吞 markdownUpdated；对账走显式 getMarkdown', () => {
    expect(code).toContain('if (!initedRef.current) return')
    expect(code).toContain('const serialized = getMarkdown()(ctx)')
    expect(code).toContain('onInitRef.current(serialized)')
  })

  it('失焦/⌘S/卸载三处同步冲洗（防抖窗口击键不随实例销毁蒸发）', () => {
    expect(code).toContain('const flushLiveRef = useRef<() => void>(() => {})')
    // 卸载冲洗的 effect 必须声明在 useEditor 之前（cleanup 按声明顺序执行，
    // 排后面 = 编辑器已销毁、想冲也冲不了）。
    expect(code.indexOf('flushLiveRef')).toBeLessThan(code.indexOf('useEditor('))
    // ⌘S：先冲洗再交保存事件。
    expect(code).toContain('flushLiveRef.current()\n          onSaveRef.current?.()')
    // 失焦：点菜单/点窗格其它地方即冲洗。
    expect(code).toContain('focusedRef.current = false\n        // 点菜单/点窗格其它地方即失焦——同步冲洗，防抖窗口内的击键不丢。\n        flushLiveRef.current()')
  })

  it('resetToken 是唯一重置输入；三方比较防丢字（live≠lastEmitted = 未落账击键，绝不 replaceAll）', () => {
    expect(code).toContain('if (appliedResetRef.current === resetToken) return')
    expect(code).toContain('const live = editor.action(getMarkdown())')
    expect(code).toContain('if (live === value) return')
    // listener 防抖窗口内的击键：文档是用户的事实源——推回宿主弹冲突横幅。
    expect(code).toContain('if (live !== lastEmittedRef.current) {')
    expect(code).toContain('onLiveDriftRef.current(live)')
    expect(code).toContain('lastEmittedRef.current = markdown')
    // 文档等于最后一次上报（差异来自外部）才安全替换。
    expect(code).toContain('editor.action(replaceAll(value))')
  })

  it('图片 src 走 localFileUrl 单一构造器改写（image NodeView；imageAttr 会被 toDOM 的 node.attrs 覆盖）', () => {
    expect(code).toContain('nodeViews: { ...(prev.nodeViews ?? {}), image: imageNodeView }')
    expect(code).toContain('localFileUrl(resolved)')
  })

  it('seam 注册/卸载成对；插件集包含 gfm/history/frontmatter/listener/trailing/clipboard', () => {
    expect(code).toContain('registerPreviewWysiwyg(instanceRef.current)')
    expect(code).toContain('unregisterPreviewWysiwyg(instanceRef.current)')
    expect(code).toContain('.use(gfm)')
    expect(code).toContain('.use(history)')
    expect(code).toContain('.use(frontmatter)')
    expect(code).toContain('.use(listener)')
    // 手感三件（2026-12-31 二轮）：末尾点击续写 + markdown 粘贴解析。
    expect(code).toContain('.use(trailing)')
    expect(code).toContain('.use(clipboard)')
    expect(code).toContain('.use(taskCheckboxPlugin)')
  })

  it('⌘S/Ctrl+S 捕获（不含 shift/alt 修饰）', () => {
    expect(code).toContain("(e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')")
  })

  it('隔离：本组件不碰 electronAPI / 写盘 / store（纯展示+回调）', () => {
    expect(code).not.toContain('electronAPI')
    expect(code).not.toContain('writeFile')
    expect(code).not.toContain('usePreviewPaneStore')
  })
})

describe('seam 与依赖方向、i18n、菜单/状态栏', () => {
  it('seam 模块零运行时导入（惰性 chunk 不被拖进入口图）', () => {
    const code = src('src/renderer/src/components/preview/preview-wysiwyg-seam.ts')
    expect(code).not.toMatch(/import\s[^;]*from\s+['"][^'"]+['"]/)
    expect(code).not.toContain('require(')
  })

  it('Milkdown 包只在 devDependencies（renderer 打包；永不进 asar 运行时依赖）', () => {
    const pkg = JSON.parse(src('package.json'))
    expect(pkg.devDependencies?.['@milkdown/kit']).toBeTruthy()
    expect(pkg.devDependencies?.['@milkdown/react']).toBeTruthy()
    expect(pkg.dependencies?.['@milkdown/kit']).toBeUndefined()
    expect(pkg.dependencies?.['@milkdown/react']).toBeUndefined()
  })

  it('主题皮已引入 App.tsx（在 checklist 表之后）', () => {
    const code = src('src/renderer/src/App.tsx')
    expect(code).toContain("import './theme/markdown-wysiwyg.css'")
    expect(code.indexOf("import './theme/markdown-checklist.css'")).toBeLessThan(
      code.indexOf("import './theme/markdown-wysiwyg.css'"),
    )
  })

  it('主题皮不引用幽灵 token，等宽字栈与 CODE_FONT 逐字一致', () => {
    const css = src('src/renderer/src/theme/markdown-wysiwyg.css')
    const palette = src('src/renderer/src/theme/palette.ts')
    // design-ladder 幽灵 token 扫描的本地复述：css 引用的每个 --pm-* 都必须落在色板。
    const referenced = [...css.matchAll(/var\((--pm-[a-z0-9-]+)/g)].map((m) => m[1])
    expect(referenced.length).toBeGreaterThan(0)
    for (const token of referenced) {
      expect(palette).toContain(`'${token}'`)
    }
    const codeFont = src('src/renderer/src/theme/tokens.ts').match(/export const CODE_FONT = "([^"]+)"/)?.[1]
    expect(codeFont).toBeTruthy()
    expect(css).toContain(`font-family: ${codeFont}`)
  })

  it('i18n 双语在位：源码 / 所见即所得（菜单 + 状态栏同源）', () => {
    const zh = src('src/renderer/src/i18n/locales/zh.ts')
    const en = src('src/renderer/src/i18n/locales/en.ts')
    expect(zh).toContain("sourceMode: '源码'")
    expect(zh).toContain("wysiwyg: '所见即所得'")
    expect(zh).toContain("statusWysiwyg: '所见即所得'")
    expect(en).toContain("sourceMode: 'Source'")
    expect(en).toContain("wysiwyg: 'WYSIWYG'")
    expect(en).toContain("statusWysiwyg: 'WYSIWYG'")
  })

  it('菜单对 md 说真话：去源码叫「源码」，回 view 叫「所见即所得」', () => {
    const code = src('src/renderer/src/components/workbench/preview-file-actions.tsx')
    expect(code).toContain('const mdKind = activeKind === ')
    expect(code).toContain("? t('previewPane.wysiwyg')")
    expect(code).toContain("? t('previewPane.sourceMode')")
    expect(code).toContain("t('previewPane.view')")
    expect(code).toContain("t('previewPane.edit')")
    // 2027-01-01 预览即编辑：text 的 view 态直接可编辑，菜单不再出编辑/预览项。
    expect(code).toContain("const directEditKind = activeKind === 'text'")
    expect(code).toContain('...(directEditKind')
  })

  it('状态栏：md 的 view 态报「所见即所得」，超大/空白回落报「查看」', () => {
    const code = src('src/renderer/src/components/preview/EditorStatusBar.tsx')
    expect(code).toContain(
      "const wysiwygView = mode === 'view' && kind === 'markdown' && !oversized[activePath] && !!raw && /\\S/.test(raw)",
    )
    expect(code).toContain("t('previewPane.statusWysiwyg')")
  })
})

// ── 快赢包（2026-12-31 增强轮）────────────────────────────────────────

describe('countMarkdownWords：中文口径（CJK 字 + 拉丁词，语法不计）', () => {
  it('空串/纯空白 → 0', () => {
    expect(countMarkdownWords('')).toBe(0)
    expect(countMarkdownWords('   \n\t')).toBe(0)
  })

  it('标题、粗体、中英混排：标题2 + Hello + world + 你好2 = 6', () => {
    expect(countMarkdownWords('# 标题\n\nHello **world** 你好\n')).toBe(6)
  })

  it('链接只算文字（URL 不计）、图片只算 alt、引用链接定义行不计', () => {
    expect(countMarkdownWords('[文字](https://example.com/path)')).toBe(2)
    expect(countMarkdownWords('![示意图](img.png)')).toBe(3)
    expect(countMarkdownWords('[ref]: https://x.com\n正文')).toBe(2)
  })

  it('围栏代码块保留代码内容、围栏语言行不计', () => {
    expect(countMarkdownWords('```ts\nconst x = 1\n```')).toBe(3)
  })

  it('frontmatter 不计', () => {
    expect(countMarkdownWords('---\ntitle: Hello\n---\n\n正文')).toBe(2)
  })

  it('表格：分隔行不计、内容与表头计、竖线不计', () => {
    expect(countMarkdownWords('| 名称 | 数值 |\n| --- | --- |\n| a | 1 |\n')).toBe(6)
  })

  it('行内代码/强调/列表标记/HTML 标签/标点', () => {
    expect(countMarkdownWords('`code` and **粗体**')).toBe(4)
    expect(countMarkdownWords('- 项一\n- item two\n')).toBe(4)
    expect(countMarkdownWords('<div>hi</div>')).toBe(1)
    expect(countMarkdownWords('你好，世界！')).toBe(4)
    expect(countMarkdownWords("don't well-known")).toBe(2)
    expect(countMarkdownWords('\\*not em\\*')).toBe(2)
  })
})

describe('preview-wysiwyg-view-state：视图态 LRU（按 path）', () => {
  it('remember/get/覆盖/空 path 忽略/reset', () => {
    resetWysiwygViewStateCache()
    rememberWysiwygViewState('', { selection: { anchor: 1 }, scrollTop: 10 })
    expect(getWysiwygViewState('')).toBeUndefined()
    rememberWysiwygViewState('/w/a.md', { selection: { anchor: 1 }, scrollTop: 42 })
    expect(getWysiwygViewState('/w/a.md')).toEqual({ selection: { anchor: 1 }, scrollTop: 42 })
    rememberWysiwygViewState('/w/a.md', { selection: { anchor: 2 }, scrollTop: 7 })
    expect(getWysiwygViewState('/w/a.md')).toEqual({ selection: { anchor: 2 }, scrollTop: 7 })
    resetWysiwygViewStateCache()
    expect(getWysiwygViewState('/w/a.md')).toBeUndefined()
  })

  it('LRU 8：第 9 个挤掉最早；覆盖刷新为最近使用', () => {
    resetWysiwygViewStateCache()
    for (let i = 1; i <= 8; i++) rememberWysiwygViewState(`/w/${i}.md`, { selection: null, scrollTop: i })
    rememberWysiwygViewState('/w/1.md', { selection: null, scrollTop: 100 }) // 1 刷新为最近
    rememberWysiwygViewState('/w/9.md', { selection: null, scrollTop: 9 })
    expect(getWysiwygViewState('/w/1.md')?.scrollTop).toBe(100)
    expect(getWysiwygViewState('/w/2.md')).toBeUndefined() // 最早 → 被挤掉
    expect(getWysiwygViewState('/w/9.md')?.scrollTop).toBe(9)
    resetWysiwygViewStateCache()
  })
})

describe('seam getPreviewWysiwygSelection（探针可观测性）', () => {
  it('无实例 → null；有 getSelection → 透传；getSelection 缺席 → null', () => {
    expect(getPreviewWysiwygSelection()).toBeNull()
    const a = { getMarkdown: () => '', hasFocus: () => false, getSelection: () => ({ anchor: 3 }) }
    registerPreviewWysiwyg(a)
    expect(getPreviewWysiwygSelection()).toEqual({ anchor: 3 })
    unregisterPreviewWysiwyg(a)
    const b = { getMarkdown: () => '', hasFocus: () => false }
    registerPreviewWysiwyg(b)
    expect(getPreviewWysiwygSelection()).toBeNull()
    unregisterPreviewWysiwyg(b)
  })
})

describe('快赢包接线：链接 / 页签视图态 / 字数 / 图片粘贴', () => {
  const wysiwyg = src('src/renderer/src/components/preview/MarkdownWysiwyg.tsx')
  const content = src('src/renderer/src/components/preview/PreviewContent.tsx')

  it('链接：⌘/Ctrl+Click 经 onOpenLink 交宿主（openExternal），普通点击不拦；悬停浮层不碰 DOM title', () => {
    expect(wysiwyg).toContain('if (!(e.metaKey || e.ctrlKey)) return')
    expect(wysiwyg).toContain('onOpenLinkRef.current?.(href)')
    expect(wysiwyg).toContain('data-pm-link-tip')
    expect(wysiwyg).toContain('onMouseOverCapture={(e) => {')
    expect(wysiwyg).toContain('onMouseLeave={() => setLinkTip(null)}')
    // ProseMirror DOMObserver 会因外部改 a.title 重建节点（悬停中 detach）——不得写 title。
    expect(wysiwyg).not.toMatch(/anchor\.title\s*=/)
    expect(content).toContain('onOpenLink={openWysiwygLink}')
    expect(content).toContain('if (/^(https?:|mailto:)/i.test(href)) {')
    expect(content).toContain('window.electronAPI.openExternal(href).catch(() => {})')
  })

  it('页签切换恢复：选区+滚动位按 path 记账；卸载 cleanup 先于 useEditor；scroll 事件累积 ref', () => {
    expect(wysiwyg).toContain('getWysiwygViewState(pathRef.current)')
    expect(wysiwyg).toContain('rememberWysiwygViewState(p, { selection, scrollTop: scrollTopRef.current })')
    expect(wysiwyg).toContain('Selection.fromJSON(view.state.doc, cached.selection as never)')
    expect(wysiwyg).toContain("scroller.addEventListener('scroll', onScroll, { passive: true })")
    expect(wysiwyg).toContain('requestAnimationFrame(() => {')
    expect(wysiwyg.indexOf('saveViewStateRef.current()')).toBeLessThan(wysiwyg.indexOf('useEditor('))
    expect(wysiwyg.indexOf('flushLiveRef.current()')).toBeLessThan(wysiwyg.indexOf('useEditor('))
    expect(content).toContain('path={path}')
  })

  it('图片粘贴：捕获相位先拦、image/* 过滤、宿主落盘后插 image 节点并聚焦', () => {
    expect(wysiwyg).toContain("root.addEventListener('paste', onPaste, true)")
    expect(wysiwyg).toContain("const image = files.find((f) => f.type.startsWith('image/'))")
    expect(wysiwyg).toContain('e.preventDefault()')
    expect(wysiwyg).toContain('e.stopPropagation()')
    expect(wysiwyg).toContain('await handler(image)')
    expect(wysiwyg).toContain("imageType.createAndFill({ src: inserted, alt: '', title: '' })")
    expect(wysiwyg).toContain('replaceSelectionWith(node).scrollIntoView()')
    expect(content).toContain('onPasteImage={pasteWysiwygImage}')
    expect(content).toContain('const res = await window.electronAPI.savePasteImage(base64, ext)')
    expect(content).toContain("return res.path.replace(/\\\\/g, '/')")
  })

  it("公式：惰性 import('./wysiwyg-math')；文档命中提示或键入 $ 即载入并换 key 重挂", () => {
    expect(wysiwyg).toContain("import('./wysiwyg-math')")
    expect(wysiwyg).toContain('const wantsMath = hasLatexSyntax(props.value)')
    expect(wysiwyg).toContain('liveBeforeMathRef.current = next')
    expect(wysiwyg).toContain('key={mathPlugins ? \'math\' : \'plain\'}')
    expect(wysiwyg).toContain('const ready = !wantsMath || !!mathPlugins')
    expect(wysiwyg).toContain('if (mathPlugins && mathPlugins.length > 0) editor.use(mathPlugins)')
  })

  it('代码块高亮：prism 插件 + pre[data-language] 语言标签伪元素 + token 色全走 token', () => {
    expect(wysiwyg).toContain('.use(prism)')
    const css = src('src/renderer/src/theme/markdown-wysiwyg.css')
    expect(css).toContain('pre[data-language]::before')
    expect(css).toContain('content: attr(data-language)')
    expect(css).toContain('.token.keyword')
    expect(css).toContain('.token.comment')
    expect(css).toContain('.token.string')
    expect(css).toContain('.pm-math-inline')
    expect(css).toContain('.pm-math-block')
  })

  it('wysiwyg-math：7.28 自写适配（remark-math + katex），不引停更的 plugin-math', () => {
    const math = src('src/renderer/src/components/preview/wysiwyg-math.ts')
    expect(math).toContain("import remarkMath from 'remark-math'")
    expect(math).toContain("import katex from 'katex'")
    expect(math).toContain("import 'katex/dist/katex.min.css'")
    expect(math).toContain("$remark('remarkMath', () => remarkMath)")
    expect(math).toContain("type === 'inlineMath'")
    expect(math).toContain("type === 'math'")
    expect(math).toContain("state.addNode('inlineMath'")
    expect(math).toContain("state.addNode('math'")
    expect(math).toContain('katex.render(value, dom, { throwOnError: false, displayMode: false })')
    expect(math).toContain('katex.render(value, dom, { throwOnError: false, displayMode: true })')
    expect(math).toContain('mathInlineInputRule')
    expect(math).toContain('export const wysiwygMath')
    expect(math).not.toMatch(/from\s+['"]@milkdown\/plugin-math/)
  })

  it('依赖：prism/katex/remark-math 只在 devDependencies（renderer-only）；plugin-math 不出现', () => {
    const pkg = JSON.parse(src('package.json'))
    expect(pkg.devDependencies?.['@milkdown/plugin-prism']).toBeTruthy()
    expect(pkg.devDependencies?.['katex']).toBeTruthy()
    expect(pkg.devDependencies?.['remark-math']).toBeTruthy()
    expect(pkg.dependencies?.['@milkdown/plugin-prism']).toBeUndefined()
    expect(pkg.dependencies?.['katex']).toBeUndefined()
    expect(pkg.dependencies?.['remark-math']).toBeUndefined()
    expect(src('package.json')).not.toContain('@milkdown/plugin-math')
  })

  it('状态栏字数：草稿优先、早退前算（rules-of-hooks）、双语 key', () => {
    const bar = src('src/renderer/src/components/preview/EditorStatusBar.tsx')
    expect(bar).toContain("import { countMarkdownWords } from '../../utils/markdown-count'")
    expect(bar).toContain("const wordSource = activePath ? (drafts[activePath]?.content ?? loadedTexts?.[activePath] ?? '') : ''")
    expect(bar).toContain('const markdownWords = useMemo(() => countMarkdownWords(wordSource), [wordSource])')
    expect(bar.indexOf('countMarkdownWords(wordSource)')).toBeLessThan(bar.indexOf('if (!activePath) return null'))
    expect(bar).toContain('data-pm-word-count')
    expect(bar).toContain("{t('previewPane.statusWords', { count: markdownWords })}")
    expect(src('src/renderer/src/i18n/locales/zh.ts')).toContain("statusWords: '{{count}} 字'")
    expect(src('src/renderer/src/i18n/locales/en.ts')).toContain("statusWords: '{{count}} words'")
  })
})

describe('图片粘贴 IPC 链：UTIL_SAVE_PASTE_IMAGE → svcSavePasteImage → preload', () => {
  it('通道常量 + main 服务（tmp/paste-image、后缀白名单、50MB 帽、原字节写盘）', () => {
    expect(src('src/shared/ipc-channels.ts')).toContain("UTIL_SAVE_PASTE_IMAGE: 'util:save-paste-image'")
    const svc = src('src/main/services/file-ops.ts')
    expect(svc).toContain("const PASTE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'])")
    expect(svc).toContain('export async function svcSavePasteImage(data: string, ext: string)')
    expect(svc).toContain("path.join(DATA_DIR, 'tmp', 'paste-image')")
    expect(svc).toContain('if (buf.length > 50 * 1024 * 1024) return { success: false, path: \'Error: image too large\' }')
    expect(svc).toContain('await writeFile(filePath, buf)')
  })

  it('handler 注册 + bridge 类型 + preload 转发', () => {
    expect(src('src/main/ipc/file-ops.handler.ts')).toContain(
      'ipcMain.handle(IPC_CHANNELS.UTIL_SAVE_PASTE_IMAGE, (_event, data: string, ext: string) => svcSavePasteImage(data, ext))',
    )
    expect(src('src/shared/types/electron-bridge.ts')).toContain(
      'savePasteImage: (data: string, ext: string) => Promise<{ success: boolean; path: string }>',
    )
    const preload = src('src/preload/index.ts')
    expect(preload).toContain('savePasteImage: (data: string, ext: string): Promise<{ success: boolean; path: string }> =>')
    expect(preload).toContain('ipcRenderer.invoke(IPC_CHANNELS.UTIL_SAVE_PASTE_IMAGE, data, ext)')
  })
})
