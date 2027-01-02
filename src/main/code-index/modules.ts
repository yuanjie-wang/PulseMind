// ── 项目模块发现与模块依赖（2027-01-02 Netty 反馈刀）──
//
// group_by=module 的桶键，以及 modules 动作的 Maven/Gradle 模块依赖图。模块 = 含
// pom.xml / build.gradle / build.gradle.kts 的目录（根模块 key 为 `.`）；嵌套模块取
// 最深祖先。依赖只解析项目内模块边：Maven 用 artifactId 对齐，Gradle 用
// `project(':path')` 对齐；外部依赖不冒充项目模块。
//
// 扫文件系统但只读清单，不碰索引库——纯辅助层，discoverModules 可由 service 与
// probe 直测。

import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { EXCLUDED_DIRS } from './scanner'
import { rootRelativePath } from './path-glob'

export interface ProjectModule {
  /** 模块目录根相对路径；根模块为 `.` */
  key: string
  name: string
  /** 根相对目录（根模块为空串） */
  relDir: string
  kind: 'maven' | 'gradle'
  /** 根相对清单路径 */
  manifest: string
  artifactId?: string
  /** 项目内被依赖模块的 key（去重、按 key 排序） */
  dependsOn: string[]
}

const MANIFEST_FILES = new Set(['pom.xml', 'build.gradle', 'build.gradle.kts'])
const MAX_MODULE_DEPTH = 8
const xmlParser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true })

interface RawModule {
  key: string
  relDir: string
  kind: 'maven' | 'gradle'
  manifestAbs: string
  manifestRel: string
  artifactId?: string
  /** Maven dependency artifactIds / Gradle project paths（解析前的引用） */
  mavenDeps: string[]
  gradleProjectPaths: string[]
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

function tagText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number') return String(v)
  if (v && typeof v === 'object' && '#text' in (v as Record<string, unknown>)) {
    return tagText((v as Record<string, unknown>)['#text'])
  }
  return ''
}

function parseMavenPom(absPath: string): { artifactId?: string; deps: string[] } {
  let doc: Record<string, unknown>
  try {
    doc = xmlParser.parse(readFileSync(absPath, 'utf-8')) as Record<string, unknown>
  } catch {
    return { deps: [] }
  }
  const project = doc.project as Record<string, unknown> | undefined
  if (!project) return { deps: [] }
  const artifactId = tagText(project.artifactId) || undefined
  const deps: string[] = []
  // 只取 project 直属 dependencies（plugin 的 dependencies 在 build/plugins 下，
  // 不是模块依赖）
  for (const dep of asArray(project.dependencies as unknown)) {
    if (!dep || typeof dep !== 'object') continue
    const depObj = dep as Record<string, unknown>
    const list = depObj.dependency ? asArray(depObj.dependency) : [depObj]
    for (const d of list) {
      if (!d || typeof d !== 'object') continue
      const dep = d as Record<string, unknown>
      if (tagText(dep.scope) === 'test') continue
      const id = tagText(dep.artifactId)
      if (id) deps.push(id)
    }
  }
  return { artifactId, deps }
}

function parseGradleProjectPaths(absPath: string): string[] {
  let text: string
  try {
    text = readFileSync(absPath, 'utf-8')
  } catch {
    return []
  }
  const out: string[] = []
  // Groovy `project(':foo')` / Kotlin `project(":foo")` / `project(path: ':foo')`
  const re = /\bproject\s*\(\s*(?:path\s*:\s*)?['"]([^'"]+)['"]\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[1]) out.push(m[1])
  }
  return out
}

function walkManifests(root: string): RawModule[] {
  const out: RawModule[] = []
  const visit = (dirAbs: string, relDir: string, depth: number): void => {
    if (depth > MAX_MODULE_DEPTH) return
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isFile() || !MANIFEST_FILES.has(entry.name)) continue
      const abs = join(dirAbs, entry.name)
      const kind: 'maven' | 'gradle' = entry.name === 'pom.xml' ? 'maven' : 'gradle'
      const key = relDir || '.'
      const manifestRel = relDir ? `${relDir}/${entry.name}` : entry.name
      const existing = out.find((m) => m.relDir === relDir)
      if (existing) {
        // 同一目录同时有 pom 与 gradle 清单时保留先遇到的 Maven（更常见于本工具
        // 的 Java 工作流）；不重复建两个同 key 模块。
        continue
      }
      const raw: RawModule = {
        key,
        relDir,
        kind,
        manifestAbs: abs,
        manifestRel,
        mavenDeps: [],
        gradleProjectPaths: [],
      }
      if (kind === 'maven') {
        const parsed = parseMavenPom(abs)
        raw.artifactId = parsed.artifactId
        raw.mavenDeps = parsed.deps
      } else {
        raw.gradleProjectPaths = parseGradleProjectPaths(abs)
      }
      out.push(raw)
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (EXCLUDED_DIRS.has(entry.name)) continue
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
      visit(join(dirAbs, entry.name), childRel, depth + 1)
    }
  }
  visit(root, '', 0)
  return out
}

/** 发现项目模块并解析模块间依赖（Maven artifactId / Gradle project 路径）。 */
export function discoverModules(root: string): ProjectModule[] {
  const raw = walkManifests(root)
  if (raw.length === 0) return []
  const keyByArtifact = new Map<string, string>()
  const keyByRel = new Map<string, string>()
  for (const m of raw) {
    keyByRel.set(m.relDir, m.key)
    if (m.artifactId) keyByArtifact.set(m.artifactId, m.key)
  }
  const resolveGradlePath = (projectPath: string): string | null => {
    const cleaned = projectPath.replace(/^:+/, '').replace(/:/g, '/')
    if (keyByRel.has(cleaned)) return keyByRel.get(cleaned)!
    // 相对路径的柔性对齐：唯一后缀目录命中
    const matches = raw.filter((m) => m.relDir === cleaned || m.relDir.endsWith(`/${cleaned}`))
    if (matches.length === 1) return matches[0].key
    return null
  }
  const modules: ProjectModule[] = raw.map((m) => {
    const deps = new Set<string>()
    if (m.kind === 'maven') {
      for (const id of m.mavenDeps) {
        const key = keyByArtifact.get(id)
        if (key && key !== m.key) deps.add(key)
      }
    } else {
      for (const p of m.gradleProjectPaths) {
        const key = resolveGradlePath(p)
        if (key && key !== m.key) deps.add(key)
      }
    }
    return {
      key: m.key,
      name: m.key === '.' ? basename(root) : m.key,
      relDir: m.relDir,
      kind: m.kind,
      manifest: m.manifestRel,
      ...(m.artifactId ? { artifactId: m.artifactId } : {}),
      dependsOn: [...deps].sort(),
    }
  })
  modules.sort((a, b) => a.key.localeCompare(b.key))
  return modules
}

/** 文件对应的模块 key：最深前缀匹配；没有模块清单时回落到顶层目录（根下
 *  文件为 `.`），这样 group_by=module 在任何项目都有用。 */
export function moduleKeyForPath(root: string, absPath: string, modules: ProjectModule[]): string {
  const rel = rootRelativePath(root, absPath)
  const candidates = modules
    .filter((m) =>
      m.relDir === '' ? true : rel === m.relDir || rel.startsWith(`${m.relDir}/`),
    )
    .sort((a, b) => b.relDir.length - a.relDir.length)
  if (candidates.length > 0) return candidates[0].key
  const slash = rel.indexOf('/')
  return slash > 0 ? rel.slice(0, slash) : '.'
}
