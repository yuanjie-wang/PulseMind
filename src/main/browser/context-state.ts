// ── Cookie / storage read-back (browser tool, 2026-12-05) ──
// Two read-only views of the conversation's cookie jar:
//   cookies.list()  → METADATA ONLY. Values are credentials; a list that
//                     returns them would paste every session token into the
//                     transcript on the first "what cookies are set?".
//   storage.state() → the real Playwright storageState (cookies + localStorage),
//                     for the explicit export case. It DOES carry credentials,
//                     capped and flagged so the model can say what it did.
// Both are per-conversation-scope: the same jar every tab of that conversation
// shares, which dies with the managed browser. Kept Electron-free so the vitest
// suite can cover the caps without a browser.

export const MAX_COOKIE_SUMMARIES = 200
export const MAX_STORAGE_COOKIES = 200
export const MAX_STORAGE_ORIGINS = 50
export const MAX_STORAGE_BYTES = 128 * 1024

export interface CookieLike {
  name: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: 'Strict' | 'Lax' | 'None'
  value: string
}

export interface CookieSummary {
  name: string
  domain: string
  path: string
  /** -1 = session cookie. */
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: string
  /** The only fact about the value we expose: whether there is one. */
  hasValue: boolean
}

export interface CookieListResult {
  cookies: CookieSummary[]
  truncated: boolean
}

export function summarizeCookies(cookies: CookieLike[], max = MAX_COOKIE_SUMMARIES): CookieListResult {
  const kept = cookies.slice(0, max)
  return {
    cookies: kept.map((c) => ({
      name: c.name,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
      hasValue: typeof c.value === 'string' && c.value.length > 0,
    })),
    truncated: cookies.length > kept.length,
  }
}

export interface StorageStateLike {
  cookies: unknown[]
  origins: unknown[]
}

export interface StorageStateResult {
  /** A VALID JSON string (entries are dropped, never cut mid-token). */
  state: string
  bytes: number
  truncated: boolean
  cookieCount: number
  originCount: number
}

/** Serialize under a byte cap by DROPPING whole cookies/origins (origins first
 *  while they outnumber cookies), so the returned string always parses. A
 *  `truncated: true` means the export is not the complete jar. */
export function capStorageState(
  state: StorageStateLike,
  maxBytes = MAX_STORAGE_BYTES,
): StorageStateResult {
  let cookies = state.cookies.slice(0, MAX_STORAGE_COOKIES)
  let origins = state.origins.slice(0, MAX_STORAGE_ORIGINS)
  let truncated = cookies.length < state.cookies.length || origins.length < state.origins.length
  let json = JSON.stringify({ cookies, origins })
  while (Buffer.byteLength(json, 'utf8') > maxBytes && (cookies.length > 0 || origins.length > 0)) {
    if (origins.length >= cookies.length) origins = origins.slice(0, -1)
    else cookies = cookies.slice(0, -1)
    truncated = true
    json = JSON.stringify({ cookies, origins })
  }
  return {
    state: json,
    bytes: Buffer.byteLength(json, 'utf8'),
    truncated,
    cookieCount: cookies.length,
    originCount: origins.length,
  }
}

// ── storage.restore input (2026-12-05, second cut) ──
// The inverse of storage.state(): the model passes back the JSON it got (or a
// hand-built equivalent). Validate the SHAPE here so a bad blob names the
// problem instead of failing inside Playwright's addCookies.

export const MAX_RESTORE_COOKIES = 500
export const MAX_RESTORE_ORIGINS = 100

export interface StorageCookie {
  name: string
  value: string
  domain?: string
  url?: string
  path?: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export interface ParsedOrigin {
  origin: string
  localStorage: Array<{ name: string; value: string }>
}

export interface ParsedStorageState {
  cookies: StorageCookie[]
  origins: ParsedOrigin[]
}

export type ParseStorageStateResult =
  | { ok: true; value: ParsedStorageState }
  | { ok: false; reason: string }

export function parseStorageState(raw: unknown): ParseStorageStateResult {
  let value = raw
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_STORAGE_BYTES) {
      return { ok: false, reason: `输入太大（上限 ${Math.round(MAX_STORAGE_BYTES / 1024)}KB）` }
    }
    try {
      value = JSON.parse(raw)
    } catch {
      return { ok: false, reason: '输入不是合法 JSON' }
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: '需要 storageState 对象或它的 JSON 字符串（{ cookies, origins }）' }
  }
  const obj = value as { cookies?: unknown; origins?: unknown }
  if (obj.cookies !== undefined && !Array.isArray(obj.cookies)) {
    return { ok: false, reason: 'cookies 必须是数组' }
  }
  if (obj.origins !== undefined && !Array.isArray(obj.origins)) {
    return { ok: false, reason: 'origins 必须是数组' }
  }

  const cookies: StorageCookie[] = []
  for (const item of (obj.cookies ?? []).slice(0, MAX_RESTORE_COOKIES)) {
    if (item === null || typeof item !== 'object') {
      return { ok: false, reason: 'cookies 里有非对象条目' }
    }
    const c = item as Record<string, unknown>
    if (typeof c.name !== 'string' || typeof c.value !== 'string') {
      return { ok: false, reason: '每个 cookie 需要 name 与 value 字符串' }
    }
    if (typeof c.domain !== 'string' && typeof c.url !== 'string') {
      return { ok: false, reason: '每个 cookie 需要 domain 或 url' }
    }
    const cookie: StorageCookie = { name: c.name, value: c.value }
    if (typeof c.domain === 'string') {
      cookie.domain = c.domain
      // Playwright accepts url alone, or domain + path as a pair — a domain
      // without a path throws inside addCookies. Default to the root path.
      cookie.path = typeof c.path === 'string' ? c.path : '/'
    }
    if (typeof c.url === 'string') cookie.url = c.url
    if (typeof c.expires === 'number') cookie.expires = c.expires
    if (typeof c.httpOnly === 'boolean') cookie.httpOnly = c.httpOnly
    if (typeof c.secure === 'boolean') cookie.secure = c.secure
    if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') cookie.sameSite = c.sameSite
    cookies.push(cookie)
  }

  const origins: ParsedOrigin[] = []
  for (const item of (obj.origins ?? []).slice(0, MAX_RESTORE_ORIGINS)) {
    if (item === null || typeof item !== 'object') {
      return { ok: false, reason: 'origins 里有非对象条目' }
    }
    const o = item as Record<string, unknown>
    if (typeof o.origin !== 'string') {
      return { ok: false, reason: '每个 origin 需要 origin 字符串' }
    }
    if (o.localStorage !== undefined && !Array.isArray(o.localStorage)) {
      return { ok: false, reason: 'origin.localStorage 必须是数组' }
    }
    const entries: Array<{ name: string; value: string }> = []
    for (const rawEntry of (o.localStorage ?? []) as unknown[]) {
      if (rawEntry === null || typeof rawEntry !== 'object') continue
      const e = rawEntry as Record<string, unknown>
      if (typeof e.name === 'string' && typeof e.value === 'string') {
        entries.push({ name: e.name, value: e.value })
      }
    }
    origins.push({ origin: o.origin, localStorage: entries })
  }

  return { ok: true, value: { cookies, origins } }
}
