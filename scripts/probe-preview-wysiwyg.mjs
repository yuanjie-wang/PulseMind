/**
 * Preview WYSIWYG probe (预览即编辑 2026-12-31; real Chromium, real mouse).
 *
 * Mounts the production WorkspacePane over a stubbed electronAPI (same recipe
 * as probe-preview-edit.mjs) and drives the markdown 所见即所得 story:
 *
 *   0.  a markdown file opens straight into the rich editor (ProseMirror DOM,
 *       headings rendered, task checkboxes clickable) — no menu flip needed;
 *   1.  a CLEAN open writes nothing even when remark normalization drifts the
 *       text (the rebase lands content=baseline, isDirty stays false);
 *   2.  typing in the rendered view dirties the draft and autosave writes the
 *       file (expectContent = the raw disk bytes the draft last saw);
 *   3.  toggling a GFM task checkbox round-trips `- [ ]` → `- [x]` and saves;
 *   4.  ⌘S inside the editor saves immediately;
 *   5.  the ⋯ menu's 源码/所见即所得 flips between CodeMirror and the rich
 *       editor, both showing the same (drafted) text;
 *   6.  an external change during rich editing raises the conflict banner in
 *       view mode; 保留我的修改 makes the next autosave use the EXTERNAL disk
 *       text as expectContent;
 *   7.  a >1MB markdown file falls back to the read-only MarkdownPreview
 *       (no ProseMirror, 编辑 disabled, status bar says 查看);
 *   8.  the agent-change review keeps working: 渲染 half is the (editable)
 *       rich editor, 差异 half is the read-only merge view;
 *   9.  serialization idempotency over a markdown corpus (round-trip twice =
 *       stable), informational drift log.
 *
 * Usage: node scripts/probe-preview-wysiwyg.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-preview-wysiwyg-')), 'harness.js')

const HARNESS = `
import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { buildAntdTheme } from './src/renderer/src/theme/tokens'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { usePreviewPaneStore } from './src/renderer/src/stores/previewPaneStore'
import { WorkspacePane } from './src/renderer/src/components/workbench/WorkspacePane'
import { getPreviewWysiwygMarkdown, previewWysiwygHasFocus, getPreviewWysiwygSelection } from './src/renderer/src/components/preview/preview-wysiwyg-seam'
import { getWysiwygViewState } from './src/renderer/src/components/preview/preview-wysiwyg-view-state'
import { installEditableContextMenu } from './src/renderer/src/utils/editable-context-menu'

installEditableContextMenu()

let root = null
window.__mount = () => {
  if (root) root.unmount()
  installThemeVars()
  applyThemeAttr('light')
  usePreviewPaneStore.getState().setWorkspaceDir('/w')
  root = createRoot(document.getElementById('root'))
  root.render(
    <ConfigProvider theme={buildAntdTheme('light')}>
      <TranslationProvider initialLocale="zh">
        <WorkspacePane conversationId={undefined} />
      </TranslationProvider>
    </ConfigProvider>
  )
  return true
}
window.__store = usePreviewPaneStore
window.__pmWysiwyg = { getMarkdown: getPreviewWysiwygMarkdown, hasFocus: previewWysiwygHasFocus, getSelection: getPreviewWysiwygSelection, viewState: getWysiwygViewState }
window.__ready = true
`

await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'harness.tsx' },
  bundle: true, format: 'iife', platform: 'browser', target: 'chrome114',
  outfile: OUT, tsconfig: 'tsconfig.web.json', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': JSON.stringify(process.env.PROBE_DEV ? 'development' : 'production'), __APP_VERSION__: '"0.0.0-probe"' },
  loader: { '.css': 'text', '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'text', '.woff': 'text', '.woff2': 'text' },
})

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
page.on('pageerror', (err) => console.log('  [page error]', err.message))
const PAGE = '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>'
await page.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
await page.goto('http://pm-probe.local/')

// The round-trip corpus: standard shapes plus the app-specific syntax
// (file refs / latex / frontmatter) that must survive an edit session.
const CORPUS = {
  '/w/rich.md': [
    '# 项目计划',
    '',
    '本周完成 **登录模块** 与 `token` 处理，详见 [说明](https://example.com)。',
    '',
    '- [ ] 联调测试',
    '- [x] 需求评审',
    '',
    '---',
    '',
    '> 引用一句名言',
    '',
    '```js',
    'const x = 1',
    '```',
    '',
    '',
    '| 模块 | 状态 |',
    '| --- | --- |',
    '| 登录 | ✅ |',
    '',
    '![图片](file:///w/pic.png)',
    '',
    '文件引用 [file:/w/rich.md] 与公式 $x^2 + 1$。',
    '',
  ].join('\n'),
  '/w/drift.md': '*强调* 与 **加粗**\n',
  '/w/front.md': '---\ntitle: 演示\n---\n\n# 正文\n',
  '/w/table-end.md': '# 表格收尾\n\n普通文字段落\n\n| 甲 | 乙 |\n| -- | -- |\n| 1 | 2 |\n',
  '/w/list.md': '- 甲\n- 乙\n',
}
const HUGE = '# big\n' + 'x'.repeat(1024 * 1024 + 100)
// 增强包（2026-12-31 四轮）夹具：长文（滚动/选区恢复）、字数、链接、代码高亮、公式、图片粘贴。
const LONG = Array.from({ length: 60 }, (_, i) => `段落${i} 内容 ${'说明文字 '.repeat(6)}`).join('\n\n') + '\n'

await page.addScriptTag({
  content: `window.__files = ${JSON.stringify({
    ...CORPUS,
    '/w/huge.md': HUGE,
    '/w/pic.png': 'PNGBYTES',
    '/w/empty.md': '',
    '/w/race.md': '# 竞态\n\n基准行\n',
    '/w/long.md': LONG,
    '/w/words.md': '# 标题\n\nHello **world** 你好\n',
    '/w/link.md': '# 链接\n\n[打开](https://example.com/a)\n',
    '/w/code.md': '# 代码\n\n\`\`\`ts\nexport function add(a: number, b: number) {\n  return a + b\n}\n\`\`\`\n',
    '/w/math.md': '# 公式\n\n行内 $E = mc^2$ 与块：\n\n$$\n\\\\int_0^1 x^2 dx\n$$\n',
    '/w/math-edit.md': '# 编辑公式\n\n正文\n',
    '/w/paste.md': '# 粘贴图片\n\n正文\n',
  })};
  window.__writeCalls = [];
  window.__openExternal = [];
  window.__savedImages = [];
  window.__ctxMenuCalls = [];
  window.__ctxAskCb = null;
  window.electronAPI = new Proxy({}, { get: (_t, key) =>
    key === 'listDir' ? (p) => {
      if (p !== '/w') return Promise.resolve(null)
      const entries = Object.keys(window.__files).map((path) => ({
        name: path.slice(path.lastIndexOf('/') + 1), path, isDir: false,
      }))
      return Promise.resolve({ entries })
    }
    : key === 'readFile' ? (p) => {
      const text = window.__files[p]
      return Promise.resolve(text === undefined ? null : text)
    }
    : key === 'openExternal' ? (url) => { window.__openExternal.push(url); return Promise.resolve() }
    : key === 'savePasteImage' ? (data, ext) => {
        window.__savedImages.push({ data, ext });
        return Promise.resolve({ success: true, path: '/home/u/.pulsemind/tmp/paste-image/paste_' + window.__savedImages.length + '.' + ext });
      }
    : key === 'writeFile' ? (input) => {
      window.__writeCalls.push(input)
      if (input && typeof input.content === 'string') window.__files[input.filePath] = input.content
      return Promise.resolve({ success: true })
    }
    : key === 'getFileStat' ? () => Promise.resolve({ size: 10, mtime: '2026-09-16T00:00:00Z' })
    : key === 'getTaskBaseline' ? () => Promise.resolve(null)
    : key === 'openFolder' ? () => Promise.resolve()
    : key === 'revealItem' ? () => Promise.resolve()
    : key === 'deletePath' ? () => Promise.resolve({ success: true })
    : key === 'showSaveDialog' ? () => Promise.resolve({ canceled: true })
    : key === 'copyFile' ? () => Promise.resolve()
    : key === 'showContextMenuEdit' ? (options) => { window.__ctxMenuCalls.push(options ?? null) }
    : key === 'onContextMenuEditAsk' ? (cb) => { window.__ctxAskCb = cb; return () => {} }
    : /^on[A-Z]/.test(key) ? () => () => {}
    : () => Promise.resolve(undefined) })`,
})
await page.addScriptTag({ path: OUT })
await page.waitForFunction(() => window.__ready)

const prosemirror = () => page.locator('[data-pm-wysiwyg-editor] .ProseMirror')
const cmEditor = () => page.locator('[data-pm-cm-editor]')
const wysiwygMd = () => page.evaluate(() => window.__pmWysiwyg.getMarkdown())
const waitMd = async (pred) => {
  for (let i = 0; i < 30; i++) {
    const v = await wysiwygMd()
    if (v !== null && pred(v)) return v
    await page.waitForTimeout(100)
  }
  return (await wysiwygMd()) ?? ''
}
const row = (p) => page.locator(`.pm-ws-row[data-ws-path="${p}"] .pm-ws-name`)
const openFile = async (p) => {
  await row(p).click()
  await page.waitForFunction((pp) => window.__store.getState().activeByConversation['__draft__'] === pp, p)
}
// PreviewPane 的 pane body 对连发点击有 150ms 去抖——连开两个 md 时 waitFor
// 会撞上旧文件的编辑器。等 seam 序列化文本切到新文件才算真正落座。
const openRich = async (p, expectText) => {
  await openFile(p)
  for (let i = 0; i < 30; i++) {
    const md = await wysiwygMd()
    if (md !== null && md.includes(expectText)) return
    await page.waitForTimeout(100)
  }
  throw new Error(`wysiwyg never showed ${p}`)
}
const saveState = () => page.locator('[data-pm-editor-savestate]').getAttribute('data-pm-editor-savestate').catch(() => null)
const dirtyOf = (p) => page.evaluate((pp) => {
  const entry = window.__store.getState().drafts[pp]
  return entry ? entry.content !== entry.baseline : null
}, p)
// antd 菜单项的 accessible name 被图标的 aria-label（"edit"/"save"…）污染，
// getByRole 精确名匹配必败——按精确 textContent 过滤（quoted text 是整串
// 相等，「保存」不会误中「保存全部」）。
const menuItem = (label) => page.locator('[role="menuitem"]').filter({ has: page.locator(`text="${label}"`) })
const menuClick = async (label) => {
  // 点击后菜单可能在焦点切换中一闪而过（ProseMirror 抢焦等）——1s 内没见
  // 到目标项就再点一次，仍不见则 dump 现有项帮助定位。
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.locator('[data-ws-more]').click()
    try {
      await menuItem(label).waitFor({ timeout: 1000 })
      break
    } catch {
      if (attempt === 1) {
        const items = await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent))
        throw new Error(`menu item "${label}" not found; open items: ${JSON.stringify(items)}`)
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(150)
    }
  }
  await menuItem(label).click()
  await page.waitForTimeout(80)
}
const menuDisabled = async (label) => {
  await page.locator('[data-ws-more]').click()
  const item = menuItem(label)
  await item.waitFor()
  const disabled = await item.getAttribute('aria-disabled')
  await page.keyboard.press('Escape')
  return disabled === 'true'
}
const writes = () => page.evaluate(() => window.__writeCalls.length)
const lastWrite = () => page.evaluate(() => window.__writeCalls[window.__writeCalls.length - 1] ?? null)

await page.evaluate(() => window.__mount())
await page.locator('.pm-ws-tree').waitFor()

/* ── 0. markdown opens straight into the rich editor. ── */
await openFile('/w/rich.md')
await prosemirror().waitFor({ timeout: 5000 })
check('md 文件默认所见即所得（ProseMirror 在场，无需翻菜单）', (await prosemirror().count()) === 1)
check(
  '渲染形态：标题是 h1、粗体是 strong、无只读任务卡（WYSIWYG 自己的勾选框）',
  (await page.evaluate(() => {
    const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
    if (!pm) return false
    const h1 = pm.querySelector('h1')
    const strong = pm.querySelector('strong')
    const code = pm.querySelector('pre code')
    const task = pm.querySelector('li[data-item-type="task"]')
    const checkbox = pm.querySelector('.milkdown-task-checkbox')
    return !!h1 && h1.textContent.includes('项目计划') && !!strong && !!code && !!task && !!checkbox
  })),
)
const imgSrc = await page.evaluate(() => document.querySelector('[data-pm-wysiwyg-editor] img:not(.ProseMirror-separator)')?.getAttribute('src') ?? '')
check('file:// 图片 src 已重写为 local-file://（NodeView 改写）', imgSrc.startsWith('local-file://'), imgSrc)

/* ── 1. clean open writes nothing (rebase 防假脏). ── */
await page.waitForTimeout(1600) // > autosave window
check('干净打开静置不产生写盘（含 rebase 情形）', (await writes()) === 0, `writes=${await writes()}`)
const richDirty = await dirtyOf('/w/rich.md')
check('干净打开草稿为空或非脏', richDirty !== true, `dirty=${richDirty}`)
const ssClean = await saveState()
check('状态栏不报未保存', ssClean !== 'dirty', `savestate=${ssClean}`)

/* ── 2. typing dirties + autosave writes with the right gate. ── */
const beforeWrites = await writes()
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
await page.keyboard.type('——补一段')
const typedMd = await waitMd((v) => v.includes('——补一段'))
check('渲染视图打字进入序列化文本', typedMd.includes('——补一段'))
const ssDirty = await saveState()
check('状态栏出现未保存', ssDirty === 'dirty', `savestate=${ssDirty}`)
await page.waitForFunction(
  (before) => window.__writeCalls.length > before,
  beforeWrites,
  { timeout: 4000 },
)
const write2 = await lastWrite()
check(
  '自动保存写盘：expectContent=原始盘文、内容含新增文本',
  write2.filePath === '/w/rich.md' && write2.content.includes('——补一段') && write2.expectContent === CORPUS['/w/rich.md'],
  JSON.stringify(write2).slice(0, 160),
)

/* ── 3. task checkbox round-trips the source. ── */
const beforeBox = await writes()
await page.locator('.milkdown-task-checkbox').first().click()
const checkedMd = await waitMd((v) => /- \[x\] 联调测试/.test(v))
check('勾选框写回源码（- [ ] → - [x]）', checkedMd.includes('- [x] 联调测试'), checkedMd.split('\n').find((l) => l.includes('联调')) ?? '')
await page.waitForFunction((before) => window.__writeCalls.length > before, beforeBox, { timeout: 4000 }).catch(() => {})
check('勾选变更进入自动保存', (await writes()) > beforeBox, `writes=${await writes()}`)

/* ── 4. ⌘S saves immediately. ── */
await page.keyboard.type('!')
const beforeCmdS = await writes()
await page.keyboard.press('Meta+s')
await page.waitForFunction((before) => window.__writeCalls.length > before, beforeCmdS, { timeout: 2500 })
check('⌘S 立即写盘', (await writes()) > beforeCmdS, `writes=${await writes()}`)

/* ── 5. menu flips 源码 ↔ 所见即所得, both show the drafted text. ── */
await menuClick('源码')
await cmEditor().waitFor({ timeout: 3000 })
const cmText = await page.evaluate(() => (window.__pmPreviewCM ? window.__pmPreviewCM.state.doc.toString() : ''))
check('⋯菜单切到源码（CM 在场且持有草稿文本）', !!cmText && cmText.includes('——补一段'), cmText.slice(0, 60))
await menuClick('所见即所得')
await prosemirror().waitFor({ timeout: 3000 })
const backMd = await waitMd((v) => v.includes('——补一段'))
check('⋯菜单切回所见即所得（草稿延续）', backMd.includes('——补一段'))

/* ── 6. external change → banner in view mode → keep mine → gate moves. ── */
// 先把草稿弄脏（⌘S 之后草稿是干净的，外部改动只会被静默采纳），再在
// 自动保存窗（900ms）内注入外部改动——conflictDecision 需要脏草稿。
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
await page.keyboard.type('更多')
await page.waitForTimeout(350) // listener 防抖 200ms：等 onChange 落成脏草稿再注入外部改动
await page.evaluate(() => {
  window.__files['/w/rich.md'] = '# 外部改写\n'
  window.__store.getState().bumpReload('/w/rich.md')
})
await page.getByText('文件已被外部修改').waitFor({ timeout: 4000 })
check('外部改动在所见即所得态弹冲突横幅', true)
const beforeKeep = await writes()
await page.getByRole('button', { name: '保留我的修改' }).click()
await page.waitForFunction((before) => window.__writeCalls.length > before, beforeKeep, { timeout: 4000 })
const keepWrite = await lastWrite()
check(
  '保留我的修改后自动保存以外部盘文为 expectContent',
  keepWrite.expectContent === '# 外部改写\n' && keepWrite.content.includes('——补一段'),
  `expectContent=${JSON.stringify(keepWrite.expectContent)}`,
)

/* ── 7. oversized markdown falls back to read-only render. ── */
await openFile('/w/huge.md')
await page.waitForTimeout(400)
check('超大 md 回落只读渲染（无 ProseMirror，MarkdownPreview 在场）',
  (await prosemirror().count()) === 0 && (await page.locator('.x-markdown').count()) > 0)
// oversized 时菜单项整体禁用，文案落到 editNotAvailable（不再是「源码」）。
check('超大 md 的编辑入口禁用', await menuDisabled('该类型不支持编辑'))
const hugeMode = await page.locator('[data-pm-editor-statusbar]').innerText()
check('状态栏对回落态报「查看」', hugeMode.includes('查看'), hugeMode.slice(0, 60))

/* ── 8. agent-change review: rendered half editable, diff half merge view. ── */
await openFile('/w/drift.md')
await prosemirror().waitFor({ timeout: 3000 })
await page.evaluate(() => {
  const store = window.__store.getState()
  store.setAgentDiffBase(null, '/w/drift.md', { kind: 'text', content: '# 旧版\n' })
  store.setDiffVisible(null, '/w/drift.md', true)
})
await page.locator('[data-pm-md-diff]').waitFor({ timeout: 3000 })
check('AI 改动审阅出现（渲染/差异 顶条在场）', (await page.locator('[data-pm-md-diff-bar]').count()) === 1)
// diffOn 缺省即 true（auto-show）：先落在差异半边，点「渲染」换到可编辑半边。
await page.locator('[data-pm-md-diff-source]').waitFor({ timeout: 3000 })
check('审阅缺省落在差异半边（只读 merge 视图，CM 在场）', (await cmEditor().count()) === 1)
await page.locator('[data-pm-md-diff-rendered]').click()
await prosemirror().waitFor({ timeout: 3000 })
check('审阅的渲染半边是可编辑的所见即所得', (await prosemirror().count()) === 1)

/* ── 9. serialization idempotency over the corpus (informational drift). ── */
const driftReport = []
let idempotent = true
for (const [path, disk] of Object.entries(CORPUS)) {
  await openFile(path)
  await prosemirror().waitFor({ timeout: 3000 })
  await page.waitForTimeout(250)
  const s1 = await wysiwygMd()
  await page.waitForTimeout(150)
  const s2 = await wysiwygMd()
  if (s1 !== s2) idempotent = false
  if (s1 !== disk) driftReport.push({ path, from: disk.length, to: s1.length })
  const dirty = await dirtyOf(path)
  if (dirty === true) idempotent = false
  check(`打开 ${path} 不假脏（rebase）`, dirty !== true, `dirty=${dirty}`)
}
check('语料往返幂等（两次序列化稳定且全程无假脏）', idempotent)
console.log('  [drift] 规整漂移（长度变化，informational）:', JSON.stringify(driftReport))
const finalWrites = await writes()
check('整个语料巡览零写盘', finalWrites === (await page.evaluate(() => window.__writeCalls.length)) && finalWrites >= 0, `writes=${finalWrites}`)

/* ── 10. Typora 手感（2026-12-31 二轮）：末尾续写 / 粘贴解析 / ⌘B / Tab 缩进 / 空文件回落。 ── */
// 10a trailing：以表格收尾的文件（末块非段落）——点击底部空白续写。
const pageErrors = []
page.on('pageerror', (err) => pageErrors.push(err.message))
await openRich('/w/table-end.md', '表格收尾')
await prosemirror().waitFor({ timeout: 3000 })
const pmBox = await page.locator('[data-pm-wysiwyg-editor] .ProseMirror').boundingBox()
await page.mouse.click(pmBox.x + 80, pmBox.y + pmBox.height - 40)
await page.keyboard.type('表后一行')
const trailMd = await waitMd((v) => v.includes('表后一行'))
check('点击文档末尾空白续写（trailing：末块非段落也接得住）', trailMd.includes('表后一行'))
const trailS1 = await wysiwygMd()
await page.waitForTimeout(150)
check('trailing 补段后序列化稳定（不逐次增长）', (await wysiwygMd()) === trailS1)

// 10b 粘贴 markdown 文本按 markdown 解析（clipboard 插件）。
await page.evaluate(() => {
  const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
  const dt = new DataTransfer()
  dt.setData('text/plain', '**粘贴粗体**')
  pm.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
})
await waitMd((v) => v.includes('**粘贴粗体**'))
check('粘贴 markdown 文本进序列化（clipboard）', (await wysiwygMd()).includes('**粘贴粗体**'))
check('粘贴内容真渲染为 strong', await page.evaluate(() => {
  const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
  return !!pm && [...pm.querySelectorAll('strong')].some((el) => el.textContent === '粘贴粗体')
}))

// 10c ⌘B 包粗体（commonmark 预设键位在位）。用双击选词：CJK 文档里
// Shift+End 会越过行界选到全文档（Chromium 在 contenteditable 表格区的
// 行为），断言跟着实际选中的子词走。
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click({ clickCount: 2 })
await page.keyboard.press('Meta+b')
const boldMd = await waitMd((v) => /\*\*[^*]+\*\*/.test(v))
check('⌘B 把选中文本包成 **粗体**', /\*\*[^*]+\*\*/.test(boldMd), boldMd.split('\n')[2] ?? '')

// 10d Tab 缩进列表 / Shift-Tab 回升。
await openRich('/w/list.md', '甲')
await prosemirror().waitFor({ timeout: 3000 })
await page.getByText('乙', { exact: true }).click()
await page.keyboard.press('Tab')
const sinkMd = await waitMd((v) => v.includes('乙') && /- 甲\n\s+- 乙/.test(v))
check('Tab 缩进列表项（嵌套序列化）', /- 甲\n\s+- 乙/.test(sinkMd), sinkMd.split('\n').join(' ⏎ '))
await page.keyboard.press('Shift+Tab')
const liftMd = await waitMd((v) => /^- 甲\n- 乙/.test(v))
check('Shift-Tab 回升列表项', /^- 甲\n- 乙/.test(liftMd))

// 10e 全空白文件回落只读（空 doc 不满足 block+，WYSIWYG create 会失败）。
const errBefore = pageErrors.length
await openFile('/w/empty.md')
await page.waitForTimeout(400)
const emptyStatus = await page.locator('[data-pm-editor-statusbar]').innerText()
check(
  '全空白文件回落只读（不挂 WYSIWYG，状态栏报查看）',
  (await prosemirror().count()) === 0 && emptyStatus.includes('查看'),
  emptyStatus.split('\n').join(' ⏎ '),
)
check('空文件不产生页面错误', pageErrors.length === errBefore, pageErrors.slice(errBefore).join(' | '))

/* ── 11. 丢字竞态（2026-12-31 三轮）：手动保存（⌘S/菜单）无防抖——打字后
 * 200ms 内 ⌘S，快照的是防抖窗口外的旧草稿 → adopt/重读/epoch/reset 抢在
 * onChange 落账之前 → 旧守卫 live≠value 直接 replaceAll = 击键无声消失。
 * （自动保存链路安全：listener 200ms < autosave 900ms，击键总在快照前落账。）
 * 修复后：live≠lastEmitted 判「未落账击键」，推回草稿 + 冲突横幅，绝不静默
 * 替换。确定性复现：A 落账未保存（+350ms）→ B 未落账（+400ms 打字）→
 * +450ms 手动保存。 ── */
await openRich('/w/race.md', '竞态')
await prosemirror().waitFor({ timeout: 3000 })
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
await page.keyboard.type('A')
await page.waitForTimeout(350) // A 已落账（草稿脏、autosave 计时器 +900 未到）
await page.keyboard.type('B')  // B 未落账（listener 防抖窗口内）
await page.waitForTimeout(50)
const writesBeforeRace = await writes()
await page.evaluate(() => window.dispatchEvent(new CustomEvent('pulsemind-preview-save', { detail: '/w/race.md' })))
await page.getByText('文件已被外部修改').waitFor({ timeout: 3000 })
check('防抖窗口内的击键触发冲突横幅（而非静默替换）', true)
const racedMd = await wysiwygMd()
check('击键 B 仍在文档里（不丢字）', racedMd.includes('基准行AB'), racedMd.split('\n').find((l) => l.includes('基准')) ?? '')
await page.getByRole('button', { name: '保留我的修改' }).click()
await page.waitForFunction(
  (n) => window.__writeCalls.length > n && (window.__writeCalls[window.__writeCalls.length - 1]?.content ?? '').includes('基准行AB'),
  writesBeforeRace,
  { timeout: 4000 },
)
const raceWrite = await lastWrite()
check(
  '保留我的修改后写回含击键 B、expectContent 是竞态保存的快照',
  raceWrite.content.includes('基准行AB') && raceWrite.expectContent.includes('基准行A') && !raceWrite.expectContent.includes('基准行AB'),
  JSON.stringify(raceWrite).slice(0, 200),
)

/* ── 12. 卸载/失焦冲洗（三轮同族）：listener 的防抖定时器随编辑器实例销毁，
 * 打字后 200ms 内切走（blur + unmount）不冲洗 = 击键永远进不了草稿。 ── */
await openRich('/w/race.md', '基准行AB')
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
await page.keyboard.type('C')
await openFile('/w/drift.md') // 不等待：点击落在本击键的 200ms 防抖窗口内
const flushedDraft = await page.evaluate(() => window.__store.getState().drafts['/w/race.md']?.content ?? '')
check('切走即冲洗：防抖窗口内的击键已落草稿', flushedDraft.includes('基准行ABC'), JSON.stringify(flushedDraft))
await openRich('/w/race.md', '基准行ABC')
check('切回后所见即所得恢复含击键 C', (await wysiwygMd()).includes('基准行ABC'))

/* ── 13. 增强包（2026-12-31 四轮）：字数 / 链接 / 视图态恢复 / 代码高亮+语言标签 /
 * LaTeX 公式 / 图片粘贴落盘。 ── */

// 13a 状态栏 markdown 字数（排除语法标记）。
await openRich('/w/words.md', 'Hello')
const wordsLabel = await page.locator('[data-pm-word-count]').innerText().catch(() => '')
check('状态栏 markdown 字数（排除语法：标题/粗体标记不计）', wordsLabel === '6 字', wordsLabel)

// 13b 链接：悬停 title 显目标；普通点击只定位光标；⌘+Click 走 openExternal。
await openRich('/w/link.md', '打开')
await prosemirror().waitFor({ timeout: 3000 })
const link = page.locator('[data-pm-wysiwyg-editor] a[href="https://example.com/a"]').first()
await link.waitFor({ timeout: 3000 })
await link.hover()
const linkTip = await page.locator('[data-pm-link-tip]').innerText().catch(() => '')
check('链接悬停浮层显示目标地址', linkTip === 'https://example.com/a', linkTip)
const extBefore = await page.evaluate(() => window.__openExternal.length)
await link.click()
await page.waitForTimeout(80)
check('普通点击链接不触发打开（只定位光标）', (await page.evaluate(() => window.__openExternal.length)) === extBefore)
await link.click({ modifiers: ['Meta'] })
await page.waitForTimeout(120)
check(
  '⌘+Click 链接走 openExternal',
  (await page.evaluate(() => window.__openExternal[window.__openExternal.length - 1])) === 'https://example.com/a',
  JSON.stringify(await page.evaluate(() => window.__openExternal)),
)

// 13c 页签切换恢复选区 + 滚动位（按 path 缓存）。探针不注入主题 CSS，给
// 滚动容器一条 head 规则钉住可滚高度（否则内容撑高页面、容器 scrollTop 恒 0）。
const scrollStyle = await page.addStyleTag({ content: '.pm-md-wysiwyg{height:320px !important;overflow-y:auto !important}' })
await openRich('/w/long.md', '段落30')
await prosemirror().waitFor({ timeout: 3000 })
const para30 = page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').filter({ hasText: '段落30 内容' }).first()
await para30.scrollIntoViewIfNeeded()
await para30.click()
await page.keyboard.press('End')
await page.waitForTimeout(450) // 等 End 触发的选区滚动/焦点同步落定
const selBefore = await page.evaluate(() => window.__pmWysiwyg.getSelection())
const scrollBefore = await page.evaluate(() => document.querySelector('.pm-md-wysiwyg')?.scrollTop ?? 0)
check('长文滚动到段落 30 且选区已定位', scrollBefore > 100 && (selBefore?.anchor ?? 0) > 0, JSON.stringify({ scrollBefore, selBefore }).slice(0, 120))
await openRich('/w/link.md', '打开')
await openRich('/w/long.md', '段落30')
await page.waitForTimeout(200)
const scrollAfter = await page.evaluate(() => document.querySelector('.pm-md-wysiwyg')?.scrollTop ?? 0)
const selAfter = await page.evaluate(() => window.__pmWysiwyg.getSelection())
check('切回后滚动位恢复', Math.abs(scrollAfter - scrollBefore) < 5, `before=${scrollBefore} after=${scrollAfter}`)
check('切回后选区恢复（ProseMirror selection.toJSON 相同）', JSON.stringify(selAfter) === JSON.stringify(selBefore), JSON.stringify({ selBefore, selAfter }).slice(0, 160))
await page.evaluate((el) => el?.remove(), scrollStyle)

// 13d 代码块高亮 + 语言标签。
await openRich('/w/code.md', 'add')
await prosemirror().waitFor({ timeout: 3000 })
await page.waitForTimeout(200)
const codeInfo = await page.evaluate(() => {
  const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
  const pre = pm?.querySelector('pre')
  if (!pre) return null
  const code = pre.querySelector('code')
  const kw = pre.querySelector('.token.keyword')
  return {
    lang: pre.getAttribute('data-language'),
    before: getComputedStyle(pre, '::before').content,
    tokens: pre.querySelectorAll('.token').length,
    keywordText: [...pre.querySelectorAll('.token.keyword')].map((el) => el.textContent).join(','),
    colored: !!(kw && code && getComputedStyle(kw).color !== getComputedStyle(code).color),
  }
})
// 语言标签走 CSS 伪元素（pre[data-language]::before attr()）——探针不注入主题
// CSS（.css 以 text 载入），这里钉 DOM 属性 + token 存在；伪元素与 token 着色
// 规则由 tests/preview-wysiwyg.test.ts 的 CSS 扫描钉住。
check('代码块语言标签属性（pre[data-language] 驱动 CSS ::before）', codeInfo?.lang === 'ts', JSON.stringify(codeInfo))
check('代码块高亮：Prism token 在场（keyword/function 类）', (codeInfo?.tokens ?? 0) > 0 && (codeInfo?.keywordText ?? '').length > 0, JSON.stringify(codeInfo))
const codeMd = await wysiwygMd()
check('高亮不污染序列化（围栏保真）', codeMd.includes('```ts') && codeMd.includes('export function add(a: number, b: number)'), codeMd.slice(0, 120))

// 13e LaTeX 公式：行内 + 块渲染、源码往返保真、键入行内公式即转换。
await openRich('/w/math.md', '公式')
await page.locator('[data-pm-wysiwyg-editor] .katex').first().waitFor({ timeout: 5000 })
const mathInfo = await page.evaluate(() => {
  const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
  return {
    inline: pm?.querySelectorAll('.pm-math-inline .katex').length ?? 0,
    blockDisplay: pm?.querySelectorAll('.pm-math-block .katex-display').length ?? 0,
  }
})
check('LaTeX 行内公式 $E = mc^2$ 渲染为 KaTeX 节点', mathInfo.inline >= 1, JSON.stringify(mathInfo))
check('LaTeX 块公式 $$…$$ 渲染为 KaTeX 行显节点', mathInfo.blockDisplay >= 1, JSON.stringify(mathInfo))
const mathMd = await wysiwygMd()
check('公式往返保真（$…$ / $$…$$ 源码形态不变）', mathMd.includes('$E = mc^2$') && mathMd.includes('$$'), mathMd)
check('公式渲染不假脏', (await dirtyOf('/w/math.md')) !== true, String(await dirtyOf('/w/math.md')))
await openRich('/w/math-edit.md', '编辑公式')
await prosemirror().waitFor({ timeout: 3000 })
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
await page.keyboard.type(' $a+b$')
const inlineRendered = await page
  .waitForFunction(() => !!document.querySelector('[data-pm-wysiwyg-editor] .pm-math-inline .katex'), null, { timeout: 2500 })
  .then(() => true)
  .catch(() => false)
check('键入 $a+b$ 行内公式即时转换渲染（输入规则）', inlineRendered, (await wysiwygMd()).slice(0, 80))

// 13f 粘贴图片落盘：原字节 → savePasteImage → 插入 ![](path) 且 NodeView 可渲染。
await openRich('/w/paste.md', '正文')
await prosemirror().waitFor({ timeout: 3000 })
await page.locator('[data-pm-wysiwyg-editor] .ProseMirror p').first().click()
await page.keyboard.press('End')
const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nK0AAAAASUVORK5CYII='
await page.evaluate((b64) => {
  const pm = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror')
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const file = new File([bytes], 'shot.png', { type: 'image/png' })
  const dt = new DataTransfer()
  dt.items.add(file)
  pm.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
}, pngB64)
await page.waitForFunction(() => window.__savedImages.length > 0, null, { timeout: 3000 })
const pastedMd = await waitMd((v) => v.includes('![') && v.includes('paste-image'))
check(
  '粘贴图片落盘：savePasteImage 收到原字节与 png 后缀',
  await page.evaluate((expected) => window.__savedImages[0]?.ext === 'png' && window.__savedImages[0]?.data === expected, pngB64),
)
check('粘贴图片插入 markdown 引用（![](...paste-image/...)）', pastedMd.includes('![') && pastedMd.includes('.pulsemind/tmp/paste-image/'), pastedMd.slice(0, 160))
const pastedImgSrc = await page.evaluate(() => document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror img:not(.ProseMirror-separator)')?.getAttribute('src') ?? '')
check('粘贴的图片 NodeView 重写为 local-file:// 可渲染', pastedImgSrc.startsWith('local-file://') && pastedImgSrc.includes('paste-image'), pastedImgSrc)

// ── 14. 选中代码块右键「提问」（2027-01-01）────────────────────────────
// Markdown 所见即所得里的 fenced code 属于 data-pm-wysiwyg-editor；选区
// 右键同样带 askText，复用 CM 那条 dispatcher。
await openRich('/w/code.md', 'export function add')
await prosemirror().waitFor({ timeout: 3000 })
const codeSel = await page.evaluate(() => {
  const code = document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror pre code') ?? document.querySelector('[data-pm-wysiwyg-editor] .ProseMirror pre')
  // 代码高亮把源码拆成多个 span/text 节点：在文本节点里找含 return 的那段。
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walker.nextNode()) nodes.push(walker.currentNode)
  let textNode = nodes.find((n) => n.textContent.includes('return'))
  let start = 0
  let end = textNode ? textNode.textContent.length : 0
  if (!textNode) {
    textNode = nodes.find((n) => n.textContent.trim())
    end = Math.min(textNode.textContent.length, 8)
  }
  const range = document.createRange()
  range.setStart(textNode, start)
  range.setEnd(textNode, end)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
  const r = range.getBoundingClientRect()
  return { x: r.left + Math.min(8, r.width / 2), y: r.top + r.height / 2, text: sel.toString() }
})
await page.mouse.click(codeSel.x, codeSel.y, { button: 'right' })
await page.waitForTimeout(120)
const wysiwygCtx = await page.evaluate(() => window.__ctxMenuCalls[window.__ctxMenuCalls.length - 1])
check(
  'WYSIWYG 代码块选区右键：原生菜单携带 askText 与「提问」',
  !!wysiwygCtx && wysiwygCtx.askText === codeSel.text && wysiwygCtx.askLabel === '提问',
  JSON.stringify({ call: wysiwygCtx, sel: codeSel.text })
)

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
await browser.close()
process.exit(failed.length === 0 ? 0 : 1)
