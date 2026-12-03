// ── llm-request hook 逐次重试重跑（2026-12-01，user「每次网络请求重试，都重新
//    经过 llm-request 脚本」）──
// 一轮逻辑请求 = 同一 requestId；每次 HTTP 层退避重试都重新经过 hook（不是
// 复用第一拍的产物）。四个钉子：
//   1. hook 逐拍收到 attempt/retryReason/lastStatus（首拍只有 attempt: 0，
//      两个失败字段缺席而不是 undefined）；
//   2. 每拍从同一份未 hook 的基请求出发——hook 往 body 里追加标记，第二拍是
//      "1" 而不是 "01"（拿上一拍输出当基就会叠乘）；
//   3. 线上字节跟着逐拍输出走（第二拍的 x-attempt 头 / marker 真的变了）；
//   4. dump 只在 payload 变化时新增文件——hook 不动字节时一轮重试仍只有一份
//      请求 dump，改字节时逐拍各一份。
// 真 HTTP 服务器直驱真传输层（retry-status-codes 先例）；第一拍 500 之后的
// 5s 退避是传输层自己的节拍，不做假时钟。

import { createServer, type Server } from 'node:http'
import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { performLlmStream, performSimpleFetch } from '../src/main/ipc/api-proxy.handler'
import { LLM_DUMP_DIR } from '../src/main/llm/request-dump'

const PM_DIR = join(process.env.HOME as string, '.pulsemind')
const HOOK_PATH = join(PM_DIR, 'hooks', 'llm-request.js')
const SETTINGS_PATH = join(PM_DIR, 'settings.json')

// llm-hook / settings-store 都按 mtimeMs 缓存——同一毫秒连写两份会撞缓存，逐次拨动。
let clockTick = 0
function bumpMtime(path: string): void {
  const stamp = new Date(Date.now() + ++clockTick * 1000)
  utimesSync(path, stamp, stamp)
}

function writeHook(source: string): void {
  mkdirSync(join(PM_DIR, 'hooks'), { recursive: true })
  writeFileSync(HOOK_PATH, source, 'utf-8')
  bumpMtime(HOOK_PATH)
}

/** SSRF 门：私网地址只放行「与 activeProfile baseURL 同主机」，指到本地服务器。 */
function writeSettings(baseURL: string): void {
  mkdirSync(PM_DIR, { recursive: true })
  writeFileSync(SETTINGS_PATH, JSON.stringify({
    activeProfileId: 'model_x',
    providers: [{
      id: 'prov_x', name: 'P', apiFormat: 'openai', baseURL, apiKey: 'sk-x',
      models: [{ id: 'model_x', model: 'm' }],
    }],
  }), 'utf-8')
  bumpMtime(SETTINGS_PATH)
}

// 每拍往 body 里**追加**自己的 attempt 号：基请求不带 marker，若实现错误地把
// 上一拍的 hook 输出当下一拍的基，第二拍会得到 "01" 而不是 "1"。
const HOOK_PREFIXER = `
module.exports = async (ctx) => {
  const ctxs = (globalThis.__retryCtxs = globalThis.__retryCtxs || [])
  ctxs.push(ctx)
  const body = typeof ctx.body === 'string' ? JSON.parse(ctx.body) : ctx.body
  return {
    headers: { ...ctx.headers, 'x-attempt': String(ctx.attempt) },
    body: { ...body, marker: (body.marker ?? '') + String(ctx.attempt) },
  }
}
`

// 只观察、不改字节：dump 去重臂要求一轮重试仍只留一份请求 dump。
const HOOK_NOOP = `
module.exports = async (ctx) => {
  const ctxs = (globalThis.__retryCtxs = globalThis.__retryCtxs || [])
  ctxs.push(ctx)
}
`

interface SeenRequest { body: string; headers: Record<string, string | string[] | undefined> }
const seen: SeenRequest[] = []
let responses: Array<{ status: number; body?: string }> = []
let server: Server | null = null
let base = ''

const SSE_OK = 'data: {"ok":true}\n\ndata: [DONE]\n\n'

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ body, headers: req.headers })
      const r = responses.shift() ?? { status: 500 }
      res.writeHead(r.status, { 'content-type': 'application/json' })
      res.end(r.body ?? '')
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  rmSync(HOOK_PATH, { force: true })
})

beforeEach(() => {
  seen.length = 0
  delete (globalThis as { __retryCtxs?: unknown[] }).__retryCtxs
})

function runStream(requestId: string): Promise<{ done: boolean; errors: string[] }> {
  return new Promise((resolve) => {
    const acc = { done: false, errors: [] as string[] }
    const settle = (): void => resolve(acc)
    void performLlmStream(requestId, `${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    }, {
      onError: (m) => { acc.errors.push(m); settle() },
      onRetry: () => {},
      onChunk: () => {},
      onDone: () => { acc.done = true; settle() },
    }, new AbortController())
  })
}

function retryCtxs(): Array<Record<string, unknown>> {
  return ((globalThis as { __retryCtxs?: Array<Record<string, unknown>> }).__retryCtxs ?? [])
}

function requestDumpsFor(requestId: string): string[] {
  try {
    return readdirSync(LLM_DUMP_DIR).filter((n) => n.includes(requestId) && n.endsWith('.request.txt'))
  } catch {
    return []
  }
}

describe('llm-request hook runs again on every HTTP retry', () => {
  it('re-runs the hook per attempt with attempt/retryReason/lastStatus and one requestId', { timeout: 30_000 }, async () => {
    responses = [{ status: 500 }, { status: 200, body: SSE_OK }]
    writeSettings(base)
    writeHook(HOOK_PREFIXER)

    const result = await runStream('api_retry_ctx')

    expect(result.done).toBe(true)
    expect(result.errors).toHaveLength(0)
    expect(seen).toHaveLength(2)

    const ctxs = retryCtxs()
    expect(ctxs).toHaveLength(2)
    // 同一逻辑请求：requestId 跨重试不变。
    expect(ctxs[0].requestId).toBe('api_retry_ctx')
    expect(ctxs[1].requestId).toBe('api_retry_ctx')

    // 首拍：只有 attempt: 0，失败字段缺席（不是 undefined）。
    expect(ctxs[0].attempt).toBe(0)
    expect('retryReason' in ctxs[0]).toBe(false)
    expect('lastStatus' in ctxs[0]).toBe(false)

    // 第二拍：带上一拍的失败信息。
    expect(ctxs[1].attempt).toBe(1)
    expect(ctxs[1].retryReason).toBe('HTTP 500')
    expect(ctxs[1].lastStatus).toBe(500)

    // 线上字节跟着逐拍输出走，且基请求不叠乘（marker 是 "1"，不是 "01"）。
    expect(JSON.parse(seen[0].body).marker).toBe('0')
    expect(JSON.parse(seen[1].body).marker).toBe('1')
    expect(seen[0].headers['x-attempt']).toBe('0')
    expect(seen[1].headers['x-attempt']).toBe('1')
    // 身份三元组照旧只进 context，不进线上字节。
    expect(seen[1].body).not.toContain('api_retry_ctx')
  })

  it('keeps ONE request dump when the hook leaves the bytes untouched', { timeout: 30_000 }, async () => {
    responses = [{ status: 500 }, { status: 200, body: SSE_OK }]
    writeSettings(base)
    writeHook(HOOK_NOOP)

    const result = await runStream('api_retry_dedupe')

    expect(result.done).toBe(true)
    expect(seen).toHaveLength(2)
    expect(retryCtxs()).toHaveLength(2)
    expect(requestDumpsFor('api_retry_dedupe')).toHaveLength(1)
  })

  it('writes one dump per payload when the hook changes the request per attempt', { timeout: 30_000 }, async () => {
    responses = [{ status: 500 }, { status: 200, body: SSE_OK }]
    writeSettings(base)
    writeHook(HOOK_PREFIXER)

    const result = await runStream('api_retry_dumps')

    expect(result.done).toBe(true)
    expect(seen).toHaveLength(2)
    expect(requestDumpsFor('api_retry_dumps')).toHaveLength(2)
  })

  // 第二条漏斗同样逐拍重跑：一次性（非流式）调用走 performSimpleFetch。
  // hook 的 requestId 是唯一的 `simple-<uuid>`（= dump 文件名的同一 id），
  // 跨重试不变——不是旧的字面量 'simple'。
  it('re-runs the hook per retry on the simple (non-streaming) funnel too', { timeout: 30_000 }, async () => {
    responses = [{ status: 500 }, { status: 200, body: '{"ok":true}' }]
    writeSettings(base)
    writeHook(HOOK_PREFIXER)

    const text = await performSimpleFetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      withProfileHeaders: true,
    })

    expect(text).toBe('{"ok":true}')
    expect(seen).toHaveLength(2)
    const ctxs = retryCtxs()
    expect(ctxs).toHaveLength(2)
    const simpleId = ctxs[0].requestId as string
    expect(simpleId).toMatch(/^simple-[0-9a-f]{8}$/)
    expect(ctxs[1].requestId).toBe(simpleId)
    expect(ctxs[0].attempt).toBe(0)
    expect('retryReason' in ctxs[0]).toBe(false)
    expect(ctxs[1].attempt).toBe(1)
    expect(ctxs[1].retryReason).toBe('HTTP 500')
    expect(ctxs[1].lastStatus).toBe(500)
    // hook 看到的 id 与 dump 文件名同源，能对得上（逐拍改写 → 两拍各一份）。
    expect(requestDumpsFor(simpleId)).toHaveLength(2)
    // 逐拍改写同样作用在简单漏斗的线上字节上。
    expect(JSON.parse(seen[0].body).marker).toBe('0')
    expect(JSON.parse(seen[1].body).marker).toBe('1')
  })
})
