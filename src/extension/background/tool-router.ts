/**
 * `tool.call` → the tab's content script (PLAN-browser-extension M2.3).
 *
 * The service worker never touches the page itself: it resolves which tab owns
 * the session, forwards the call with `chrome.tabs.sendMessage`, and turns the
 * answer into a `tool.result`. Three failure modes are settled here rather than
 * left to the service's timeout:
 *   - no tab bound to the session (closed / never bound) → immediate refusal
 *   - the tab is navigated or discarded so no content script answers
 *   - `page_execute_js` refused by the page's CSP → retried over CDP
 *
 * Cross-tab (2026-12-18): `page_list_tabs` is answered here from `chrome.tabs`
 * (no content script). Every other tool accepts an optional `tabId` argument
 * naming a target tab; omitted, routing stays bound-tab-only as before.
 */
import { PAGE_TOOL_NAMES, type ToolCallParams, type ToolCallResultParams } from '../../shared/agent-protocol'
import { PAGE_TOOL_MESSAGE_TYPE, type PageToolOutcome } from '../bridge'
import { getTabForSession } from './state'
import { isCspStrict, runViaDebugger, shouldUseDebugger } from './cdp'

export interface ToolRouterDeps {
  /** Send the result back to the service. */
  sendResult: (params: ToolCallResultParams) => void
  /** Chrome tabs API, injectable for tests. */
  tabs?: Pick<typeof chrome.tabs, 'sendMessage' | 'get' | 'query'>
}

const WEB_URL_RE = /^https?:\/\//i

/** Normalize `params.args` to a plain object (it is untrusted JSON). */
function argsObject(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {}
}

const PAGE_TOOL_SET: ReadonlySet<string> = new Set(PAGE_TOOL_NAMES)

/** Resolve one `tool.call` from the desktop service. Never throws. */
export async function routeToolCall(params: ToolCallParams, deps: ToolRouterDeps): Promise<void> {
  const reply = (result: Omit<ToolCallResultParams, 'callId'>): void =>
    deps.sendResult({ callId: params.callId, ...result })

  if (!PAGE_TOOL_SET.has(params.tool)) {
    reply({ ok: false, error: `未知页面工具: ${params.tool}` })
    return
  }

  if (params.tool === 'page_list_tabs') {
    const listed = await listTabs(params.sessionId, deps)
    reply(listed.ok ? { ok: true, result: listed.result } : { ok: false, error: listed.error })
    return
  }

  const args = argsObject(params.args)
  const target = await resolveTargetTab(params.sessionId, args.tabId, deps)
  if (!target.ok) {
    reply({ ok: false, error: target.error })
    return
  }
  const tabId = target.tabId
  // `tabId` is routing metadata, not content-script payload.
  delete args.tabId
  const forwardParams: ToolCallParams = { ...params, args }

  // A tab that already refused eval goes straight to CDP (the content script
  // cannot run the script at all), so the second call is not slower than the
  // first. The verdict is dropped on navigation — the new document may differ.
  const evalTool = params.tool === 'page_execute_js'
  const outcome =
    evalTool && shouldUseDebugger() && isCspStrict(tabId)
      ? { ok: false as const, error: 'csp', cspEvalBlocked: true }
      : await sendToTab(tabId, forwardParams, deps)

  if (outcome.ok) {
    reply({ ok: true, result: outcome.result })
    return
  }

  // A CSP that forbids eval blocks the content-script path only; CDP evaluates
  // in the page's main world and is not subject to it (Playwright's mechanism).
  if (evalTool && outcome.cspEvalBlocked && shouldUseDebugger()) {
    const fallback = await runViaDebugger(tabId, forwardParams)
    reply(fallback.ok ? { ok: true, result: fallback.result } : { ok: false, error: fallback.error })
    return
  }

  reply({ ok: false, error: outcome.error ?? '页面工具执行失败' })
}

type TargetResult = { ok: true; tabId: number } | { ok: false; error: string }

/** Explicit `tabId` (validated against chrome.tabs) or the session's bound tab. */
async function resolveTargetTab(
  sessionId: string,
  explicit: unknown,
  deps: ToolRouterDeps,
): Promise<TargetResult> {
  if (explicit === undefined || explicit === null) {
    const bound = await getTabForSession(sessionId).catch(() => null)
    if (bound === null) {
      return { ok: false, error: '标签页已关闭或未绑定——该会话没有可操作的页面，请重新打开面板' }
    }
    return { ok: true, tabId: bound }
  }
  if (typeof explicit !== 'number' || !Number.isInteger(explicit) || explicit <= 0) {
    return { ok: false, error: 'tabId 必须是来自 page_list_tabs 的正整数' }
  }
  const tabs = deps.tabs ?? chrome.tabs
  let tab: chrome.tabs.Tab | undefined
  try {
    tab = await tabs.get(explicit)
  } catch {
    tab = undefined
  }
  if (!tab) {
    return { ok: false, error: `目标标签页 ${explicit} 不存在或已关闭（可用 page_list_tabs 重新查看）` }
  }
  if (!WEB_URL_RE.test(tab.url ?? '')) {
    return { ok: false, error: `目标标签页 ${explicit} 不是普通网页，无法操作` }
  }
  return { ok: true, tabId: explicit }
}

/** `page_list_tabs`: enumerate http/https tabs, marking active and bound ones. */
async function listTabs(
  sessionId: string,
  deps: ToolRouterDeps,
): Promise<{ ok: true; result: string } | { ok: false; error: string }> {
  const tabs = deps.tabs ?? chrome.tabs
  const boundTabId = await getTabForSession(sessionId).catch(() => null)
  try {
    const all = await tabs.query({})
    const web = all
      .filter((t): t is chrome.tabs.Tab & { id: number } =>
        typeof t.id === 'number' && WEB_URL_RE.test(t.url ?? ''),
      )
      .sort((a, b) => a.id - b.id)
    if (web.length === 0) return { ok: true, result: '当前没有可操作的普通网页标签页' }
    const lines = web.map((t) => {
      const flags = [
        t.active ? '活动' : '',
        t.id === boundTabId ? '当前面板绑定' : '',
      ].filter(Boolean)
      const flagText = flags.length > 0 ? ` [${flags.join(' / ')}]` : ''
      return `tabId=${t.id}${flagText} | ${t.title || '(无标题)'} | ${t.url ?? ''}`
    })
    return { ok: true, result: `普通网页标签页（共 ${web.length} 个）：\n${lines.join('\n')}` }
  } catch (err) {
    return { ok: false, error: `无法读取标签页列表：${err instanceof Error ? err.message : String(err)}` }
  }
}

async function sendToTab(
  tabId: number,
  params: ToolCallParams,
  deps: ToolRouterDeps,
): Promise<PageToolOutcome> {
  const tabs = deps.tabs ?? chrome.tabs
  try {
    const res = (await tabs.sendMessage(tabId, {
      type: PAGE_TOOL_MESSAGE_TYPE,
      tool: params.tool,
      args: argsObject(params.args),
    })) as PageToolOutcome | undefined
    if (!res) return { ok: false, error: '页面无响应（内容脚本未注入或页面正在导航）' }
    return res
  } catch (err) {
    return {
      ok: false,
      error: `无法连接页面内容脚本：${err instanceof Error ? err.message : String(err)}（刷新页面后重试）`,
    }
  }
}
