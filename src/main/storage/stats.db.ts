import { getDb } from './database'

// Normalize ISO 8601 to SQLite-friendly "YYYY-MM-DD HH:MM:SS" for datetime functions
const NORM = "REPLACE(SUBSTR(created_at, 1, 19), 'T', ' ')"

export interface TokenStatsRow {
  label: string
  inputTokens: number
  outputTokens: number
  /** Prefix-cache hits inside inputTokens (0 for pre-2026-10-24 rows). */
  cachedTokens: number
}

/** 统计窗口的 ISO 下界（2026-12-16 性能刀）。created_at 全库实测均为严格
 *  ISO-Z（`2026-07-31T11:30:07.518Z`，GLOB 校验 0 异常行），字典序 = 时间序，
 *  所以 `created_at >= ?` 可以直接走 idx_*_created_at 索引区间——旧写法把
 *  REPLACE/SUBSTR/datetime 一串函数包在列上，任何索引都用不上，五个聚合
 *  查询全表扫（59K messages 上实测 0.5–1.0s/条，且同步跑在主进程上 = 整个
 *  应用冻结）。语义等价：SQL 的 now-Nd 与 toISOString() 同为 UTC 同一时刻，
 *  边界同为 inclusive。测试负扫钉死：stats.db 的 SQL 不得再出现 SQL 侧
 *  now 计算。 */
export function isoWindowCutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}

/** 日历月窗口（对齐 SQLite 的 UTC 日历回退语义 `-N months`，180 天那种
 *  天数近似会漂 1–4 天）。 */
export function isoWindowCutoffMonths(months: number): string {
  const d = new Date()
  d.setUTCMonth(d.getUTCMonth() - months)
  return d.toISOString()
}

export function getHourlyTokenStats(): TokenStatsRow[] {
  return getDb()
    .prepare(`
      SELECT
        strftime('%Y-%m-%d %H:00', ${NORM}, 'localtime') AS label,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cached_tokens), 0) AS cachedTokens
      FROM token_usage
      WHERE created_at >= ?
      GROUP BY strftime('%Y-%m-%d %H', ${NORM}, 'localtime')
      ORDER BY label ASC
    `)
    .all(isoWindowCutoff(0.5)) as TokenStatsRow[]
}

export function getDailyTokenStats(): TokenStatsRow[] {
  return getDb()
    .prepare(`
      SELECT
        date(${NORM}) AS label,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cached_tokens), 0) AS cachedTokens
      FROM token_usage
      WHERE created_at >= ?
      GROUP BY date(${NORM})
      ORDER BY label ASC
    `)
    .all(isoWindowCutoff(7)) as TokenStatsRow[]
}

export function getMonthlyTokenStats(): TokenStatsRow[] {
  return getDb()
    .prepare(`
      SELECT
        strftime('%Y-%m', ${NORM}) AS label,
        COALESCE(SUM(input_tokens), 0) AS inputTokens,
        COALESCE(SUM(output_tokens), 0) AS outputTokens,
        COALESCE(SUM(cached_tokens), 0) AS cachedTokens
      FROM token_usage
      WHERE created_at >= ?
      GROUP BY strftime('%Y-%m', ${NORM})
      ORDER BY label ASC
    `)
    .all(isoWindowCutoffMonths(6)) as TokenStatsRow[]
}

// ── 回检面板（2026-12-16 统计页升级；2026-12-16 性能刀改写）──
// windowDays = 7/30/null(全部)。所有窗口过滤都是 sargable 的 `created_at >= ?`
// （见 isoWindowCutoff 注），命中 messages.created_at / token_usage.created_at
// 索引；localtime 分桶表达式只出现在 GROUP BY（窗口内的行才算）。聚合在 SQL
// 侧完成，行数受控。折叠逻辑在 analytics-report.ts（纯模块，vitest 可测）；
// 真库链路由 scripts/probe-usage-analytics-db.mjs 验。

/** ISO 列的本地日分桶表达式（命中率的 NULL 语义在 messages 上：
 *  cached_tokens NULL = 供应商未上报，被 WHERE 排除、不进分母；
 *  token_usage.cached_tokens 写库走 || 0，两态合并，不可用于命中率）。 */
const MSG_DAY = "date(REPLACE(SUBSTR(created_at, 1, 19), 'T', ' '), 'localtime')"

export interface CacheBucketRow {
  date: string
  inputTokens: number
  cachedTokens: number
  samples: number
}

export function getCacheDailyStats(windowDays: number | null): CacheBucketRow[] {
  const where = windowDays ? 'AND created_at >= ?' : ''
  const params = windowDays ? [isoWindowCutoff(windowDays)] : []
  return getDb()
    .prepare(
      `SELECT ${MSG_DAY} AS date,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
              COUNT(*) AS samples
       FROM messages
       WHERE role = 'assistant' AND input_tokens > 0 AND cached_tokens IS NOT NULL ${where}
       GROUP BY date
       ORDER BY date ASC`,
    )
    .all(...params) as CacheBucketRow[]
}

export interface ProfileCacheRow {
  profileId: string | null
  inputTokens: number
  cachedTokens: number
  samples: number
}

export function getCacheByProfile(windowDays: number | null): ProfileCacheRow[] {
  const where = windowDays ? 'AND m.created_at >= ?' : ''
  const params = windowDays ? [isoWindowCutoff(windowDays)] : []
  return getDb()
    .prepare(
      `SELECT c.profile_id AS profileId,
              COALESCE(SUM(m.input_tokens), 0) AS inputTokens,
              COALESCE(SUM(m.cached_tokens), 0) AS cachedTokens,
              COUNT(*) AS samples
       FROM messages m
       LEFT JOIN conversations c ON c.id = m.conversation_id
       WHERE m.role = 'assistant' AND m.input_tokens > 0 AND m.cached_tokens IS NOT NULL ${where}
       GROUP BY c.profile_id
       ORDER BY inputTokens DESC`,
    )
    .all(...params) as ProfileCacheRow[]
}

export interface PerformanceProfileRow {
  profileId: string | null
  requests: number
  outputTokens: number
  ttftSamples: number
  ttftTotalMs: number
  durationSamples: number
  durationTotalMs: number
  /** 仅计入有效生成区间（ttft 与 request 均有、request > ttft、output > 0）
   *  的 token 总量与生成耗时（ms）——折叠侧用 Σtokens / Σ(ms/1000) 得生成
   *  速度，比逐请求速率取算术平均更抗小样本抖动。 */
  speedTokens: number
  generationMs: number
}

/** 输出性能按会话绑定模型分组的原始聚合（2027-01-02）。只统计带 request_ms
 *  的新请求；ttft_ms 可缺席（无首字事件），request_ms 是基数。窗口过滤走
 *  messages.created_at 索引（sargable，同 isoWindowCutoff 注）。 */
export function getPerformanceByProfile(windowDays: number | null): PerformanceProfileRow[] {
  const where = windowDays ? 'AND m.created_at >= ?' : ''
  const params = windowDays ? [isoWindowCutoff(windowDays)] : []
  return getDb()
    .prepare(
      `SELECT c.profile_id AS profileId,
              COUNT(*) AS requests,
              COALESCE(SUM(m.output_tokens), 0) AS outputTokens,
              COUNT(m.ttft_ms) AS ttftSamples,
              COALESCE(SUM(m.ttft_ms), 0) AS ttftTotalMs,
              COUNT(m.request_ms) AS durationSamples,
              COALESCE(SUM(m.request_ms), 0) AS durationTotalMs,
              COALESCE(SUM(CASE WHEN m.ttft_ms IS NOT NULL AND m.request_ms > m.ttft_ms AND m.output_tokens > 0 THEN m.output_tokens ELSE 0 END), 0) AS speedTokens,
              COALESCE(SUM(CASE WHEN m.ttft_ms IS NOT NULL AND m.request_ms > m.ttft_ms AND m.output_tokens > 0 THEN m.request_ms - m.ttft_ms ELSE 0 END), 0) AS generationMs
       FROM messages m
       LEFT JOIN conversations c ON c.id = m.conversation_id
       WHERE m.role = 'assistant' AND m.request_ms IS NOT NULL ${where}
       GROUP BY c.profile_id
       ORDER BY outputTokens DESC, requests DESC`,
    )
    .all(...params) as PerformanceProfileRow[]
}

export interface ScriptScanRow {
  createdAt: string
  tail: string
}

/** ROI 脚注在折叠文本的 Result 段末尾。2026-12-16 性能刀：tool_results 落库
 *  已带 tool_name（conversation.db 四条写路径 + database.ts 启动回填），这里
 *  先用 `tool_name = 'script'` 砍掉 97% 的行，substr+LIKE 只对剩下的几十/几百
 *  行跑——旧写法对每条 tool_results 的 content（单条可达 0.26MB）做尾部切片
 *  全扫，42,859 行实测 0.55s。LIKE 保留作二级过滤：名字对但尾部窗口被超长
 *  console 挤掉脚注的行，照旧落「不可知」。 */
const ROI_TAIL_WINDOW_SQL = 3000

export function getScriptRoiRows(windowDays: number | null): ScriptScanRow[] {
  const where = windowDays ? 'AND m.created_at >= ?' : ''
  const params = windowDays ? [isoWindowCutoff(windowDays)] : []
  return getDb()
    .prepare(
      `SELECT m.created_at AS createdAt, substr(tr.content, -${ROI_TAIL_WINDOW_SQL}) AS tail
       FROM tool_results tr
       JOIN messages m ON m.id = tr.message_id
       WHERE tr.tool_name = 'script' AND substr(tr.content, -${ROI_TAIL_WINDOW_SQL}) LIKE '%[script]%' ${where}
       ORDER BY m.created_at ASC`,
    )
    .all(...params) as ScriptScanRow[]
}

/** 每工具调用数：tool_results 一行 = 一次调用（落库时带 tool_name），按名字
 *  聚合成 ~25 行——旧的 getToolUseRows 逐块解析所有 assistant 消息的
 *  content_blocks 并把 42,726 行逐行送过 IPC（实测 0.97s + 数 MB 序列化），
 *  整条链路就此退役。窗口走 carrier user 消息（tool_results.message_id 指向
 *  它）的 created_at——与旧口径（assistant 消息时间）同回合差秒级，统计无感。
 *  无名行（回填前孤儿）聚成 '' 组，折叠侧照旧丢弃。 */
export interface ToolCallCountRow {
  name: string
  calls: number
}

export function getToolCallCounts(windowDays: number | null): ToolCallCountRow[] {
  // 窗口查询以 messages 时间窗为驱动侧（2026-12-22 性能刀）：CROSS JOIN 固定
  // 连接顺序，先用 idx_messages_created_at 命中窗口内的消息，再按
  // idx_tool_results_message(message_id, tool_name, is_error) 覆盖取名字——旧
  // 写法从 tool_results 全表驱动再逐行回探 messages，窗口越窄越吃亏。
  if (windowDays) {
    return getDb()
      .prepare(
        `SELECT COALESCE(tr.tool_name, '') AS name, COUNT(*) AS calls
         FROM messages m CROSS JOIN tool_results tr ON tr.message_id = m.id
         WHERE m.created_at >= ?
         GROUP BY tr.tool_name
         ORDER BY calls DESC`,
      )
      .all(isoWindowCutoff(windowDays)) as ToolCallCountRow[]
  }
  return getDb()
    .prepare(
      `SELECT COALESCE(tr.tool_name, '') AS name, COUNT(*) AS calls
       FROM tool_results tr
       GROUP BY tr.tool_name
       ORDER BY calls DESC`,
    )
    .all() as ToolCallCountRow[]
}

export interface ToolErrorRow {
  /** 落库的工具名（'' = 回填缺名），折叠侧按名字归组。 */
  name: string
  /** content 前 200 字符——拒绝/拦截的文本锚点都在开头（analytics-report
   *  的 isToolRejectionHead 用它分类）。绝不能投影全文（单条可达 0.26MB）。
   *  旧的 toolUseId 配对键随逐块解析一起退役：行上就有名字，不用配对。 */
  head: string
}

/** 只取失败行（is_error = 1）——成功行不进折叠集合，payload 最小。窗口参数
 *  与 getToolCallCounts 同形（2026-12-16 修复：分子此前恒全时间，30 天视图
 *  拿全时间失败数除以窗口调用数——write 曾显示 19.7%，真实只有 0.9%，差的
 *  全是 2026-08 的历史事故行）。孤儿行（carrier message 已删）与分母侧一致
 *  地被 JOIN 排除。分类（拒绝 vs 执行失败）留在纯折叠侧：前缀锚常量单源在
 *  analytics-report，SQL 里复制一份 CASE 必然漂移。列名必须限定 `tr.`——
 *  JOIN 后 `content` 与 messages.content 同名歧义。 */
export function getToolErrorRows(windowDays: number | null): ToolErrorRow[] {
  const join = windowDays ? 'JOIN messages m ON m.id = tr.message_id AND m.created_at >= ?' : ''
  const params = windowDays ? [isoWindowCutoff(windowDays)] : []
  return getDb()
    .prepare(
      `SELECT COALESCE(tr.tool_name, '') AS name, substr(tr.content, 1, 200) AS head
       FROM tool_results tr ${join}
       WHERE tr.is_error = 1`,
    )
    .all(...params) as ToolErrorRow[]
}
