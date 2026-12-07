/**
 * The window a REQUEST may actually fill — the input side, and the line the
 * compaction trigger is drawn on.
 *
 * A provider's context window is shared between input and output: a request
 * that sends N input tokens also asks for up to `max_tokens` output, and the
 * provider rejects the pair once N + max_tokens exceeds the window. The epoch
 * predicate is therefore NOT drawn against the raw total — it is drawn at
 * `fitLineOf(y, maxTokens) = y − ask − 5K` (`price > T` ⟺ `price + ask + 5K > y`),
 * which is literally the same line the context ring's tick marks (方案 A / D9).
 *
 * `opts.contextLength` therefore keeps meaning "the provider's total window":
 * that is what stream-runner's re-aim parses out of a provider error, and what
 * the context ring and the gauge show the user. This module is the ONE place
 * that converts it into the predicate's coordinates, so the reduction cannot
 * drift between its consumers: AgentEngine reaches it through `fitLineOf` (one
 * `fitLine` getter + one direct call in request-build, which must read the
 * caller's `opts` rather than `this.opts`), and the renderer hosts (App /
 * popout) call it directly so the tick and the trigger are the same number.
 *
 * `effectiveInputWindow`(pre-fit-line 的 `y − maxTokens` 规划数)已退役：它只按
 * 配置值 ×1 预留，wire 却要 ×1.5，0.5× 的缺口让宽窗口看起来安全、窄窗口每条
 * 请求 400（2026-11-22 真机事故）。别再把它请回来。
 */

/** Assumed output ask when the caller cannot say what the model's limit is.
 *  Mirrors the main process's options assembly — `profile.maxTokens ?? 16384`
 *  (session-manager.ts, both call sites) — NOT ZCode's 32_000: a profile-backed
 *  session never hands the engine "unknown", so callers that read profiles on
 *  their own (the context ring's resolveMaxTokens) must fall back to the SAME
 *  number or the tick drifts off the engine's real boundary by the difference
 *  (768 tokens was a real review finding, 2026-11-17). 16K 默认是
 *  PLAN-compaction-fit-line D8 的数据门裁定：本机 59 份真实响应 0 例
 *  finish_reason=length；thinking 截断若真出现，公式按 profile 读、分家即可。 */
export const DEFAULT_OUTPUT_RESERVE = 16_384

/** 输出侧在 wire 上的加宽倍数。思考型网关把 reasoning 记在 `max_tokens`
 *  里面，按配置值原样要会把可见回复截断，所以 buildRequest 一直发
 *  `配置值 × 1.5`（AgentEngine.buildRequest）。这个数也是钳制的对象：见
 *  `wireMaxTokens`。 */
export const OUTPUT_HEADROOM = 1.5

// ── Fit line（PLAN-compaction-fit-line：`price + ask + 5K > y` 触发）─────────
// 触发线是一条绝对线：`price > fitLineOf(y, maxTokens)` ⟺ `price + ask + 5K > y`。
// 三个项各有物理职责，固定/比例的分界线画在职责上：
//   · ask —— 输出预留，wire 申请值（配置 × OUTPUT_HEADROOM）。ride 区间内请求
//     照发（no-op 放行），发货房间 = y − price 必须 ≥ wire 申请，否则思考网关
//     的可见回复被钳回加宽修复之前（配置值版本 16K 配置下 ride 最低 17K < 24K）。
//   · EPOCH_TRIGGER_PAD —— 估算误差垫，固定 5K：wire 锚（priceFullCopy）把已
//     覆盖前缀钉到实测，误差只剩尾部一条消息（几百 token 量级），不再随窗口/
//     副本规模缩放——固定值成立。
// 环刻度线与这条线是同一条：环分子（实测锚）已把 system/tools/state 计进
// used（报告的 input_tokens 就是整条请求的输入）——「触发带输入预估、刻度
// 不带」两式在 price 坐标里统一。
export const EPOCH_TRIGGER_PAD = 5_000

// ── Floor：触发后一次切到的保留底线（PLAN-compaction-bands D3）────────────
// 触发看 T，落点看 floor。floor 不能写成 0.45y 的平铺比例：system+tools 是固定
// 成本（实测 ≈20K），窗口越小它占比越大，平铺会算出不可达的落点。正确的形状是
// 「固定底 + 可压缩部分的比例」：floor = L0 + r × (y − L0)。
// 200K → 20K + 0.4×180K = 92K；120K → 20K + 0.4×100K = 60K；64K → ~38K。
export const FLOOR_BASE_TOKENS = 20_000
export const FLOOR_RATIO = 0.40

/** 保留底线的绝对位置。调用方负责再钳到 `< fitLine`（极小窗口上 ask + pad
 *  可能让 T 落到 floor 以下，此时以触发线为准）。 */
export function floorLineOf(contextLength: number): number {
  if (!(contextLength > 0) || !Number.isFinite(contextLength)) return 0
  const base = Math.min(FLOOR_BASE_TOKENS, contextLength)
  return Math.round(base + FLOOR_RATIO * Math.max(0, contextLength - base))
}

/** 输出申请的 wire 值：配置 × 思考余量，缺省/非法回落 DEFAULT_OUTPUT_RESERVE。
 *  wireMaxTokens 与 fitLineOf 共用——「按多大窗口发出去」与「线画在哪」必须
 *  是同一个 ask。 */
export function outputAsk(maxTokens?: number): number {
  const configured = typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_OUTPUT_RESERVE
  return Math.floor(configured * OUTPUT_HEADROOM)
}

/** 触发线在 price 坐标上的位置：`price > fitLineOf(y)` ⟺ `price + ask + 5K > y`。
 *  环刻度线画在同一值（除以 y 得弧长占比）。 */
export function fitLineOf(contextLength: number, maxTokens?: number): number {
  if (!(contextLength > 0) || !Number.isFinite(contextLength)) return 0
  return Math.max(0, contextLength - outputAsk(maxTokens) - EPOCH_TRIGGER_PAD)
}

/** 钳制后仍不给出低于这个数的输出额度：再小就等于保证一个被截断的答复，
 *  不如让它 400 走 overflow 救援——那条路会真的把输入切短，这才是病根。 */
const MIN_VISIBLE_OUTPUT = 1024

/**
 * 一次请求实际可以**要**的 `max_tokens`：配置值 × 思考余量，再按本次请求的
 * 输入价钳到窗口以内。
 *
 * 为什么必须钳：provider 校验的是 `input + max_tokens ≤ 窗口`，用的是**请求里
 * 写的**那个 max_tokens，跟它最后实际输出多长无关。而旧的输入预算只按配置值
 * （×1）留 reserve，wire 却要 `×1.5` —— 缺口 0.5×。宽
 * 窗口下这笔缺口被切深（`Δ` 最浅也有 0.15b）吸收了，窗口一小就露出来：50K 窗
 * 口配 32K 上限时，切到底的请求仍然要 49152 输出，单这一项就占窗口 98%，每条
 * 请求都发不出去（2026-11-22 真机实测）。
 *
 * 钳制读的是本版请求**已经算出来的**输入价，所以它天然跟着切割走：切得越深，
 * 剩下的输出额度越大。窗口宽裕时它算出来的就是原来那个数（150K/32K：可用输出
 * 68K，远大于 49152），请求与改动前完全一致。
 *
 * `inputTokens` 缺省/非法 = 不知道这版请求多大，退回不加钳的旧行为（测试桩、
 * 非请求路径的调用方）。
 */
export function wireMaxTokens(maxTokens: number | undefined, contextLength: number, inputTokens?: number): number {
  const asked = outputAsk(maxTokens)
  const window = typeof contextLength === 'number' && Number.isFinite(contextLength) && contextLength > 0 ? contextLength : 0
  if (!window) return asked
  if (typeof inputTokens !== 'number' || !Number.isFinite(inputTokens) || inputTokens <= 0) return asked
  const room = Math.floor(window - inputTokens)
  if (room < MIN_VISIBLE_OUTPUT) return asked
  return Math.min(asked, room)
}
