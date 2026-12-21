/**
 * 经验池容量与淘汰次序（2026-11-12 用户裁定；2026-12-21 改为「频次 × 衰减」）。
 *
 * 单独成文件是因为 `memory-pages-store.ts` 顶部会拉进 `better-sqlite3`
 * （Electron-ABI，vitest 的 Node 进程加载不了），而淘汰次序是纯逻辑、
 * 值得被真正断言而不是靠扫源码「看起来对」。
 *
 * 纯时间排序会淘汰「用得多但最近没碰」的经验，纯计数排序又会让旧页永久钉死在
 * 池子里（旧计数还是批量 touch 出来的，17 vs 56 没有可比性）。故保留分 =
 * 饱和后的使用频次 × 按最后活动时间指数衰减的新鲜度：
 *
 *   score = (1 + min(useCount, USE_CAP)) * 0.5^(ageDays / HALF_LIFE_DAYS)
 *
 * - `USE_CAP` 让 1 次与 8 次有 4.5 倍差距，而 17 次与 56 次不再互相放大
 *   （历史批量 touch 的计数不该压过真实高频页）。
 * - 最后活动时间取 `max(lastUsedAt, updatedAt)`：使用与修订/重现都算「还活着」。
 * - 高频页有更长的保鲜期，但终会衰减——池子才会轮换，新经验进得来。
 */

/** 经验池上限：最多 30 条，超出按保留分从低到高淘汰。 */
export const MAX_EXPERIENCE_PAGES = 30

/** 新鲜度半衰期（天）：14 天没活动，候选的保留分减半。 */
export const EXPERIENCE_EVICTION_HALF_LIFE_DAYS = 14

/** 频次饱和帽：8 次以上的使用视为同级，防止历史批量计数无限放大。 */
export const EXPERIENCE_EVICTION_USE_CAP = 8

const DAY_MS = 24 * 60 * 60 * 1000

/** 只取排序需要的字段，避免与存储记录类型耦合。 */
export interface LruCandidate {
  id: string
  useCount: number
  lastUsedAt: string | null
  updatedAt: string
}

function parseMs(value: string | null | undefined): number {
  if (!value) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : 0
}

/** 最后活动时间（毫秒）：使用与修订取较新者；解析失败按 0（最旧）处理。 */
export function experienceLastActivityMs(candidate: LruCandidate): number {
  return Math.max(parseMs(candidate.lastUsedAt), parseMs(candidate.updatedAt))
}

/** 淘汰保留分：越高越该留下（频次饱和 × 指数衰减）。 */
export function experienceRetentionScore(candidate: LruCandidate, nowMs: number): number {
  const rawUses = Number.isFinite(candidate.useCount) ? Math.floor(candidate.useCount) : 0
  const uses = Math.min(Math.max(0, rawUses), EXPERIENCE_EVICTION_USE_CAP)
  const activityMs = experienceLastActivityMs(candidate)
  if (activityMs <= 0) return 0
  const ageDays = Math.max(0, (nowMs - activityMs) / DAY_MS)
  const decay = Math.pow(0.5, ageDays / EXPERIENCE_EVICTION_HALF_LIFE_DAYS)
  return (1 + uses) * decay
}

/**
 * 淘汰次序：保留分升序（分低的先淘汰）→ 最后活动时间升序 → `updated_at` 升序 → `id` 定序。
 *
 * - 后三级只用于**确定性**：同一份数据每次算出的淘汰名单必须一致，否则
 *   一次淘汰就会抖掉不同的经验。
 * - `nowMs` 参数化让测试不依赖墙上时钟。
 */
export function compareExperienceEviction(
  a: LruCandidate,
  b: LruCandidate,
  nowMs: number = Date.now(),
): number {
  const sa = experienceRetentionScore(a, nowMs)
  const sb = experienceRetentionScore(b, nowMs)
  if (sa !== sb) return sa - sb
  const aa = experienceLastActivityMs(a)
  const ab = experienceLastActivityMs(b)
  if (aa !== ab) return aa - ab
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1
  return a.id < b.id ? -1 : 1
}
