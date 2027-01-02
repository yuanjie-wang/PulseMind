// ── agent.http.fetch（2026-12-31, OpenCode 2.7「webfetch 并入 Code Mode」同款）──
// 出网进脚本:facade 的 http.fetch 走 ScriptServices.fetchText → 生产接线
// performSimpleFetch——与独立 webfetch 工具同一条通道(SSRF 校验/50MB 帽/默认
// 30s 超时可调)。三层钉:
//   - facade 行为(纯模块+注入 services): 成功返文本/失败 throw/opts 透传/
//     方法归一/空 url 拒绝/计数进 opCount;
//   - 真 vm 里的端到端: runScriptCode 里 await agent.http.fetch(...);
//   - 接线扫描: service 只转发 performSimpleFetch 且无第二条网络路径;
//     facade 保持纯(不 import api-proxy); 文档/签名/清单里 agent.http 在册。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createScriptFacade, type ScriptServices } from '../src/main/script/facade'
import { runScriptCode } from '../src/main/script/kernel'

function baseServices(overrides?: Partial<ScriptServices>): ScriptServices {
  return {
    readFile: async () => null,
    writeFile: async () => ({ success: true }),
    editFile: async () => ({ success: true, replacements: 1 }),
    listDir: async () => ({ entries: [] }),
    fileStat: async () => null,
    searchWorkspace: async () => ({ ok: true, lines: [] }),
    findFiles: async () => ({ ok: true, paths: [], truncated: false }),
    executeCommand: async () => '',
    executeBackground: async () => ({ pid: 1, processId: 'p1' }),
    execLogs: async () => null,
    execKill: async () => true,
    execList: async () => [],
    gitInvoke: async () => ({}),
    fetchText: async () => 'ok-body',
    browserExecute: async () => ({ ok: true }),
    mcpListServers: () => [],
    mcpCallTool: async () => ({ success: true, result: {} }),
    workspaceDir: () => '/ws',
    ...overrides,
  }
}

function build(services: ScriptServices) {
  return createScriptFacade({
    scopeId: 'test',
    noteWrite: () => {},
    noteRead: () => {},
    emitImage: () => {},
    services,
  })
}

describe('agent.http.fetch — facade 行为', () => {
  it('returns the response body text', async () => {
    const calls: unknown[] = []
    const f = build(baseServices({
      fetchText: async (url, opts) => { calls.push([url, opts]); return '{"items":[1,2]}' },
    }))
    const agent = f.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
    await expect(agent.http.fetch('https://example.com/api.json')).resolves.toBe('{"items":[1,2]}')
    expect(calls).toEqual([['https://example.com/api.json', { method: 'GET' }]])
  })

  it('normalizes the method and forwards headers/body/timeoutMs verbatim', async () => {
    const calls: unknown[] = []
    const f = build(baseServices({
      fetchText: async (url, opts) => { calls.push([url, opts]); return 'done' },
    }))
    const agent = f.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
    await agent.http.fetch('https://example.com/x', {
      method: 'post',
      headers: { Authorization: 'Bearer t' },
      body: '{"a":1}',
      timeoutMs: 90_000,
    })
    expect(calls[0]).toEqual([
      'https://example.com/x',
      { method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{"a":1}', timeoutMs: 90_000 },
    ])
  })

  it('null from the channel (SSRF-blocked / timeout / over 50MB / HTTP error) → throws with the reason hint', async () => {
    const f = build(baseServices({ fetchText: async () => null }))
    const agent = f.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
    await expect(agent.http.fetch('http://127.0.0.1/secret')).rejects.toThrow(/抓取失败/)
    await expect(agent.http.fetch('http://127.0.0.1/secret')).rejects.toThrow(/SSRF/)
  })

  it('rejects an empty url without touching the channel', async () => {
    let touched = false
    const f = build(baseServices({ fetchText: async () => { touched = true; return 'x' } }))
    const agent = f.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
    await expect(agent.http.fetch('   ')).rejects.toThrow('url is required')
    expect(touched).toBe(false)
  })

  it('counts toward opCount (the ROI footer must see the script working, not just sleeping)', async () => {
    const f = build(baseServices())
    const agent = f.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
    await agent.http.fetch('https://example.com')
    expect(f.opCount()).toBe(1)
  })
})

describe('真 vm 里的 agent.http.fetch', () => {
  it('the sandbox script can await it and return the body; console.log path works too', async () => {
    const f = build(baseServices({ fetchText: async (url) => `body:${url}` }))
    const r = await runScriptCode(
      { code: `const t = await agent.http.fetch('https://example.com/a'); return t` },
      { create: () => f },
    )
    expect(r.error).toBeUndefined()
    expect(r.result).toContain('body:https://example.com/a')
    // 一次 http.fetch = 一次 facade 调用 → ROI 脚注随之出现(opCount 遥测覆盖到 http)
    expect(r.result).toContain('[script] 本次只执行了 1 个操作')
  })
})

// ── wiring scans ──

const REPO = process.cwd()
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8')

describe('same channel as the standalone webfetch tool — the parity contract', () => {
  it('service.ts forwards to performSimpleFetch (the SSRF-validated fetcher the webfetch route uses)', () => {
    const svc = read('src/main/script/service.ts')
    expect(svc).toMatch(/import \{ performSimpleFetch \} from '\.\.\/ipc\/api-proxy\.handler'/)
    expect(svc).toMatch(/fetchText: \(url, opts\) => performSimpleFetch\(url, \{ method: opts\?\.method, headers: opts\?\.headers, body: opts\?\.body, timeoutMs: opts\?\.timeoutMs \}\)/)
    // 独立 webfetch 的 renderer 执行器走的是同一个 apiFetch seam；主进程 host 侧
    // 也绑 performSimpleFetch——三处一条通道，不同道就破「同门」。
    expect(read('src/main/agent/main-host.ts')).toMatch(/apiFetch: .*performSimpleFetch\(url, options \?\? \{\}\)/)
  })

  it('facade.ts stays PURE — no api-proxy / network import in the pure module', () => {
    const facade = read('src/main/script/facade.ts')
    expect(facade).not.toMatch(/from '\.\.\/ipc\/api-proxy/)
    expect(facade).not.toMatch(/from 'node:net'|from 'undici'|node:https?/)
  })

  it('performSimpleFetch accepts timeoutMs (default 30s, clamped 1s–300s)', () => {
    const h = read('src/main/ipc/api-proxy.handler.ts')
    expect(h).toMatch(/timeoutMs\?: number/)
    expect(h).toMatch(/Math\.min\(Math\.max\(Math\.round\(options\.timeoutMs \?\? 30_000\), 1_000\), 300_000\)/)
  })

  it('the facade grows no second approval surface: no approval/card logic in the http arm', () => {
    const facade = read('src/main/script/facade.ts')
    const at = facade.indexOf("'agent.http'")
    expect(at).toBeGreaterThan(-1)
    const arm = facade.slice(Math.max(0, at - 600), at)
    expect(arm).not.toMatch(/approval|requireApproval|notify/i)
  })
})

describe('docs + signatures + manifest carry agent.http', () => {
  const doc = read('src/main/script/documentation.ts')
  const sig = read('src/main/script/signatures.ts')
  const facade = read('src/main/script/facade.ts')

  it('a lookup document exists and the included safety doc names the channel', () => {
    expect(doc).toContain('## agent.http (lookup)')
    expect(doc).toMatch(/name: 'http', title: 'agent\.http', mode: 'lookup'/)
    expect(doc).toMatch(/Network egress is agent\.http\.fetch/)
    expect(doc).toMatch(/SSRF/)
    // documentationText 的域清单跟上
    expect(doc).toContain('agent.workspace / agent.shell / agent.git / agent.http / agent.mcp')
  })

  it('the signature table has http.fetch (the drift pin walks the real facade)', () => {
    expect(sig).toMatch(/'http\.fetch': \{/)
    expect(sig).toMatch(/'workspace'\|'shell'\|'git'\|'http'\|'mcp'\|'patterns'\|'recipes'/)
  })

  it('the kernel capability manifest stays walk-derived (no hand-written http line to drift)', () => {
    // describeScriptCapabilities walks the REAL facade — asserting we did NOT
    // hand-edit a manifest string for http: the manifest must not hardcode it.
    const kernel = read('src/main/script/kernel.ts')
    expect(kernel).not.toMatch(/agent\.http\.fetch/)
    // but the arm is on the agent object under `http:`
    expect(facade).toMatch(/^\s+http: pxHttp,/m)
    expect(facade).toMatch(/const pxHttp = telemetry\(http, 'agent\.http'\)/)
    expect(facade).toMatch(/'agent\.http',/)
  })
})
