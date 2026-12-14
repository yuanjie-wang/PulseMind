/**
 * 缓存会话亲和（2026-12-13，Pi 对标第三刀）：连接层 opt-in，开启后同会话请求
 * 带上 `x-session-id: <conversationId>`，支持粘性路由的网关（腾讯云 GLM 接入
 * 指南的 X-Session-ID、OpenRouter 等）把请求固定到同一推理实例，提升供应商侧
 * KV / 前缀缓存命中。语义钉四件事：
 *   - 方向是 opt-in（显式 true 才开，与 promptCache 的缺省开相反）；
 *   - 注入点在 applyProfileHeaders —— 与 custom headers 同一处合并，用户手写
 *     的 x-session-id 优先，重试链每次 attempt 从同一份 base 重建所以值稳定；
 *   - 一次性路径（performSimpleFetch）不传 sessionId，不会凭空获得会话头；
 *   - 设置面：normalize/materialize/disk-strip 与供应商编辑区开关。
 */
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { applyProfileHeaders } from '../src/main/ipc/api-proxy.handler'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const HOME = process.env.HOME as string
const SETTINGS_PATH = join(HOME, '.pulsemind', 'settings.json')

// settings-store serves an mtime cache — bump the stamp on every write so a
// same-millisecond rewrite is never served stale.
let clockTick = 0
function writeFixture(providers: unknown[]): void {
  mkdirSync(join(HOME, '.pulsemind'), { recursive: true })
  writeFileSync(SETTINGS_PATH, JSON.stringify({ activeProfileId: 'model_glm', providers }), 'utf-8')
  const stamp = new Date(Date.now() + ++clockTick * 1000)
  utimesSync(SETTINGS_PATH, stamp, stamp)
}

const glmProvider = (extra: Record<string, unknown> = {}) => ({
  name: 'GLM',
  apiFormat: 'openai',
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: 'sk-glm',
  models: [{ id: 'model_glm', model: 'glm-5', name: 'glm-5' }],
  ...extra,
})

beforeEach(() => writeFixture([glmProvider()]))

describe('x-session-id 注入', () => {
  it('off by default: no header without the opt-in flag', async () => {
    const merged = await applyProfileHeaders({ Authorization: 'Bearer sk' }, { profileId: 'model_glm', sessionId: 'conv_1' })
    expect(merged?.['x-session-id']).toBeUndefined()
  })

  it('opt-in: an explicit true injects the conversation id', async () => {
    writeFixture([glmProvider({ sessionAffinity: true })])
    const merged = await applyProfileHeaders({ Authorization: 'Bearer sk' }, { profileId: 'model_glm', sessionId: 'conv_1' })
    expect(merged?.['x-session-id']).toBe('conv_1')
  })

  it('explicit false stays off (direction opposite to promptCache)', async () => {
    writeFixture([glmProvider({ sessionAffinity: false })])
    const merged = await applyProfileHeaders({ Authorization: 'Bearer sk' }, { profileId: 'model_glm', sessionId: 'conv_1' })
    expect(merged?.['x-session-id']).toBeUndefined()
  })

  it('no sessionId (one-shot path) never mints the header', async () => {
    writeFixture([glmProvider({ sessionAffinity: true })])
    const merged = await applyProfileHeaders({ Authorization: 'Bearer sk' }, { profileId: 'model_glm' })
    expect(merged?.['x-session-id']).toBeUndefined()
  })

  it('a user-written x-session-id wins, case-insensitively', async () => {
    writeFixture([glmProvider({ sessionAffinity: true, headers: { 'X-Session-ID': 'sticky-by-user' } })])
    const merged = await applyProfileHeaders({ Authorization: 'Bearer sk' }, { profileId: 'model_glm', sessionId: 'conv_1' })
    expect(merged?.['X-Session-ID']).toBe('sticky-by-user')
    expect(merged?.['x-session-id']).toBeUndefined()
  })

  it('the flag still resolves through the URL when no profileId is given', async () => {
    writeFixture([glmProvider({ sessionAffinity: true })])
    const merged = await applyProfileHeaders(
      { Authorization: 'Bearer sk' },
      { url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', sessionId: 'conv_url' },
    )
    expect(merged?.['x-session-id']).toBe('conv_url')
  })

  it('an explicit profileId wins over the URL match (non-affinity provider stays clean)', async () => {
    writeFixture([
      glmProvider({ sessionAffinity: true }),
      {
        name: 'Other',
        apiFormat: 'openai',
        baseURL: 'https://other.example/v1',
        apiKey: 'sk-other',
        models: [{ id: 'model_other', model: 'other', name: 'other' }],
      },
    ])
    const merged = await applyProfileHeaders(
      { Authorization: 'Bearer sk' },
      { profileId: 'model_other', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', sessionId: 'conv_1' },
    )
    expect(merged?.['x-session-id']).toBeUndefined()
  })

  it('a mergeProfileHeaders=false caller never gets affinity headers', async () => {
    writeFixture([glmProvider({ sessionAffinity: true })])
    const merged = await applyProfileHeaders(
      { Authorization: 'Bearer sk' },
      { mergeProfileHeaders: false, profileId: 'model_glm', sessionId: 'conv_1' },
    )
    expect(merged?.['x-session-id']).toBeUndefined()
  })
})

describe('设置存储：归一、物化与落盘剥离', () => {
  it('normalizeProviders keeps only an explicit true', () => {
    const src = read('src/main/storage/settings-store.ts')
    expect(src).toContain('sessionAffinity: p.sessionAffinity === true ? true : undefined')
  })

  it('materializeProfiles carries the provider flag onto every model view', () => {
    const src = read('src/main/storage/settings-store.ts')
    expect(src).toContain('sessionAffinity: provider.sessionAffinity,')
  })

  it('a model entry carrying the connection-level key is stripped on save', () => {
    const src = read('src/main/storage/settings-store.ts')
    expect(src).toMatch(/MODEL_DISK_STRIP_KEYS = new Set\(\[[^\]]*'sessionAffinity'\]\)/)
  })

  it('the settings type documents the opt-in direction', () => {
    const src = read('src/shared/types/settings.ts')
    expect(src).toContain('sessionAffinity?: boolean')
    expect(src).toContain('显式 true 才注入')
  })
})

describe('接线：消费点与设置面', () => {
  it('performLlmStream forwards the session id; the one-shot fetch path does not', () => {
    const src = read('src/main/ipc/api-proxy.handler.ts')
    expect(src).toContain('applyProfileHeaders(options.headers, { profileId: options.profileId, url, sessionId: options.sessionId })')
    // performSimpleFetch's call site must not grow a sessionId.
    const simple = src.slice(src.indexOf('mergedHeaders2 = await applyProfileHeaders('))
    const call = simple.slice(0, simple.indexOf(')') + 1)
    expect(call).not.toContain('sessionId')
  })

  it('the provider editor renders the switch (both API formats)', () => {
    const src = read('src/renderer/src/components/settings/LlmSettings.tsx')
    expect(src).toContain("t('settingsDrawer.sessionAffinity')")
    expect(src).toContain('checked={draftProvider.sessionAffinity === true}')
    expect(src).toContain('sessionAffinity: v ? true : undefined')
  })

  it('i18n carries the label and hint in both locales', () => {
    for (const locale of ['zh', 'en']) {
      const src = read(`src/renderer/src/i18n/locales/${locale}.ts`)
      expect(src).toMatch(/^\s{4}sessionAffinity: /m)
      expect(src).toMatch(/^\s{4}sessionAffinityHint:/m)
    }
  })
})
