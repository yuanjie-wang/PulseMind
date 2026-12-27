import { describe, it, expect } from 'vitest'
import { playwrightSugar, selectorOf } from '../src/shared/browser-client/playwright-sugar'
import { selectTabForUrl, tabUrlRank } from '../src/shared/browser-client/selection'
import { jsonSafe, serializeResult } from '../src/shared/browser-client/serialize'
import { assertAllowedUrl } from '../src/shared/browser-client/protocol'
import { createBrowserFacade } from '../src/shared/browser-client/facade'
import type { BrowserCommand, BrowserCommandResult } from '../src/shared/browser-client/protocol'

describe('playwright-sugar', () => {
  it('serializes getByRole with name', () => {
    expect(playwrightSugar.getByRole('button', { name: '登录' }).selector).toBe('internal:role=button[name="登录"i]')
  })
  it('serializes role options as extra attribute brackets', () => {
    const s = playwrightSugar.getByRole('heading', { level: 1, name: /summary/i })
    expect(s.selector).toBe('internal:role=heading[name=/summary/i][level=1]')
  })
  it('serializes exact role names with the s suffix the engine parses', () => {
    expect(playwrightSugar.getByRole('button', { name: '登录', exact: true }).selector).toBe('internal:role=button[name="登录"s]')
  })
  it('chains child locators with >>', () => {
    const s = playwrightSugar.getByRole('list').getByRole('listitem').first()
    expect(s.selector).toBe('internal:role=list >> internal:role=listitem >> nth=0')
  })
  it('serializes text/label/placeholder/testid', () => {
    expect(playwrightSugar.getByText('提交', { exact: true }).selector).toBe('internal:text="提交"s')
    expect(playwrightSugar.getByText(/loading/i).selector).toBe('internal:text=/loading/i')
    expect(playwrightSugar.getByLabel('用户名').selector).toBe('internal:label="用户名"i')
    expect(playwrightSugar.getByPlaceholder('搜索').selector).toBe('internal:attr=[placeholder="搜索"i]')
    expect(playwrightSugar.getByTestId('submit-btn').selector).toBe('internal:testid=[data-testid="submit-btn"]')
  })
  it('selectorOf passes raw strings through', () => {
    expect(selectorOf('div > a')).toBe('div > a')
    expect(selectorOf(playwrightSugar.getByRole('link'))).toBe('internal:role=link')
  })
})

describe('selection', () => {
  const tabs = [
    { id: 'a', url: 'https://example.com/list?page=2' },
    { id: 'b', url: 'https://example.com/about' },
    { id: 'c', url: 'https://other.org/' },
  ]
  it('prefers the exact URL', () => {
    expect(selectTabForUrl(tabs, 'https://example.com/list?page=2')).toBe('a')
  })
  it('falls back to same origin, then same host', () => {
    expect(selectTabForUrl(tabs, 'https://example.com/list?page=9')).toBe('a')
    expect(selectTabForUrl([{ id: 'c', url: 'https://other.org/x' }], 'https://other.org/y')).toBe('c')
  })
  it('returns null when nothing matches', () => {
    expect(selectTabForUrl(tabs, 'https://unrelated.net/')).toBeNull()
  })
  it('ranks exact above same-origin; a subdomain is a different host', () => {
    expect(tabUrlRank('https://x.com/a', 'https://x.com/a')).toBe(3)
    expect(tabUrlRank('https://x.com/b', 'https://x.com/a')).toBe(2)
    expect(tabUrlRank('https://x.com:8443/', 'https://x.com/')).toBe(1)
    expect(tabUrlRank('https://a.x.com/', 'https://x.com/')).toBe(0)
  })
})

describe('serialize', () => {
  it('jsonSafe handles circulars and functions without throwing', () => {
    const obj: Record<string, unknown> = { name: 'x' }
    obj['self'] = obj
    obj['fn'] = () => 1
    const out = jsonSafe(obj) as Record<string, string>
    expect(out['name']).toBe('x')
    expect(String(out['self'])).toContain('circular')
    expect(String(out['fn'])).toContain('function')
  })
  it('serializeResult truncates over the byte cap with a hint', () => {
    const { text, truncated } = serializeResult({ big: 'x'.repeat(300_000) }, 1024)
    expect(truncated).toBe(true)
    expect(text.length).toBeLessThan(1200)
    expect(text).toContain('截断')
  })
  it('keeps a string return verbatim and pretty-prints everything else', () => {
    // The kernel's Result channel is what the model reads and the chat renders:
    // JSON-escaping a snapshot turned it into one line of literal `\n` (the
    // 「返回的snapshot还是没有标序号」 report), so strings pass through and only
    // non-strings get JSON. Same convention as the extension's page_js.
    expect(serializeResult('── 交互元素编号 [N] ──\n[1] link "新闻" (a)').text).toBe('── 交互元素编号 [N] ──\n[1] link "新闻" (a)')
    expect(serializeResult({ url: 'https://a.com', title: '百度' }).text).toBe('{\n  "url": "https://a.com",\n  "title": "百度"\n}')
    expect(serializeResult(undefined).text).toBe('undefined')
    expect(serializeResult(null).text).toBe('null')
    expect(serializeResult(42).text).toBe('42')
  })
  it('keeps the head when a snapshot-shaped string exceeds the cap — the index is there', () => {
    const snapshot = `── 交互元素编号 [N] ──\n[1] link "新闻" (a)\n${'- filler\n'.repeat(4000)}`
    const { text, truncated } = serializeResult(snapshot, 512)
    expect(truncated).toBe(true)
    expect(text.startsWith('── 交互元素编号 [N] ──')).toBe(true)
    expect(text).toContain('[1] link "新闻" (a)')
  })
  it('jsonSafe arrays over 500 items get an honest trailing note (the one silent slice)', () => {
    // 600 项在字节帽内：文本原样 + 文末诚实行；前 500 项都在
    const { text, truncated } = serializeResult({ items: Array.from({ length: 600 }, (_, i) => i) })
    expect(truncated).toBe(false)
    expect(text).toContain('"items"')
    expect(text.endsWith('…[序列化截断：数组只保留前 500 项]')).toBe(true)
    expect(text).toContain('499')
    expect(text).not.toContain('599')
    // <500 项：无说明（不过度声明）
    expect(serializeResult([1, 2, 3]).text).toBe('[\n  1,\n  2,\n  3\n]')
    // 截断 + 丢弃并发：两行都在
    const both = serializeResult({ big: 'x'.repeat(300_000), items: Array.from({ length: 600 }, (_, i) => i) }, 1024)
    expect(both.truncated).toBe(true)
    expect(both.text).toContain('返回值超限被截断')
    expect(both.text).toContain('数组只保留前 500 项')
    // 顶层裸数组的丢弃同样被统计
    expect(serializeResult(Array.from({ length: 501 }, (_, i) => i)).text).toContain('数组只保留前 500 项')
  })
})

describe('protocol url policy', () => {
  it('allows http/https and rejects everything else', () => {
    expect(assertAllowedUrl('http://a.com/')).toBe('http://a.com/')
    expect(assertAllowedUrl('https://a.com/x?y=1')).toBe('https://a.com/x?y=1')
    expect(() => assertAllowedUrl('file:///etc/passwd')).toThrow(/scheme/)
    expect(() => assertAllowedUrl('javascript:alert(1)')).toThrow(/scheme/)
    expect(() => assertAllowedUrl('not a url')).toThrow(/URL/)
  })
})

describe('facade against a mock execute', () => {
  it('routes calls to commands and emits screenshots out-of-band', async () => {
    const sent: BrowserCommand[] = []
    const images: Array<{ mime: string; base64: string }> = []
    const respond = (cmd: BrowserCommand): BrowserCommandResult => {
      sent.push(cmd)
      if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
      if (cmd.method === 'getState') return { ok: true, value: { id: 't1', url: 'https://a.com/', title: 'A' } }
      if (cmd.method === 'screenshot') return { ok: true, value: { mime: 'image/png', base64: 'abc123' } }
      return { ok: true }
    }
    const facade = createBrowserFacade({ execute: respond, emitImage: (img) => images.push(img) })
    const tab = await facade.agent.browsers.open('https://a.com/deep')
    expect(sent[0].method).toBe('listTabs')
    expect(sent[1]).toEqual({ method: 'navigate', tabId: 't1', url: 'https://a.com/deep' })
    expect(tab.id).toBe('t1')
    const shot = await tab.screenshot()
    expect(shot.emitted).toBe(true)
    expect(shot).toEqual({ emitted: true, mime: 'image/png' })
    expect('path' in shot).toBe(false)
    expect(images).toEqual([{ mime: 'image/png', base64: 'abc123' }])
  })
  it('forwards save to the host and returns the written path', async () => {
    const sent: BrowserCommand[] = []
    const images: Array<{ mime: string; base64: string }> = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        sent.push(cmd)
        if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
        if (cmd.method === 'getState') return { ok: true, value: { id: 't1', url: 'https://a.com/', title: 'A' } }
        if (cmd.method === 'screenshot') {
          return { ok: true, value: { mime: 'image/png', base64: 'abc123', path: '/Users/me/Downloads/首页.png' } }
        }
        return { ok: true }
      },
      emitImage: (img) => images.push(img),
    })
    const tab = await facade.agent.browsers.open('https://a.com/')
    const shot = await tab.screenshot({ fullPage: true, save: '首页.png' })
    expect(sent.at(-1)).toMatchObject({ method: 'screenshot', tabId: 't1', fullPage: true, save: '首页.png' })
    expect(shot).toEqual({ emitted: true, mime: 'image/png', path: '/Users/me/Downloads/首页.png' })
    // Saving never replaces the inline emission — both channels fire.
    expect(images).toEqual([{ mime: 'image/png', base64: 'abc123' }])
  })
  it('rejects a malformed save before reaching the host', async () => {
    const methods: string[] = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        methods.push(cmd.method)
        if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
        return { ok: true }
      },
      emitImage: () => {},
    })
    const tab = await facade.agent.browsers.open('https://a.com/')
    await expect(tab.screenshot({ save: 42 as never })).rejects.toThrow(/只接受 true 或路径字符串/)
    expect(methods).not.toContain('screenshot')
  })
  it('surfaces command errors as thrown messages and rejects bad schemes early', async () => {
    const facade = createBrowserFacade({
      execute: () => ({ ok: false, error: { code: 'X', message: 'boom' } }),
      emitImage: () => {},
    })
    await expect(facade.agent.browsers.tabs.list()).rejects.toThrow('[X] boom')
    await expect(facade.agent.browsers.open('file:///etc/passwd')).rejects.toThrow(/scheme/)
  })
  it('tabs.get fails loudly on a stale id (批前重绑定协议)', async () => {
    const facade = createBrowserFacade({
      execute: (cmd) => (cmd.method === 'listTabs' ? { ok: true, value: [] } : { ok: true }),
      emitImage: () => {},
    })
    await expect(facade.agent.browsers.tabs.get('ghost')).rejects.toThrow(/tabs\.list/)
  })

  // conv_20260925230016: the snapshot printed [ref=f7e74], the model passed it
  // as a string, and the facade's raw pass-through turned it into a CSS
  // selector → 8s locator timeout. The number 74 meanwhile resolved e74 in the
  // wrong frame → count 0 → 编号不存在. Ref-shaped strings are the one thing the
  // string branch must translate instead of passing along.
  it('ref literals reach the wire as aria-ref; numbers and raw selectors keep their form', async () => {
    const sent: BrowserCommand[] = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        sent.push(cmd)
        if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
        return { ok: true, value: 'ok' }
      },
      emitImage: () => {},
    })
    const tab = await facade.agent.browsers.open('https://a.com/')
    await tab.playwright('f7e74', 'click')
    await tab.playwright(74, 'click')
    await tab.playwright('button.submit', 'click')
    await tab.playwright(playwrightSugar.ref('f7e74'), 'click')
    const ops = sent.filter((c): c is Extract<BrowserCommand, { method: 'playwright' }> => c.method === 'playwright')
    expect(ops.map((o) => o.selector)).toEqual([
      'aria-ref=f7e74',
      'aria-ref=e74',
      'button.submit', // a CSS escape hatch must never be re-prefixed
      'aria-ref=f7e74',
    ])
  })

  it('evaluate carries a function through untouched and rejects junk at the entry', async () => {
    const sent: BrowserCommand[] = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        sent.push(cmd)
        if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
        return { ok: true, value: 'ok' }
      },
      emitImage: () => {},
    })
    const tab = await facade.agent.browsers.open('https://a.com/')
    const fn = () => document.title
    await tab.evaluate(fn)
    const ev = sent.find((c): c is Extract<BrowserCommand, { method: 'evaluate' }> => c.method === 'evaluate')
    expect(ev?.expression).toBe(fn) // NOT stringified — Playwright calls it in the page
    await tab.evaluate('document.title')
    await expect(tab.evaluate(42 as never)).rejects.toThrow(/只接受表达式字符串或函数/)
    await expect(tab.evaluate(null as never)).rejects.toThrow(/收到 null/)
  })

  it('routes backend switching and user surfaces to commands', async () => {
    const sent: BrowserCommand[] = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        sent.push(cmd)
        if (cmd.method === 'setActiveBackend') return { ok: true, value: { id: 'app-view', type: 'app-view', capabilities: { browser: [], tab: [] } } }
        if (cmd.method === 'userOpenTabs') return { ok: true, value: [{ id: 'u1', url: 'https://pane.dev/', title: 'Pane' }] }
        return { ok: true }
      },
      emitImage: () => {},
    })
    await facade.agent.browsers.setActiveBackend('app-view')
    const tabs = await facade.agent.browsers.user.openTabs()
    await facade.agent.browsers.user.claimTab('u1')
    expect(sent.map((c) => c.method)).toEqual(['setActiveBackend', 'userOpenTabs', 'claimTab'])
    expect(tabs[0].id).toBe('u1')
  })
})

describe('domSnapshot ref scoping — facade entry', () => {
  function facadeWithSent() {
    const sent: BrowserCommand[] = []
    const facade = createBrowserFacade({
      execute: (cmd) => {
        sent.push(cmd)
        if (cmd.method === 'listTabs') return { ok: true, value: [{ id: 't1', url: 'https://a.com/' }] }
        if (cmd.method === 'snapshot') return { ok: true, value: '── 局部快照 ──' }
        return { ok: true }
      },
      emitImage: () => {},
    })
    return { facade, sent }
  }

  it('a number ref normalizes to eN; digit strings and ref tokens pass verbatim', async () => {
    const { facade, sent } = facadeWithSent()
    const tab = await facade.agent.browsers.open('https://a.com/')
    await tab.domSnapshot({ ref: 74 })
    await tab.domSnapshot({ ref: '74' })
    await tab.domSnapshot({ ref: 'e74' })
    await tab.domSnapshot({ ref: 'f7e74' })
    const refs = sent.filter((c) => c.method === 'snapshot').map((c) => (c as Extract<BrowserCommand, { method: 'snapshot' }>).ref)
    expect(refs).toEqual(['e74', 'e74', 'e74', 'f7e74'])
  })

  it('full and ref are mutually exclusive — rejected at the entry, nothing sent', async () => {
    const { facade, sent } = facadeWithSent()
    const tab = await facade.agent.browsers.open('https://a.com/')
    await expect(tab.domSnapshot({ full: true, ref: 12 })).rejects.toThrow(/二选一/)
    expect(sent.some((c) => c.method === 'snapshot')).toBe(false)
  })

  it('a junk ref names the fix in the model vocabulary before reaching the host', async () => {
    const { facade, sent } = facadeWithSent()
    const tab = await facade.agent.browsers.open('https://a.com/')
    await expect(tab.domSnapshot({ ref: 'button.submit' })).rejects.toThrow(/原样复制/)
    await expect(tab.domSnapshot({ ref: 0 })).rejects.toThrow(/正整数/)
    await expect(tab.domSnapshot({ ref: -3 })).rejects.toThrow(/正整数/)
    expect(sent.some((c) => c.method === 'snapshot')).toBe(false)
  })
})
