// ── llm-request 钩子开关的 profile 解析（2026-12-16，user 实报）──
// 「non-streaming 的调用没有看【Hooks 脚本】这个开关」：门禁此前只认显式
// profileId，而两条 non-streaming 通路（OpenAIAdapter / AnthropicAdapter 的
// callNonStreaming → performLlmStream / performSimpleFetch）从不携带
// profileId——模型上显式 `llmHookEnabled: false` 的钩子照跑不误。门禁解析
// 现在与 applyProfileHeaders 同序：显式 profileId → URL 归属（最长 baseURL
// 胜，body.model 消歧同供应商多模型条目）→ 活动模型。
//
// 钉子三层：
//   1. 单元：真 settings.json + 真 hook 脚本（临时 HOME，生产的加载器）——
//      URL+model 命中关停 / 兄弟模型不受牵连 / 活动模型兜底 / 显式
//      profileId 仍优先 / 未知 profileId 落回 URL 归属；
//   2. context.profileId：解析出的模型 id 进 hook context（one-shot 此前恒
//      缺席，脚本看不出请求属于哪个模型）；
//   3. 接线扫描：门禁与 header 合并同调唯一解析序（resolveRequestProfile，
//      request-profile.ts 持有本体——解析序单源，不再可能长出强弱两份）。

import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyLlmRequestHook } from '../src/main/llm-hook'
import { resolveRequestProfile } from '../src/main/llm/request-profile'
import type { LlmProfile } from '../src/shared/types/settings'

const HOME = process.env.HOME as string
const PM_DIR = join(HOME, '.pulsemind')
const SETTINGS_PATH = join(PM_DIR, 'settings.json')
const HOOK_PATH = join(PM_DIR, 'hooks', 'llm-request.js')

// settingsStore 按 mtime 缓存——每次写完设置拨动，下一次 get() 才会重读。
let clockTick = 0
function bumpMtime(path: string): void {
  const stamp = new Date(Date.now() + ++clockTick * 1000)
  utimesSync(path, stamp, stamp)
}

interface ProviderFixture {
  id: string
  name: string
  apiFormat: 'openai' | 'anthropic'
  baseURL: string
  apiKey: string
  models: Array<{ id: string; model: string; llmHookEnabled?: boolean }>
}

function writeSettings(providers: ProviderFixture[], activeProfileId: string): void {
  mkdirSync(PM_DIR, { recursive: true })
  writeFileSync(SETTINGS_PATH, JSON.stringify({ activeProfileId, providers }), 'utf-8')
  bumpMtime(SETTINGS_PATH)
}

// hook 脚本把收到的 context 记到全局——require 与测试同进程，全局可达。
const HOOK_OBSERVER = `
module.exports = async (ctx) => {
  const ctxs = (globalThis.__hookGateCtxs = globalThis.__hookGateCtxs || [])
  ctxs.push(ctx)
}
`

function hookCtxs(): Array<Record<string, unknown>> {
  return ((globalThis as { __hookGateCtxs?: Array<Record<string, unknown>> }).__hookGateCtxs ?? [])
}

beforeAll(() => {
  delete (globalThis as { __hookGateCtxs?: unknown[] }).__hookGateCtxs
  mkdirSync(join(PM_DIR, 'hooks'), { recursive: true })
  writeFileSync(HOOK_PATH, HOOK_OBSERVER, 'utf-8')
  bumpMtime(HOOK_PATH)
})

afterAll(() => {
  rmSync(HOOK_PATH, { force: true })
})

// ── 1. 单元：无 profileId 的请求按 URL 归属 + body.model 查开关 ─────────

describe('hook gate resolves the profile without a profileId', () => {
  const PROV_M: ProviderFixture = {
    id: 'prov_m', name: 'M', apiFormat: 'openai',
    baseURL: 'https://prov-m.example/v1', apiKey: 'sk-m',
    models: [
      { id: 'model_off', model: 'm-off', llmHookEnabled: false },
      { id: 'model_on', model: 'm-on' },
    ],
  }
  const URL_M = 'https://prov-m.example/v1/chat/completions'

  it('one-shot to a switch-off model is skipped via URL ownership + body.model', async () => {
    writeSettings([PROV_M], 'model_on')
    const before = hookCtxs().length
    await applyLlmRequestHook(URL_M, {}, JSON.stringify({ model: 'm-off', messages: [] }), { requestId: 'gate_1' })
    expect(hookCtxs().length).toBe(before) // 钩子没跑
  })

  it('the sibling model on the same provider still runs the hook — and ctx carries the resolved id', async () => {
    writeSettings([PROV_M], 'model_on')
    const before = hookCtxs().length
    await applyLlmRequestHook(URL_M, {}, JSON.stringify({ model: 'm-on', messages: [] }), { requestId: 'gate_2' })
    expect(hookCtxs().length).toBe(before + 1)
    const ctx = hookCtxs().at(-1) as Record<string, unknown>
    // 解析出的模型 id 进 context：one-shot 此前 profileId 恒缺席
    expect(ctx.profileId).toBe('model_on')
  })

  it('a body without model falls back to the URL-owned entry (longest baseURL wins)', async () => {
    writeSettings([PROV_M], 'model_on')
    const before = hookCtxs().length
    await applyLlmRequestHook(URL_M, {}, '{"messages":[]}', { requestId: 'gate_3' })
    // URL 只能定位供应商：两个模型条目一关一开时取设置序第一个命中者
    // （model_off 在前）——关停生效。
    expect(hookCtxs().length).toBe(before)
  })

  it('unmatched URL falls back to the ACTIVE model\'s switch', async () => {
    const provZ: ProviderFixture = {
      id: 'prov_z', name: 'Z', apiFormat: 'anthropic',
      baseURL: 'https://prov-z.example/v1', apiKey: 'sk-z',
      models: [{ id: 'model_z', model: 'm-z', llmHookEnabled: false }],
    }
    const URL_NOWHERE = 'https://nowhere-else.example/v1/chat/completions'
    writeSettings([PROV_M, provZ], 'model_z')
    const before = hookCtxs().length
    await applyLlmRequestHook(URL_NOWHERE, {}, '{"model":"m-x"}', { requestId: 'gate_4' })
    expect(hookCtxs().length).toBe(before) // 活动模型关停 → 跳过

    // 活动模型换回开（llmHookEnabled 缺席 = 缺省开，升级兼容）→ 照跑
    writeSettings([PROV_M, provZ], 'model_on')
    const before2 = hookCtxs().length
    await applyLlmRequestHook(URL_NOWHERE, {}, '{"model":"m-x"}', { requestId: 'gate_5' })
    expect(hookCtxs().length).toBe(before2 + 1)
  })

  it('explicit profileId still wins; an UNKNOWN one falls through to URL ownership', async () => {
    writeSettings([PROV_M], 'model_on')
    // 显式且已知：即使 URL 归属会命中开着的兄弟模型，也按显式 id 的开关
    const before = hookCtxs().length
    await applyLlmRequestHook(URL_M, {}, '{"model":"m-on"}', { requestId: 'gate_6', profileId: 'model_off' })
    expect(hookCtxs().length).toBe(before)

    // 显式但未知（profile 已删等）：落回 URL 归属，关停仍生效
    const before2 = hookCtxs().length
    await applyLlmRequestHook(URL_M, {}, '{"model":"m-off"}', { requestId: 'gate_7', profileId: 'ghost' })
    expect(hookCtxs().length).toBe(before2)
  })
})

// ── 2. 解析序纯函数：唯一顺序直接钉在它生活的地方 ──────────────────────

function profile(id: string, baseURL: string, model: string, extra?: Partial<LlmProfile>): LlmProfile {
  return { id, name: id, baseURL, model, maxTokens: 4096, ...extra }
}

describe('resolveRequestProfile — the ONE order', () => {
  const settings = {
    activeProfileId: 'active_m',
    profiles: [
      profile('short_m', 'https://host.example', 'm-s'),
      profile('long_m', 'https://host.example/v1', 'm-l'),
      profile('other_m', 'https://other.example/v1', 'm-o', { llmHookEnabled: false }),
      profile('active_m', 'https://active.example/v1', 'm-a'),
    ],
  }
  const URL_L = 'https://host.example/v1/chat/completions'

  it('explicit profileId wins outright; an unknown one falls through to the URL', () => {
    expect(resolveRequestProfile(settings, { profileId: 'other_m', url: URL_L })?.id).toBe('other_m')
    expect(resolveRequestProfile(settings, { profileId: 'ghost', url: URL_L })?.id).toBe('long_m')
  })

  it('URL ownership picks the LONGEST baseURL; body.model disambiguates same-host entries', () => {
    expect(resolveRequestProfile(settings, { url: URL_L })?.id).toBe('long_m')
    expect(resolveRequestProfile(settings, { url: URL_L, bodyModel: 'm-s' })?.id).toBe('short_m')
    // model 不属于该 host 的任何条目 → 落回 URL 首选，不乱认
    expect(resolveRequestProfile(settings, { url: URL_L, bodyModel: 'm-x' })?.id).toBe('long_m')
  })

  it('unmatched URL falls back to the active model; nothing at all resolves to undefined', () => {
    expect(resolveRequestProfile(settings, { url: 'https://nowhere.example/v1/c' })?.id).toBe('active_m')
    expect(resolveRequestProfile({ activeProfileId: 'active_m', profiles: [] }, { url: URL_L })).toBeUndefined()
  })
})

// ── 3. 接线扫描 ────────────────────────────────────────────────────────

const hookSrc = readFileSync(join(__dirname, '../src/main/llm-hook.ts'), 'utf-8')
const proxySrc = readFileSync(join(__dirname, '../src/main/ipc/api-proxy.handler.ts'), 'utf-8')
const policySrc = readFileSync(join(__dirname, '../src/main/llm/request-profile.ts'), 'utf-8')

describe('wiring scans', () => {
  it('both consumers route through the ONE resolveRequestProfile (no inline resolution left)', () => {
    expect(policySrc).toContain('export function resolveRequestProfile')
    // 唯一解析序的本体：显式 → URL 归属（body.model 消歧）→ 活动模型
    expect(policySrc).toMatch(/\.filter\(\(p\) => urlMatchesProfileBaseURL\(hint\.url!, p\.baseURL/)
    expect(policySrc).toMatch(/p\.model === hint\.bodyModel/)
    expect(policySrc).toMatch(/settings\.activeProfileId/)
    // header 合并与钩子门禁同调——这两行是防再次分叉的主钉
    expect(proxySrc).toMatch(/resolveRequestProfile\(settings, \{ profileId: opts\.profileId, url: opts\.url \}\)/)
    expect(hookSrc).toMatch(/resolveRequestProfile\(settings, \{\s*profileId: opts\.profileId,\s*url,\s*bodyModel: bodyModelOf\(parsedBody\),\s*\}\)/)
    // 行内解析不得回流：两个消费方都不再内联 filter/兜底
    expect(proxySrc).not.toMatch(/\.filter\(\(p\) => urlMatchesProfileBaseURL/)
    expect(hookSrc).not.toMatch(/\.filter\(\(p\) => urlMatchesProfileBaseURL/)
    expect(hookSrc).not.toMatch(/p\.id === settings\.activeProfileId/)
    // 解析出的模型 id 进 hook context（one-shot 的 profileId 不再恒缺席）
    expect(hookSrc).toMatch(/profileId: opts\.profileId \?\? profile\?\.id/)
  })

  it('the URL-ownership predicate stays single-source (api-proxy re-exports, no duplicate body)', () => {
    expect(policySrc).toContain('export function urlMatchesProfileBaseURL')
    expect(proxySrc).toMatch(/export \{ urlMatchesProfileBaseURL \}/)
    expect(proxySrc).not.toContain('export function urlMatchesProfileBaseURL')
  })
})
