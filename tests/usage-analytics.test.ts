import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildUsageAnalytics,
  foldPerformance,
  foldProfileCache,
  foldScriptRoi,
  foldToolUsage,
  isToolRejectionHead,
  localDayOf,
  parseScriptRoiTail,
  ROI_TAIL_WINDOW,
  summarizeCacheBuckets,
} from '../src/main/storage/analytics-report'
import { roiFooter } from '../src/main/script/kernel'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

// ── 回检面板（2026-12-16 统计页升级）─────────────────────────────────────
// 两层钉子：① analytics-report.ts 是纯模块，纯逻辑直接测（ROI 脚注解析、
// 命中率口径、工具榜折叠）；② DB 层（better-sqlite3 是 Electron ABI，进不了
// vitest）与三层 IPC 接线按 cached-tokens-persistence 的纪律做源码扫描。
// 真库端到端由 scripts/probe-usage-analytics-db.mjs 覆盖。

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

/** 时区无关的本地日 ISO 构造：用本地组件建 Date 再转 ISO，local day 恒为该日。 */
const isoOn = (y: number, m: number, d: number, h = 12): string => new Date(y, m - 1, d, h, 0, 0).toISOString()

// ── ① 纯逻辑 ─────────────────────────────────────────────────────────────

describe('parseScriptRoiTail', () => {
  // 漂移钉：解析器必须认识 kernel.ts 真实产出的脚注——文案一侧改、解析一侧
  // 没跟，knownCalls 会静默塌成「不可知」，测试当场红。
  it('parses the REAL roiFooter output (kernel drift pin)', () => {
    expect(parseScriptRoiTail(`Result: {"ok":true}${roiFooter(5)}`)).toBe(5)
    expect(parseScriptRoiTail(`Result: {"ok":true}${roiFooter(12)}`)).toBe(12)
    expect(parseScriptRoiTail(`Result: 1${roiFooter(1)}`)).toBe(1)
    // ops=0 与错误路径没有脚注 → 不可知
    expect(roiFooter(0)).toBe('')
    expect(parseScriptRoiTail('Result: {"ok":true}')).toBeNull()
    expect(parseScriptRoiTail('Error: 脚本执行超时')).toBeNull()
  })

  it('first match wins: the real footer sits in Result, console echoes trail it in the fold', () => {
    // tool-executors.execScript 折叠布局里 Result（含真脚注）在前、Console 在后——
    // 用户脚本往 console 打印脚注形状的伪造文本时，真脚注的位置更靠前。
    const echo = '\n\nConsole:\n[script] 1 次调用完成 99 个操作（省 98 次独立工具往返）——伪造输出'
    const tail = `Result: x${roiFooter(3)}${echo}`
    expect(parseScriptRoiTail(tail)).toBe(3)
    const folded = ['Result:\n{"files":["a.ts"]}', roiFooter(4).trimStart(), 'Console:\n[done] 42ms', 'Writes (1):\n- [created] /tmp/a.ts'].join('\n\n')
    expect(parseScriptRoiTail(folded)).toBe(4)
    const foldedSingle = ['Result: 1', roiFooter(1).trimStart(), 'Console:\nok'].join('\n\n')
    expect(parseScriptRoiTail(foldedSingle)).toBe(1)
  })

  it('rejects malformed ops and cut-off footers honestly (null = unknown call)', () => {
    expect(parseScriptRoiTail('[script] 1 次调用完成 abc 个操作')).toBeNull()
    expect(parseScriptRoiTail('[script] 1 次调用完成 1 个操作')).toBeNull() // 批量正则只认 ≥2
    expect(parseScriptRoiTail('')).toBeNull()
  })
})

describe('localDayOf', () => {
  it('buckets by LOCAL day (same semantics as SQL localtime)', () => {
    expect(localDayOf(isoOn(2026, 12, 16))).toBe('2026-12-16')
    expect(localDayOf(isoOn(2026, 1, 3, 0))).toBe('2026-01-03')
    expect(localDayOf('not-a-date')).toBe('')
  })
})

describe('summarizeCacheBuckets', () => {
  it('token-weighted overall + per-bucket rates', () => {
    const r = summarizeCacheBuckets([
      { date: '2026-12-15', inputTokens: 1000, cachedTokens: 800, samples: 2 },
      { date: '2026-12-16', inputTokens: 500, cachedTokens: 0, samples: 1 },
    ])
    expect(r.overall.inputTokens).toBe(1500)
    expect(r.overall.cachedTokens).toBe(800)
    expect(r.overall.samples).toBe(3)
    expect(r.overall.hitRate).toBeCloseTo(800 / 1500, 10)
    expect(r.daily[0].hitRate).toBe(0.8)
    expect(r.daily[1].hitRate).toBe(0)
  })

  it('zero-input bucket and empty set degrade to null (never a fake 0%)', () => {
    expect(summarizeCacheBuckets([{ date: '2026-12-16', inputTokens: 0, cachedTokens: 0, samples: 1 }]).daily[0].hitRate).toBeNull()
    const empty = summarizeCacheBuckets([])
    expect(empty.overall.samples).toBe(0)
    expect(empty.overall.hitRate).toBeNull()
  })
})

describe('foldProfileCache', () => {
  it('maps display names, falls back to "" (renderer shows 未知模型), sorts by usage desc', () => {
    const rows = [
      { profileId: 'p2', inputTokens: 100, cachedTokens: 10, samples: 1 },
      { profileId: 'p1', inputTokens: 900, cachedTokens: 450, samples: 3 },
      { profileId: null, inputTokens: 50, cachedTokens: 50, samples: 1 },
    ]
    const folded = foldProfileCache(rows, (pid) => (pid === 'p1' ? 'GLM-5.3' : pid === 'p2' ? 'zen' : undefined))
    expect(folded.map((r) => r.profileId)).toEqual(['p1', 'p2', null])
    expect(folded[0].name).toBe('GLM-5.3')
    expect(folded[0].hitRate).toBe(0.5)
    expect(folded[2].name).toBe('')
    expect(folded[2].hitRate).toBe(1)
  })
})

describe('foldPerformance', () => {
  it('weighted averages + speed = Σoutput / Σ(ms − ttft); missing samples stay null', () => {
    const rows = [
      { profileId: 'p1', requests: 2, outputTokens: 300, ttftSamples: 2, ttftTotalMs: 1000, durationSamples: 2, durationTotalMs: 11000, speedTokens: 300, generationMs: 9000 },
      { profileId: null, requests: 1, outputTokens: 50, ttftSamples: 0, ttftTotalMs: 0, durationSamples: 1, durationTotalMs: 2000, speedTokens: 0, generationMs: 0 },
    ]
    const folded = foldPerformance(rows, (pid) => (pid === 'p1' ? 'GLM' : undefined))
    expect(folded.overall).toEqual({
      requests: 3,
      outputTokens: 350,
      avgTtftMs: 500,
      avgDurationMs: Math.round(13000 / 3),
      tokensPerSecond: 33.3,
    })
    expect(folded.byProfile.map((r) => r.profileId)).toEqual(['p1', null])
    expect(folded.byProfile[0].name).toBe('GLM')
    expect(folded.byProfile[0].tokensPerSecond).toBe(33.3)
    // 无首字样本 / 无有效生成区间 → null（渲染端显示「—」，不伪造 0）
    expect(folded.byProfile[1].name).toBe('')
    expect(folded.byProfile[1].avgTtftMs).toBeNull()
    expect(folded.byProfile[1].tokensPerSecond).toBeNull()
  })

  it('empty rows → zero requests, null stats, empty model list', () => {
    expect(foldPerformance([], () => undefined)).toEqual({
      overall: { requests: 0, outputTokens: 0, avgTtftMs: null, avgDurationMs: null, tokensPerSecond: null },
      byProfile: [],
    })
  })
})

describe('foldScriptRoi', () => {
  it('folds known calls, skips unknown, buckets daily sorted', () => {
    const roi = foldScriptRoi([
      { createdAt: isoOn(2026, 12, 15), tail: `Result: x${roiFooter(4)}` },
      { createdAt: isoOn(2026, 12, 15, 18), tail: `Result: y${roiFooter(1)}` },
      { createdAt: isoOn(2026, 12, 15, 20), tail: 'Result: no-footer (error path)' },
      { createdAt: isoOn(2026, 12, 16), tail: `Result: z${roiFooter(2)}` },
    ])
    expect(roi.knownCalls).toBe(3)
    expect(roi.batchedCalls).toBe(2)
    expect(roi.singleOpCalls).toBe(1)
    expect(roi.opsPacked).toBe(7)
    expect(roi.roundTripsSaved).toBe((4 - 1) + (2 - 1))
    expect(roi.daily).toEqual([
      { date: '2026-12-15', calls: 2, ops: 5 },
      { date: '2026-12-16', calls: 1, ops: 2 },
    ])
  })

  it('empty scan → all zeros (handler error fallback matches this shape)', () => {
    const roi = foldScriptRoi([])
    expect(roi).toEqual({ knownCalls: 0, singleOpCalls: 0, batchedCalls: 0, opsPacked: 0, roundTripsSaved: 0, daily: [] })
  })
})

describe('foldToolUsage', () => {
  // 2026-12-16 性能刀：调用侧由 SQL 按 tool_name 预聚合（getToolCallCounts，
  // 一行一工具），失败行自带落库名（getToolErrorRows）——旧的
  // 「json_each 逐块抽 tool_use + 按 tool_use_id 配对」整条退役。本用例保住
  // 归组/排序/无名行丢弃的语义不回归。
  it('attaches errors by name; sorts desc; drops nameless rows', () => {
    const callRows = [
      { name: 'read', calls: 2 },
      { name: 'shell.exec', calls: 1 },
      { name: 'script', calls: 1 },
      { name: '', calls: 5 }, // 无名行（回填前孤儿）不计
    ]
    const errorRows = [
      { name: 'shell.exec', head: 'Error: boom' },
      { name: 'script', head: 'Error: 脚本执行超时' },
    ]
    const stats = foldToolUsage(callRows, errorRows)
    expect(stats.totalCalls).toBe(4)
    expect(stats.totalErrors).toBe(2)
    expect(stats.totalRejected).toBe(0)
    expect(stats.top[0]).toEqual({ name: 'read', calls: 2, errors: 0, rejected: 0 })
    expect(stats.top.find((r) => r.name === 'shell.exec')).toEqual({ name: 'shell.exec', calls: 1, errors: 1, rejected: 0 })
    expect(stats.top.find((r) => r.name === 'script')).toEqual({ name: 'script', calls: 1, errors: 1, rejected: 0 })
    expect(stats.top.some((r) => r.name === '')).toBe(false)
  })

  // 面板逻辑（2026-12-16）：拒绝/拦截拆出失败——「没让跑」不是「跑了没成」。
  // 真库构成：53 条沙箱 jail 拦截（command-builder.shellFileWriteRejection）+
  // 11 条审批拒绝（execution-flow）。status 字段不落盘（42,511 缺席/11 rejected），
  // 只能锚结果文本前缀（引擎常量）。
  it('splits rejections (approval denial + sandbox block) out of errors, mutually exclusive', () => {
    const callRows = [
      { name: 'shell.exec', calls: 3 },
      { name: 'edit', calls: 1 },
    ]
    const errorRows = [
      { name: 'shell.exec', head: 'Error: command rejected — it writes files through shell rm. Files are created and modified only with the write/edit tools' },
      { name: 'shell.exec', head: 'Command execution was rejected by the user.' },
      { name: 'shell.exec', head: 'Exit Code: 1  |  Total: 0 chars  |  Stderr: 0 lines' },
      { name: 'edit', head: 'Error: edit requires a prior read of /tmp/a.ts in this session' },
    ]
    const stats = foldToolUsage(callRows, errorRows)
    expect(stats.totalCalls).toBe(4)
    expect(stats.totalRejected).toBe(2)
    expect(stats.totalErrors).toBe(2)
    const shell = stats.top.find((r) => r.name === 'shell.exec')
    expect(shell).toEqual({ name: 'shell.exec', calls: 3, errors: 1, rejected: 2 })
  })
})

describe('isToolRejectionHead', () => {
  // 漂移钉：两条锚文本来自引擎常量——command-builder.shellFileWriteRejection
  // 与 execution-flow 的审批拒绝文案一侧改动，这里的锚必须跟（真库上 64 条）。
  it('anchors on the two engine rejection texts and nothing else', () => {
    expect(isToolRejectionHead('Error: command rejected — it writes files through shell > (redirect)')).toBe(true)
    expect(isToolRejectionHead('Command execution was rejected by the user.')).toBe(true)
    expect(isToolRejectionHead('Error: 搜索目录不存在或不是目录：/tmp/x')).toBe(false)
    expect(isToolRejectionHead('Exit Code: 1')).toBe(false)
    expect(isToolRejectionHead('')).toBe(false)
    // 锚是前缀锚——文本出现在中段不算（防止 tool-steer 附注误伤）
    expect(isToolRejectionHead('something first\nError: command rejected — it writes files through shell')).toBe(false)
  })
})

describe('buildUsageAnalytics', () => {
  it('wires every section end-to-end from raw SQL rows', () => {
    const report = buildUsageAnalytics({
      volume: { hourly: [], daily: [{ date: '2026-12-16', inputTokens: 10, outputTokens: 5, cachedTokens: 8 }], monthly: [] },
      cacheRows: [{ date: '2026-12-16', inputTokens: 100, cachedTokens: 90, samples: 2 }],
      profileRows: [{ profileId: 'p1', inputTokens: 100, cachedTokens: 90, samples: 2 }],
      performanceRows: [{ profileId: 'p1', requests: 1, outputTokens: 100, ttftSamples: 1, ttftTotalMs: 400, durationSamples: 1, durationTotalMs: 2400, speedTokens: 100, generationMs: 2000 }],
      scriptRows: [{ createdAt: isoOn(2026, 12, 16), tail: `Result: x${roiFooter(3)}` }],
      toolCallRows: [{ name: 'script', calls: 1 }],
      toolErrorRows: [{ name: 'script', head: 'Error: boom' }],
      profileNameOf: (pid) => (pid === 'p1' ? 'GLM' : undefined),
    })
    expect(report.cache.overall.hitRate).toBe(0.9)
    expect(report.cache.byProfile[0].name).toBe('GLM')
    expect(report.performance.overall).toEqual({ requests: 1, outputTokens: 100, avgTtftMs: 400, avgDurationMs: 2400, tokensPerSecond: 50 })
    expect(report.performance.byProfile[0].name).toBe('GLM')
    expect(report.script.knownCalls).toBe(1)
    expect(report.script.roundTripsSaved).toBe(2)
    expect(report.tools.totalCalls).toBe(1)
    // profileNameOf 未命中 → name ''（渲染端回退 i18n 未知模型）
    const unknown = buildUsageAnalytics({
      volume: { hourly: [], daily: [], monthly: [] },
      cacheRows: [{ date: '2026-12-16', inputTokens: 1, cachedTokens: 0, samples: 1 }],
      profileRows: [{ profileId: 'gone', inputTokens: 1, cachedTokens: 0, samples: 1 }],
      performanceRows: [],
      scriptRows: [],
      toolCallRows: [],
      toolErrorRows: [],
      profileNameOf: () => undefined,
    })
    expect(unknown.cache.byProfile[0].name).toBe('')
  })
})

// ── ② wiring 扫描（DB 层进不了 vitest，纪律同 cached-tokens-persistence）──

describe('usage-analytics wiring', () => {
  it('IPC chain: channel const → preload bridge → ElectronAPI type → renderer shim', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("CONVERSATION_USAGE_ANALYTICS: 'conversation:usage-analytics',")
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('getUsageAnalytics: (windowDays: number | null): Promise<UsageAnalytics> =>')
    expect(preload).toContain('ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_USAGE_ANALYTICS, windowDays)')
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('getUsageAnalytics: (windowDays: number | null) => Promise<UsageAnalytics>')
    expect(bridge).toMatch(/import type \{[^}]*UsageAnalytics[^}]*\} from '\.\/conversation'/)
    expect(read('src/renderer/src/types/conversation.ts')).toMatch(/export type \{[^}]*UsageAnalytics[^}]*\}/)
  })

  it('handler: delegates to usage-report, error fallback keeps hitRate null', () => {
    const src = read('src/main/ipc/conversation.handler.ts')
    expect(src).toContain('ipcMain.handle(IPC_CHANNELS.CONVERSATION_USAGE_ANALYTICS')
    expect(src).toContain('getUsageAnalyticsReport(windowDays)')
    // 出错兜底必须是「无样本」形态（hitRate null），绝不能是 0%——把故障画成
    // 「命中率 0%」是回检面板最害人的撒谎方式。
    expect(src).toMatch(/const EMPTY_USAGE_ANALYTICS: UsageAnalytics = \{/)
    expect(src.split('const EMPTY_USAGE_ANALYTICS')[1]).toContain('hitRate: null')
  })

  it('usage-report: assembles from stats.db rows + settingsStore profile names, caches with TTL', () => {
    const src = read('src/main/storage/usage-report.ts')
    expect(src).toContain('buildUsageAnalytics(')
    expect(src).toContain('settingsStore')
    expect(src).toContain('profileNames.get(profileId)')
    expect(src).toContain('TTL_MS = 60_000')
    expect(src).toContain('export function invalidateUsageReport')
    // 失败行与调用数必须同一窗口（getToolErrorRows(days)）——裸调用 = 分子
    // 恒全时间，历史事故全部算进当前视图的失败率
    expect(src).toContain('getToolCallCounts(days)')
    expect(src).toContain('getToolErrorRows(days)')
    // 性能板块与其它窗口查询同口径：窗口参数透传、结果进 buildUsageAnalytics
    expect(src).toContain('getPerformanceByProfile(days)')
    expect(src).toContain('performanceRows,')
    // fill*Slots 已随组装逻辑迁入（conversation.handler 不再各自实现）
    for (const fn of ['fillHourlySlots', 'fillDailySlots', 'fillMonthlySlots']) {
      expect(src).toContain(`export function ${fn}`)
    }
  })

  it('stats.db: sargable windows; tool_name-driven queries; json_each retired', () => {
    const src = read('src/main/storage/stats.db.ts')
    // 命中率的权威 NULL 语义：未上报的请求被 WHERE 排除，不进分母
    expect(src.match(/cached_tokens IS NOT NULL/g)?.length).toBe(2)
    expect(src).toContain("date(REPLACE(SUBSTR(created_at, 1, 19), 'T', ' '), 'localtime')")
    // 窗口过滤必须 sargable（ISO-Z 字典序=时间序，走 idx_*_created_at）：
    // SQL 里不得再出现 datetime('now'）——函数包列 = 全表扫 = 主进程冻结
    expect(src).toContain('WHERE created_at >= ?')
    expect(src).toContain('AND created_at >= ?')
    expect(src).toContain('AND m.created_at >= ?')
    expect(src).toContain('isoWindowCutoffMonths(6)')
    expect(src).not.toContain("datetime('now'")
    // script ROI：先按落库的 tool_name 砍行，substr+LIKE 只作二级过滤
    expect(src).toContain("tr.tool_name = 'script'")
    expect(src).toContain("substr(tr.content, -${ROI_TAIL_WINDOW_SQL}) LIKE '%[script]%'")
    // 工具榜：SQL 按 tool_name 聚合（json_each 全库解析 + 42K 行 IPC 已退役）
    expect(src).toContain('GROUP BY tr.tool_name')
    expect(src).not.toContain('json_each')
    // 失败行只投影名字 + 200 字符头部（拒绝锚文本在开头；全文单条可达 0.26MB）
    expect(src).toContain('WHERE tr.is_error = 1')
    expect(src).toContain("COALESCE(tr.tool_name, '') AS name")
    expect(src).toContain('substr(tr.content, 1, 200) AS head')
    // 失败行与调用数同一窗口（2026-12-16 修复）：分子此前恒全时间，30 天视图
    // 曾把 2026-08 的 157 条历史事故算进 write 的失败率（19.7% vs 真实 0.9%）
    expect(src).toContain('export function getToolErrorRows(windowDays: number | null)')
    // 失败行窗口 JOIN 保留原写法；工具榜窗口查询改由 messages 时间窗驱动
    // （CROSS JOIN 固定连接顺序 + 覆盖索引，2026-12-22 性能刀）。
    expect(src.match(/JOIN messages m ON m\.id = tr\.message_id AND m\.created_at >= \?/g)?.length).toBe(1)
    expect(src).toContain('FROM messages m CROSS JOIN tool_results tr ON tr.message_id = m.id')
    // 输出性能按模型聚合（2027-01-02）：只统计带 request_ms 的新请求，窗口 sargable
    expect(src).toContain('export function getPerformanceByProfile(windowDays: number | null)')
    expect(src).toContain("WHERE m.role = 'assistant' AND m.request_ms IS NOT NULL ${where}")
    expect(src).toContain('COUNT(m.ttft_ms) AS ttftSamples')
    expect(src).toContain('THEN m.request_ms - m.ttft_ms ELSE 0 END')
    expect(src).toContain('GROUP BY c.profile_id')
  })

  it('database.ts: created_at index + tool_name column + backfill wired into deferred maintenance', () => {
    const src = read('src/main/storage/database.ts')
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at)')
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_tool_results_tool_name ON tool_results(tool_name)')
    expect(src).toContain('ALTER TABLE tool_results ADD COLUMN tool_name TEXT')
    expect(src).toMatch(/tool_name\s+TEXT,/) // 新装建表即带列（带逗号 = CREATE TABLE 形态）
    expect(src).toContain('backfillToolResultNames()')
    // 回填的唯一一次全库 json_each 名字映射住在这里（stats.db 侧已退役）
    expect(src).toContain('json_each(m.content_blocks) je')
    // 孤儿行写 '' 而非留 NULL——留 NULL 会让门槛每次启动重跑全量映射
    expect(src).toContain('update.run(name ??')
    // 顺序钉（2026-12-16 启动炸裂实录）：tool_name 索引必须建在 ALTER 迁移
    // 之后、且建表大脚本里不得出现——已存在的旧形状库走 CREATE TABLE IF NOT
    // EXISTS 跳过建列，大脚本里的 CREATE INDEX 会 "no such column" 炸掉整个
    // 初始化（当时连 ALTER 都没跑到）。
    const alterAt = src.indexOf('ALTER TABLE tool_results ADD COLUMN tool_name TEXT')
    const idxAt = src.indexOf('CREATE INDEX IF NOT EXISTS idx_tool_results_tool_name')
    expect(alterAt).toBeGreaterThan(-1)
    expect(idxAt).toBeGreaterThan(alterAt)
    expect(src.match(/CREATE INDEX IF NOT EXISTS idx_tool_results_tool_name/g)?.length).toBe(1)
  })

  it('database.ts: analytics covering/partial indexes created after migrations', () => {
    const src = read('src/main/storage/database.ts')
    // 统计页覆盖索引（2026-12-22 性能刀）：大表叶/溢出页不再被统计查询扫到
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_messages_analytics ON messages(created_at, role, input_tokens, cached_tokens, conversation_id)')
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_messages_id_created ON messages(id, created_at)')
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_tool_results_message ON tool_results(message_id, tool_name, is_error)')
    expect(src).toContain("CREATE INDEX IF NOT EXISTS idx_tool_results_errors ON tool_results(tool_name, substr(content, 1, 200)) WHERE is_error = 1")
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_token_usage_analytics ON token_usage(created_at, input_tokens, output_tokens, cached_tokens)')
    // 输出性能覆盖索引（2027-01-02）同样必须在迁移之后建
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_messages_performance ON messages(role, created_at, request_ms, ttft_ms, output_tokens, conversation_id)')
    expect(src).toContain('ALTER TABLE messages ADD COLUMN ttft_ms INTEGER')
    expect(src).toContain('ALTER TABLE messages ADD COLUMN request_ms INTEGER')
    // 顺序：依赖 is_error/tool_name/cached_tokens 的索引必须建在全部迁移 ALTER 之后
    const analyticsAt = src.indexOf('idx_messages_analytics')
    expect(analyticsAt).toBeGreaterThan(src.indexOf('ALTER TABLE tool_results ADD COLUMN is_error'))
    expect(analyticsAt).toBeGreaterThan(src.indexOf('ALTER TABLE messages ADD COLUMN cached_tokens'))
    expect(analyticsAt).toBeGreaterThan(src.indexOf('ALTER TABLE tool_results ADD COLUMN tool_name TEXT'))
    expect(analyticsAt).toBeLessThan(src.indexOf('migrateKnowledgeFavoriteSource(database)'))
  })

  it('usage-report: yields between aggregate queries so the main event loop stays responsive', () => {
    const src = read('src/main/storage/usage-report.ts')
    expect(src).toContain('const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))')
    // 每条聚合查询后都有一次 let-out（9 条查询 = 9 次 yield，含性能查询）
    expect(src.match(/await yieldToEventLoop\(\)/g)?.length).toBe(9)
  })

  it('conversation.db: every tool_results write carries tool_name + invalidates the report cache', () => {
    const src = read('src/main/storage/conversation.db.ts')
    const replace8 = /INSERT OR REPLACE INTO tool_results \(ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name\)/g
    // 全量 save / append / fork 三处 INSERT OR REPLACE + 批量 persist 的 IGNORE
    expect(src.match(replace8)?.length).toBe(3)
    expect(src).toContain('INSERT OR IGNORE INTO tool_results (ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name)')
    expect(src).toContain('SELECT content, is_error, tool_name FROM tool_results WHERE ref_id = ?')
    expect(src).toContain('function toolNameIndex')
    // 四条写路径 + fork seed 清理（引用归零时）全部失效报表缓存
    expect(src.match(/invalidateUsageReport\(\)/g)?.length).toBe(5)
  })

  it('renderer persist path: entries carry tool_name from the paired tool_use block', () => {
    const src = read('src/renderer/src/agent/engine/memory-extraction.ts')
    expect(src).toContain('tool_name: nameById.get(e.tool_use_id)')
    expect(src).toContain("block.type === 'tool_use'")
    const bridge = read('src/shared/types/conversation.ts')
    expect(bridge).toMatch(/interface ToolResultBatchEntry \{[\s\S]*?tool_name\?: string/)
  })

  it('ROI tail window agrees between the SQL projection and the JS parser (drift pin)', () => {
    const statsSrc = read('src/main/storage/stats.db.ts')
    expect(statsSrc).toContain('substr(tr.content, -${ROI_TAIL_WINDOW_SQL}) LIKE')
    const sqlWindow = Number(statsSrc.match(/const ROI_TAIL_WINDOW_SQL = (\d+)/)?.[1])
    expect(sqlWindow).toBe(ROI_TAIL_WINDOW)
  })

  it('page: fetches the analytics endpoint, renders all five sections, null metrics show —', () => {
    const src = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(src).toContain('getUsageAnalytics(range === ALL_RANGE ? null : range)')
    expect(src).toContain('LineChart')
    expect(src).toContain('CACHED_COLOR')
    for (const key of [
      'cacheSectionTitle', 'performanceSectionTitle', 'scriptSectionTitle', 'toolsSectionTitle',
      'cacheEmpty', 'performanceEmpty', 'scriptEmpty', 'toolsEmpty',
      'cacheNote', 'performanceNote', 'scriptEstTokensNote', 'toolsMore', 'toolsNote', 'toolsRejectedCol', 'unknownModel',
      'performanceRequestsLabel', 'performanceTtftLabel', 'performanceSpeedLabel', 'performanceDurationLabel',
      'performanceModelCol', 'performanceRequestsCol', 'performanceTtftCol', 'performanceSpeedCol', 'performanceOutputCol',
    ]) {
      expect(src).toContain(`statisticsDrawer.${key}`)
    }
    // 无样本命中率/延迟/速度必须显示「—」而不是 0%
    expect(src).toMatch(/if \(rate === null\) return '—'/)
    expect(src).toMatch(/if \(ms === null\) return '—'/)
    expect(src).toMatch(/return tps === null \? '—'/)
    // Range 切换器三态
    for (const key of ['range7', 'range30', 'rangeAll']) {
      expect(src).toContain(`statisticsDrawer.${key}`)
    }
  })

  it('page: chart payloads are memoized so unrelated re-renders cannot dismiss a hover tooltip', () => {
    // 2026-12-18「悬停内容快速消失」钉子：内联 .map 当 data props 每次渲染铸新
    // 数组 → 图表 effect 重跑 → setOption(notMerge) 打掉悬停中的 tooltip。而本页
    // 坐在 AppLayout 之下，App 侧任何状态变化（另一会话流式、侧栏灯、popout 事件）
    // 都会级联重渲染到这里。数据必须 useMemo 化、图表组件必须 React.memo，
    // JSX 里不得再内联 map 出 data。
    const src = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(src).toMatch(/const volumeCharts = useMemo\(/)
    expect(src).toMatch(/const hitRateData = useMemo\(/)
    expect(src).toMatch(/React\.memo\(function ChartSection/)
    expect(src).toMatch(/React\.memo\(function HitRateChart/)
    expect(src).not.toMatch(/data=\{volume!\./)
    expect(src).not.toMatch(/data=\{cache\.daily\.map/)
  })

  it('i18n: every new key exists in BOTH locales (zh is the type source)', () => {
    const keys = [
      'cachedInputLabel', 'uncachedInputLabel', 'rangeLabel', 'range7', 'range30', 'rangeAll',
      'cacheSectionTitle', 'cacheHitLabel', 'cacheSamples', 'cacheDailyTitle', 'cacheByModelTitle',
      'cacheInputCol', 'cacheCachedCol', 'cacheHitCol', 'cacheSamplesCol', 'cacheEmpty', 'cacheNote',
      'unknownModel',
      'performanceSectionTitle', 'performanceRequestsLabel', 'performanceTtftLabel', 'performanceSpeedLabel',
      'performanceDurationLabel', 'performanceModelCol', 'performanceRequestsCol', 'performanceTtftCol',
      'performanceSpeedCol', 'performanceOutputCol', 'performanceEmpty', 'performanceNote',
      'scriptSectionTitle', 'scriptCallsLabel', 'scriptKnownLabel', 'scriptBatchedLabel', 'scriptSingleLabel',
      'scriptOpsLabel', 'scriptSavedLabel', 'scriptEstTokensLabel', 'scriptEstTokensNote', 'scriptEmpty',
      'toolsSectionTitle', 'toolsNameCol', 'toolsCallsCol', 'toolsRejectedCol', 'toolsErrorsCol', 'toolsErrorRateCol', 'toolsNote', 'toolsMore', 'toolsEmpty',
    ]
    for (const dict of [zhDict, enDict]) {
      for (const key of keys) {
        const value = (dict.statisticsDrawer as Record<string, unknown>)[key]
        expect(value, `statisticsDrawer.${key} missing`).toBeTruthy()
        expect(typeof value).toBe('string')
      }
    }
  })

  it('kernel footer anchor: roiFooter strings stay in the shape the parser regexes expect', () => {
    // 直接生成三种 ops 的脚注并解析，任何一侧的文案漂移都会在此暴露
    for (const ops of [2, 3, 10, 100]) {
      expect(parseScriptRoiTail(roiFooter(ops))).toBe(ops)
    }
    expect(parseScriptRoiTail(roiFooter(1))).toBe(1)
  })
})
