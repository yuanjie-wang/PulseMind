import { estimateTextTokens } from '../engine/context-estimate'
import type { ExecuteOptions } from './LlmConfig'

/**
 * Enforce the scenario's max-output-length requirement on the FINAL content
 * (ExecuteOptions.maxOutputTokens). Deliberately upstream-independent: the
 * wire max_tokens is LlmConfig.modelMaxTokens and thinking is not suppressed,
 * so neither can make content longer — this only bounds what the consumer
 * receives. The estimate is the shared CJK-aware heuristic; the cut is a
 * plain prefix — a JSON consumer over its cap fails its own parse into the
 * default-output path, which is the honest degradation for an output that
 * violated its scenario's requirement.
 */
export function enforceMaxOutputTokens(raw: string, maxOutputTokens?: number): string {
  if (!maxOutputTokens || !raw) return raw
  if (estimateTextTokens(raw) <= maxOutputTokens) return raw
  let lo = 0
  let hi = raw.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTextTokens(raw.slice(0, mid)) <= maxOutputTokens) lo = mid
    else hi = mid - 1
  }
  return raw.slice(0, lo)
}

/**
 * 裁定五：prompt 层的弱兜底——部分混合思考模型（Qwen3、DeepSeek 混合版等）
 * 会对「不要思考」类指令生效、直接跳过思考阶段。这是请求参数之外的第二层
 * 缓解，不承诺任何网关行为（关思考的参数形状跨模型家族不统一，见
 * LlmConfig.modelMaxTokens 的注释）；wire 预算仍装得下 reasoning，模型不听
 * 这句话也不损失内容。中英双语覆盖中英文 system prompt 的家族。
 */
export const ONE_SHOT_NO_THINKING_DIRECTIVE =
  '直接输出最终结果，不要思考，不要输出思考过程。Output the final result directly — do not think or reason step by step, and do not emit any thinking process.'

/** Append the directive to a one-shot system prompt (idempotent-shape: the
 *  directive is a fixed suffix, never interpolated into the caller's text). */
export function withNoThinkingDirective(systemPrompt: string): string {
  return systemPrompt ? `${systemPrompt}\n\n${ONE_SHOT_NO_THINKING_DIRECTIVE}` : ONE_SHOT_NO_THINKING_DIRECTIVE
}

/** Retry directive for a response that was cut off by the scenario's
 *  maxOutputTokens cap: ask for a compact but COMPLETE JSON-shaped answer so
 *  the retry can still parse. Never interpolated into the caller's prompt. */
export const ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE =
  'Your previous response exceeded the output budget and was truncated, so it could not be used. Produce a complete but strictly shorter result that fits within the output budget: omit optional fields, shorten long text, and emit only the final result with no preamble.'

export interface OneShotExecutionResult<TOutput> {
  output: TOutput
  /** true = the call or its parse failed and `output` is only the default
   *  fallback. Callers that keep durable state (extraction cursors, compile
   *  clocks) MUST NOT treat a failed result as a successful empty result. */
  failed: boolean
  error?: string
}

export abstract class OneShotAgent<TInput, TOutput> {
  abstract readonly name: string

  protected abstract buildSystemPrompt(input: TInput): string

  protected abstract buildUserMessages(input: TInput): { role: string; content: string }[]

  protected abstract parseResponse(raw: string, input: TInput): TOutput

  /**
   * Strict parse hook: return null when the raw response is unusable (e.g.
   * malformed/truncated JSON). The default delegates to parseResponse — agents
   * whose parseResponse swallows malformed output into getDefaultOutput must
   * override this so executeDetailed can tell a real empty result apart from a
   * failed call. Direct parseResponse callers keep their historical fallback.
   */
  protected parseResponseStrict(raw: string, input: TInput): TOutput | null {
    return this.parseResponse(raw, input)
  }

  protected abstract getDefaultOutput(input: TInput): TOutput

  async execute(input: TInput, options: ExecuteOptions): Promise<TOutput> {
    return (await this.executeDetailed(input, options)).output
  }

  /** Failure-aware execution. Same retry/cap semantics as execute(), plus a
   *  `failed` flag so durable-state callers can avoid advancing cursors or
   *  marking clocks on LLM errors / unparseable responses. */
  async executeDetailed(input: TInput, options: ExecuteOptions): Promise<OneShotExecutionResult<TOutput>> {
    // Wire budget = the model's own output limit, and NOTHING else — the
    // scenario's maxOutputTokens is enforced on the final content below and
    // never touches the wire (thinking shares the wire budget; see
    // LlmConfig.modelMaxTokens). The 4096 fallback only serves configs that
    // were never plumbed with the model's limit.
    const wireMaxTokens = options.llmConfig.modelMaxTokens ?? 4096
    let compactRetry = false
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const systemPrompt = withNoThinkingDirective(this.buildSystemPrompt(input))
          + (compactRetry ? `\n\n${ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE}` : '')
        const raw = await options.llmConfig.adapter.callNonStreaming(
          options.llmConfig.apiKey,
          options.llmConfig.baseURL,
          options.llmConfig.model,
          systemPrompt,
          this.buildUserMessages(input),
          wireMaxTokens,
          options.onUsage,
          options.onFinishReason,
        )
        if (!raw) {
          if (attempt === 0) {
            console.warn(`[${this.name}] LLM returned null, retrying (1/1)...`)
            continue
          }
          console.warn(`[${this.name}] LLM returned null after retry, using default`)
          return { output: this.getDefaultOutput(input), failed: true, error: 'LLM returned empty response' }
        }
        const capped = enforceMaxOutputTokens(raw, options.maxOutputTokens)
        const parsed = this.parseResponseStrict(capped, input)
        if (parsed === null) {
          if (capped !== raw && attempt === 0) {
            // 输出帽把 JSON 截断成不可解析：第一次失败不直接放弃，带
            // 紧凑输出指令重试一次（仍是同一个 maxOutputTokens 门）。
            compactRetry = true
            console.warn(`[${this.name}] response exceeded maxOutputTokens and became unparseable, retrying (1/1) with a compact-output directive`)
            continue
          }
          const error = capped !== raw ? 'response exceeded maxOutputTokens and became unparseable' : 'response was not parseable'
          console.warn(`[${this.name}] ${error}`)
          return { output: this.getDefaultOutput(input), failed: true, error }
        }
        return { output: parsed, failed: false }
      } catch (err) {
        if (attempt === 0) {
          console.warn(`[${this.name}] execution failed, retrying (1/1):`, err)
          continue
        }
        console.warn(`[${this.name}] execution failed after retry:`, err)
        return { output: this.getDefaultOutput(input), failed: true, error: err instanceof Error ? err.message : String(err) }
      }
    }
    return { output: this.getDefaultOutput(input), failed: true, error: 'execution failed' }
  }
}
