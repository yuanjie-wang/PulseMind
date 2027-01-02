/**
 * 计划模式 UI 探针（real Chromium，2026-12-31）
 *
 * 只看真实浏览器里用户能看到/点到的东西（源码接线已由
 * tests/plan-mode-wiring.test.ts 钉住）：
 *   1. InputArea 的「计划/执行」两档开关：当前档文案与着色（计划 = --pm-link，
 *      执行 = --pm-text-secondary）、图标（ReadOutlined / EditOutlined）、
 *      下拉两档及第二行说明、点击真回调且父状态翻面后按钮跟着变；
 *   2. 窄宽（400px）走 pm-collapse-compact 折叠成图标，aria-label/tooltip 仍
 *      点名当前档；features.planMode=false 或没给 onChangePlanMode 时开关不渲染；
 *   3. ChatView 计划条（data-plan-approval）：只读徽标常显、仅当回合落定
 *      （idle/completed）且最后一条是 assistant 时出「按此计划执行」、点击
 *      期间 disabled 防重入、完成后恢复可点；请求中/最后一条是 user/计划模式
 *      关闭/欢迎页都按规则出现或隐藏。
 *
 * 不启动 Electron、不发 LLM：window.electronAPI 全部桩掉。
 *
 * Usage: node scripts/probe-plan-mode.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-plan-mode-')), 'harness.js')

const HARNESS = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider, App as AntdApp } from 'antd'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { SettingsProvider } from './src/renderer/src/hooks/SettingsContext'
import { InputArea } from './src/renderer/src/components/chat/InputArea'
import ChatView from './src/renderer/src/components/layout/ChatView'

const TABLE = {
  expertList: [],
  projectList: [],
  listConversations: [],
  routineList: [],
  routineRuns: [],
  knowledgeListFiles: [],
  browserHistoryQuery: [],
  getConversationLastUserMessage: '',
  getSettings: { activeProfileId: '', profiles: [], theme: 'light', myName: '', soul: '', yourName: '', workspaceDir: '', maxConversations: 500, locale: 'zh' },
}
installThemeVars()
applyThemeAttr('light')

window.electronAPI = new Proxy({}, {
  get: (_t, key) => (...args) => {
    if (typeof key === 'string' && /^on[A-Z]/.test(key)) return () => {}
    return Promise.resolve(TABLE[key])
  },
})

window.__planModeCalls = []
window.__approveCalls = 0
window.__approveResolve = null
window.__resolveApprove = () => { if (window.__approveResolve) { window.__approveResolve(); window.__approveResolve = null } }

function PlanToggleCase({ id, width, initial, features, giveCallback = true }) {
  const [mode, setMode] = useState(initial)
  return (
    <div data-case={id} style={{ width, position: 'relative', height: 230, background: '#fff', overflow: 'hidden', fontFamily: 'system-ui', marginBottom: 16 }}>
      <InputArea
        layout="inline"
        isRequesting={false} isStreaming={false} isAwaitingApproval={false} isAwaitingInput={false}
        hasMessages={true}
        onSendMessage={() => {}} onCancel={() => {}}
        onChangeApprovalMode={() => {}}
        planMode={mode}
        onChangePlanMode={giveCallback ? (next) => { window.__planModeCalls.push(next); setMode(next) } : undefined}
        features={features}
      />
    </div>
  )
}

function ComposerCases() {
  return (
    <TranslationProvider>
      <div style={{ background: '#f0f2f4', padding: 12, fontFamily: 'system-ui' }}>
        <span id="link-ref" style={{ color: 'var(--pm-link)' }} />
        <span id="secondary-ref" style={{ color: 'var(--pm-text-secondary)' }} />
        <PlanToggleCase id="plan-on" width={952} initial={true} />
        <PlanToggleCase id="plan-off" width={952} initial={false} />
        <PlanToggleCase id="narrow" width={400} initial={true} />
        <PlanToggleCase id="no-feature" width={952} initial={true} features={{ authorization: true, planMode: false }} />
        <PlanToggleCase id="no-callback" width={952} initial={true} giveCallback={false} />
      </div>
    </TranslationProvider>
  )
}

const NOW = '2026-12-31T10:00:00.000Z'
const USER = (text) => ({ id: 'u1', role: 'user', contentBlocks: [{ type: 'text', text }], createdAt: NOW })
const ASSISTANT = (text) => ({ id: 'a1', role: 'assistant', contentBlocks: [{ type: 'text', text }], createdAt: NOW })
const READY_MESSAGES = [USER('先调研一下'), ASSISTANT('这是计划：1. 读配置 2. 改入口')]

const CHAT_CASES = {
  ready: { planMode: true, isRequesting: false, status: { status: 'idle' }, messages: READY_MESSAGES, approve: true },
  completed: { planMode: true, isRequesting: false, status: { status: 'completed' }, messages: READY_MESSAGES, approve: true },
  requesting: { planMode: true, isRequesting: true, status: { status: 'streaming' }, messages: READY_MESSAGES, approve: true },
  lastUser: { planMode: true, isRequesting: false, status: { status: 'idle' }, messages: [USER('先调研一下'), ASSISTANT('计划'), USER('再补充一句')], approve: true },
  off: { planMode: false, isRequesting: false, status: { status: 'idle' }, messages: READY_MESSAGES, approve: true },
  welcome: { planMode: true, isRequesting: false, status: { status: 'idle' }, messages: [], approve: true },
  noApprover: { planMode: true, isRequesting: false, status: { status: 'idle' }, messages: READY_MESSAGES, approve: false },
}

function ChatShell() {
  const [name, setName] = useState('ready')
  window.__setChatCase = setName
  const cfg = CHAT_CASES[name]
  return (
    <div id="chat-case-root" style={{ width: 1100, height: 760, position: 'relative', background: '#fff' }}>
      <ChatView
        conversationId="conv_plan_probe"
        messages={cfg.messages}
        isRequesting={cfg.isRequesting}
        agentStatus={cfg.status}
        streamingBlocks={[]}
        hasApiKey={true}
        onSendMessage={() => {}}
        onSendStaged={async () => true}
        onCancel={() => {}}
        onApproveTool={() => {}}
        onRejectTool={() => {}}
        onClearError={() => {}}
        conversations={[]}
        onOpenConversation={() => {}}
        hideWorkbench={true}
        planMode={cfg.planMode}
        onChangePlanMode={() => {}}
        onApprovePlan={cfg.approve ? () => {
          window.__approveCalls++
          return new Promise((resolve) => { window.__approveResolve = resolve })
        } : undefined}
      />
    </div>
  )
}

window.__mountComposer = () => {
  const host = document.createElement('div')
  host.id = 'composer-cases'
  document.body.appendChild(host)
  createRoot(host).render(<ComposerCases />)
}

window.__mountChat = () => {
  const host = document.createElement('div')
  host.id = 'chat-cases'
  document.body.appendChild(host)
  createRoot(host).render(
    <ConfigProvider>
      <AntdApp>
        <SettingsProvider>
          <TranslationProvider><ChatShell /></TranslationProvider>
        </SettingsProvider>
      </AntdApp>
    </ConfigProvider>,
  )
}

window.__ready = true
`

await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'harness.tsx' },
  bundle: true, format: 'iife', platform: 'browser', target: 'chrome114',
  outfile: OUT, tsconfig: 'tsconfig.web.json', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.css': 'text', '.ttf': 'text', '.woff': 'text', '.woff2': 'text', '.png': 'dataurl' },
  logLevel: 'warning', treeShaking: false,
})

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 1150, height: 950 } })
page.on('pageerror', (err) => console.log('  [page error]', err.message))
const PAGE = '<!doctype html><html><head><style>#root *,#root *::before,#root *::after{animation:none!important;transition:none!important}</style></head><body style="margin:0"><div id="root"></div></body></html>'
await page.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
await page.goto('http://pm-probe.local/')
await page.addScriptTag({ path: OUT })
await page.waitForFunction(() => window.__ready)
await page.waitForTimeout(250)

const refs = await page.evaluate(() => ({
  link: getComputedStyle(document.body).getPropertyValue('--pm-link').trim(),
  secondary: getComputedStyle(document.body).getPropertyValue('--pm-text-secondary').trim(),
}))
// Resolve through the page's own computed RGB (variables can be rgb(...) or hex)
await page.evaluate(() => {})
const refColors = await page.evaluate(() => {
  const mk = (css) => { const el = document.createElement('span'); el.style.color = css; document.body.appendChild(el); const c = getComputedStyle(el).color; el.remove(); return c }
  return { link: mk('var(--pm-link)'), secondary: mk('var(--pm-text-secondary)') }
})

// ── 1. approval menu capsule switch ───────────────────────────────────────
console.log('\n§1 InputArea 计划模式胶囊开关（藏进权限菜单）')
await page.evaluate(() => window.__mountComposer())
await page.waitForTimeout(350)
const refFill = await page.evaluate(() => {
  const el = document.createElement('span'); el.style.color = 'var(--pm-fill)'; document.body.appendChild(el)
  const c = getComputedStyle(el).color; el.remove(); return c
})

const openApprovalMenu = async (caseId) => {
  await page.locator(`#composer-cases [data-case="${caseId}"] .pm-chat-approval`).click()
  await page.waitForSelector('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu', { state: 'visible', timeout: 3000 })
  await page.waitForTimeout(300)
}
const closeAnn = async () => { await page.keyboard.press('Escape'); await page.mouse.move(0, 0); await page.waitForTimeout(300) }
const menuState = () => page.evaluate(() => {
  const menu = document.querySelector('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu')
  const sw = menu?.querySelector('[data-plan-mode-switch]')
  const item = sw?.closest('.ant-dropdown-menu-item')
  return {
    hasMenu: !!menu,
    text: menu?.innerText ?? '',
    hasSwitch: !!sw,
    checked: sw?.getAttribute('aria-checked') === 'true',
    ariaLabel: sw?.getAttribute('aria-label') ?? null,
    trackColor: sw ? getComputedStyle(sw).backgroundColor : null,
    rowText: item?.innerText ?? '',
    iconClasses: [...(item?.querySelectorAll('.anticon') ?? [])].map((i) => i.getAttribute('class')),
    swWidth: sw ? sw.getBoundingClientRect().width : 0,
  }
})

check('页脚不再有独立的计划模式按钮', (await page.locator('#composer-cases [data-plan-mode-toggle], #composer-cases .pm-chat-plan-mode').count()) === 0)

// plan-on：权限菜单里胶囊为开
await openApprovalMenu('plan-on')
let ms = await menuState()
check('权限菜单在场且仍列三档授权', ms.hasMenu && ms.text.includes('全部确认') && ms.text.includes('自主模式') && ms.text.includes('完全访问'), ms.text.replace(/\n/g, ' | '))
check('权限菜单里有「计划模式」胶囊开关行', ms.hasSwitch && ms.rowText.includes('计划模式') && ms.rowText.includes('已开启：只读调研并给出计划，不会修改文件'), ms.rowText.replace(/\n/g, ' | '))
check('计划开启：胶囊 aria-checked=true、aria-label 点名计划', ms.checked && (ms.ariaLabel ?? '').includes('计划'), JSON.stringify({ checked: ms.checked, aria: ms.ariaLabel }))
check('计划开启：胶囊轨道用 --pm-link 着色', ms.trackColor === refColors.link, `${ms.trackColor} vs ${refColors.link}`)
check('计划开启：图标是 ReadOutlined', ms.iconClasses.some((c) => c.includes('anticon-read')), ms.iconClasses.join('|'))
await closeAnn()

// plan-off：胶囊为关
await openApprovalMenu('plan-off')
ms = await menuState()
check('执行模式：胶囊 aria-checked=false、说明为执行档', ms.hasSwitch && !ms.checked && ms.rowText.includes('未开启：正常执行；改动仍遵守上方权限设置'), JSON.stringify({ checked: ms.checked, row: ms.rowText }))
check('执行模式：胶囊轨道用 --pm-fill 着色、图标 EditOutlined', ms.trackColor === refFill && ms.iconClasses.some((c) => c.includes('anticon-edit')), `${ms.trackColor} vs ${refFill} / ${ms.iconClasses.join('|')}`)
await closeAnn()

// feature gate / missing callback
await openApprovalMenu('no-feature')
ms = await menuState()
check('features.planMode=false：菜单里不出现计划模式开关', ms.hasMenu && !ms.hasSwitch && !ms.text.includes('计划模式'), ms.text.replace(/\n/g, ' | '))
await closeAnn()
await openApprovalMenu('no-callback')
ms = await menuState()
check('没给 onChangePlanMode：菜单里不出现计划模式开关', ms.hasMenu && !ms.hasSwitch, JSON.stringify(ms.rowText))
await closeAnn()

// real mouse: toggle on->off->on through the menu row — the popup must stay open
await openApprovalMenu('plan-on')
await page.locator('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item', { hasText: '计划模式' }).click()
await page.mouse.move(0, 0)
await page.waitForTimeout(450)
check('点击计划模式行 → 回调收到 false', (await page.evaluate(() => window.__planModeCalls.slice(-1)[0])) === false)
ms = await menuState()
check('点击胶囊后浮窗不消失，胶囊就地变关且说明切到执行档', ms.hasMenu && ms.hasSwitch && !ms.checked && ms.rowText.includes('未开启：正常执行；改动仍遵守上方权限设置'), JSON.stringify({ hasMenu: ms.hasMenu, checked: ms.checked, row: ms.rowText }))
await page.locator('.ant-dropdown:not(.ant-dropdown-hidden) .ant-dropdown-menu-item', { hasText: '计划模式' }).click()
await page.mouse.move(0, 0)
await page.waitForTimeout(450)
check('再次点击 → 回调收到 true', (await page.evaluate(() => window.__planModeCalls.slice(-1)[0])) === true)
ms = await menuState()
check('再次点击后浮窗仍在，胶囊就地恢复为开', ms.hasMenu && ms.hasSwitch && ms.checked, JSON.stringify({ hasMenu: ms.hasMenu, checked: ms.checked }))
await closeAnn()
ms = await menuState()
check('Esc 仍能关闭权限浮窗（保持打开不等于锁死）', ms.hasMenu === false)

// narrow width: menu still renders the capsule row in full
await openApprovalMenu('narrow')
ms = await menuState()
check('窄宽（400px）：权限菜单里的计划模式胶囊仍完整可见', ms.hasSwitch && ms.swWidth > 0 && ms.rowText.includes('计划模式') && ms.rowText.includes('已开启：只读调研并给出计划，不会修改文件'), JSON.stringify({ swWidth: ms.swWidth, row: ms.rowText }))
await closeAnn()

// ── 2. ChatView plan bar ───────────────────────────────────────────────────
console.log('\n§2 ChatView 计划条与「按此计划执行」')
await page.evaluate(() => window.__mountChat())
await page.waitForTimeout(500)

const barState = () =>
  page.evaluate(() => {
    const bar = document.querySelector('#chat-cases [data-plan-approval]')
    const badge = bar?.querySelector('[data-plan-mode-badge]')
    const approve = bar?.querySelector('[data-plan-approve]')
    return {
      bar: !!bar,
      badgeText: badge?.textContent ?? null,
      approve: !!approve,
      approveText: approve?.textContent ?? null,
      approveDisabled: approve ? approve.disabled === true : null,
    }
  })

let s = await barState()
check('idle + 最后一条 assistant：计划条在场并带只读徽标', s.bar && (s.badgeText ?? '').includes('计划模式 · 只读'), JSON.stringify(s))
check('idle + 最后一条 assistant：出「按此计划执行」', s.approve && s.approveText === '按此计划执行', JSON.stringify(s))

// click while promise is in flight: disabled + reentry ignored, then resolve
await page.locator('#chat-cases [data-plan-approve]').click()
await page.waitForTimeout(150)
const during = await barState()
check('点击后进入处理中：按钮 disabled', during.approveDisabled === true, JSON.stringify(during))
await page.locator('#chat-cases [data-plan-approve]').click({ force: true })
await page.waitForTimeout(150)
check('处理中重复点击不重入（回调仍只 1 次）', (await page.evaluate(() => window.__approveCalls)) === 1, String(await page.evaluate(() => window.__approveCalls)))
await page.evaluate(() => window.__resolveApprove())
await page.waitForTimeout(150)
const afterResolve = await barState()
check('回调完成后按钮恢复可点', afterResolve.approveDisabled === false, JSON.stringify(afterResolve))
await page.locator('#chat-cases [data-plan-approve]').click()
await page.waitForTimeout(150)
check('恢复后再次点击 → 回调第二次', (await page.evaluate(() => window.__approveCalls)) === 2, String(await page.evaluate(() => window.__approveCalls)))
await page.evaluate(() => window.__resolveApprove())

const setCase = (name) => page.evaluate((n) => window.__setChatCase(n), name)
const waitCase = async (name) => { await setCase(name); await page.waitForTimeout(300) }

await waitCase('completed')
s = await barState()
check('completed + 最后一条 assistant：同样可批准', s.bar && s.approve && s.approveText === '按此计划执行', JSON.stringify(s))

await waitCase('requesting')
s = await barState()
check('请求中：只读徽标仍在，但不出「按此计划执行」', s.bar && (s.badgeText ?? '').includes('计划模式 · 只读') && s.approve === false, JSON.stringify(s))

await waitCase('lastUser')
s = await barState()
check('最后一条是 user：徽标仍在，不出批准按钮', s.bar && s.approve === false, JSON.stringify(s))

await waitCase('off')
s = await barState()
check('计划模式关闭：整条计划条退场', s.bar === false, JSON.stringify(s))

await waitCase('welcome')
s = await barState()
check('欢迎页（无消息）：计划条不渲染', s.bar === false, JSON.stringify(s))

await waitCase('noApprover')
s = await barState()
check('宿主未提供 onApprovePlan：徽标仍在，不出批准按钮', s.bar && s.approve === false, JSON.stringify(s))

await browser.close()
const failed = results.filter((r) => !r.pass).length
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed === 0 ? 0 : 1)
