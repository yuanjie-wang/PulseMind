import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { HOOKS_DIR } from './storage/index'
import { settingsStore } from './storage/settings-store'
import { logMain, describeError } from './main-log'
import { resolveRequestProfile } from './llm/request-profile'
import type { LlmRequestHookContext, LlmRequestHookResult } from '../shared/types/hooks'

const HOOK_FILE = join(HOOKS_DIR, 'llm-request.js')

interface CachedHook {
  fn: (ctx: LlmRequestHookContext) => LlmRequestHookResult | Promise<LlmRequestHookResult>
  mtimeMs: number
}

let cached: CachedHook | null = null

/**
 * Load ~/.pulsemind/hooks/llm-request.js, re-reading it whenever the file
 * changes on disk so edits apply without restarting the app. Mirrors the
 * launch-hook contract: the file must export a single async function.
 */
function loadHook(): CachedHook | null {
  if (!existsSync(HOOK_FILE)) {
    cached = null
    return null
  }
  try {
    const mtimeMs = statSync(HOOK_FILE).mtimeMs
    if (cached && cached.mtimeMs === mtimeMs) return cached

    const resolved = require.resolve(HOOK_FILE)
    delete require.cache[resolved]
    const mod = require(resolved) as unknown
    const fn = (typeof mod === 'function' ? mod : (mod as { default?: unknown } | null)?.default)
    if (typeof fn !== 'function') {
      console.warn('[Hooks] llm-request.js does not export a function, skipping')
      logMain('WARN', 'hooks', 'llm-request.js does not export a function, skipping')
      cached = null
      return null
    }
    cached = { fn: fn as CachedHook['fn'], mtimeMs }
    return cached
  } catch (err) {
    console.error('[Hooks] Failed to load llm-request.js:', err)
    logMain('ERROR', 'hooks', `failed to load llm-request.js: ${describeError(err)}`)
    cached = null
    return null
  }
}

export interface ApplyLlmHookOptions {
  requestId: string
  profileId?: string
  /** Session identity (2026-11-20) — see LlmRequestHookContext. Present only
   *  on agent-loop requests; one-shots (ns_/simple-) omit the triple
   *  and the context keys stay absent, not undefined. */
  sessionId?: string
  taskId?: string
  turnIndex?: number
  /** Retry visibility (2026-12-01): the transport re-runs the hook on every
   *  HTTP-layer attempt, keeping `requestId`. `attempt` is 0-based; the other
   *  two describe the previous attempt's failure and are absent on attempt 0.
   *  Callers with no retry loop omit all three and the context keys stay
   *  absent, not undefined. */
  attempt?: number
  retryReason?: string
  lastStatus?: number
}

/**
 * Run the llm-request hook over a request right before it is sent. The hook
 * receives { url, headers, body, profileId, requestId } plus the optional
 * session triple { sessionId, taskId, turnIndex } (body JSON-parsed when
 * possible) and may return { url?, headers?, body? } to override them.
 * Failures never block the request — the original values are used.
 *
 * Per-model switch (2026-11-10): a model entry with `llmHookEnabled: false`
 * skips the script entirely. Absent field = enabled, so upgraded installs
 * with a deployed script keep their behavior. Profile resolution (2026-12-16,
 * user 实报 non-streaming 调用不看开关) follows applyProfileHeaders' order —
 * explicit profileId → URL ownership (body.model disambiguates same-provider
 * model entries) → the active model — because the non-streaming one-shot
 * paths (both adapters' callNonStreaming) never carry a profileId and used to
 * run the hook even with the switch explicitly off. Only a request that
 * resolves to NO profile at all still runs the hook (fail-open, as before).
 */

/** The parsed request body's `model` field, when it carries one as a string —
 *  the gate's disambiguator when several model entries share one provider
 *  host (`llmHookEnabled` is a model-entry field; the URL alone pins only the
 *  provider). */
function bodyModelOf(parsedBody: unknown): string | undefined {
  if (!parsedBody || typeof parsedBody !== 'object') return undefined
  const model = (parsedBody as Record<string, unknown>).model
  return typeof model === 'string' && model ? model : undefined
}
export async function applyLlmRequestHook(
  url: string,
  headers: Record<string, string> | undefined,
  body: unknown,
  opts: ApplyLlmHookOptions,
): Promise<{ url: string; headers: Record<string, string> | undefined; body: unknown }> {
  // Fast path (2026-12-21): no deployed llm-request.js ⇒ the hook can never
  // change anything, so return BEFORE JSON.parse. The old order parsed the
  // entire multi-MB request body (and read settings) on every loop iteration
  // and every retry attempt just to discover there was no hook to run.
  const hook = loadHook()
  if (!hook) return { url, headers, body }

  // Body JSON-parsed once for the hook path: the gate reads `model` to
  // disambiguate same-provider entries and the hook context reuses the parse.
  let parsedBody: unknown = body
  if (typeof body === 'string') {
    try { parsedBody = JSON.parse(body) } catch { /* non-JSON body — pass through raw */ }
  }

  // mtime 缓存的 store：命中时这是一次纯内存读，与 api-proxy 的重试码表同款。
  const settings = await settingsStore.get()
  // 开关门禁与 header 合并同调唯一解析序（llm/request-profile.ts，
  // 2026-12-16）：显式 profileId → URL 归属（body.model 消歧同供应商多模型
  // 条目）→ 活动模型。此前只认显式 profileId，而两条 non-streaming 通路
  // （OpenAIAdapter / AnthropicAdapter 的 callNonStreaming）从不携带
  // profileId——模型上显式关掉的「Hooks 脚本」照跑不误（user 实报）。
  // 全然解析不出 profile 才按缺省开照跑。
  const profile = resolveRequestProfile(settings, {
    profileId: opts.profileId,
    url,
    bodyModel: bodyModelOf(parsedBody),
  })
  if (profile?.llmHookEnabled === false) return { url, headers, body }

  const context: LlmRequestHookContext = {
    event: 'llm-request',
    requestId: opts.requestId,
    url,
    headers: { ...headers },
    body: parsedBody,
    // 解析出的模型 id 也进 context（one-shot 此前恒缺席）——脚本因此能
    // 看出请求属于哪个模型，与门禁的判定同源。
    profileId: opts.profileId ?? profile?.id,
  }
  // Session identity: keys stay ABSENT (not undefined) when the caller has no
  // session/turn, so `'taskId' in ctx` is honest in hook scripts.
  if (opts.sessionId !== undefined) context.sessionId = opts.sessionId
  if (opts.taskId !== undefined) context.taskId = opts.taskId
  if (opts.turnIndex !== undefined) context.turnIndex = opts.turnIndex
  // Retry visibility (2026-12-01): same conditional discipline — the first
  // attempt carries only `attempt: 0`, never a fabricated failure reason.
  if (opts.attempt !== undefined) context.attempt = opts.attempt
  if (opts.retryReason !== undefined) context.retryReason = opts.retryReason
  if (opts.lastStatus !== undefined) context.lastStatus = opts.lastStatus

  try {
    const result = await hook.fn(context)
    if (!result) return { url, headers, body }

    const mergedHeaders = { ...headers }
    if (result.headers) {
      const seen = new Map<string, string>()
      for (const k of Object.keys(mergedHeaders)) seen.set(k.toLowerCase(), k)
      for (const [k, v] of Object.entries(result.headers)) {
        const existingKey = seen.get(k.toLowerCase())
        if (existingKey && existingKey !== k) {
          delete mergedHeaders[existingKey]
          seen.delete(k.toLowerCase())
        }
        mergedHeaders[k] = v
        seen.set(k.toLowerCase(), k)
      }
    }

    return {
      url: result.url ?? url,
      headers: mergedHeaders,
      body: result.body ?? parsedBody,
    }
  } catch (err) {
    console.error('[Hooks] llm-request.js failed:', err)
    logMain('ERROR', 'hooks', `llm-request.js failed: ${describeError(err)}`)
    return { url, headers, body }
  }
}
