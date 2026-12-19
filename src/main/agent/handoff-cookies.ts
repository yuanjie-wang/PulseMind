/** session.handoff 的 cookie 面（PLAN-extension-handoff M2）。
 *
 *  纯函数、零 electron 导入——wire 元组（shared/agent-protocol payloads 的
 *  HandoffCookieTuple）与 Electron `cookies.set` details 的映射和清洗都在
 *  这里，单测直接钉；ws-server 只负责真正调 `session.fromPartition(...).cookies.set`。
 *
 *  关键语义：
 *  - 元组里 domain 为空串 = host-only 落在页面 host（旧扩展元组）；裸 host（无
 *    前导点）= host-only 落在该 host 上；".domain" = 域 cookie——host-only 设
 *    domain 会把主机 cookie 改写成域 cookie，登录态的边界就变了，而扩采来的
 *    姊妹子域 host-only cookie 还必须钉到自己的 host 上 set（url 不用页面 URL）。
 *  - __Host-/__Secure- 前缀约束（secure、path=/、无 domain）两端一致，原样透传。
 *  - Partitioned (CHIPS) cookie 不携带：chrome.cookies 的 partitionKey 要
 *    Chromium 119+，我们的地板是 108——如实降级（目标站很少有 CHIPS 依赖的登录态）。
 *  - sameSite 跨端枚举不齐（chrome 有 unbounded / strict 变体），映射不出的丢弃。 */

/** Electron `CookiesSetDetails` 的结构投影（不用 electron 类型导入——本模块
 *  必须能进 vitest 与探针）。 */
export interface HandoffCookieDetails {
  url: string
  name: string
  value: string
  domain?: string
  path: string
  secure: boolean
  httpOnly: boolean
  expirationDate?: number
  sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified'
}

/** 一条 cookie 的清洗形态（sanitizeHandoffCookies 的产物）。 */
export interface ParsedHandoffCookie {
  name: string
  value: string
  /** 空 = host-only 落在页面 host 上（旧扩展的元组）；不带前导点的裸 host =
   *  host-only 落在该 host 上（注册域扩采的姊妹子域 cookie）；带前导点的
   *  ".domain" = 域 cookie。chrome.cookies 的报告口径：host-only 的 domain
   *  是裸 host、域 cookie 带前导点。 */
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  /** 秒级 epoch；缺席 = session cookie。 */
  expirationDate?: number
  sameSite?: HandoffCookieDetails['sameSite']
}

const MAX_COOKIES = 300
const SAME_SITE: Record<string, HandoffCookieDetails['sameSite']> = {
  no_restriction: 'no_restriction',
  lax: 'lax',
  strict: 'strict',
  unspecified: 'unspecified',
  // chrome 的 'unbounded' 与 Electron 无对应值 → 丢弃（unspecified 的宽容语义）
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** wire 元组数组 → 清洗形态。越界/畸形条目丢弃，帽 300 条；输入不是数组 → []。
 *
 *  尾部可选槽按**内容**解析而不是按固定下标：扩展端是 spread 构造（可选槽
 *  依序压缩，JSON 序列化还会把 undefined 变 null），所以 session cookie 的
 *  sameSite 会落在下标 6、持久 cookie 带 sameSite 才占满 8 位——按内容收，
 *  两种布局（和占位 null）都成立。 */
export function sanitizeHandoffCookies(raw: unknown): ParsedHandoffCookie[] {
  if (!Array.isArray(raw)) return []
  const out: ParsedHandoffCookie[] = []
  for (const entry of raw.slice(0, MAX_COOKIES)) {
    if (!Array.isArray(entry) || entry.length < 6) continue
    const name = asString(entry[0])
    if (!name) continue
    let expirationDate: number | undefined
    let sameSite: HandoffCookieDetails['sameSite'] | undefined
    for (const slot of entry.slice(6)) {
      if (typeof slot === 'number' && Number.isFinite(slot) && slot > 0 && expirationDate === undefined) {
        expirationDate = slot
      } else if (typeof slot === 'string' && sameSite === undefined) {
        sameSite = SAME_SITE[slot]
      }
    }
    out.push({
      name,
      value: asString(entry[1]),
      domain: asString(entry[2]),
      path: asString(entry[3]) || '/',
      secure: entry[4] === true,
      httpOnly: entry[5] === true,
      ...(expirationDate !== undefined ? { expirationDate } : {}),
      ...(sameSite !== undefined ? { sameSite } : {}),
    })
  }
  return out
}

/** 清洗形态 → Electron cookies.set details。
 *
 *  url 按 cookie 的归属 host 取，而不是一律用页面 URL：host-only cookie 的
 *  host 必须与 cookie 的 host 一致（域 cookie 才能用页面 URL 定方向、显式
 *  domain 声明作用域）——注册域扩采后姊妹子域（auth./api.）的 host-only
 *  cookie 用页面 URL set 会落到页面 host 上，登录态边界就错了。 */
export function handoffCookieDetails(pageUrl: string, cookie: ParsedHandoffCookie): HandoffCookieDetails {
  if (cookie.domain && !cookie.domain.startsWith('.')) {
    // host-only 且归属别的 host（扩采而来）：url 直接钉到该 host，绝不带 domain。
    const scheme = cookie.secure ? 'https' : 'http'
    return {
      url: `${scheme}://${cookie.domain}/`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {}),
      ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
    }
  }
  return {
    url: pageUrl,
    name: cookie.name,
    value: cookie.value,
    // host-only（空 domain）：绝不带 domain（带了就把主机 cookie 改写成域 cookie）
    ...(cookie.domain ? { domain: cookie.domain } : {}),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {}),
    ...(cookie.sameSite !== undefined ? { sameSite: cookie.sameSite } : {}),
  }
}
