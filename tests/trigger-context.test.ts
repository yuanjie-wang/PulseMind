// 2026-12-22 主动工作（一）的事件内容通道与两个触发器的纯函数：事件内容块的渲染、
// webhook 请求体 → 事件内容、网址触发器的地址与间隔规则、网页正文抽取与逐句差异。
// 全部是 shared/ 下的纯逻辑——无 React、无 IPC、无数据库。

import { describe, expect, it } from 'vitest'
import { renderTriggerContext, TRIGGER_CONTEXT_BODY_MAX_CHARS } from '../src/shared/types/trigger-context'
import type { TriggerRunContext } from '../src/shared/types/trigger-context'
import { buildWebhookContext, pickWebhookHeaders, webhookAttachmentName, webhookBodyText } from '../src/shared/task/webhook-payload'
import { clampUrlIntervalMinutes, normalizeUrlTriggerUrl } from '../src/shared/task/url-trigger'
import { diffPageText, DIFF_MAX_ITEMS, extractPageText, summarizePageChange } from '../src/shared/task/page-watch'

describe('renderTriggerContext', () => {
  it('wraps the body in the event-context block with source and title', () => {
    const text = renderTriggerContext({ source: 'url', title: '网页变化 · example.com', body: '新增内容：\n- 价格下调' })
    expect(text).toBe('<event-context source="url" title="网页变化 · example.com">\n新增内容：\n- 价格下调\n</event-context>')
  })

  it('escapes the title attribute and lists the full-content file when one was saved', () => {
    const text = renderTriggerContext({ source: 'webhook', title: 'a "quoted" <title>', body: 'x', file: '/ws/webhook/1.json' })
    expect(text).toContain('title="a &quot;quoted&quot; &lt;title&gt;"')
    expect(text).toContain('完整内容文件：/ws/webhook/1.json')
  })

  it('caps the body and says so — naming the file to read when there is one', () => {
    const long = '字'.repeat(TRIGGER_CONTEXT_BODY_MAX_CHARS + 500)
    const withFile = renderTriggerContext({ source: 'brief', title: 't', body: long, file: '/ws/brief.md' })
    expect(withFile).toContain(`此处只保留前 ${TRIGGER_CONTEXT_BODY_MAX_CHARS} 字符，完整内容请读取 /ws/brief.md`)
    const withoutFile = renderTriggerContext({ source: 'brief', title: 't', body: long })
    expect(withoutFile).toContain(`此处只保留前 ${TRIGGER_CONTEXT_BODY_MAX_CHARS} 字符）`)
    expect(withoutFile).not.toContain('请读取')
    // A body that fits is left whole — no marker.
    expect(renderTriggerContext({ source: 'brief', title: 't', body: 'short' })).not.toContain('内容过长')
  })
})

describe('webhook payload → event context', () => {
  const receivedAt = '2026-12-22T01:02:03.456Z'

  it('keeps only the whitelisted headers', () => {
    const headers = pickWebhookHeaders({
      'Content-Type': 'application/json',
      'USER-AGENT': 'bridge/1',
      'X-Pulsemind-Event': 'invoice',
      Cookie: 'session=secret',
      Authorization: 'Bearer token',
      'X-Api-Key': 'k',
      'X-Forwarded-For': '1.2.3.4',
    })
    expect(headers).toEqual({ 'content-type': 'application/json', 'user-agent': 'bridge/1', 'x-pulsemind-event': 'invoice' })
  })

  it('names the workspace file by time and content type', () => {
    expect(webhookAttachmentName('application/json', receivedAt)).toMatch(/^\d{8}-\d{6}-\d{3}\.json$/)
    expect(webhookAttachmentName('text/csv', receivedAt).endsWith('.csv')).toBe(true)
    expect(webhookAttachmentName('application/pdf', receivedAt).endsWith('.pdf')).toBe(true)
    expect(webhookAttachmentName('application/octet-stream', receivedAt).endsWith('.bin')).toBe(true)
  })

  it('shows JSON compactly, text as sent, and names binary bodies instead of printing them', () => {
    expect(webhookBodyText({ path: '/p', contentType: 'application/json', headers: {}, body: Buffer.from('{\n  "a": 1\n}'), receivedAt })).toBe('{"a":1}')
    expect(webhookBodyText({ path: '/p', contentType: 'text/plain', headers: {}, body: Buffer.from('hello 你好'), receivedAt })).toBe('hello 你好')
    const binary = webhookBodyText({ path: '/p', contentType: 'application/octet-stream', headers: {}, body: Buffer.alloc(12), receivedAt })
    expect(binary).toContain('二进制内容，共 12 字节')
  })

  it('builds the context with the payload and an attachment to save', () => {
    const ctx = buildWebhookContext({
      path: '/routine/r1/fire',
      contentType: 'application/json',
      headers: { 'x-pulsemind-event': 'invoice' },
      body: Buffer.from(JSON.stringify({ file: 'a.pdf' })),
      receivedAt,
    })
    expect(ctx.source).toBe('webhook')
    expect(ctx.title).toBe('Webhook 事件 · /routine/r1/fire')
    expect(ctx.body).toContain('POST /routine/r1/fire')
    expect(ctx.body).toContain('x-pulsemind-event: invoice')
    expect(ctx.body).toContain('<payload>\n{"file":"a.pdf"}\n</payload>')
    expect(ctx.attachment?.name).toMatch(/\.json$/)
    expect(ctx.attachment?.content.toString()).toBe('{"file":"a.pdf"}')
    expect(ctx.file).toBeUndefined() // the runner fills it once the file is written
  })

  it('an empty body still builds a context, without an attachment', () => {
    const ctx = buildWebhookContext({ path: '/p', contentType: '', headers: {}, body: Buffer.alloc(0), receivedAt })
    expect(ctx.body).toContain('（请求体为空）')
    expect(ctx.attachment).toBeUndefined()
  })
})

describe('url trigger vocabulary', () => {
  it('accepts credential-free http(s) pages and returns the normalized href', () => {
    expect(normalizeUrlTriggerUrl(' https://Example.com/a?b=1 ')).toBe('https://example.com/a?b=1')
    expect(normalizeUrlTriggerUrl('http://example.org/')).toBe('http://example.org/')
  })

  it('refuses other schemes, embedded credentials, loopback names and junk', () => {
    expect(normalizeUrlTriggerUrl('ftp://example.com/')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('javascript:alert(1)')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('https://user:pw@example.com/')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('https://localhost/')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('https://app.localhost/')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('example.com')).toBeUndefined()
    expect(normalizeUrlTriggerUrl('')).toBeUndefined()
    expect(normalizeUrlTriggerUrl(42)).toBeUndefined()
  })

  it('clamps the interval to whole minutes in [15, 1440] with 60 as the default', () => {
    expect(clampUrlIntervalMinutes(undefined)).toBe(60)
    expect(clampUrlIntervalMinutes(0)).toBe(60)
    expect(clampUrlIntervalMinutes(-5)).toBe(60)
    expect(clampUrlIntervalMinutes('abc')).toBe(60)
    expect(clampUrlIntervalMinutes(1)).toBe(15)
    expect(clampUrlIntervalMinutes(90.4)).toBe(90)
    expect(clampUrlIntervalMinutes(99999)).toBe(1440)
  })
})

describe('page text extraction and diffing', () => {
  it('drops scripts, styles, comments and markup; block tags become line breaks', () => {
    const html = [
      '<html><head><title>T</title><style>.a{color:red}</style></head><body>',
      '<nav>菜单 菜单</nav>',
      '<script>var x = "<p>not text</p>";</script>',
      '<h1>标题一</h1><p>第一段 &amp; <b>加粗</b>&nbsp;内容</p>',
      '<!-- a comment -->',
      '<div>第二段</div></body></html>',
    ].join('')
    const text = extractPageText(html)
    expect(text.split('\n')).toEqual(['菜单 菜单', '标题一', '第一段 & 加粗 内容', '第二段'])
  })

  it('keeps the body only and decodes entities exactly once', () => {
    expect(extractPageText('<body><p>&amp;lt;</p></body>')).toBe('&lt;')
    expect(extractPageText('<body><p>&#20013;&#x6587;</p></body>')).toBe('中文')
    expect(extractPageText('<body><p>a&#xZZ;</p></body>')).toBe('a&#xZZ;')
  })

  it('leaves plain text alone apart from whitespace normalization', () => {
    expect(extractPageText('  hello   world \n\n second  ')).toBe('hello world\nsecond')
  })

  it('diffs by sentence: added and removed, de-duplicated and capped', () => {
    const oldText = ['保持不变。', '旧内容一。', '旧内容二。', '重复。', '重复。'].join('\n')
    const added = Array.from({ length: DIFF_MAX_ITEMS + 3 }, (_, i) => `新增第${i}条。`)
    const newText = ['保持不变。', ...added, ...added].join('\n')
    const diff = diffPageText(oldText, newText)
    expect(diff.removed).toEqual(['旧内容一。', '旧内容二。', '重复。'])
    expect(diff.added).toHaveLength(DIFF_MAX_ITEMS)
    expect(new Set(diff.added).size).toBe(DIFF_MAX_ITEMS)
  })

  it('clips a very long changed sentence', () => {
    const long = `${'长'.repeat(200)}。`
    expect(diffPageText('', long).added[0].length).toBe(161) // 160 + the ellipsis
  })

  it('summarizes a change, and says so when the sentence diff is empty', () => {
    const summary = summarizePageChange('https://example.com', '2026-12-22 09:00', { added: ['新句子。'], removed: [] })
    expect(summary).toBe([
      '监控的网页内容发生了变化：https://example.com',
      '变化时间：2026-12-22 09:00',
      '新增内容：',
      '- 新句子。',
    ].join('\n'))
    expect(summarizePageChange('https://example.com', 't', { added: [], removed: [] })).toContain('逐句对比未发现新增或删除的句子')
  })
})

describe('TriggerRunContext shape', () => {
  it('a context carries its source, a title, a body and optionally a saved-file pointer', () => {
    const ctx: TriggerRunContext = { source: 'file', title: 't', body: 'b' }
    expect(renderTriggerContext(ctx)).toContain('<event-context source="file"')
  })
})
