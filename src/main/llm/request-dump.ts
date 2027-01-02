import { app } from 'electron'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DATA_DIR, SETTINGS_PATH } from '../storage'
import { settingsStore, readRawBooleanFlag } from '../storage/settings-store'

/** ~/.pulsemind/logs/llm-requests/ — one request+response pair per LLM call,
 *  oldest pruned. */
export const LLM_DUMP_DIR = join(DATA_DIR, 'logs', 'llm-requests')
export const LLM_DUMP_MAX_FILES = 60
/** P3-b (PLAN-security-hardening): each dump is a full request body — a
 *  conversation transcript. The 60-file cap bounds the COUNT, not the AGE; a
 *  quiet week leaves month-old transcripts readable. 7 days is enough for any
 *  one debugging session, and no setting is added for a dev opt-in (打包默认关). */
export const LLM_DUMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** 子代理请求转储的物理上限（PLAN-subagent-unification 非功能 6）：
 *  fork 子代理每轮都带完整父前缀，多代理并发时「每轮全量 dump」会瞬间放大
 *  磁盘写入与占用。因此子代理走采样：每个子会话只保留第一条（用于核对
 *  fork 前缀缓存命中的第一条可测量证据）与之后每第 4 条，单会话最多 4 份、
 *  单进程最多 16 份；主代理请求完全不受影响。每条仍是完整 body（可 diff /
 *  jq），响应只在请求确实落盘时配对写入，避免无主响应文件。 */
export const LLM_DUMP_SUBAGENT_SAMPLE_RATE = 4
export const LLM_DUMP_SUBAGENT_MAX_PER_SESSION = 4
export const LLM_DUMP_SUBAGENT_MAX_TOTAL = 16
const SUBAGENT_SESSION_STATE_CAP = 64
const subagentDumpState = new Map<string, { requests: number; dumps: number }>()
let subagentDumpTotal = 0

/** Test seam: reset the per-process subagent sampling counters. */
export function resetLlmDumpSubagentSampling(): void {
  subagentDumpState.clear()
  subagentDumpTotal = 0
}

function shouldDumpSubagentRequest(req: LlmRequestDump): boolean {
  const key = req.sessionId || req.requestId
  let state = subagentDumpState.get(key)
  if (!state) {
    if (subagentDumpState.size >= SUBAGENT_SESSION_STATE_CAP) {
      const oldest = subagentDumpState.keys().next().value
      if (oldest !== undefined) subagentDumpState.delete(oldest)
    }
    state = { requests: 0, dumps: 0 }
    subagentDumpState.set(key, state)
  }
  state.requests++
  const isFirst = state.requests === 1
  const sampled = isFirst || state.requests % LLM_DUMP_SUBAGENT_SAMPLE_RATE === 0
  const withinCaps = state.dumps < LLM_DUMP_SUBAGENT_MAX_PER_SESSION && subagentDumpTotal < LLM_DUMP_SUBAGENT_MAX_TOTAL
  if (!sampled || !withinCaps) {
    console.log(`[LLM Dump] skipped subagent request ${req.requestId} (session=${key}, request=${state.requests}, dumps=${state.dumps}, total=${subagentDumpTotal})`)
    return false
  }
  state.dumps++
  subagentDumpTotal++
  return true
}

/** Dump files are the request (`<stamp>-<id>.request.txt`) and its paired
 *  response (`<stamp>-<id>.response.txt`) — one extension for both sides, the
 *  role carried by the marker, per user ruling 2026-10-08 「都用txt吧」. Both
 *  are prunable, and so is anything the alternate arms might match — the bare
 *  `.json` / `.response.sse` / `.response.json` patterns are defensive against
 *  future naming drift (no generation ever wrote them), retired within 7 days. */
const DUMP_NAME_RE = /\.json$|\.request\.txt$|\.response\.(?:json|sse|txt)$/

/**
 * Headers that identify the caller, masked to their last 4 chars before they
 * reach the console. Only the body is ever written to disk, so a credential can
 * leak nowhere but the log — and it does not leak there either.
 */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|token)$/i

function maskSecrets(headers: Record<string, string> | undefined): Record<string, string> {
  if (!headers) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SECRET_HEADER.test(k) ? `***${v.slice(-4)}` : v
  }
  return out
}

export interface LlmRequestDump {
  requestId: string
  url: string
  method: string
  headers?: Record<string, string>
  body: string
  /** Non-wire metadata (never sent to the provider): subagent dumps are
   *  sampled/capped per PLAN-subagent-unification nonfunctional constraint 6. */
  agentRole?: 'main' | 'subagent'
  sessionId?: string
}

/**
 * Dumping is a debugging aid: on by default in dev, opt-in in a packaged build
 * via `debugLlmRequests` — and once the settings-panel switch is used, IT wins
 * in both builds. The distinction rides the raw file: `settingsStore.get()`
 * normalizes an absent key to `false`, which cannot tell "never touched" (dev
 * dumps) from "explicitly switched off" (don't). `readRawBooleanFlag` reads
 * the tri-state; flipping the switch applies to the next request without a
 * restart, because the gate re-reads on every call.
 */
export async function isLlmDumpEnabled(): Promise<boolean> {
  return dumpEnabled()
}

async function dumpEnabled(): Promise<boolean> {
  if (app.isPackaged) {
    try {
      return (await settingsStore.get()).debugLlmRequests === true
    } catch {
      // Off, not broken: reading settings can fail for reasons that have nothing
      // to do with the request (and whatever failed will report itself where it
      // was read for real). Diagnostics never get to surface an error here.
      return false
    }
  }
  try {
    return (await rawDumpFlag()) !== false
  } catch {
    return true
  }
}

/** dev 分支的三态开关缓存（2026-12-01）：旧实现每个请求、每一拍重试都
 *  readFile + JSON.parse 整个 settings.json——诊断路径上的固定开销，而开关
 *  翻转必然改写 mtime/size，所以（mtimeMs, size）做键既省读又不丢语义。
 *  settings-store 自己的缓存也以 mtime 为键，这里是同一约定。 */
let rawFlagCache: { key: string; value: boolean | null } | null = null
async function rawDumpFlag(): Promise<boolean | null> {
  const st = await stat(SETTINGS_PATH)
  const key = `${st.mtimeMs}:${st.size}`
  if (rawFlagCache && rawFlagCache.key === key) return rawFlagCache.value
  const value = await readRawBooleanFlag('debugLlmRequests')
  rawFlagCache = { key, value }
  return value
}

/** 现行命名 `<stamp>-<id>.request.txt` 的 stamp 就是写入时刻的 ISO（`: .` 换成
 *  `-`）。能用文件名判龄就不必 stat：一次 prune 最多省掉 ~60 次 stat（2026-12-01），
 *  旧代 `.json` 命名（`2025-a-0000` 这类）匹配不上，仍走 stat 兜底。 */
const DUMP_STAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/

function stampMsOf(name: string): number | null {
  const m = DUMP_STAMP_RE.exec(name)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7]))
}

/** Keep the directory bounded by count (capped in REQUESTS — each pruned
 *  request takes its `.response.*` sibling with it, so a transcript never
 *  loses its answer half) and by age (P3-b — swept over every dump file,
 *  including a response whose request was gated off mid-call). */
async function pruneOldest(): Promise<void> {
  const names = (await readdir(LLM_DUMP_DIR)).filter(n => DUMP_NAME_RE.test(n)).sort()
  const now = Date.now()
  for (const name of names) {
    const stamped = stampMsOf(name)
    if (stamped !== null) {
      if (now - stamped > LLM_DUMP_MAX_AGE_MS) await unlink(join(LLM_DUMP_DIR, name)).catch(() => {})
      continue
    }
    try {
      if (now - (await stat(join(LLM_DUMP_DIR, name))).mtimeMs > LLM_DUMP_MAX_AGE_MS) {
        await unlink(join(LLM_DUMP_DIR, name)).catch(() => {})
      }
    } catch { /* the count prune below may have just removed it */ }
  }
  // A request is `.request.txt` (current) or a `.json` that is not a
  // response's (earlier generations).
  const requests = names.filter(n => n.endsWith('.request.txt')
    || (n.endsWith('.json') && !n.endsWith('.response.json')))
  for (let i = 0, excess = requests.length - LLM_DUMP_MAX_FILES; i < excess; i++) {
    const name = join(LLM_DUMP_DIR, requests[i])
    await unlink(name).catch(() => {})
    // The sibling's extension varied across generations — try each rather
    // than guess.
    const stem = name.replace(/(?:\.request)?\.(?:json|txt)$/, '')
    for (const ext of ['.response.txt', '.response.json', '.response.sse']) {
      await unlink(`${stem}${ext}`).catch(() => {})
    }
  }
}

/**
 * Message and tool counts for the log line, so a dump identifies itself without
 * being opened. Shape-tolerant on purpose (both adapters put the history in
 * `messages` and the schemas in `tools`), and the distinction it draws is the
 * load-bearing one: an agent turn has tools, while every one-shot call in the
 * app — title, greeting, memory consolidation, session review — sends two
 * messages and no `tools` key whatsoever. Without this the newest file is
 * usually a memory call, and "where did the tools go?" costs an afternoon.
 * The parse never feeds back into the file, which stays verbatim.
 */
function summarizeBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as { messages?: unknown[]; tools?: unknown[] }
    // PLAN-0.5.3 二追加：图片块计数（images=N）——一见 dump 知道这发带了几张图。
    // 两种 wire 形态都算：Anthropic 的 `type:"image"` 与 OpenAI 的
    // `type:"image_url"`（后者此前漏计，dump 头行会把带图请求报成无图）。
    const images = (body.match(/"type"\s*:\s*"(?:image|image_url)"/g) ?? []).length
    return `msgs=${parsed.messages?.length ?? 0} tools=${parsed.tools?.length ?? 0}${images > 0 ? ` images=${images}` : ''}`
  } catch {
    return 'msgs=? tools=?'
  }
}

/** PLAN-0.5.3 二: image base64 has zero debug value and megabyte bulk — every
 *  vision turn would otherwise write a dump no `jq` session can read and no
 *  diff can align. The DUMP collapses both wire forms' data to a byte-count
 *  marker; the WIRE keeps the real bytes (this runs at dump time only). The
 *  markers are deterministic, so the file's other contract — two dumps diff to
 *  the byte where a prompt prefix diverged — survives intact; a changed image
 *  changes only its own marker line.
 *
 *  Anthropic 的 `data` 只在 `media_type:"image/…"` 之后折叠：`redacted_thinking`
 *  块也带一个 `data` 字段（加密思考原文，同样是大段 base64），泛匹配会把它
 *  改写成 `<image NKB elided>`——既不真实（不是图），又销毁了唯一的调试证据。 */
function collapseImageBase64(body: string): string {
  const kb = (b64: string): string => `${Math.max(1, Math.round((b64.length * 3) / 4 / 1024))}KB`
  return body
    .replace(
      /("media_type":"image\/[^"]*","data":)"([A-Za-z0-9+/=]{512,})"/g,
      (_m, prefix: string, b64: string) => `${prefix}"<image ${kb(b64)} elided>"`
    )
    .replace(/"url":"data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]{512,})"/g, (_m, mt: string, b64: string) => `"url":"data:${mt};base64,<image ${kb(b64)} elided>"`)
}

/** The usage fields the two wire shapes carry — OpenAI-style prompt/completion
 *  naming, Anthropic's input/output naming. Anything else (model content that
 *  happens to echo a "usage" object) is ignored. `cached_tokens` is flattened
 *  out of OpenAI-standard `prompt_tokens_details` — gateways like opencode zen
 *  nest the cache hit count there and carry no top-level form at all. */
const USAGE_KEYS = new Set([
  'prompt_tokens', 'completion_tokens', 'prompt_cache_hit_tokens',
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
])

function usageFieldsOf(parsed: unknown): Record<string, number> {
  // Top-level `usage` is the OpenAI and non-streaming shape; Anthropic's
  // message_start nests it under `message.usage`.
  const obj = parsed as { usage?: unknown; message?: { usage?: unknown } } | null
  const usage = obj?.usage ?? obj?.message?.usage
  if (!usage || typeof usage !== 'object') return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(usage as Record<string, unknown>)) {
    if (typeof v === 'number' && v > 0 && USAGE_KEYS.has(k)) out[k] = v
  }
  const details = (usage as { prompt_tokens_details?: { cached_tokens?: unknown } }).prompt_tokens_details
  if (typeof details?.cached_tokens === 'number' && details.cached_tokens > 0) {
    out.cached_tokens = details.cached_tokens
  }
  return out
}

/**
 * The provider's usage report, read off the response the way each wire shape
 * carries it: a streaming body holds it in `data:` events — Anthropic puts
 * input_tokens in the FIRST event (message_start) and output_tokens in the
 * LAST (message_delta), OpenAI-style streams put both in the final usage
 * chunk — so both ends of the event list are scanned, bounded. A
 * non-streaming body carries it top-level. Returns '' when nothing usable is
 * found and the log line simply omits it. This mirrors what the renderer's
 * `[LLM Cache]` line prints and what the context ring anchors on — the two
 * numbers to eyeball against each other.
 */
export function summarizeResponseUsage(body: string): string {
  const merged: Record<string, number> = {}
  const merge = (text: string): void => {
    try {
      for (const [k, v] of Object.entries(usageFieldsOf(JSON.parse(text)))) merged[k] = v
    } catch { /* not the usage event — that is the common case */ }
  }
  const dataLines = body.split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('data:') && !l.includes('[DONE]'))
    .map(l => l.slice(5).trim())
  if (dataLines.length > 0) {
    for (const line of dataLines.slice(0, 20)) merge(line)
    for (const line of dataLines.slice(-20)) merge(line)
  } else {
    merge(body)
  }
  const input = merged.prompt_tokens ?? merged.input_tokens
  const output = merged.completion_tokens ?? merged.output_tokens
  const cached = merged.prompt_cache_hit_tokens ?? merged.cache_read_input_tokens ?? merged.cached_tokens
  const parts: string[] = []
  if (input !== undefined) parts.push(`in=${input}`)
  if (cached !== undefined) parts.push(`cached=${cached}`)
  if (output !== undefined) parts.push(`out=${output}`)
  return parts.length > 0 ? ` usage=${parts.join(' ')}` : ''
}

/**
 * Record the request exactly as it goes on the wire, to
 * `<DATA_DIR>/logs/llm-requests/<timestamp>-<requestId>.request.txt`.
 *
 * Called after the llm-request hook and after profile headers are merged, so
 * the file is what the provider receives rather than what the engine intended.
 * The body is written verbatim — no envelope, no re-serialization — so
 * `jq .system`, `jq .tools` and `jq '.messages|length'` read the real payload
 * and two dumps can be diffed to find the byte where a prompt prefix diverged.
 * ONE deliberate exception (PLAN-0.5.3 二): image base64 collapses to a
 * deterministic byte-count marker in the dump only — the wire bytes are
 * untouched, and a diff still localizes every other change exactly.
 * Returns the file path, so this call's response dump can pair with it.
 */
export async function dumpLlmRequest(req: LlmRequestDump): Promise<string | null> {
  try {
    if (!req.body || !(await dumpEnabled())) return null
    if (req.agentRole === 'subagent' && !shouldDumpSubagentRequest(req)) return null
    await mkdir(LLM_DUMP_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(LLM_DUMP_DIR, `${stamp}-${req.requestId}.request.txt`)
    await writeFile(file, collapseImageBase64(req.body), 'utf-8')
    console.log(`[LLM Dump] ${file}`)
    console.log(`[LLM Dump] ${req.method} ${req.url} bytes=${req.body.length} ${summarizeBody(req.body)} headers=${JSON.stringify(maskSecrets(req.headers))}`)
    await pruneOldest()
    return file
  } catch (err) {
    // Diagnostics must never take the request path down with them.
    console.warn('[LLM Dump] failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export interface LlmResponseDump {
  requestId: string
  /** This call's request-dump path, when one was written — the response pairs
   *  with it under the same stem (`<stem>.response.txt` instead of minting
   *  its own stamp), so the two files of one call sort together. */
  requestFile?: string | null
  /** HTTP status, or the reason a body never finished ('interrupted'). */
  status: string
  body: string
  truncated?: boolean
  agentRole?: 'main' | 'subagent'
}

/**
 * Record the response exactly as it came back — the verbatim SSE event stream
 * for a streaming call, the plain body for a non-streaming one — next to its
 * request dump, as `<stem>.response.txt` (user ruling 2026-10-08: one
 * extension for both sides; what the body IS — SSE / JSON / an HTML error
 * page — is self-evident from its first lines). Written at the stream's end,
 * or at its failure point, which is when a response dump matters most (an
 * HTTP 400 body or a timed-out partial stream). Like the request dump:
 * verbatim, best-effort, and gated by the same flag so nothing is written
 * when dumping is off.
 */
export async function dumpLlmResponse(dump: LlmResponseDump): Promise<void> {
  try {
    if (!dump.body || !(await dumpEnabled())) return
    // A skipped subagent request has no pairing file — skip its response too
    // rather than leaving an unowned multi-file orphan behind.
    if (dump.agentRole === 'subagent' && !dump.requestFile) return
    await mkdir(LLM_DUMP_DIR, { recursive: true })
    const base = dump.requestFile
      ? dump.requestFile.replace(/(?:\.request)?\.(?:json|txt)$/, '')
      : join(LLM_DUMP_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${dump.requestId}`)
    const file = `${base}.response.txt`
    await writeFile(file, dump.body, 'utf-8')
    console.log(`[LLM Dump] response ${file} status=${dump.status} bytes=${dump.body.length}${dump.truncated ? ' TRUNCATED' : ''}${summarizeResponseUsage(dump.body)}`)
    await pruneOldest()
  } catch (err) {
    console.warn('[LLM Dump] response failed:', err instanceof Error ? err.message : err)
  }
}
