/** 历史会话自动清理（强制开启，2026-12-21）：
 *  新建会话时若已有会话数达到上限，先移除最旧的会话再创建。
 *  上限允许用户在 设置 → 常规 → 数据清理 自定义，默认 500（原固定 100 已提升）。 */
export const DEFAULT_MAX_CONVERSATIONS = 500
export const MIN_MAX_CONVERSATIONS = 10
export const MAX_MAX_CONVERSATIONS = 10000

/** 有界正整数归一化：缺失 / 非法 / 越界一律回落默认值（与 settings-store
 *  的 readIntInRange 同纪律），渲染端与主进程共用同一份边界。 */
export function normalizeMaxConversations(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_CONVERSATIONS
  const floored = Math.floor(raw)
  if (floored < MIN_MAX_CONVERSATIONS || floored > MAX_MAX_CONVERSATIONS) return DEFAULT_MAX_CONVERSATIONS
  return floored
}
