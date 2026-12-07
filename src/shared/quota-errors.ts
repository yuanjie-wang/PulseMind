/** 终端额度错误的识别（2026-12-07）。
 *
 *  供应商的「5 小时用量上限 / 余额不足」不是网络抖动：重置时钟在供应商手里，
 *  客户端重试一百次也只会把一次失败放大成几分钟的退避停顿。2026-12-07 实测
 *  （【测试创建计划工具】会话）：GLM 网关回 `{"error":{"code":"1308","message":
 *  "已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。"}}`，
 *  api-proxy 按 429 默认重试了 20 轮 ≈ 5 分钟才把错误浮出来；子代理与主代理
 *  各付一次，整条链看起来就是「卡死」。
 *
 *  判据分两层：结构化 code 优先（1308 等各家终局额度码），其次是文案特征
 *  （「使用上限」「insufficient_quota」…）。文案匹配只在错误响应体上做，
 *  不碰正常输出。
 *
 *  纯函数，主进程（api-proxy 的重试门）与渲染端（ErrorDisplay 的专属卡片）
 *  共用——判定必须同源，否则「不重试」与「卡片提示」会各说各话。 */

export interface QuotaErrorInfo {
  /** 供应商错误码（如 GLM 的 '1308'），缺省 = 按文案命中。 */
  code?: string
  /** 供应商自己的可读消息（从 JSON 错误体里取），缺省 = 只有原始文本。 */
  providerMessage?: string
  /** 消息里带的重置时间（原样字符串，如 '2026-12-07 17:27:22'）。 */
  resetAt?: string
}

/** 结构化终局码：撞上即额度/余额类，不再重试。
 *  - 1308：智谱/GLM 网关的 5 小时窗口上限（2026-12-07 实锤）
 *  - insufficient_quota：OpenAI
 *  - credit balance is too low：Anthropic 余额
 *  - insufficient balance：DeepSeek 402 余额
 *  这些都是「充值或等窗口重置」才能恢复的状态，与 429 速率限制（秒级恢复）
 *  不是一回事——后者仍走默认重试。 */
const QUOTA_ERROR_CODES: ReadonlySet<string> = new Set(['1308'])

const QUOTA_CODE_PATTERNS: readonly RegExp[] = [
  /"code"\s*:\s*\[\s*"1308"\s*\]/, // openai 风格 code 数组
  /"code"\s*:\s*"?(?:insufficient[ _-]?quota|quota[ _-]?exhausted|insufficient[ _-]?balance)"?/i,
]

const QUOTA_TEXT_PATTERNS: readonly RegExp[] = [
  /insufficient[ _-]?quota/i, // OpenAI
  /exceeded your current quota/i,
  /quota[ _-]?exhausted/i,
  /credit balance is too low/i, // Anthropic
  /insufficient[ _-]?balance/i, // DeepSeek 402
  /使用上限/, // GLM：「已达到 5 小时的使用上限」
  /额度已?用尽|额度耗尽|配额已?用尽|余额不足/,
  /usage limit/i,
]

/** 消息里的日期时间（重置时间）：`2026-12-07 17:27:22` / ISO 形态。 */
const RESET_TIME = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?/

/** 从错误体里挖出 `{error:{code,message}}`（或平铺 `{code,message}`）。
 *  先把 "HTTP 429: " 之类前缀剥掉——错误体是最后一个 `{` 之后的部分。 */
function parseErrorBody(text: string): { code?: string; message?: string } | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  try {
    const parsed = JSON.parse(text.slice(start)) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const root = parsed as { error?: unknown; code?: unknown; message?: unknown }
    const err = root.error && typeof root.error === 'object' ? (root.error as { code?: unknown; message?: unknown }) : root
    const code = typeof err.code === 'string' || typeof err.code === 'number' ? String(err.code) : undefined
    const message = typeof err.message === 'string' ? err.message : undefined
    return { code, message }
  } catch {
    return null
  }
}

/** 命中终端额度错误时返回详情，否则 null。
 *  `text` 可以是原始错误体（JSON）、`HTTP 429: {...}` 形态的错误消息、
 *  或已经清洗过的人话错误消息——三层都认。 */
export function parseQuotaError(text: string): QuotaErrorInfo | null {
  if (!text) return null
  const parsed = parseErrorBody(text)
  if (parsed?.code && QUOTA_ERROR_CODES.has(parsed.code)) {
    return { code: parsed.code, providerMessage: parsed.message, resetAt: resetOf(parsed.message ?? text) }
  }
  if (QUOTA_CODE_PATTERNS.some((re) => re.test(text))) {
    return { code: parsed?.code, providerMessage: parsed?.message, resetAt: resetOf(parsed?.message ?? text) }
  }
  if (QUOTA_TEXT_PATTERNS.some((re) => re.test(text))) {
    return { code: parsed?.code, providerMessage: parsed?.message, resetAt: resetOf(parsed?.message ?? text) }
  }
  return null
}

function resetOf(text: string): string | undefined {
  const match = text.match(RESET_TIME)
  return match ? match[0] : undefined
}

/** 布尔快捷形态：错误消息（或错误体）是不是终端额度错误。
 *  api-proxy 的重试门与渲染端 ErrorDisplay 都走这里。 */
export function isQuotaExhaustedError(message: string): boolean {
  return parseQuotaError(message) !== null
}
