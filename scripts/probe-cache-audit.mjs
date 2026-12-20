/**
 * 缓存审计探针（PLAN-lazy-tool-call §3 / §9.6）：把「上下文缓存丢在哪」的
 * 口径固化成一条命令，上线前后各跑一次做对比。
 *
 * 为什么需要它：2026-12-20 量过一轮才看清——缓存损失的大头是压缩器的循环
 * 中途切口与某一档供应商的缓存行为，「激活改 tools 数组」只占全部未命中的
 * 2%。没有口径，这类判断只能凭印象；有了口径，每次改前缀管线都能回答
 * 「哪一类变了、变了多少」。
 *
 * 口径（全部只读，走系统 sqlite3 CLI，不依赖 better-sqlite3 的 Electron ABI）：
 *   - 循环中途请求 = 助手消息、上一条消息是带 tool_result 的 user 消息；
 *   - 「重计费」= 上一请求的输入量 − 本请求命中量：本可命中却按全价再付的旧
 *     token（历史 >10K 才计，太短的历史没有判断价值）；
 *   - 失稳 = 重计费 >2K；严重失稳 = 命中量不到上一请求输入的 60%；
 *   - 激活类 = 上一条消息里有 pick_tool 结果的严重失稳（本设计要清零的那类）；
 *   - 收缩型 = 本请求输入比上一请求少 15% 以上（压缩 / 裁剪改写了历史）。
 *
 * Usage: node scripts/probe-cache-audit.mjs [--days 30] [--profile <id>] [--db <path>] [--json]
 *   不带 --profile 时逐模型列一行，其余分解取请求量最大的那一档。
 */
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(name)
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : dflt
}
const DAYS = Number(opt('--days', '30'))
const WANT_PROFILE = opt('--profile', '')
const AS_JSON = args.includes('--json')
const DB = opt('--db', process.env.PULSEMIND_HOME ? join(process.env.PULSEMIND_HOME, 'db', 'pulsemind.db') : join(homedir(), '.pulsemind', 'db', 'pulsemind.db'))

function query(sql) {
  const res = spawnSync('sqlite3', ['-readonly', '-json', DB], { input: sql, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (res.error) throw new Error(`sqlite3 unavailable: ${res.error.message}`)
  if (res.status !== 0) throw new Error(res.stderr.trim())
  const out = (res.stdout || '').trim()
  return out ? JSON.parse(out) : []
}

// 上一请求（助手、input>0）的输入量与时间；上一条消息的角色与块（判断是否循环中途）。
const PREV = `
    (SELECT m2.input_tokens FROM messages m2 WHERE m2.conversation_id = m.conversation_id AND m2.role='assistant' AND m2.rowid < m.rid AND m2.input_tokens > 0 ORDER BY m2.rowid DESC LIMIT 1) AS prev_input,
    (SELECT m2.created_at FROM messages m2 WHERE m2.conversation_id = m.conversation_id AND m2.role='assistant' AND m2.rowid < m.rid AND m2.input_tokens > 0 ORDER BY m2.rowid DESC LIMIT 1) AS prev_req_at,
    (SELECT m2.id FROM messages m2 WHERE m2.conversation_id = m.conversation_id AND m2.rowid < m.rid ORDER BY m2.rowid DESC LIMIT 1) AS prev_any_id,
    (SELECT m2.role FROM messages m2 WHERE m2.conversation_id = m.conversation_id AND m2.rowid < m.rid ORDER BY m2.rowid DESC LIMIT 1) AS prev_any_role,
    (SELECT m2.content_blocks FROM messages m2 WHERE m2.conversation_id = m.conversation_id AND m2.rowid < m.rid ORDER BY m2.rowid DESC LIMIT 1) AS prev_any_blocks`

const requests = (where = '1=1') => `
  WITH m AS (
    SELECT id, conversation_id, role, input_tokens, cached_tokens, created_at, rowid AS rid, content_blocks
    FROM messages WHERE created_at >= datetime('now', '-${Number(DAYS)} days')
  ),
  req AS (SELECT m.*, ${PREV} FROM m),
  a AS (
    SELECT req.*, COALESCE(c.profile_id, '(none)') AS profile, MIN(prev_input, input_tokens) AS ideal
    FROM req LEFT JOIN conversations c ON c.id = req.conversation_id
    WHERE role='assistant' AND input_tokens > 0 AND prev_input > 10000
      AND prev_any_role='user' AND prev_any_blocks LIKE '%tool_result%'
      AND (julianday(req.created_at) - julianday(prev_req_at)) * 86400 <= 120
  )
  ${where}`

const perProfile = query(requests(`
  SELECT profile, COUNT(*) AS reqs,
    SUM(ideal - COALESCE(cached_tokens,0) > 2000) AS busts,
    SUM(COALESCE(cached_tokens,0) * 1.0 / ideal < 0.60) AS severe,
    SUM(MAX(0, ideal - COALESCE(cached_tokens,0))) AS lost,
    SUM(input_tokens) AS input, SUM(COALESCE(cached_tokens,0)) AS cached
  FROM a GROUP BY profile ORDER BY reqs DESC`))

const profile = WANT_PROFILE || perProfile[0]?.profile || ''
const P = String(profile).replace(/'/g, "''")

const shape = query(requests(`
  SELECT CASE WHEN COALESCE(cached_tokens,0) < 200 THEN '0 nothing cached'
              WHEN cached_tokens < 8000 THEN '1 tools only / part of system'
              WHEN cached_tokens < 20000 THEN '2 tools+system'
              WHEN cached_tokens < 50000 THEN '3 20-50K'
              ELSE '4 50K+' END AS k, COUNT(*) AS n, SUM(ideal - COALESCE(cached_tokens,0)) AS lost,
         SUM(input_tokens < prev_input * 0.85) AS shrank
  FROM a WHERE profile = '${P}' AND COALESCE(cached_tokens,0) * 1.0 / ideal < 0.60 GROUP BY k ORDER BY k`))

const totals = query(requests(`
  SELECT COUNT(*) AS reqs,
    SUM(ideal - COALESCE(cached_tokens,0) > 2000) AS busts,
    SUM(COALESCE(cached_tokens,0) * 1.0 / ideal < 0.60) AS severe,
    SUM(input_tokens < prev_input * 0.85 AND COALESCE(cached_tokens,0) * 1.0 / ideal < 0.60) AS severe_shrunk,
    SUM(ideal - COALESCE(cached_tokens,0) > 2000 AND COALESCE(cached_tokens,0) * 1.0 / ideal >= 0.60) AS tail_busts,
    SUM(MAX(0, ideal - COALESCE(cached_tokens,0))) AS lost,
    SUM(CASE WHEN COALESCE(cached_tokens,0) * 1.0 / ideal >= 0.60 THEN ideal - COALESCE(cached_tokens,0) ELSE 0 END) AS floor_lost
  FROM a WHERE profile = '${P}'`))

const activation = query(`
  WITH m AS (
    SELECT id, conversation_id, role, input_tokens, cached_tokens, created_at, rowid AS rid, content_blocks
    FROM messages WHERE created_at >= datetime('now', '-${Number(DAYS)} days')
  ),
  req AS (SELECT m.*, ${PREV} FROM m),
  agg AS (SELECT message_id, SUM(CASE WHEN tool_name = 'pick_tool' THEN 1 ELSE 0 END) AS picks FROM tool_results GROUP BY message_id),
  a AS (
    SELECT req.*, MIN(prev_input, input_tokens) AS ideal, COALESCE(agg.picks, 0) AS picks
    FROM req LEFT JOIN conversations c ON c.id = req.conversation_id LEFT JOIN agg ON agg.message_id = req.prev_any_id
    WHERE role='assistant' AND input_tokens > 0 AND prev_input > 10000 AND c.profile_id = '${String(profile).replace(/'/g, "''")}'
      AND prev_any_role='user' AND prev_any_blocks LIKE '%tool_result%'
      AND (julianday(req.created_at) - julianday(prev_req_at)) * 86400 <= 120
      AND COALESCE(cached_tokens,0) * 1.0 / MIN(prev_input, input_tokens) < 0.60
  )
  SELECT SUM(picks > 0) AS severe_after_pick_tool, COUNT(*) AS severe FROM a`)

const gapBuckets = query(`
  WITH m AS (
    SELECT id, conversation_id, role, input_tokens, cached_tokens, created_at, rowid AS rid FROM messages
    WHERE created_at >= datetime('now', '-${Number(DAYS)} days')
  ),
  req AS (
    SELECT m.*,
      (SELECT m2.created_at FROM m m2 WHERE m2.conversation_id = m.conversation_id AND m2.role='assistant' AND m2.rid < m.rid AND m2.input_tokens > 0 ORDER BY m2.rid DESC LIMIT 1) AS prev_req_at
    FROM m
  )
  SELECT CASE WHEN prev_req_at IS NULL THEN 'first request'
              WHEN (julianday(created_at) - julianday(prev_req_at)) * 86400 <= 120 THEN 'hot <=2m'
              WHEN (julianday(created_at) - julianday(prev_req_at)) * 86400 <= 600 THEN 'warm 2-10m'
              ELSE 'cold >10m' END AS k, COUNT(*) AS n
  FROM req WHERE role='assistant' AND input_tokens > 0 GROUP BY k
  ORDER BY CASE k WHEN 'first request' THEN 0 WHEN 'hot <=2m' THEN 1 WHEN 'warm 2-10m' THEN 2 ELSE 3 END`)

const compaction = query(`
  SELECT COUNT(*) AS convs, SUM(json_extract(last_compaction,'$.passCount')) AS passes,
    CAST(AVG(json_extract(last_compaction,'$.tokensBefore'))/1000 AS INT) AS before_k,
    CAST(AVG(json_extract(last_compaction,'$.tokensAfter'))/1000 AS INT) AS after_k
  FROM conversations WHERE profile_id = '${String(profile).replace(/'/g, "''")}'
    AND json_valid(last_compaction) AND json_extract(last_compaction,'$.ts') >= (strftime('%s','now','-${Number(DAYS)} days')*1000)`)

const M = (n) => `${(Number(n || 0) / 1_000_000).toFixed(1)}M`
const K = (n) => `${Math.round(Number(n || 0) / 1000)}K`
const pct = (a, b) => (b ? `${((100 * Number(a || 0)) / Number(b)).toFixed(1)}%` : '—')

if (AS_JSON) {
  console.log(JSON.stringify({ days: DAYS, db: DB, perProfile, profile, totals: totals[0] ?? null, shape, activation: activation[0] ?? null, gapBuckets, compaction: compaction[0] ?? null }, null, 2))
  process.exit(0)
}

console.log(`缓存审计 · 近 ${DAYS} 天 · ${DB}\n`)
console.log('逐模型（循环中途、距上一请求 2 分钟内、历史 >10K）')
for (const r of perProfile) {
  console.log(`  ${r.profile.padEnd(28)} 请求 ${String(r.reqs).padStart(6)}  失稳 ${pct(r.busts, r.reqs).padStart(5)}  严重 ${pct(r.severe, r.reqs).padStart(4)}  重计费 ${M(r.lost)}  命中 ${pct(r.cached, r.input)}`)
}
if (!profile) { console.log('\n窗口内没有可审计的请求。'); process.exit(0) }

const t = totals[0] ?? {}
console.log(`\n分解（${profile}）`)
console.log(`  请求 ${t.reqs}   失稳 ${t.busts}（${pct(t.busts, t.reqs)}）   严重 ${t.severe}（${pct(t.severe, t.reqs)}）   重计费合计 ${M(t.lost)}`)
console.log(`  严重里收缩型（压缩/裁剪改写历史） ${t.severe_shrunk}   尾部类（命中 ≥60% 但仍丢 >2K） ${t.tail_busts}   稳态地板合计 ${M(t.floor_lost)}`)
console.log(`  紧接 pick_tool 的严重失稳 ${activation[0]?.severe_after_pick_tool ?? 0} / ${activation[0]?.severe ?? 0}  ← 懒加载上线后应归零`)
if (compaction[0]?.convs) console.log(`  压缩：${compaction[0].convs} 个会话 ${compaction[0].passes} 次，平均 ${compaction[0].before_k}K → ${compaction[0].after_k}K`)
console.log('\n严重失稳的命中停在哪一档')
for (const s of shape) console.log(`  ${s.k.padEnd(28)} ${String(s.n).padStart(4)}   重计费 ${M(s.lost).padStart(6)}   其中收缩型 ${s.shrank}`)
console.log('\n全部请求按间隔分桶')
for (const g of gapBuckets) console.log(`  ${g.k.padEnd(16)} ${g.n}`)
