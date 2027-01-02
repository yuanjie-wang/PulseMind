import { getHost } from '../agent/host'
import type { AgentMessage, ToolUseBlock, ContentBlock, ToolResultBlock } from '../types/agent'
import type { ToolDefinition } from '../tools/types'
import type { LlmAdapter } from './adapter'
import type { LlmRequestParams } from './types'
import { projectToolUseForWire } from '../agent/engine/lazy-call'
import type { StreamEventHandlers, StreamParser, LlmUsage } from './stream-types'
import { createStreamParser } from './stream-utils'
import { reconcilePlaceholderFor } from './tool-reconcile'

/** Same DEV gate as AgentEngine's DEBUG_REQUEST_LOGS: the post-reconcile
 *  orphan audit is diagnostics only — it must not tax every request build in
 *  a packaged renderer (Vite folds `import.meta.env.DEV` to false there). */
const DEBUG_RECONCILE_VERIFY = (() => {
  try {
    return Boolean(import.meta.env?.DEV)
  } catch {
    return false
  }
})()

// ── Helpers ────────────────────────────────────────────────────────────

function contentBlocksToApi(blocks: ContentBlock[], lazyToolNames?: ReadonlySet<string>): string | Array<Record<string, unknown>> {
  if (blocks.length === 1 && blocks[0].type === 'text') {
    return blocks[0].text
  }
  return blocks
    .map((block) => {
      switch (block.type) {
        case 'text':
          return { type: 'text', text: block.text }
        case 'image':
          // PLAN-0.5.3 二：user-supplied image as a native content block.
          // `data` is filled by the engine's ensureImageData just before the
          // request ships; a block that arrives here still empty means the
          // read failed upstream and should have been replaced with a text
          // placeholder — degrade to text rather than 400 on data:undefined.
          if (!block.data) return { type: 'text', text: `[image unavailable: ${block.path}]` }
          return {
            type: 'image',
            source: { type: 'base64', media_type: block.mediaType, data: block.data }
          }
        case 'thinking':
          return { type: 'thinking', thinking: (block as any).thinking }
        case 'redacted_thinking':
          return { type: 'redacted_thinking', data: (block as any).data }
        case 'tool_use': {
          // Lazy tools travel as the `call` wrapper the model wrote
          // (PLAN-lazy-tool-call C6) — the engine unwrapped them at ingest.
          const fn = projectToolUseForWire(block as ToolUseBlock, lazyToolNames)
          return { type: 'tool_use', id: block.id, name: fn.name, input: fn.input }
        }
        case 'tool_result': {
          // PLAN-0.5.3 二：the browser-screenshot side channel (imageData,
          // raw base64 PNG) rides the tool_result as a native image block —
          // a vision model sees what the agent captured instead of reading
          // about it. OpenAI-format tool messages take string content only,
          // so that adapter keeps the field dropped (status quo there).
          if (block.imageData) {
            return {
              type: 'tool_result',
              tool_use_id: block.tool_use_id,
              content: [
                { type: 'text', text: block.content || '' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: block.imageData } }
              ],
              ...(block.is_error ? { is_error: true } : {})
            }
          }
          return {
            type: 'tool_result',
            tool_use_id: block.tool_use_id,
            content: block.content,
            ...(block.is_error ? { is_error: true } : {})
          }
        }
        default:
          return { type: 'text', text: '' }
      }
    })
}

// ── SSE Dispatcher ────────────────────────────────────────────────────

function createSseDispatcher(handlers: StreamEventHandlers): StreamParser {
  let currentEvent = ''
  let currentData = ''
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens: number | undefined
  // 完成闸（2026-12-31）：一条流只准完成一次。此前每个 message_delta 都直接
  // onStreamComplete——部分网关会先发一条 usage-only 的 message_delta
  // （delta.stop_reason 缺席/为 null），那会按 null 提前收口回合（引擎侧随后
  // 再收到真正带 stop_reason 的 message_delta → 二次完成、双回合）。现在只有
  // 带 stop_reason 的 message_delta 才算确认完成；message_stop 作最后兜底
  // （从未见 stop_reason 的非常规网关 → 按 null 收口，让引擎诚实结束而不是挂死）。
  let completed = false

  const processLine = (line: string) => {
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      currentData = line.slice(5).trim()
    } else if (line.trim() === '') {
      if (currentEvent && currentData) {
        try {
          const parsed = JSON.parse(currentData)
          const type = parsed.type || currentEvent
          switch (type) {
            case 'message_start':
              {
                const usage = parsed.message?.usage || {}
                inputTokens = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0)
                cacheReadTokens = usage.cache_read_input_tokens ?? undefined
              }
              console.log('[SSE] message_start usage:', JSON.stringify(parsed.message?.usage))
              break
            case 'content_block_start':
              handlers.onContentBlockStart(parsed.index, parsed.content_block)
              break
            case 'content_block_delta':
              handlers.onContentBlockDelta(parsed.index, parsed.delta)
              break
            case 'content_block_stop':
              handlers.onContentBlockStop(parsed.index)
              break
            case 'message_delta': {
              outputTokens = parsed.usage?.output_tokens || 0
              console.log('[SSE] message_delta usage:', JSON.stringify(parsed.usage))
              const stopReason = parsed.delta?.stop_reason
              if (stopReason && !completed) {
                completed = true
                handlers.onStreamComplete(stopReason, {
                  inputTokens,
                  outputTokens,
                  promptCacheHitTokens: cacheReadTokens
                })
              }
              break
            }
            case 'message_stop':
              // 兜底：从未收到带 stop_reason 的 message_delta 的非常规网关——
              // 以 null 收口（非合法完成原因 → 引擎丢弃未确认的工具调用）。
              if (!completed) {
                completed = true
                handlers.onStreamComplete(null, {
                  inputTokens,
                  outputTokens,
                  promptCacheHitTokens: cacheReadTokens
                })
              }
              break
            case 'ping':
              break
            case 'error':
              // Report any accumulated token usage before erroring (existing
              // contract, pinned in llm-adapters.test) — but never a second
              // completion after the stream already closed.
              if (!completed) {
                completed = true
                handlers.onStreamComplete(null, { inputTokens, outputTokens })
              }
              handlers.onError(parsed.error?.message || 'API error')
              break
          }
        } catch {
          // skip malformed JSON
        }
      }
      currentEvent = ''
      currentData = ''
    }
  }

  return createStreamParser(processLine)
}

// ── Tool Result Reconciliation ────────────────────────────────────────

/** The fabricated tool_result for one unanswered tool_use — status-aware
 *  (llm/tool-reconcile.ts) and marked `_synthetic` so addToolResult replaces
 *  it with the real result instead of swallowing it as a duplicate. */
function fabricatedResultBlock(tu: ToolUseBlock): ToolResultBlock {
  const placeholder = reconcilePlaceholderFor(tu)
  return {
    type: 'tool_result',
    tool_use_id: tu.id,
    content: placeholder.content,
    is_error: placeholder.isError,
    tool_result_id: crypto.randomUUID(),
    _synthetic: true
  }
}

function reconcileToolResults(messages: AgentMessage[]): void {
  // Wide scan semantics (chained plan dispatch, 2026-09-30): a result in ANY
  // later message resolves its call — even one sitting after an interleaved
  // assistant message. That used to be a per-assistant scan over every later
  // message (O(N²); measured 15ms@800 / 72ms@1600-message histories). Index
  // the LAST occurrence of each result id once instead: a call at original
  // position i resolves iff that index is > i. Synthetic insertions from
  // earlier iterations land at or before the current index and are never
  // "later" for a subsequent assistant (the loop only moves forward), so
  // original positions carry the same verdict as the live-array scan.
  const originalIndex = new Map<AgentMessage, number>()
  const lastResultIndex = new Map<string, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    originalIndex.set(msg, i)
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') lastResultIndex.set(block.tool_use_id, i)
    }
  }

  for (let i = 0; i < messages.length - 1; i++) {
    const cur = messages[i]
    if (cur.role !== 'assistant') continue
    const toolUses = cur.contentBlocks.filter(
      (b): b is ToolUseBlock => b.type === 'tool_use'
    )
    if (toolUses.length === 0) continue

    const curIndex = originalIndex.get(cur) ?? i
    const unresolvedToolUses = toolUses.filter((tu) => {
      const last = lastResultIndex.get(tu.id)
      return last === undefined || last <= curIndex
    })
    if (unresolvedToolUses.length === 0) continue

    const next = messages[i + 1]
    const hasExistingContent = next?.role === 'user' && next.contentBlocks.some(b => b.type !== 'tool_result')
    const targetIndex = i + 1

    if (hasExistingContent) {
      messages.splice(targetIndex, 0, {
        id: `msg_reconcile_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
        role: 'user',
        contentBlocks: unresolvedToolUses.map(fabricatedResultBlock),
        createdAt: new Date().toISOString()
      })
    } else {
      if (!next || next.role !== 'user') {
        messages.splice(targetIndex, 0, {
          id: `msg_reconcile_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
          role: 'user',
          contentBlocks: [],
          createdAt: new Date().toISOString()
        })
      }
      for (const tu of unresolvedToolUses) {
        messages[targetIndex].contentBlocks.push(fabricatedResultBlock(tu))
      }
    }
  }

  const last = messages[messages.length - 1]
  if (last?.role === 'assistant') {
    last.contentBlocks = last.contentBlocks.filter(
      (b) => b.type !== 'tool_use'
    )
  }
}

// ── Prompt-caching breakpoints ─────────────────────────────────────────
/**
 * Anthropic's Messages API does no implicit prompt caching: a request carrying
 * no `cache_control` marker re-bills its ENTIRE prefix at the full input rate.
 * We already read `cache_read_input_tokens` back into usage
 * (promptCacheHitTokens), but never SET a marker — so the hit rate we recorded
 * was whatever an upstream gateway happened to arrange for us.
 *
 * Three of the four breakpoints the API allows, each covering a region that is
 * genuinely stable across a tool loop:
 *   1. the last tool definition — the schema list is fixed for the session;
 *   2. the last system block — system prompt + appendices, stable per turn;
 *   3. the last markable content block of the final PERSISTED message — the
 *      SLIDING tail. Prefix caching is cumulative, so marker 3 alone lets the
 *      next request read back everything above it, including tool traffic that
 *      just landed. "Markable": the API rejects cache_control on thinking
 *      blocks, so the marker lands on the newest text/tool_use/tool_result
 *      block instead. When the request ends on a transient message (the
 *      session-state tail, `transientTailMessage`) the marker sits one message
 *      EARLIER: a cache entry written after a block that never repeats at that
 *      position is dead on arrival, and next request's byte there (a real
 *      message) differs — the whole conversation chain would break at the
 *      system/tools level on EVERY turn. The transient block rides unmarked
 *      and is billed fresh; it is small.
 *
 * Only the current turn's own tail below marker 3 is re-billed — the protocol's
 * minimum. The other half of the bargain is the compactor's: history bytes must
 * not churn between requests (one trigger T, one landing floor, and a frozen
 * epoch base in between — each cut breaks the chain at the frontier and re-bills
 * everything behind it, on the wire-measured providers).
 */
const CACHE_CONTROL = { type: 'ephemeral' } as const

/** The API rejects a `cache_control` marker on a thinking block ("Thinking
 *  blocks cannot be cached directly with cache_control"), so the tail marker
 *  walks back to the newest MARKABLE block instead of blindly marking the
 *  last one — requests that end on an assistant thinking block (max_tokens
 *  continuations) would otherwise hard-400 on the real endpoint. */
const UNMARKABLE_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking'])

/** Attach the marker to a message's last markable block. Bare-string content
 *  has no block to mark, so it is promoted to the single-text-block form the
 *  API also accepts; an empty array is left alone (marking it would be
 *  meaningless, and the API rejects an empty content array anyway). */
function markLastContentBlock(content: unknown): unknown {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content, cache_control: CACHE_CONTROL }]
  }
  if (!Array.isArray(content) || content.length === 0) return content
  const out = content.slice()
  let i = out.length - 1
  while (i >= 0 && UNMARKABLE_BLOCK_TYPES.has((out[i] as { type?: string })?.type ?? '')) i--
  if (i < 0) return content // every block is thinking — nothing markable
  out[i] = { ...(out[i] as Record<string, unknown>), cache_control: CACHE_CONTROL }
  return out
}

/** Add the three breakpoints to an already-built request body, in place. Every
 *  touched container is shallow-copied FIRST: `apiMessages` shares its block
 *  objects with the copy the compactor handed us, and a marker must never leak
 *  back into engine state (it would then ride the persisted history).
 *  `transientTail` = the wire ends on a request-scoped message (the session-
 *  state block) that will not exist at that position in any follow-up: the
 *  sliding tail marker moves back to the last persisted message. */
function applyCacheBreakpoints(body: Record<string, unknown>, transientTail = false): void {
  // 1. system — the API accepts either a string or a block array, but only the
  // array form can carry a marker.
  if (typeof body.system === 'string' && body.system.length > 0) {
    body.system = [{ type: 'text', text: body.system, cache_control: CACHE_CONTROL }]
  }

  // 2. tools — one marker on the last definition caches the whole prefix ending
  // there, i.e. every schema.
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools = body.tools.slice()
    tools[tools.length - 1] = { ...(tools[tools.length - 1] as Record<string, unknown>), cache_control: CACHE_CONTROL }
    body.tools = tools
  }

  // 3. messages — the sliding tail marker, kept on the last PERSISTED message
  // (see the transientTail note above). A transient-only payload (no persisted
  // message at all) gets NO message marker: there is nothing chainable to
  // write, and system/tools carry the prefix.
  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const messages = body.messages.slice()
    const idx = transientTail ? messages.length - 2 : messages.length - 1
    if (idx >= 0) {
      const target = messages[idx] as Record<string, unknown>
      const marked = markLastContentBlock(target.content)
      if (marked !== target.content) {
        messages[idx] = { ...target, content: marked }
        body.messages = messages
      }
    }
  }
}

// ── Adapter ────────────────────────────────────────────────────────────

export const anthropicAdapter: LlmAdapter = {
  provider: 'anthropic',

  buildRequest(baseURL: string, apiKey: string, params: LlmRequestParams) {
    // Defensive reconciliation lives in buildMessages (its first step —
    // calling it again here just doubled the full-history scan per request).
    const { model, maxTokens, messages, tools, systemPrompt, stream } = params

    const apiUrl = `${baseURL.replace(/\/+$/, '')}/v1/messages`

    const { apiMessages, systemField } = this.buildMessages(messages, systemPrompt, params.lazyToolNames)

    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      stream,
      system: systemField,
      tools: this.buildTools(tools),
      messages: apiMessages
    }
    // Explicit cache breakpoints — see applyCacheBreakpoints. An
    // Anthropic-compatible gateway that rejects unknown fields can opt out
    // through `promptCache: false`; nothing else changes.
    if (params.promptCache !== false) applyCacheBreakpoints(body, params.transientTailMessage === true)

    return {
      url: apiUrl,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'tools-2024-04-04'
      },
      body
    }
  },

  createStreamParser(handlers: StreamEventHandlers): StreamParser {
    return createSseDispatcher(handlers)
  },

  buildMessages(messages: AgentMessage[], systemPrompt: string, lazyToolNames?: ReadonlySet<string>) {
    // Last-line defense: reconcile any orphaned tool_use blocks that weren't
    // caught by earlier reconciliation passes. Mutates messages in place.
    reconcileToolResults(messages)

    // Debug: verify no orphaned tool_use blocks remain after reconciliation.
    // DEV-only and single-pass (2026-12-21): this verification used to run on
    // every request with a per-assistant wide scan — O(N²) on top of the
    // reconcile scan (the pair dominated the 15ms@800 / 72ms@1600
    // buildMessages cost). Production builds lose nothing observable; the
    // real contract is pinned by the adapter tests.
    if (DEBUG_RECONCILE_VERIFY) {
      const lastUserResultIndex = new Map<string, number>()
      for (let j = 0; j < messages.length; j++) {
        if (messages[j].role !== 'user') continue
        for (const b of messages[j].contentBlocks) {
          if (b.type === 'tool_result') lastUserResultIndex.set(b.tool_use_id, j)
        }
      }
      for (let i = 0; i < messages.length; i++) {
        if (messages[i].role !== 'assistant') continue
        const unresolved = messages[i].contentBlocks.filter((b) => {
          if (b.type !== 'tool_use') return false
          const last = lastUserResultIndex.get(b.id)
          return last === undefined || last <= i
        })
        if (unresolved.length > 0) {
          console.error(`[AnthropicAdapter] ORPHANED tool_use blocks AFTER reconciliation:`, unresolved.map(tu => (tu as ToolUseBlock).id))
        }
      }
    }

    const result: Array<Record<string, unknown>> = []
    // Runtime status per tool_use id — the mapped wire shape drops it, and the
    // safety net below needs it to tell a live call from a dead one (name rides
    // along for the ask_user placeholder branch, 提问不停车 2027-01-01).
    const statusById = new Map<string, { status: ToolUseBlock['status']; name: string }>()
    for (const msg of messages) {
      const blocks = msg.contentBlocks
      if (!blocks || blocks.length === 0) continue
      for (const b of blocks) {
        if (b.type === 'tool_use') statusById.set(b.id, { status: (b as ToolUseBlock).status, name: (b as ToolUseBlock).name })
      }
      if (blocks.length === 1 && blocks[0].type === 'tool_result' && !blocks[0].content) continue
      const content = contentBlocksToApi(blocks, lazyToolNames)
      // Skip messages where all blocks were filtered out (e.g. only thinking blocks)
      if (Array.isArray(content) && content.length === 0) continue
      result.push({ role: msg.role, content })
    }

    // Safety net: scan the final API-format result and inject synthetic
    // tool_result for any assistant tool_use that lacks a corresponding
    // tool_result in a subsequent user message.
    //
    // WIDE scan — the safety net must agree with reconcileToolResults about
    // what "unresolved" means (full_20261011 M7-P1-1): a result sitting after
    // an interleaved assistant message (chained spawns) counts as resolved.
    // Under the old per-assistant wide scan this was O(N²) like reconcile; it
    // now shares the last-occurrence index shape (original positions, since
    // synthetic messages are only spliced in at or before later assistants).
    const resultOriginalIndex = new Map<Record<string, unknown>, number>()
    const lastUserResultIndex = new Map<string, number>()
    for (let k = 0; k < result.length; k++) {
      const msg = result[k]
      resultOriginalIndex.set(msg, k)
      if (msg.role !== 'user') continue
      const c = msg.content
      if (!Array.isArray(c)) continue
      for (const b of c) {
        if ((b as Record<string, unknown>).type === 'tool_result') {
          lastUserResultIndex.set((b as Record<string, unknown>).tool_use_id as string, k)
        }
      }
    }
    for (let i = 0; i < result.length; i++) {
      const msg = result[i]
      if (msg.role !== 'assistant') continue
      const content = msg.content
      if (!Array.isArray(content)) continue
      const toolUses = content.filter((b: Record<string, unknown>) => b.type === 'tool_use') as Array<{ id: string }>
      if (toolUses.length === 0) continue

      const msgIndex = resultOriginalIndex.get(msg) ?? i
      const unresolved = toolUses.filter((tu) => {
        const last = lastUserResultIndex.get(tu.id)
        return last === undefined || last <= msgIndex
      })
      if (unresolved.length > 0) {
      console.warn(`[AnthropicAdapter] Injecting synthetic tool_result for ${unresolved.length} orphaned tool_use(s):`, unresolved.map(tu => tu.id))
      result.splice(i + 1, 0, {
        role: 'user',
        content: unresolved.map(tu => {
          const placeholder = reconcilePlaceholderFor({ status: statusById.get(tu.id)?.status, name: statusById.get(tu.id)?.name ?? '' })
          return {
            type: 'tool_result',
            tool_use_id: tu.id,
            content: placeholder.content,
            ...(placeholder.isError ? { is_error: true } : {})
          }
        })
      })
      }
    }

    return {
      apiMessages: result,
      systemField: systemPrompt || undefined
    }
  },

  buildTools(toolDefinitions: ToolDefinition[]) {
    return toolDefinitions.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema
    }))
  },

  reconcileMessages(messages: AgentMessage[]) {
    reconcileToolResults(messages)
  },

  async callNonStreaming(
    apiKey: string,
    baseURL: string,
    model: string,
    systemPrompt: string,
    userMessages: { role: string; content: string }[],
    maxTokens: number = 1000,
    onUsage?: (usage: LlmUsage) => void,
    onFinishReason?: (reason: string | null) => void
  ): Promise<string | null> {
    const url = `${baseURL.replace(/\/+$/, '')}/v1/messages`
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'tools-2024-04-04'
    }
    const body: Record<string, unknown> = {
      model,
      // maxTokens IS the wire budget — callers pass the model's configured
      // output limit because thinking gateways settle reasoning_tokens
      // INSIDE it and one-shot calls do not suppress thinking (see
      // LlmConfig.modelMaxTokens).
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: userMessages
    }

    try {
      const responseText = await getHost().apiFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        withProfileHeaders: true
      })
      if (!responseText) return null

      const parsed = JSON.parse(responseText)
      if (onUsage) {
        // Same normalization as the SSE dispatcher (message_start): inputTokens
        // is the FULL billed prompt — raw input_tokens excludes cache
        // creation/read, and cache-hit-rate.ts's denominator premise relies on
        // every adapter reporting the sum.
        const u = parsed?.usage ?? {}
        onUsage({
          inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) || undefined,
          outputTokens: u.output_tokens,
          promptCacheHitTokens: u.cache_read_input_tokens ?? undefined
        })
      }
      if (onFinishReason) onFinishReason(parsed?.stop_reason ?? null)
      const textBlock = parsed?.content?.find((b: { type: string }) => b.type === 'text')
      return textBlock?.text || null
    } catch (err) {
      console.log(`[AnthropicAdapter] callNonStreaming failed:`, err)
      return null
    }
  },

  extractTextContent(response: string | null): string | null {
    if (!response) return null
    try {
      const data = JSON.parse(response)
      // Use the first text block (skip thinking blocks that have no `text` field)
      const textBlock = data?.content?.find((b: { type: string }) => b.type === 'text')
      return textBlock?.text || null
    } catch {
      return response
    }
  }
}
