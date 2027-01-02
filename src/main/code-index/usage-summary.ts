// ── code_index 使用遥测聚合（2027-01-02 第六刀）──
//
// 纯函数层：DB 写入的是逐次查询样本（action / indexState / 行数 / 耗时 / 错误），
// 这里只做聚合，不碰 SQLite——vitest 可直接覆盖分位数与分档口径，真实表读写由
// storage/code-symbols.db.ts + probe-code-index-db 钉住。
//
// 口径：empty = 无错误且 total=0（asked but found nothing，含 references 的歧义
// 候选回包与 explore 无命中）；error 单独计，不混入 empty；percentile 用最近秩
// （nearest-rank，无插值）——少样本下比线性插值更诚实。

export interface CodeIndexQuerySample {
  ts: number
  projectRoot: string
  action: string
  indexState: string
  total: number
  unresolved: number
  truncated: boolean
  error: string | null
  durationMs: number
}

export interface CodeIndexActionUsage {
  action: string
  calls: number
  empty: number
  errors: number
  scanning: number
  truncated: number
  unresolvedTotal: number
  totalRows: number
  avgRows: number
  avgMs: number
  p50Ms: number
  p95Ms: number
}

export interface CodeIndexUsageSummary {
  calls: number
  errors: number
  empty: number
  scanning: number
  truncated: number
  unresolvedTotal: number
  totalRows: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  lastAt: number | null
  byAction: CodeIndexActionUsage[]
}

export function percentileNearestRank(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil(Math.max(0, Math.min(1, p)) * sorted.length)
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank - 1))]
}

function avg(values: number[]): number {
  if (values.length === 0) return 0
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

function actionUsage(action: string, samples: CodeIndexQuerySample[]): CodeIndexActionUsage {
  const durations = samples.map((s) => Math.max(0, s.durationMs))
  const unresolvedTotal = samples.reduce((n, s) => n + Math.max(0, s.unresolved), 0)
  const totalRows = samples.reduce((n, s) => n + Math.max(0, s.total), 0)
  return {
    action,
    calls: samples.length,
    empty: samples.filter((s) => !s.error && s.total === 0).length,
    errors: samples.filter((s) => s.error != null && s.error !== '').length,
    scanning: samples.filter((s) => s.indexState === 'scanning').length,
    truncated: samples.filter((s) => s.truncated).length,
    unresolvedTotal,
    totalRows,
    avgRows: totalRows / samples.length,
    avgMs: avg(durations),
    p50Ms: percentileNearestRank(durations, 0.5),
    p95Ms: percentileNearestRank(durations, 0.95),
  }
}

export function summarizeCodeIndexUsage(samples: CodeIndexQuerySample[]): CodeIndexUsageSummary {
  const durations = samples.map((s) => Math.max(0, s.durationMs))
  const byActionMap = new Map<string, CodeIndexQuerySample[]>()
  for (const s of samples) {
    let list = byActionMap.get(s.action)
    if (!list) {
      list = []
      byActionMap.set(s.action, list)
    }
    list.push(s)
  }
  const byAction = [...byActionMap.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([action, list]) => actionUsage(action, list))
  const unresolvedTotal = samples.reduce((n, s) => n + Math.max(0, s.unresolved), 0)
  const totalRows = samples.reduce((n, s) => n + Math.max(0, s.total), 0)
  return {
    calls: samples.length,
    errors: samples.filter((s) => s.error != null && s.error !== '').length,
    empty: samples.filter((s) => !s.error && s.total === 0).length,
    scanning: samples.filter((s) => s.indexState === 'scanning').length,
    truncated: samples.filter((s) => s.truncated).length,
    unresolvedTotal,
    totalRows,
    avgMs: avg(durations),
    p50Ms: percentileNearestRank(durations, 0.5),
    p95Ms: percentileNearestRank(durations, 0.95),
    lastAt: samples.length > 0 ? Math.max(...samples.map((s) => s.ts)) : null,
    byAction,
  }
}
