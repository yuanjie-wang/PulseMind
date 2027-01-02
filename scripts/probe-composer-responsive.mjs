/**
 * Composer footer responsiveness probe (real Chromium).
 *
 * The report: 消息输入框内部下方的那一排工具要做成响应式布局，当页面被宽度
 * 压缩后，能够把权限选择和模型选择简化为icon，避免超出屏幕。
 * 2026-11-01 user ruling: the old single 600px breakpoint was too conservative
 * — at widths with clearly visible slack the 授权/模型 labels already collapsed.
 * The footer now sheds in stages, least-essential first (all measured against
 * the container pm-composer, the column that hugs the Sender card):
 *
 *   ≤ 640  near-cap count hides (pm-composer-count) — transient feedback
 *   ≤ 580  授权/工作模式/模型 shed label + caret (pm-collapse-compact), the model
 *          picker swaps to a robot glyph (pm-collapse-only) — 28px icons
 *
 * (Former stage ≤ 700 hid the compaction chip; the chip retired 2026-11-21
 * — 压缩信息只在 ContextRing 浮窗里 — and the stage went with it.)
 *
 * Measured row pieces (real Chromium): attach 56, 授权 full 108 / icon 30,
 * count 59, ring 16, model 84 short / 194 capped-long / 30 icon, send 24,
 * gaps ~36 — absolute worst ≈ 551px without count / ≈ 611px with count
 * after the 2027-01-02 work-mode button (+109px; zh 均衡模式 +12px), so the stages guarantee:
 * above 640 everything fits, below each threshold the post-shed worst row fits
 * every width it applies to, and the model name span (minWidth 0 + ellipsis)
 * absorbs any residual estimate error.
 *
 * Cases mounted (production InputArea, no Electron/LLM — window.electronAPI
 * is stubbed, this cannot touch a real session):
 *   1. wide (952, conversation, typed past the cap): everything visible,
 *      zero overflow — the staged rules must not touch the healthy row
 *   2. mid (680, conversation, typed): labels and count both visible
 *   3. mid-narrow (600, conversation): labels visible, count hidden
 *   4. narrow (400, welcome shape): selectors are ~28px icons, the
 *      自主模式 amber still rides the approval icon, zero overflow
 *   5. wide-long (680 + 160px-capped model name): the ellipsis cap holds
 *   6. the collapsed buttons still WORK: real mouse opens both dropdowns
 *   7. the attach plus opens a two-item menu, and each arm asks its OWN dialog
 *      (file vs folder — Windows/Linux cannot combine them in one)
 *
 * Usage: node scripts/probe-composer-responsive.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-composer-resp-')), 'harness.js')
const SHOTS = join(tmpdir(), 'pm-composer-resp-shots')

const PROFILES = [
  { id: 'prof_glm', name: 'GLM-4.6', providerName: '智谱' },
  { id: 'prof_long', name: 'DeepSeek-R1-Distill-Qwen-32B-Chat-Reasoning-Preview', providerName: 'DeepSeek' },
]

const COMPACTION = {
  atMessageCount: 40,
  droppedMessages: 27,
  tokensBefore: 182000,
  tokensAfter: 61000,
  requestedAtMessageIndex: 39,
  effectiveRequest: { type: 'threshold' },
  strategies: ['nano', 'light'],
}

const HARNESS = `
import { createRoot } from 'react-dom/client'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { InputArea } from './src/renderer/src/components/chat/InputArea'

installThemeVars()
applyThemeAttr('light')

window.electronAPI = new Proxy({}, {
  get: (_t, prop) => prop === 'showOpenDialog'
    // Dialog calls are RECORDED, never shown: the attach menu's two arms must
    // ask for different property sets, and that is the only observable they
    // have in a headless probe.
    ? (opts) => {
        window.__openDialogCalls.push(opts)
        return Promise.resolve({ canceled: true, filePaths: [] })
      }
    : () => Promise.resolve([]),
})
window.__pickedModel = null
window.__pickedApproval = null
window.__openDialogCalls = []

function Case({ id, width, approvalMode, activeProfileId, conversation }) {
  return (
    <div data-case={id} style={{ width, position: 'relative', height: 260, background: '#fff', overflow: 'hidden', fontFamily: 'system-ui', marginBottom: 24 }}>
      <InputArea
        layout="inline"
        isRequesting={false} isStreaming={false} isAwaitingApproval={false} isAwaitingInput={false}
        hasMessages={conversation}
        contextUsed={conversation ? 96000 : undefined}
        contextLength={conversation ? 200000 : undefined}
        lastCompaction={conversation ? ${JSON.stringify(COMPACTION)} : null}
        onSendMessage={() => {}}
        onCancel={() => {}}
        profiles={${JSON.stringify(PROFILES)}}
        activeProfileId={activeProfileId}
        onSelectProfile={(id) => { window.__pickedModel = id }}
        approvalMode={approvalMode}
        onChangeApprovalMode={(mode) => { window.__pickedApproval = mode }}
        workMode="quality" onChangeWorkMode={() => {}}
      />
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <TranslationProvider>
    {/* The colour the 自主模式 tint must resolve to, read from the same sheet */}
    <span id="warn-ref" style={{ color: 'var(--pm-warn)' }} />
    <Case id="wide" width={952} activeProfileId="prof_glm" conversation />
    <Case id="mid" width={680} activeProfileId="prof_glm" conversation />
    <Case id="mid-narrow" width={600} activeProfileId="prof_glm" conversation />
    <Case id="narrow" width={400} activeProfileId="prof_glm" />
    <Case id="narrow-auto" width={400} approvalMode="auto" activeProfileId="prof_glm" />
    <Case id="wide-long" width={680} activeProfileId="prof_long" conversation={false} />
  </TranslationProvider>
)
window.__ready = true
`

await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'harness.tsx' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome114',
  outfile: OUT,
  tsconfig: 'tsconfig.web.json',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.css': 'text', '.ttf': 'text', '.woff': 'text', '.woff2': 'text' },
  logLevel: 'warning',
  treeShaking: false,
})

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
page.on('pageerror', (err) => console.log('  [page error]', err.message))
const PAGE = '<!doctype html><html><body style="margin:0;padding:20px"><div id="root"></div></body></html>'
await page.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
await page.goto('http://pm-probe.local/')
await page.addScriptTag({ path: OUT })
await page.waitForFunction('window.__ready === true')
await page.waitForSelector('.pm-chat-model')

// Materialize the near-cap count (shows at ≥80% of the 4000-char cap): the
// typed cases are the three conversation rows whose count stage is under
// test — mid-narrow must have the element PRESENT so the ≤500 stage can hide
// it (an absent span pins nothing; a present-but-display:none span does).
for (const id of ['wide', 'mid', 'mid-narrow']) {
  await page.fill(`[data-case=${id}] .ant-sender textarea`, 'x'.repeat(3400))
}
await page.waitForSelector('.pm-composer-count')

/** One read per case: every fact the checks below argue from. */
const read = (caseId) =>
  page.evaluate((cid) => {
    const root = document.querySelector(`[data-case=${cid}]`)
    const card = root.querySelector('.ant-sender')
    const footer = card.querySelector('.ant-sender-footer')
    const approval = root.querySelector('.pm-chat-approval')
    const model = root.querySelector('.pm-chat-model')
    const chip = root.querySelector('.pm-collapse-chip')
    const count = root.querySelector('.pm-composer-count')
    // chip 已退役（2026-11-21）：每个 case 都断言元素根本不存在，而不是
    // display:none —— 退休的东西留下的应该是「查无此人」，不是「躲起来了」。
    const disp = (el) => (el ? getComputedStyle(el).display : null)
    // antd icons render as <span class="anticon …"><svg/></span> — a className
    // passed to a *Outlined lands on the wrapper span, so the class selectors
    // below must not presume an svg.
    return {
      cardWidth: card.getBoundingClientRect().width,
      footerOverflow: footer.scrollWidth - footer.clientWidth,
      buttonsInsideCard: [approval, model].every((b) => b.getBoundingClientRect().right <= card.getBoundingClientRect().right + 0.5),
      approval: {
        width: approval.getBoundingClientRect().width,
        color: getComputedStyle(approval).color,
        labelDisplay: disp(approval.querySelector('span.pm-collapse-compact')),
        labelText: approval.querySelector('span.pm-collapse-compact')?.textContent,
        caretDisplay: disp(approval.querySelector('.anticon.pm-collapse-compact')),
        allCompactHidden: [...approval.querySelectorAll('.pm-collapse-compact')].every((el) => disp(el) === 'none'),
      },
      model: {
        width: model.getBoundingClientRect().width,
        labelDisplay: disp(model.querySelector('span.pm-collapse-compact')),
        labelText: model.querySelector('span.pm-collapse-compact')?.textContent,
        labelWidth: model.querySelector('span.pm-collapse-compact')?.getBoundingClientRect().width,
        caretDisplay: disp(model.querySelector('.anticon.pm-collapse-compact')),
        robotDisplay: disp(model.querySelector('.pm-collapse-only')),
        allCompactHidden: [...model.querySelectorAll('.pm-collapse-compact')].every((el) => disp(el) === 'none'),
      },
      chip: { gone: chip === null },
      count: { display: disp(count), text: count?.textContent },
    }
  }, caseId)

const warnColor = await page.evaluate(() => getComputedStyle(document.getElementById('warn-ref')).color)

console.log('── wide (952, 会话行已输入至接近上限)：满行零收缩零溢出 ──')
const wide = await read('wide')
check(
  'wide: 授权 label+caret visible',
  wide.approval.labelDisplay !== 'none' && wide.approval.caretDisplay !== 'none' && wide.approval.labelText === '全部确认',
  JSON.stringify(wide.approval),
)
check('wide: 授权 button wider than its icon (label present)', wide.approval.width > 60, `${wide.approval.width.toFixed(0)}px`)
check(
  'wide: 模型 label+caret visible, robot hidden',
  wide.model.labelDisplay !== 'none' && wide.model.caretDisplay !== 'none' && wide.model.robotDisplay === 'none' && wide.model.labelText === 'GLM-4.6',
  JSON.stringify(wide.model),
)
check('wide: retired chip element absent (2026-11-21)', wide.chip.gone, JSON.stringify(wide.chip))
check('wide: count visible above 500', wide.count.display !== 'none' && wide.count.text === '3400/4000', JSON.stringify(wide.count))
check('wide: footer does not overflow', wide.footerOverflow <= 0 && wide.buttonsInsideCard, `overflow ${wide.footerOverflow}px`)
// Screenshot clips: each case is height 260 + 24 margin, page padding 20 —
// case N starts at 20 + N*284; the footer sits at the case bottom.
await page.screenshot({ path: join(SHOTS, 'wide.png'), clip: { x: 0, y: 0, width: 1200, height: 290 } })

console.log('── mid (680)：标签与计数都在 ──')
const mid = await read('mid')
check(
  'mid: 授权 label+caret visible',
  mid.approval.labelDisplay !== 'none' && mid.approval.caretDisplay !== 'none',
  JSON.stringify(mid.approval),
)
check('mid: 模型 label+caret visible', mid.model.labelDisplay !== 'none' && mid.model.caretDisplay !== 'none', JSON.stringify(mid.model))
check('mid: retired chip element absent', mid.chip.gone, JSON.stringify(mid.chip))
check('mid: count still visible (hides at ≤640)', mid.count.display !== 'none' && mid.count.text === '3400/4000', JSON.stringify(mid.count))
check('mid: footer does not overflow', mid.footerOverflow <= 0 && mid.buttonsInsideCard, `overflow ${mid.footerOverflow}px`)
await page.screenshot({ path: join(SHOTS, 'mid.png'), clip: { x: 0, y: 292, width: 1200, height: 290 } })

console.log('── mid-narrow (600)：标签仍在、计数已退场 ──')
const midNarrow = await read('mid-narrow')
check(
  'mid-narrow: 授权 label+caret visible',
  midNarrow.approval.labelDisplay !== 'none' && midNarrow.approval.caretDisplay !== 'none',
  JSON.stringify(midNarrow.approval),
)
check(
  'mid-narrow: 模型 label+caret visible',
  midNarrow.model.labelDisplay !== 'none' && midNarrow.model.caretDisplay !== 'none',
  JSON.stringify(midNarrow.model),
)
check('mid-narrow: retired chip element absent', midNarrow.chip.gone, JSON.stringify(midNarrow.chip))
check('mid-narrow: count hidden (stage ≤640)', midNarrow.count.display === 'none', JSON.stringify(midNarrow.count))
check('mid-narrow: footer does not overflow', midNarrow.footerOverflow <= 0 && midNarrow.buttonsInsideCard, `overflow ${midNarrow.footerOverflow}px`)

console.log('── narrow (400)：两个选择器收成 icon，行不溢出 ──')
const narrow = await read('narrow')
check(
  'narrow: 授权 label+caret hidden',
  narrow.approval.labelDisplay === 'none' && narrow.approval.caretDisplay === 'none' && narrow.approval.allCompactHidden,
  JSON.stringify(narrow.approval),
)
check('narrow: 授权 button is a ~28px icon', narrow.approval.width >= 24 && narrow.approval.width <= 34, `${narrow.approval.width.toFixed(0)}px`)
check(
  'narrow: 模型 label+caret hidden, robot shown',
  narrow.model.labelDisplay === 'none' && narrow.model.caretDisplay === 'none' && narrow.model.allCompactHidden && narrow.model.robotDisplay !== 'none',
  JSON.stringify(narrow.model),
)
check('narrow: 模型 button is a ~28px icon', narrow.model.width >= 24 && narrow.model.width <= 34, `${narrow.model.width.toFixed(0)}px`)
check(
  'narrow: footer does not overflow, buttons inside the card',
  narrow.footerOverflow <= 0 && narrow.buttonsInsideCard,
  `overflow ${narrow.footerOverflow}px`,
)
await page.screenshot({ path: join(SHOTS, 'narrow.png'), clip: { x: 0, y: 860, width: 1200, height: 290 }, fullPage: true })

console.log('── narrow + 自主模式：色彩随 icon 存活 ──')
const auto = await read('narrow-auto')
check('narrow-auto: collapsed 授权 icon still wears the amber', auto.approval.color === warnColor, `${auto.approval.color} vs warn ${warnColor}`)

console.log('── wide-long (680 + 超长模型名)：省略号上限兜底 ──')
const long = await read('wide-long')
check('wide-long: label still visible above the icon breakpoint', long.model.labelDisplay !== 'none', long.model.labelDisplay)
check(
  'wide-long: label capped at ≤160px (ellipsis, tooltip carries the full name)',
  long.model.labelWidth <= 160.5,
  `${long.model.labelWidth?.toFixed(1)}px for "${long.model.labelText}"`,
)
check('wide-long: footer does not overflow', long.footerOverflow <= 0 && long.buttonsInsideCard, `overflow ${long.footerOverflow}px`)
await page.screenshot({ path: join(SHOTS, 'wide-long.png'), clip: { x: 0, y: 1428, width: 1200, height: 290 }, fullPage: true })

console.log('── 收起后仍可用：真实点击打开两个下拉 ──')
/** antd keeps a closed dropdown's portal in the DOM through its leave motion,
 *  so every menu read below counts only VISIBLE items — and each dropdown must
 *  be fully shut before the next one opens. */
const visibleItems = () => page.locator('.ant-dropdown-menu-item:visible')
const waitMenusShut = () =>
  page.waitForFunction(() =>
    [...document.querySelectorAll('.ant-dropdown-menu-item')].every((el) => el.offsetParent === null && el.getClientRects().length === 0),
  )

await page.locator('[data-case=narrow] .pm-chat-model').click()
// Playwright's own :visible is the read's definition of "open" — the wait and
// the read must use the SAME predicate, or the enter motion races the read.
await visibleItems().first().waitFor()
const modelItems = await visibleItems().allTextContents()
check(
  'narrow: model dropdown opens from the icon with the full list',
  modelItems.length === 2 && modelItems.some((l) => l.includes('GLM-4.6')),
  modelItems.join(' | '),
)
// selectable + selectedKeys：打开时当前位置（narrow 用例的 activeProfileId=prof_glm）
// 先于第一次点击可见 —— 恰一条 selected，且就是当前模型。（antd 6 的下拉菜单
// 只有 ant-dropdown-menu-* 类，没有 ant-menu-*，selected 类是后者带 dropdown 前缀的。）
const selected = await page.locator('.ant-dropdown-menu-item.ant-dropdown-menu-item-selected:visible').allTextContents()
check('narrow: open menu marks the active model (exactly one selected row)', selected.length === 1 && selected[0].includes('GLM-4.6'), JSON.stringify(selected))
await visibleItems().filter({ hasText: 'GLM-4.6' }).click()
await waitMenusShut()
check(
  'narrow: picking a model lands onSelectProfile',
  (await page.evaluate(() => window.__pickedModel)) === 'prof_glm',
  String(await page.evaluate(() => window.__pickedModel)),
)

await page.locator('[data-case=narrow] .pm-chat-approval').click()
// Wait for the LAST expected row, not merely "some row": during the opening
// motion a stale :visible match can satisfy `.first()`, and the read a tick
// later then sees the newly mounted menu still empty (observed as a flake).
await visibleItems().filter({ hasText: '全部确认' }).waitFor()
const approvalItems = await visibleItems().allTextContents()
check(
  'narrow: approval dropdown opens from the icon with the three levels',
  approvalItems.length === 3 && approvalItems.some((l) => l.includes('全部确认')),
  approvalItems.join(' | '),
)
await page.screenshot({ path: join(SHOTS, 'narrow-menus.png') })
await visibleItems().filter({ hasText: '全部确认' }).click()
await waitMenusShut()
check(
  'narrow: picking a level lands onChangeApprovalMode',
  (await page.evaluate(() => window.__pickedApproval)) === 'always-ask',
  String(await page.evaluate(() => window.__pickedApproval)),
)

// ── 加号 → 两臂菜单：文件 / 文件夹 各走各的对话框属性 ──
// Windows / Linux 的打开对话框不能同时是文件选择器和目录选择器（两样都设时
// 只剩目录选择器），「引用文件」因此必须在对话框打开之前就分叉出来——这是
// 2026-11-24 「Windows 上引用按钮只能引用文件夹」的根因与回归判据。
const attachBtn = page.locator('[data-case=narrow] [aria-label="引用文件或文件夹"]')
await attachBtn.click()
// Same rule as the approval case: the last expected row is the open signal.
await visibleItems().filter({ hasText: /^文件夹$/ }).waitFor()
const attachItems = (await visibleItems().allTextContents()).map((s) => s.trim())
check(
  'attach: plus opens a two-item menu (文件 / 文件夹)',
  attachItems.length === 2 && attachItems[0] === '文件' && attachItems[1] === '文件夹',
  attachItems.join(' | '),
)
await visibleItems().filter({ hasText: /^文件夹$/ }).click()
await waitMenusShut()
const folderProps = await page.evaluate(() => window.__openDialogCalls.at(-1)?.properties)
check(
  'attach: 文件夹 arm asks ONLY openDirectory (never combined)',
  JSON.stringify(folderProps) === JSON.stringify(['openDirectory', 'multiSelections']),
  JSON.stringify(folderProps),
)
await attachBtn.click()
await visibleItems().first().waitFor()
await visibleItems().filter({ hasText: /^文件$/ }).click()
await waitMenusShut()
const fileProps = await page.evaluate(() => window.__openDialogCalls.at(-1)?.properties)
check(
  'attach: 文件 arm asks ONLY openFile (never combined)',
  JSON.stringify(fileProps) === JSON.stringify(['openFile', 'multiSelections']),
  JSON.stringify(fileProps),
)

await browser.close()
const failed = results.filter((r) => !r.pass)
console.log(failed.length === 0 ? `\nPASS: ${results.length} checks` : `\nFAIL: ${failed.length}/${results.length} checks`)
process.exit(failed.length === 0 ? 0 : 1)
