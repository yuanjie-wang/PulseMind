// ── 路径 glob（2027-01-01 第七刀：code_index 的 include/exclude）──
//
// 两个消费方必须对同一模式给出同一答案：store 层把模式翻成 SQLite GLOB（在
// LIMIT 之前过滤——截断才诚实），service 层的 references/explore 用 JS 正则过滤。
// 纯函数、无 fs/DB，vitest 直测（tests/path-glob.test.ts）。
//
// 模式语义（2027-01-02 收紧：锚定项目根，不再命中嵌套同名目录）：
// - 逗号分隔；相对项目根，`gateway/**` 只命中根下 gateway/…，不会命中
//   tests/gateway/…（要任意层级用 `**/gateway/**`）；`*`/`?` 跨 `/`（与
//   SQLite GLOB 一致）；`**/` 可匹配零个目录；
// - 无通配符且不像文件名（没有扩展名）的模式视作目录前缀（`tests` = `tests/**`）。
// - 大小写不敏感。

/** 根相对路径（正斜杠、无前导 ./）。service 把绝对路径交给 glob 匹配前先过这里。 */
export function rootRelativePath(root: string, path: string): string {
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  let rel = path.replace(/\\/g, '/')
  if (normRoot && (rel === normRoot || rel.startsWith(`${normRoot}/`))) {
    rel = rel.slice(normRoot.length + 1)
  } else if (rel.startsWith('/')) {
    rel = rel.replace(/^\/+/, '')
  }
  while (rel.startsWith('./')) rel = rel.slice(2)
  return rel
}

/** 单个模式归一：去空白与 `./` 前缀；无通配符且末段不像文件名（没有非前导
 *  的扩展名点）的模式视作目录前缀——`tests` → `tests/**`、`.github` → `.github/**`；
 *  `foo.ts` 原样。空串 → null。 */
export function normalizeGlob(pattern: string): string | null {
  let p = pattern.trim()
  if (!p) return null
  while (p.startsWith('./')) p = p.slice(2)
  const lastSeg = p.slice(p.lastIndexOf('/') + 1)
  if (!/[*?]/.test(p) && lastSeg.indexOf('.') <= 0) p = `${p}/**`
  return p
}

/** 逗号分隔的 glob 列表 → 归一后的非空模式数组。 */
export function parseGlobList(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const out: string[] = []
  for (const part of raw.split(',')) {
    const p = normalizeGlob(part)
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}

function globToRegex(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
          continue
        }
        i++
      }
      re += '.*'
    } else if (ch === '?') re += '.'
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  // 锚定项目根（不再允许任意层级前缀）
  return new RegExp(`^${re}$`, 'i')
}

const regexCache = new Map<string, RegExp>()

/** JS 侧匹配（路径应是项目根相对；正斜杠/反斜杠都归一）。 */
export function globMatches(path: string, pattern: string): boolean {
  let re = regexCache.get(pattern)
  if (!re) {
    re = globToRegex(pattern)
    if (regexCache.size > 200) regexCache.clear()
    regexCache.set(pattern, re)
  }
  const rel = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  return re.test(rel)
}

/** include 空 = 不过滤；exclude 优先（命中任一排除模式即出局）。
 *  path 必须是根相对路径（绝对路径先用 rootRelativePath 换算）。 */
export function matchesGlobs(path: string, include: string[], exclude: string[]): boolean {
  for (const p of exclude) if (globMatches(path, p)) return false
  if (include.length === 0) return true
  return include.some((p) => globMatches(path, p))
}

/** 单模式 SQL GLOB 归一（双星 → 单星；SQLite GLOB 的 `*` 本就跨 `/`）。
 *  含双星斜杠的零目录语义用 globToSqlList 展开成多条。 */
export function globToSql(pattern: string): string {
  return pattern.replace(/\*\*/g, '*').toLowerCase()
}

/** 模式 → 一条或多条 SQLite GLOB：双星斜杠同时产出「零个目录」与「至少一个
 *  目录」两个分支，保证 `**` + `/x.ts` 也命中根级 x.ts（与 JS 侧一致）。 */
export function globToSqlList(pattern: string): string[] {
  const out: string[] = []
  const expand = (idx: number, acc: string): void => {
    const at = pattern.indexOf('**/', idx)
    if (at < 0) {
      out.push(globToSql(acc + pattern.slice(idx)))
      return
    }
    expand(at + 3, acc + pattern.slice(idx, at))
    expand(at + 3, acc + pattern.slice(idx, at) + '*/')
  }
  expand(0, '')
  return [...new Set(out)]
}
