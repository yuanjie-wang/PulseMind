// ── 代码符号索引：跨文件边解析（2026-12-31 第四刀）──
//
// 纯路径逻辑（无 fs、无 DB → vitest 直测）：把一条 import（名字 + 源串）按
// 语言惯例映射到项目内候选文件路径。调用方（service.ts）再做「候选文件里
// 是否存在唯一同名符号」的裁决。分辨不了的（同名多候选 / Go 模块路径 / TS
// 路径别名 / 依赖目录）返回空 → 调用方保留名字级未解析，绝不猜。
//
// 语义上限：这是 import 上下文级的定向，不是类型推断——`b.open()` 通过
// 「导入的文件里有几个 open」判断，两个类各有一个 open 时诚实不解析。
//
// 性能（2026-12-31 修大项目卡死）：原实现每次调用都在 allFiles 上全量
// `map(norm)`/`find`，而 service 对每条边、每个 import 反复调用——5000 文件
// 项目退化成 O(F×E×I×F)。现由 createImportResolver 建一次索引（归一化
// 路径表 + basename/目录倒排 + 每 (file, lang, source) 结果缓存），调用方
// 在一次解析批里复用一个 resolver；顶层 resolveImportFiles 保留兼容签名。

import { dirname, resolve, sep } from 'node:path'
import type { CodeIndexLang } from '../../shared/types/code-index'

export interface ResolvableImport {
  /** 导入的简单名（具名/默认/别名/包名） */
  name: string
  /** 模块源串（TS './x' / Java FQN / Python 'a.b' / Rust 'crate::a::B' / C++ include） */
  source: string | null
}

const norm = (p: string): string => p.split(sep).join('/')

const baseOfNorm = (nf: string): string => {
  const i = nf.lastIndexOf('/')
  return i >= 0 ? nf.slice(i + 1) : nf
}

const matchesSuffix = (nf: string, suffix: string): boolean => nf === suffix || nf.endsWith('/' + suffix)

const TS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']

interface ResolverContext {
  normMap: Map<string, string> // 归一化路径 → 原路径（首次出现）
  normOf: Map<string, string> // 原路径 → 归一化路径
  order: Map<string, number> // 原路径 → allFiles 下标（保持扫描序）
  byBasename: Map<string, string[]>
  byDir: Map<string, string[]>
}

function buildContext(allFiles: string[]): ResolverContext {
  const ctx: ResolverContext = {
    normMap: new Map(),
    normOf: new Map(),
    order: new Map(),
    byBasename: new Map(),
    byDir: new Map(),
  }
  for (let i = 0; i < allFiles.length; i++) {
    const f = allFiles[i]
    const nf = norm(f)
    if (!ctx.normMap.has(nf)) ctx.normMap.set(nf, f)
    if (!ctx.normOf.has(f)) ctx.normOf.set(f, nf)
    if (!ctx.order.has(f)) ctx.order.set(f, i)
    const base = baseOfNorm(nf)
    const bl = ctx.byBasename.get(base)
    if (bl) bl.push(f)
    else ctx.byBasename.set(base, [f])
    const dirKey = norm(dirname(f))
    const dl = ctx.byDir.get(dirKey)
    if (dl) dl.push(f)
    else ctx.byDir.set(dirKey, [f])
  }
  return ctx
}

/** 在给定候选子集里做后缀匹配（保持子集原顺序）。 */
function suffixMatchInFiles(files: string[], ctx: ResolverContext, suffixes: string[], excludePath?: string): string[] {
  const normalized = suffixes.map((s) => norm(s).replace(/^\/+/, '')).filter(Boolean)
  if (normalized.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const f of files) {
    if (excludePath && f === excludePath) continue
    const nf = ctx.normOf.get(f) ?? norm(f)
    if (normalized.some((s) => matchesSuffix(nf, s)) && !seen.has(f)) {
      seen.add(f)
      out.push(f)
    }
  }
  return out
}

/** 全项目后缀匹配：basename 倒排先筛候选，再按 allFiles 顺序输出。 */
function suffixMatchFiles(ctx: ResolverContext, suffixes: string[], excludePath?: string): string[] {
  const normalized = suffixes.map((s) => norm(s).replace(/^\/+/, '')).filter(Boolean)
  if (normalized.length === 0) return []
  const found = new Set<string>()
  for (const ns of normalized) {
    const candidates = ctx.byBasename.get(baseOfNorm(ns))
    if (!candidates) continue
    for (const f of candidates) {
      if (excludePath && f === excludePath) continue
      const nf = ctx.normOf.get(f) ?? norm(f)
      if (matchesSuffix(nf, ns)) found.add(f)
    }
  }
  return [...found].sort((a, b) => (ctx.order.get(a) ?? 0) - (ctx.order.get(b) ?? 0))
}

function resolveTsFiles(source: string, fromPath: string, ctx: ResolverContext): string[] {
  // 相对路径（./ ../）：精确解析到绝对路径候选；包名/路径别名不解析（依赖不在索引）
  if (!(source.startsWith('.') || source.startsWith('/'))) return []
  const base = source.startsWith('/') ? resolve(source) : resolve(dirname(fromPath), source)
  const bases: string[] = [base]
  // ESM 风格写 .js 而实际 .ts 的映射
  if (/\.(m|c)?js$/.test(base)) bases.push(base.replace(/\.(m|c)?js$/, (m) => (m.startsWith('.m') ? '.mts' : m.startsWith('.c') ? '.cts' : '.ts')))
  const candidates: string[] = []
  for (const b of bases) {
    candidates.push(b, ...TS_EXTS.map((e) => b + e), ...TS_EXTS.map((e) => `${b}/index${e}`))
  }
  const out: string[] = []
  for (const c of candidates) {
    const found = ctx.normMap.get(norm(c))
    if (found && !out.includes(found)) out.push(found)
  }
  return out
}

function resolvePythonFiles(source: string, fromPath: string, ctx: ResolverContext): string[] {
  if (source.startsWith('.')) {
    // 相对导入：前导点数决定上溯层数，. 之后是模块路径
    const dots = /^\.+/.exec(source)?.[0].length ?? 1
    const rest = source.slice(dots).replace(/\./g, '/')
    let baseDir = dirname(fromPath)
    for (let i = 1; i < dots; i++) baseDir = dirname(baseDir)
    const suffixes = rest ? [`${norm(rest)}.py`, `${norm(rest)}/__init__.py`] : ['__init__.py']
    if (!rest) {
      const f = ctx.normMap.get(norm(baseDir) + '/__init__.py')
      return f ? [f] : []
    }
    const out: string[] = []
    for (const suf of suffixes) {
      const f = ctx.normMap.get(`${norm(baseDir)}/${suf}`)
      if (f && !out.includes(f)) out.push(f)
    }
    return out
  }
  const dotted = source.replace(/\./g, '/')
  const suffixes = [`${dotted}.py`, `${dotted}/__init__.py`]
  // 同目录相对（python 脚本常把同目录当 sys.path）优先于任意后缀
  const sameDirFiles = ctx.byDir.get(norm(dirname(fromPath))) ?? []
  const sameDir = suffixMatchInFiles(sameDirFiles, ctx, suffixes)
  const anywhere = suffixMatchFiles(ctx, suffixes)
  const out: string[] = [...sameDir]
  for (const f of anywhere) if (!out.includes(f)) out.push(f)
  return out
}

function resolveRustFiles(imp: ResolvableImport, ctx: ResolverContext): string[] {
  const source = imp.source ?? ''
  const parts = source.split('::').filter(Boolean)
  if (parts.length === 0) return []
  if (parts[0] === 'crate' || parts[0] === 'self' || parts[0] === 'super') parts.shift()
  const forms: string[] = []
  // `use crate::foo::Bar` 的最后一段是 item 名 → 文件路径不含它
  if (parts.length > 0 && parts[parts.length - 1] === imp.name) forms.push(parts.slice(0, -1).join('/'))
  forms.push(parts.join('/'))
  const suffixes: string[] = []
  for (const p of forms) {
    if (!p) continue
    suffixes.push(`${p}.rs`, `${p}/mod.rs`)
  }
  return suffixMatchFiles(ctx, suffixes)
}

function resolveWithContext(ctx: ResolverContext, imp: ResolvableImport, lang: CodeIndexLang, fromPath: string): string[] {
  const source = imp.source
  if (!source) return []
  switch (lang) {
    case 'typescript':
    case 'tsx':
    case 'javascript':
      return resolveTsFiles(source, fromPath, ctx)
    case 'java': {
      // FQN → com/x/y/Foo.java（任意 source root 下后缀匹配）。嵌套类导入
      // `import a.b.Outer.Inner` 与静态导入 `import static a.b.U.m` 没有自己的
      // 文件：整名落空时退一段落外部类/所在类的文件，解析层再按容器找嵌套符号、
      // 按成员找静态成员（Java 刀）。
      const segments = source.split('.').filter(Boolean)
      const direct = suffixMatchFiles(ctx, [`${segments.join('/')}.java`])
      if (direct.length > 0 || segments.length < 3) return direct
      return suffixMatchFiles(ctx, [`${segments.slice(0, -1).join('/')}.java`])
    }
    case 'python':
      return resolvePythonFiles(source, fromPath, ctx)
    case 'rust':
      return resolveRustFiles(imp, ctx)
    case 'cpp':
      // #include "dir/x.h"：按后缀匹配；include 搜索路径不在索引内时为空
      return suffixMatchFiles(ctx, [source])
    default:
      // go：module import path 与磁盘目录无映射（go.mod 不解析）——保持名字级
      return []
  }
}

/** 一次解析批共用的解析器：索引与结果缓存只建一次（大项目 O(1) 查询）。 */
export interface ImportResolver {
  readonly allFiles: string[]
  resolve(imp: ResolvableImport, lang: CodeIndexLang, fromPath: string): string[]
}

export function createImportResolver(allFiles: string[]): ImportResolver {
  const ctx = buildContext(allFiles)
  const cache = new Map<string, string[]>()
  return {
    allFiles,
    resolve(imp, lang, fromPath) {
      const key = `${lang}\u0000${fromPath}\u0000${imp.source ?? ''}\u0000${imp.name}`
      const hit = cache.get(key)
      if (hit) return hit
      const out = resolveWithContext(ctx, imp, lang, fromPath)
      cache.set(key, out)
      return out
    },
  }
}

/** 一条 import → 项目内候选目标文件（有序去重；空 = 不可解析）。
 *  兼容单次调用签名；批量调用方应持有 createImportResolver 的实例。 */
export function resolveImportFiles(
  imp: ResolvableImport,
  lang: CodeIndexLang,
  fromPath: string,
  allFiles: string[],
  resolver?: ImportResolver,
): string[] {
  if (resolver) return resolver.resolve(imp, lang, fromPath)
  return createImportResolver(allFiles).resolve(imp, lang, fromPath)
}
