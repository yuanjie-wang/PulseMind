// 扩展会话移交的 2026-12-15 双修复钉子：
// ① 串台（浏览器面板开对页面、转录区挂着上一条会话）：adoptHandoffTask 的
//    收养顺序 + activateEngine 无镜像分支的切片重置。
// ② cookie 采集的注册域扩采推导（姊妹子域/SSO 登录态随移交走）。
// 两处都是跨层 wiring——按本仓惯例用源码扫描钉形态，行为面由
// handoff-cookies.test.ts（纯函数）与 extension-panel-bridge.test.ts 覆盖。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { registrableDomainOf, domainSlotOf } from '../src/extension/background/panel-bridge'

const read = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf8')

describe('adoptHandoffTask 收养顺序（串台修复）', () => {
  const src = read('src/renderer/src/hooks/useChatController.ts')
  const start = src.indexOf('const adoptHandoffTask = useCallback(')
  const body = src.slice(start, src.indexOf('}, [engine.activateEngine', start))

  it('镜像播种（adoptConversation）先于 activateEngine——seedSessionSnapshot 契约「the caller orders this before activateEngine」', () => {
    const adopt = body.indexOf('persistence.adoptConversation(convId)')
    const activate = body.indexOf('engine.activateEngine(convId)')
    expect(adopt).toBeGreaterThan(-1)
    expect(activate).toBeGreaterThan(adopt)
  })

  it('两半激活保持先 engine 后 persistence（与物化/容器分支同一顺序）', () => {
    const engineActivate = body.indexOf('engine.activateEngine(convId)')
    const persistenceActivate = body.indexOf('persistence.activateConversation(convId)')
    expect(engineActivate).toBeGreaterThan(-1)
    expect(persistenceActivate).toBeGreaterThan(engineActivate)
  })

  it('收养失败不阻塞切换（catch 兜底后仍激活），markExtensionHandoff 走激活后的同一拍', () => {
    expect(body).toContain('.catch(() => {})')
    const activate = body.indexOf('persistence.activateConversation(convId)')
    const mark = body.indexOf('markExtensionHandoff')
    expect(mark).toBeGreaterThan(activate)
  })

  it('旧形态负扫：activateEngine 不得再出现在 adoptConversation 之前（收养前推 React 是空推）', () => {
    const adopt = body.indexOf('persistence.adoptConversation(convId)')
    const activate = body.indexOf('engine.activateEngine(convId)')
    expect(activate).toBeGreaterThan(adopt)
  })
})

describe('activateEngine 无镜像分支的全切片重置（串台修复）', () => {
  const src = read('src/renderer/src/hooks/useConversationEngine.ts')
  const fnStart = src.indexOf('const activateEngine = useCallback(')
  const elseStart = src.indexOf("} else {\n      // A conversation this app-run never touched has no mirror", fnStart)
  const fnEnd = src.indexOf('}, [markConversationRead, pullBackgroundAgents])', fnStart)

  it('else 分支存在且在 activateEngine 内', () => {
    expect(fnStart).toBeGreaterThan(-1)
    expect(elseStart).toBeGreaterThan(fnStart)
    expect(fnEnd).toBeGreaterThan(elseStart)
  })

  it('messages/agentStatus/streamingBlocks/plan 四切片必须随镜像缺席重置——漏任何一个，上一条会话的转录都会在无镜像激活后残留', () => {
    const elseBody = src.slice(elseStart, fnEnd)
    expect(elseBody).toContain('setMessages([])')
    expect(elseBody).toContain('setAgentStatus({ status: \'idle\' })')
    expect(elseBody).toContain('setStreamingBlocks([])')
    expect(elseBody).toContain('setPlan(null)')
  })

  it('chip 维度三件套仍在（原有裁定保留）', () => {
    const elseBody = src.slice(elseStart, fnEnd)
    expect(elseBody).toContain('setLastCompaction(null)')
    expect(elseBody).toContain('setEpochTarget(undefined)')
    expect(elseBody).toContain('setTurnMs(undefined)')
  })
})

describe('handoff cookie 注册域扩采（姊妹子域登录态）', () => {

  it('常规站点外扩到注册域', () => {
    expect(registrableDomainOf('https://www.figma.com/files/recent')).toBe('figma.com')
    expect(registrableDomainOf('https://app.example.com/a/b?c=1')).toBe('example.com')
    expect(registrableDomainOf('https://example.com/')).toBe('example.com')
  })

  it('多段公共后缀外扩三段', () => {
    expect(registrableDomainOf('https://www.example.co.uk/x')).toBe('example.co.uk')
    expect(registrableDomainOf('https://shop.site.com.cn/')).toBe('site.com.cn')
  })

  it('平台托管域不外扩（host 本身即注册域，跨租户拾取是泄漏）', () => {
    expect(registrableDomainOf('https://foo.github.io/repo/')).toBe('foo.github.io')
    expect(registrableDomainOf('https://my-app.vercel.app/')).toBe('my-app.vercel.app')
  })

  it('拿不准的形态退回 null（调用方只做 URL 精确匹配，绝不乱扩）', () => {
    expect(registrableDomainOf('http://localhost:3000/app')).toBeNull()
    expect(registrableDomainOf('https://127.0.0.1:8080/')).toBeNull()
    expect(registrableDomainOf('https://192.168.1.10/admin')).toBeNull()
    expect(registrableDomainOf('not a url')).toBeNull()
  })

  it('domainSlotOf：页面 host 的 host-only 走旧空串语义（兼容旧桌面构建），姊妹子域报裸 host，域 cookie 原样', () => {
    const cookie = (over: Partial<chrome.cookies.Cookie>): chrome.cookies.Cookie =>
      ({ name: 'sid', domain: 'www.example.com', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, storeId: '0', ...over })
    // 页面 host 上的 host-only：空串（旧桌面构建把裸 host 当域 cookie，会改写边界）
    expect(domainSlotOf(cookie({}), 'www.example.com')).toBe('')
    // 姊妹子域的 host-only：裸 host（新服务端钉到该 host 落位）
    expect(domainSlotOf(cookie({ domain: 'auth.example.com' }), 'www.example.com')).toBe('auth.example.com')
    // 域 cookie：带前导点原样
    expect(domainSlotOf(cookie({ domain: '.example.com', hostOnly: false }), 'www.example.com')).toBe('.example.com')
    // 畸形页面 URL：host-only 一律报裸 host（新服务端仍能正确落位）
    expect(domainSlotOf(cookie({}), undefined)).toBe('www.example.com')
  })
})

describe('移交回桌面时浏览器缩放落到 100% 档（2026-12-24 用户裁定）', () => {
  const app = read('src/renderer/src/App.tsx')

  it('移交监听给 pending 带上 zoom: 1（welcome 浏览器任务仍不带 zoom，保持自适应）', () => {
    expect(app).toContain('const pendingBrowserUrl = useRef<{ convId: string; url: string; zoom?: number | null } | null>(null)')
    expect(app).toContain('pendingBrowserUrl.current = { convId: sessionId, url: target, zoom: 1 }')
    expect(app).toContain('pendingBrowserUrl.current = { convId, url }')
  })

  it('zoom 带的 pending 在 navigate 之前先调 browserPaneSetDisplay（失败也继续导航）', () => {
    const effectStart = app.indexOf('const pending = pendingBrowserUrl.current')
    expect(effectStart).toBeGreaterThan(-1)
    const effectEnd = app.indexOf('}, [browserPaneConversationId])', effectStart)
    const body = app.slice(effectStart, effectEnd)
    const setDisplay = body.indexOf('browserPaneSetDisplay({ zoom: pending.zoom })')
    const navigate = body.indexOf("browserPaneAction({ op: 'navigate', url: pending.url })")
    expect(setDisplay).toBeGreaterThan(-1)
    expect(navigate).toBeGreaterThan(-1)
    expect(body.indexOf('pending.zoom !== undefined')).toBeGreaterThan(-1)
    // 先落缩放档再开页签：否则新 guest 首帧按旧档盖章。
    expect(setDisplay).toBeLessThan(navigate)
    expect(body).toContain('.catch(() => {})')
    expect(body).toContain('void displayReady.then(() =>')
  })

  it('preload/bridge 已有 browserPaneSetDisplay 通道（既有接线，无新 IPC）', () => {
    expect(read('src/preload/index.ts')).toContain('browserPaneSetDisplay: (display: PaneDisplayInput) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_DISPLAY, display)')
    expect(read('src/shared/types/electron-bridge.ts')).toContain('browserPaneSetDisplay: (display: PaneDisplayInput) => Promise<void>')
  })
})
