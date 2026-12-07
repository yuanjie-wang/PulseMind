// @vitest-environment jsdom
/**
 * 终端额度错误（2026-12-07，user「把前两个做了」）。
 *
 * 背景：【测试创建计划工具】会话看起来「卡死」——GLM 网关回
 * `{"error":{"code":"1308","message":"已达到 5 小时的使用上限。…17:27:22 重置。"}}`，
 * api-proxy 按 429 默认重试 20 轮 ≈ 5 分钟才把错误浮出来；子代理、主代理、以及
 * 主代理「处理失败」的下一步请求各付一次，整条链像死了一样，界面上也没有任何
 * 解释。两刀：
 *   ① 重试门：官方额度是终端态（重置时钟在供应商手里），克隆响应体探一眼，
 *      命中 parseQuotaError 就立即交回响应——不再退避 20 轮。
 *   ② 错误卡：ErrorDisplay 按同一判据换专属标题 + 提示，收起重试按钮；
 *      代理侧把错误消息洗成人话（不再把原始 JSON 倒进转录）。
 *
 * 判据唯一源 shared/quota-errors.ts：重试门与卡片共用，两边不可能各说各话。
 * 纯解析真驱动；代理门用真实本地 HTTP 服务端实测「只打一次」；卡片用
 * renderToStaticMarkup 断言标题/提示/按钮形态与双语文案。
 */
import React from 'react'
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseQuotaError, isQuotaExhaustedError } from '../src/shared/quota-errors'
import { performLlmStream, isRetryable } from '../src/main/ipc/api-proxy.handler'
import { ErrorDisplay } from '../src/renderer/src/components/chat/ErrorDisplay'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

// ── 判据：各家额度文案 ────────────────────────────────────────────────

describe('parseQuotaError（shared/quota-errors）', () => {
  it('GLM code 1308：提取 code / providerMessage / 重置时间', () => {
    const body = JSON.stringify({
      error: {
        code: '1308',
        message: '已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。',
      },
    })
    const info = parseQuotaError(body)
    expect(info).not.toBeNull()
    expect(info!.code).toBe('1308')
    expect(info!.providerMessage).toContain('已达到 5 小时的使用上限')
    expect(info!.resetAt).toBe('2026-12-07 17:27:22')
  })

  it('代理洗过的人话消息（含 HTTP 前缀与 code）同样命中', () => {
    const message =
      '额度已用尽（HTTP 429 · code 1308）：已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。'
    const info = parseQuotaError(message)
    expect(info).not.toBeNull()
    expect(info!.resetAt).toBe('2026-12-07 17:27:22')
  })

  it('OpenAI insufficient_quota 与 Anthropic / DeepSeek 余额类', () => {
    expect(
      isQuotaExhaustedError(
        '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
      ),
    ).toBe(true)
    expect(
      isQuotaExhaustedError('{"type":"error","error":{"message":"Your credit balance is too low to access the API."}}'),
    ).toBe(true)
    expect(isQuotaExhaustedError('{"error":{"message":"Insufficient Balance","type":"unknown_error"}}')).toBe(true)
  })

  it('ISO 形态的重置时间也认得', () => {
    const info = parseQuotaError('{"error":{"code":"1308","message":"limit resets at 2026-12-07T09:27:22Z"}}')
    expect(info?.resetAt).toBe('2026-12-07T09:27:22')
  })

  it('常规 429 速率限制不是额度错误（必须继续走重试）', () => {
    expect(
      isQuotaExhaustedError('{"error":{"message":"Rate limit exceeded. Please retry after 20s.","code":"rate_limit_exceeded"}}'),
    ).toBe(false)
  })

  it('无关错误与空串不误报', () => {
    expect(isQuotaExhaustedError('HTTP 500: Internal Server Error')).toBe(false)
    expect(isQuotaExhaustedError('')).toBe(false)
    expect(parseQuotaError('HTTP 502: Bad Gateway')).toBeNull()
  })

  it('常规 429 仍被 isRetryable 视为可重试（重试门只对额度错误短路）', () => {
    expect(isRetryable(429)).toBe(true)
    expect(isRetryable(503)).toBe(true)
    expect(isRetryable(400)).toBe(false)
  })
})

// ── 重试门：真实本地服务端，额度 429 只打一次 ────────────────────────

describe('api-proxy 重试门（额度错误不重试）', () => {
  let server: Server
  let base = ''
  let hits = 0
  const quotaBody = JSON.stringify({
    error: { code: '1308', message: '已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。' },
  })

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume()
      hits += 1
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(quotaBody)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    base = `http://127.0.0.1:${port}/v1`
    // SSRF 门要求私网 host 与 active profile 的 baseURL 同 host；测试 HOME
    // 是 setup.ts 的临时目录，写盘不碰用户真实设置。
    const home = process.env.HOME as string
    mkdirSync(join(home, '.pulsemind'), { recursive: true })
    writeFileSync(
      join(home, '.pulsemind', 'settings.json'),
      JSON.stringify({
        activeProfileId: 'model_local',
        providers: [
          {
            name: 'Local',
            apiFormat: 'openai',
            baseURL: base,
            apiKey: 'sk-test',
            models: [{ id: 'model_local', model: 'local-model', name: 'local-model' }],
          },
        ],
      }),
    )
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('429 + code 1308：请求只发一次、onRetry 不触发、消息剥掉 JSON 壳且语言中立', async () => {
    hits = 0
    const errors: string[] = []
    const retries: string[] = []
    await performLlmStream(
      'req-quota-gate',
      `${base}/chat/completions`,
      { method: 'POST', body: '{"model":"local-model","messages":[]}' },
      {
        onError: (message) => errors.push(message),
        onRetry: (_attempt, _max, _delay, message) => retries.push(message),
        onChunk: () => {},
        onDone: () => {},
      },
      new AbortController(),
    )
    expect(hits).toBe(1) // 旧行为：20 轮退避 ≈ 5 分钟
    expect(retries).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('HTTP 429') // 前缀语言中立（写死在主进程，不能塞中文）
    expect(errors[0]).toContain('code 1308')
    expect(errors[0]).toContain('17:27:22') // 重置时间来自供应商原文
    expect(errors[0]).not.toContain('{"error"') // 原始 JSON 不再倒进转录
  })
})

// ── 错误卡：专属标题 / 提示 / 重试按钮收起 ────────────────────────────

function renderError(message: string, withRetry = true): string {
  return renderToStaticMarkup(
    React.createElement(
      TranslationProvider,
      { initialLocale: 'zh' },
      React.createElement(ErrorDisplay, {
        message,
        onDismiss: () => {},
        ...(withRetry ? { onRetry: () => {} } : {}),
      }),
    ),
  )
}

describe('ErrorDisplay 额度卡片', () => {
  const quotaBody = JSON.stringify({
    error: { code: '1308', message: '已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。' },
  })

  it('额度错误：专属标题 + 停止重试提示 + 收起重试按钮（主按钮不出现）', () => {
    const html = renderError(quotaBody)
    expect(html).toContain('供应商额度已用尽')
    expect(html).toContain('自动重试已停止')
    // 正文取 providerMessage（JSON 壳被剥掉），重置时间原样保留
    expect(html).toContain('已达到 5 小时的使用上限')
    expect(html).toContain('17:27:22')
    expect(html).not.toContain('&quot;error&quot;')
    // 重试是 primary 按钮；额度卡不允许手动重试（只会再撞墙）
    expect(html).not.toContain('ant-btn-primary')
  })

  it('非额度错误保持原样：通用标题 + 重试主按钮', () => {
    const html = renderError('HTTP 500: upstream exploded')
    expect(html).toContain('错误')
    expect(html).not.toContain('供应商额度已用尽')
    expect(html).toContain('ant-btn-primary')
  })

  it('双语文案齐备', () => {
    const zh = (zhDict as { chatView: { errorDisplay: Record<string, string> } }).chatView.errorDisplay
    const en = (enDict as { chatView: { errorDisplay: Record<string, string> } }).chatView.errorDisplay
    for (const dict of [zh, en]) {
      expect(dict.quotaTitle.length).toBeGreaterThan(0)
      expect(dict.quotaHint.length).toBeGreaterThan(0)
    }
  })
})

// ── 接线扫描：判据同源，门在退避之前 ──────────────────────────────────

describe('wiring', () => {
  it('api-proxy：额度探测在退避之前，错误消息走 parseQuotaError', () => {
    const proxy = read('src/main/ipc/api-proxy.handler.ts')
    const probe = proxy.indexOf('isQuotaExhaustionResponse(response)')
    const backoff = proxy.indexOf('const delay = (attempt + 5) * 1000')
    expect(probe).toBeGreaterThan(-1)
    expect(backoff).toBeGreaterThan(-1)
    expect(probe).toBeLessThan(backoff)
    expect(proxy).toContain('[API-Proxy] Quota exhausted')
    expect(proxy).toContain('parseQuotaError(errText)')
  })

  it('ErrorDisplay 与重试门共用 shared/quota-errors 判据', () => {
    const display = read('src/renderer/src/components/chat/ErrorDisplay.tsx')
    expect(display).toContain("from '../../../../shared/quota-errors'")
    expect(display).toContain('parseQuotaError(message)')
    expect(display).toContain("quota ? t('chatView.errorDisplay.quotaTitle')")
    expect(display).toContain('onRetry && !quota')
  })
})
