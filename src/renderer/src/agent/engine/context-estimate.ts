// ── Context-size estimation: one shared contract ──
// Three readers hang off these numbers and they measure DIFFERENT quantities
// on purpose (conv_20260927170026, 2026-09-28): the compactor's trigger chain
// (lightCompact / hardTruncate decide whether the outgoing copy fits) must
// price the WHOLE transcript — it is the only thing standing between an
// append-only history and a provider overflow — while the composer's ring
// must show what the model actually sees, i.e. the last real request's priced
// size plus whatever accumulated since. The old single answer served neither:
// the ring took Math.max(report, full-transcript estimate), so once the
// transcript outgrew the window the ring pinned at >100% forever (775.2K
// shown against an 88K wire request) and stayed there across restarts, while
// the compactor — which NEEDS that transcript-pressure number — kept working.
// `contextTokensOf` remains the trigger-chain contract; `requestTokensOf` is
// the ring's; `copyTokensOf` prices the POST-PIPELINE copy itself — the
// compaction event's before/after — because both anchor readers key on the
// last wire report, which after a cut prices the PRE-cut
// request and poisons every reading downstream of it (2026-11-21).
//
// The estimator itself is CJK-aware (the 0.4.1 ring froze at 35% on a
// chars/3.5 estimate while real Chinese is ~1-1.7 chars per token). One more
// correction from the same conversation: providers INCLUDE thinking and
// tool-call arguments in their completion/output reports (DeepSeek's
// completion_tokens covered a 29.5k-char thinking block as output_tokens=
// 14242; OpenAI details reasoning_tokens as a breakdown of completion), so a
// message carrying a real report contributes that report ALONE — the old
// explicit per-block additions double-counted ~300k tokens of thinking in a
// long reasoning session.

import type { AgentMessage, ContentBlock, ToolResultBlock, ThinkingBlock } from '../../types/agent'

const CJK_PATTERN = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g

/** Rough token estimate for one string: CJK chars ≈ 1 token, everything else
 *  ≈ 1 token per 4 chars. The length diff of a CJK-stripped copy avoids the
 *  per-match array a global `.match()` builds for megabyte strings. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  const cjk = text.length - text.replace(CJK_PATTERN, '').length
  return cjk + Math.ceil((text.length - cjk) / 4)
}

/** Token estimate over a message list. A message carrying a real outputTokens
 *  report contributes it directly and ALONE — completion/output reports
 *  already price the text, the thinking and the tool-call arguments (see the
 *  header) — UNLESS the report provably excludes content: a gateway that
 *  strips reasoning out of completion_tokens reports 126 for a message
 *  carrying ~2K of thinking+tool_use (模块11 replay, 2026-09-30; DeepSeek's
 *  honest shape is the opposite — output 567K for 597K block-priced, 1.05x).
 *  Tokenizer variance cannot open a >1.5x gap (the measured heuristic slope is
 *  0.972), so beyond that the blocks are the honest floor and the report is
 *  ignored. Report-less messages estimate block by block. */
const REPORT_UNDERPRICE_FACTOR = 1.5

/** Fixed token price for one image block (PLAN-0.5.3 二). Images ship
 *  resized to a ≤1568px long edge, where Anthropic's own formula
 *  (≈(w×h)/750) lands at 1100–1600 tokens; 1600 is the honest ceiling and a
 *  KNOWN approximation — the exact number depends on each image's real
 *  dimensions, which the estimator does not read. User messages never carry
 *  an outputTokens report, so this price always applies. Exported so the
 *  compactor's per-block reader (nanoBlockPrice) charges screenshots the same
 *  price instead of text-only. */
export const IMAGE_BLOCK_TOKEN_ESTIMATE = 1600

/** Per-block identity memo (2026-12-21). Every prepare-loop iteration prices
 *  the whole transcript at least twice (`contextTokensOf` for the compactor
 *  trigger + `lastBuildCopyEstimate = copyTokensOf`), and each pass tokenizes
 *  every block (CJK regex over multi-MB strings) — 24ms at an 800-message
 *  history, 38ms at 1600. Sound under the same identity contract as the
 *  mirror and `nanoBlockPrice`: a content change REPLACES the block object
 *  (`applySessionEvent`, `ensureImageData`'s spread copies, compactor clones);
 *  runtime-only mutations (`tool_use.status/output`, `tool_result` status)
 *  are not priced. Streaming blocks (mutated in place) never reach this
 *  estimator — it only ever sees persisted/mirrored `messages`. */
const blockTokenCache = new WeakMap<object, number>()

function priceBlock(block: ContentBlock): number {
  const cached = blockTokenCache.get(block)
  if (cached !== undefined) return cached
  let price = 0
  if (block.type === 'text') price = estimateTextTokens(block.text)
  else if (block.type === 'tool_use') price = estimateTextTokens(JSON.stringify(block.input) + block.name)
  // 截图随 tool_result 一起上线（Anthropic 规范的 content 数组）时同样是
  // 一笔图片价：只数文本会让带截图的工具轮在定价里近乎免费——压制线因此
  // 迟迟不触发，预览的占用也系统性偏低。
  else if (block.type === 'tool_result') {
    const tr = block as ToolResultBlock
    price = estimateTextTokens(tr.content) + (tr.imageData ? IMAGE_BLOCK_TOKEN_ESTIMATE : 0)
  } else if (block.type === 'thinking') price = estimateTextTokens((block as ThinkingBlock).thinking)
  else if (block.type === 'image') price = IMAGE_BLOCK_TOKEN_ESTIMATE
  blockTokenCache.set(block, price)
  return price
}

function estimateBlocksTokens(blocks: AgentMessage['contentBlocks']): number {
  let total = 0
  for (const block of blocks) total += priceBlock(block)
  return total
}

export function estimateMessagesTokens(messages: AgentMessage[]): number {
  let total = 0
  for (const msg of messages) {
    const blockEstimate = estimateBlocksTokens(msg.contentBlocks)
    if (msg.outputTokens) {
      total += blockEstimate > msg.outputTokens * REPORT_UNDERPRICE_FACTOR ? blockEstimate : msg.outputTokens
      continue
    }
    total += blockEstimate
  }
  return total
}

/** Whole-context estimate: prefer the latest real inputTokens report (it covers
 *  everything up to the message carrying it), estimate just the tail after it —
 *  a spawn batch or a new user turn appended since is invisible to that report
 *  — and guard with the full heuristic (overhead included — the anchor is a
 *  wire report, so the guard must bid in wire units too) so a stale
 *  post-compaction report can never read smaller than the history actually
 *  holds.
 *
 *  This transcript-pressure reading is the COMPACTOR's contract, not the
 *  ring's — the max-guard is what pins the number at "whole transcript" once
 *  the history outgrows the window, which is exactly the pressure the copy
 *  pipeline must react to. See `requestTokensOf` for the display-side reader. */
export function contextTokensOf(messages: AgentMessage[], fixedOverhead = 0): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i].inputTokens
    if (t && t > 0) {
      // The guard must bid in the units it is compared against. The anchor is
      // a WIRE report (overhead included), so a bare content heuristic always
      // lost the max() by exactly the fixed overhead — and after a compaction
      // pass the report prices the COMPACTED copy while the live history
      // still holds the just-dropped region, which is how the next no-drop
      // request silently re-inflated 10-20K past the fit target (模块11
      // replay pass 24: estimate read 139K, the wire carried 151K).
      return Math.max(t + estimateMessagesTokens(messages.slice(i + 1)), estimateMessagesTokens(messages) + fixedOverhead)
    }
  }
  return estimateMessagesTokens(messages) + fixedOverhead
}

/** What the model actually sees: the last REAL request's priced size plus the
 *  CJK-aware estimate of whatever was appended since. The anchor is persisted
 *  on the message row (`input_tokens`), so the number survives a restart — the
 *  full-transcript fallback never kicks in for a conversation that has made
 *  even one request. This is the context ring's reader; deliberately NOT the
 *  max-guarded `contextTokensOf`, whose whole-transcript guard is the
 *  compactor's trigger input and read 775K against an 88K wire request
 *  (conv_20260927170026). Slightly over-reads between a big tail landing and
 *  the next compaction pass — that is honest: it is the size the next request
 *  WOULD have, before the copy pipeline cuts it. */
export function requestTokensOf(messages: AgentMessage[], fixedOverhead = 0): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i].inputTokens
    if (t && t > 0) {
      return t + estimateMessagesTokens(messages.slice(i + 1))
    }
  }
  return estimateMessagesTokens(messages) + fixedOverhead
}

/** The shipped copy's own price: the CJK-aware content estimate of the
 *  post-pipeline array plus the request's fixed overhead (system prompt +
 *  tools + state block). NO wire anchor — and that absence is the contract.
 *  Both anchor readers (`contextTokensOf`, `requestTokensOf`) key on the last
 *  wire report RIDING the messages, and after a compaction pass that report
 *  prices the PRE-cut request while the copy now ships the post-cut one: a
 *  110,535-token report anchored every reading at ~74% of the window while
 *  the next request carried 54,005 (36%) — the ring and the compaction event
 *  told a number 2× the real context, and tokensAfter, guarded by the
 *  same anchor, could never drop below it, so the ring's projection channel
 *  stayed poisoned (conv_20261120152212, 2026-11-21 00:24 local).
 *
 *  Surfaces that must describe THE COPY — the compaction event's
 *  tokensBefore/tokensAfter — read this. Surfaces that
 *  must price transcript pressure (the backstop readers: provider-400 recast,
 *  emergencyTruncate, the final hard insurance) keep `contextTokensOf`; the
 *  ring's anchor-plus-tail keeps `requestTokensOf` via
 *  estimateContextUsed. Estimate slop vs the measured wire is the tokenizer's
 *  ~3% — reports on the copy still price their own message whole. */
export function copyTokensOf(messages: AgentMessage[], fixedOverhead = 0): number {
  return estimateMessagesTokens(messages) + fixedOverhead
}

// ── Provider context-overflow rejection ────────────────────────────────
// The ring and the trigger chain are estimates; the provider's own 400 is the
// ground truth. Classify it and parse the named limit so prepareLoopRequest
// can force the request under it instead of re-sending the same payload.

const CONTEXT_OVERFLOW_PATTERN = /(maximum context length|context length|prompt is too long|too many (input )?tokens|input (length|tokens).{0,20}exceed|.{0,8}exceed.{0,20}context|上下文.{0,8}(超长|超限|过长|超出)|长度超过)/i

/** The proxy prefixes every non-ok rejection with its status
 *  (`HTTP <status>: <body>`, api-proxy.handler). 413 is the STRUCTURED
 *  "request too large" signal: gateways that answer with a generic body
 *  ("Payload Too Large", empty, HTML) give the text pattern nothing to match,
 *  and without the status arm those rejections errored the turn with the
 *  whole rescue chain unengaged. 413 is not retried by the proxy (only
 *  429/5xx are), so it reaches the runner immediately. */
const OVERFLOW_STATUS_PREFIX = /^HTTP\s+413\b/

/** True when an error reads as a provider context-overflow rejection — by body
 *  text (any wording the pattern covers) or by the 413 status the proxy
 *  prefixes. Separate from parseContextOverflowLimit because a rejection that
 *  names no number still must trigger the rescue (the caller then halves its
 *  configured contextLength); the session re-aim, by contrast, keys on a
 *  parsed number only. */
export function isContextOverflowRejection(message: string): boolean {
  if (CONTEXT_OVERFLOW_PATTERN.test(message)) return true
  return OVERFLOW_STATUS_PREFIX.test(message)
}

/** The token limit a provider names in its context-overflow rejection, or null
 *  when the message names no number (the caller falls back to half the
 *  configured contextLength). Numbers are read only from length/token context
 *  so a request id or timestamp in the same message cannot win, and the
 *  SMALLEST one wins because OpenAI-style messages name the limit first and
 *  the actual size second ("maximum context length is 65536 tokens. However,
 *  your messages resulted in 70040"). */
export function parseContextOverflowLimit(message: string): number | null {
  if (!CONTEXT_OVERFLOW_PATTERN.test(message)) return null
  const numbers: number[] = []
  for (const segment of message.split(/[\n。；,;:!！?？()（）]/)) {
    if (!/token|length|长度|上下文|context/i.test(segment)) continue
    for (const m of segment.matchAll(/\d{3,}/g)) {
      const n = Number(m[0])
      if (n >= 256) numbers.push(n)
    }
  }
  return numbers.length > 0 ? Math.min(...numbers) : null
}
