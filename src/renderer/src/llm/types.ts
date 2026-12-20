import type { LLMProvider } from '../../../shared/types/settings'
import type { AgentMessage } from '../types/agent'
import type { ToolDefinition } from '../tools/types'

export type { LLMProvider }

export interface LlmRequestParams {
  model: string
  maxTokens: number
  messages: AgentMessage[]
  tools: ToolDefinition[]
  systemPrompt: string
  stream: boolean
  /** Anthropic path only: emit explicit `cache_control` breakpoints (default
   *  true). An Anthropic-compatible gateway that rejects unknown fields can
   *  turn caching off without losing the rest of the adapter. Providers whose
   *  caching is automatic (OpenAI/DeepSeek prefix cache) ignore it. */
  promptCache?: boolean
  /** Anthropic path only: the LAST message is request-scoped — the session-
   *  state tail, never persisted, never repeated at that position. The sliding
   *  tail breakpoint then sits on the last PERSISTED message instead (a marker
   *  on the transient block writes a cache entry no follow-up request can hit,
   *  and the conversation chain dies at the system/tools level every turn).
   *  Set by the engine when it appends the state block; ignored by OpenAI
   *  adapters. */
  transientTailMessage?: boolean
  /** PLAN-lazy-tool-call (C6): the session's lazy tool names. A tool_use
   *  block for one of them travels the wire as the `call` wrapper the model
   *  emitted — see agent/engine/lazy-call.ts `projectToolUseForWire`.
   *  Undefined = no projection (one-shot callers, sessions without lazy tools). */
  lazyToolNames?: ReadonlySet<string>
}

export interface LlmRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}
