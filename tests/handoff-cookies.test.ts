// PLAN-extension-handoff M2——cookie 映射纯函数（handoff-cookies.ts）：
// wire 元组清洗、host-only 语义（空 domain 不落 domain 字段）、__Host- 前缀
// 原样透传、CHIPS/partitionKey 如实降级（地板 Chromium 108）、sameSite 枚举
// 映射与未知值丢弃、超帽拒绝。

import { describe, expect, it } from 'vitest'
import { handoffCookieDetails, sanitizeHandoffCookies } from '../src/main/agent/handoff-cookies'

type Tuple = ConstructorParameters<typeof Object>[0] extends never ? never : [string, string, string, string, boolean, boolean, number?, string?]

const tuple = (parts: Tuple): unknown => parts

describe('sanitizeHandoffCookies', () => {
  it('正常元组全字段清洗；path 空串回落 /', () => {
    const out = sanitizeHandoffCookies([
      tuple(['sid', 'abc', '.example.com', '/', true, true, 1_800_000_000, 'lax']),
      tuple(['tok', 'v', '', '', false, false]),
    ])
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({
      name: 'sid',
      value: 'abc',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      expirationDate: 1_800_000_000,
      sameSite: 'lax',
    })
    // 空 domain = host-only；空 path 回落 /
    expect(out[1]).toEqual({ name: 'tok', value: 'v', domain: '', path: '/', secure: false, httpOnly: false })
  })

  it('畸形输入：非数组 → []；短元组/空 name/畸形数字丢弃', () => {
    expect(sanitizeHandoffCookies(undefined)).toEqual([])
    expect(sanitizeHandoffCookies('junk')).toEqual([])
    expect(sanitizeHandoffCookies([[], tuple(['', 'v', '', '/', false, false]), tuple(['ok', 'v', '', '/', false, false]), [1, 2, 3]])).toHaveLength(1)
  })

  it('帽 300 条', () => {
    const many = Array.from({ length: 350 }, (_, i) => tuple([`c${i}`, 'v', '', '/', false, false]))
    expect(sanitizeHandoffCookies(many)).toHaveLength(300)
  })

  it('尾部可选槽按内容解析——扩展端 spread 布局：session cookie 的 sameSite 落在下标 6', () => {
    // 扩展端是 spread 构造（可选槽依序压缩）：session cookie（无 expirationDate）
    // 带 sameSite 时，sameSite 落在下标 6——按固定下标读 entry[7] 会把它整个
    // 丢掉（2026-12-15 实锤：登录 cookie 恰多是 session cookie）。裸数组直发，
    // 绕开 Tuple 的形状标注（真 wire 上就是这种布局）。
    const out = sanitizeHandoffCookies([
      ['sid', 'v', '', '/', true, true, 'lax'],
      ['tok', 'v', '.example.com', '/', true, false, 'no_restriction'],
    ])
    expect(out[0]).toEqual({ name: 'sid', value: 'v', domain: '', path: '/', secure: true, httpOnly: true, sameSite: 'lax' })
    expect(out[1]).toEqual({ name: 'tok', value: 'v', domain: '.example.com', path: '/', secure: true, httpOnly: false, sameSite: 'no_restriction' })
  })

  it('JSON wire 的 undefined 占位变 null——null 槽跳过、后续 sameSite 仍收', () => {
    const out = sanitizeHandoffCookies([
      // JSON.stringify([.., undefined, 'strict']) → [.., null, 'strict']
      ['sid', 'v', '', '/', false, false, null, 'strict'],
      ['tok', 'v', '', '/', false, false, 1_800_000_000, null],
    ])
    expect(out[0].sameSite).toBe('strict')
    expect(out[0].expirationDate).toBeUndefined()
    expect(out[1].expirationDate).toBe(1_800_000_000)
    expect(out[1].sameSite).toBeUndefined()
  })

  it('sameSite：可映射的过，unbounded/未知丢弃；负数/零 expirationDate 丢弃（session cookie 语义）', () => {
    const out = sanitizeHandoffCookies([
      tuple(['a', 'v', '', '/', false, false, undefined, 'unbounded']),
      tuple(['b', 'v', '', '/', false, false, undefined, 'strict']),
      tuple(['c', 'v', '', '/', false, false, -5, 'lax']),
      tuple(['d', 'v', '', '/', false, false, 0, undefined]),
    ])
    expect(out[0].sameSite).toBeUndefined()
    expect(out[1].sameSite).toBe('strict')
    expect(out[2].expirationDate).toBeUndefined()
    expect(out[2].sameSite).toBe('lax')
    expect(out[3].expirationDate).toBeUndefined()
  })
})

describe('handoffCookieDetails', () => {
  it('domain 级 cookie 带 domain；host-only 绝不带（带了就把主机 cookie 改写成域 cookie）', () => {
    const details = handoffCookieDetails('https://example.com/x', sanitizeHandoffCookies([tuple(['sid', 'v', '.example.com', '/', true, false])])[0])
    expect(details.domain).toBe('.example.com')
    const hostOnly = handoffCookieDetails('https://example.com/x', sanitizeHandoffCookies([tuple(['sid', 'v', '', '/', true, false])])[0])
    expect('domain' in hostOnly).toBe(false)
    expect(hostOnly.url).toBe('https://example.com/x')
  })

  it('__Host- 前缀约束原样透传（secure、path=/、无 domain 两端一致）', () => {
    const details = handoffCookieDetails('https://example.com/', sanitizeHandoffCookies([tuple(['__Host-csrf', 'v', '', '/', true, true])])[0])
    expect(details).toMatchObject({ name: '__Host-csrf', secure: true, path: '/', httpOnly: true })
    expect('domain' in details).toBe(false)
  })

  it('session cookie 不落 expirationDate；CHIPS 不携带（partitionKey 无对应元组位——如实降级）', () => {
    const details = handoffCookieDetails('https://example.com/', sanitizeHandoffCookies([tuple(['c', 'v', '', '/', false, false])])[0])
    expect('expirationDate' in details).toBe(false)
    expect('partitionKey' in details).toBe(false)
  })

  it('裸 host（无前导点）= host-only 落在自己的 host 上——扩采的姊妹子域 cookie 不许落进页面 host', () => {
    // 注册域扩采后，auth.example.com 的 host-only cookie 用页面 URL set 会落到
    // 页面 host 上（登录态边界错位）——url 必须钉到 cookie 自己的 host。
    const details = handoffCookieDetails(
      'https://www.example.com/app',
      sanitizeHandoffCookies([['sid', 'v', 'auth.example.com', '/', true, true, 'lax']])[0],
    )
    expect(details.url).toBe('https://auth.example.com/')
    expect('domain' in details).toBe(false)
    expect(details).toMatchObject({ name: 'sid', secure: true, httpOnly: true, path: '/', sameSite: 'lax' })
    // 非 secure 的裸 host cookie 走 http 方向（set 的 url 定 scheme）。
    const plain = handoffCookieDetails('https://www.example.com/', sanitizeHandoffCookies([['c', 'v', 'api.example.com', '/', false, false]])[0])
    expect(plain.url).toBe('http://api.example.com/')
  })

  it('兄弟子域的域 cookie：url 钉到 domain 自己的 host（2026-12-22 invalid Domain attribute 回归）', () => {
    // 注册域扩采（cmbchina.com）会带回兄弟子域的域 cookie（.sso.example.com）。
    // 用页面 URL（oa.example.com）set 时 Chromium 拒绝 valid domain mismatch
    // -> 「Failed to set cookie - invalid Domain attribute」，整次移交报错。
    const sibling = handoffCookieDetails(
      'https://oa.example.com/enterprise/portal',
      sanitizeHandoffCookies([['sid', 'v', '.sso.example.com', '/', true, true, 'lax']])[0],
    )
    expect(sibling.url).toBe('https://sso.example.com/')
    expect(sibling.domain).toBe('.sso.example.com')
    expect(sibling.path).toBe('/')

    // 同页 host 的域 cookie 也按 domain 定 URL（host 匹配即可）。
    const own = handoffCookieDetails(
      'https://www.example.com/article',
      sanitizeHandoffCookies([['sid', 'v', '.example.com', '/', false, false]])[0],
    )
    expect(own.url).toBe('http://example.com/')
    expect(own.domain).toBe('.example.com')
  })

  it('secure cookie 走 https（页面是 http 时也抬 scheme）；IPv6 host-only 补方括号', () => {
    const secureOnHttp = handoffCookieDetails(
      'http://oa.example.com/page',
      sanitizeHandoffCookies([['sid', 'v', '', '/', true, true, 'strict']])[0],
    )
    expect(secureOnHttp.url).toBe('https://oa.example.com/page')
    expect('domain' in secureOnHttp).toBe(false)

    const ipv6 = handoffCookieDetails(
      'https://[::1]/',
      sanitizeHandoffCookies([['sid', 'v', '::1', '/', true, false]])[0],
    )
    expect(ipv6.url).toBe('https://[::1]/')
  })
})
