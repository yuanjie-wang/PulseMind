/** Handle to a window opened via `ctx.browser.open` (login flows). */
export interface HookWindowHandle {
  /** Close the window and resolve once it is actually gone. Idempotent —
   *  resolving immediately when already destroyed (including a manual close
   *  by the user). Destroy, not close: a page's beforeunload dialog must not
   *  be able to block the hook. */
  close(): Promise<void>
}

export interface HookWindowOptions {
  title?: string
  width?: number
  height?: number
}

/**
 * Built-in browser windows available to the app-start hook: the app's own
 * Chromium in a standalone window on the default (persistent) session — the
 * login page a flow opens before the main window exists.
 */
export interface HookBrowserApi {
  open(url: string, options?: HookWindowOptions): Promise<HookWindowHandle>
}

export interface HookContext {
  event: string
  dataDir: string
  workspaceDir: string
  skillsDir: string
  knowledgeDir: string
  platform: {
    name: string
    release: string
    arch: string
  }
  env: Record<string, string>
  browser: HookBrowserApi
}

export interface HookResult {
  env?: Record<string, string>
}

/**
 * Context passed to the llm-request hook (~/.pulsemind/hooks/llm-request.js)
 * for every LLM API request right before it is sent. `body` is JSON-parsed
 * when the request body was JSON.
 *
 * Session identity (2026-11-20): `requestId` marks ONE wire request (fresh per
 * request, stable across the proxy's HTTP-level retries); `sessionId` the
 * conversation; `taskId`/`turnIndex` the Q&A turn (taskId minted at turn
 * start, stable across every re-issue within the turn; turnIndex the 0-based
 * position in the conversation). The triple is ABSENT (not undefined) on
 * context-less calls — probes, title/memory sidecars — which have no turn.
 * Identity rides the hook context ONLY: never headers/body (prefix-cache
 * bytes are sensitive).
 *
 * Retry visibility (2026-12-01): the hook re-runs on EVERY HTTP-layer retry
 * attempt, keeping the same `requestId` so the whole retry family is one
 * logical request. `attempt` is the 0-based attempt index (0 = first try) and
 * is PRESENT on every request that goes through the retry loop;
 * `retryReason`/`lastStatus` describe the previous attempt's failure and are
 * ABSENT on attempt 0. Each attempt starts from the same un-hooked base
 * (profile headers + original body), never from the previous attempt's hook
 * output — a hook that appends to the body sees a fresh base every time.
 */
export interface LlmRequestHookContext {
  event: 'llm-request'
  requestId: string
  url: string
  headers: Record<string, string>
  body: unknown
  profileId?: string
  /** The conversation this request belongs to (the engine's conversationId:
   *  desktop chat, hosted session, sub-agent, pipeline/routine run). */
  sessionId?: string
  /** Identity of one Q&A turn — minted at turn start, unchanged across every
   *  re-issue inside the turn (HTTP retries AND engine continuations). */
  taskId?: string
  /** 0-based turn position in the conversation, derived from the transcript
   *  at turn start (restart-stable; a mid-turn steer text counts as its own
   *  input in the NEXT turn's index). */
  turnIndex?: number
  /** 0-based HTTP attempt index (0 = first try), stable `requestId` across the
   *  family. Present on every request that rides the retry loop; absent on
   *  callers that invoke the hook exactly once. */
  attempt?: number
  /** Why the previous attempt failed — `HTTP 429` or the network error text.
   *  Absent on the first attempt. */
  retryReason?: string
  /** The previous attempt's HTTP status, when it produced a response. Absent
   *  on the first attempt and when the failure was a network error. */
  lastStatus?: number
}

/** Result of the llm-request hook. Omitted fields keep their original values. */
export interface LlmRequestHookResult {
  /** Replace the request URL entirely. */
  url?: string
  /** Merge over the existing headers (hook wins, case-insensitive). */
  headers?: Record<string, string>
  /** Replace the request body (object or raw string). */
  body?: unknown
}
