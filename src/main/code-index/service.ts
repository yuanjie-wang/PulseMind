// ── 代码符号索引：编排 + 解析器（2026-12-31 第一刀）──
//
// 每项目状态机（idle/scanning/ready/error）+ 查询三件套（outline / 跳转定义 /
// 查找引用）。解析走进程内 LRU（path+hash 键）；扫描增量 = mtime 快路径 +
// hash 慢路径双闸；agent 写经 file-ops 钩子进来做单文件防抖刷新（300ms）。
//
// 解析精度定位（语法级）：
// - 同文件：作用域容器链解析（同名遮蔽正确）；
// - 跨文件：import 定向（TS 相对路径 / Java FQN / Python 模块路径）+ 名字级
//   兜底排序；`obj.method()` 的接收者类型推不出——名字级候选是设计上限；
// - 引用：rg -w 词边界候选 + 命中文件现解析角色过滤（丢字符串/注释）。
//
// 新鲜度（2027-01-02 第二刀）：应用内写入走 file-ops 钩子（300ms 防抖单文件
// 刷新）；外部改动（git checkout/外部编辑器）由项目根递归 fs.watch 兜住——
// 事件黑名单/扩展名/根+嵌套 .gitignore 过滤后攒 350ms 成批，小批逐文件刷新、大批
// （≥40 文件/任意 .gitignore 变动）升级全量增量扫描（mtime 快路径）。watcher
// 挂不上（平台不支持/权限）时仍靠扫描 TTL（10 分钟）兜底；当前文件每次查询
// 都现读现解析，不吃陈旧索引。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'
import type { Tree } from '@lezer/common'
import type {
  CodeGraphExplore,
  CodeGraphExploreGroup,
  CodeGraphExploreSymbol,
  CodeGraphGroup,
  CodeGraphGroupBy,
  CodeGraphInput,
  CodeGraphResult,
  CodeGraphRow,
} from '../../shared/types/code-graph'
import type {
  CodeIndexLang,
  CodeIndexStatus,
  CodeSymbolKind,
  CodeActionItem,
  CodeActionsResult,
  CodeFormatOptions,
  CompletionInfoResult,
  CompletionItem,
  DefinitionCandidate,
  DefinitionResult,
  CompletionsResult,
  DiagnosticItem,
  DiagnosticsResult,
  FormatResult,
  HoverResult,
  OutlineResult,
  OutlineNode,
  ReferenceGroup,
  ReferenceHit,
  ReferencesResult,
  RenameResult,
  TextEdit,
  TextEditFile,
} from '../../shared/types/code-index'
import { parserFor, langForPath } from './langs'
import { callSiteAt, computeLineStarts, extractFile, identifyRole, lineColToOffset, offsetToLineCol, wordAt, type ExtractedSymbol, type ExtractResult } from './extract'
import { scanProject, isUnderRoot, MAX_FILES, MAX_FILE_BYTES, type ScanOversizeFile } from './scanner'
import { watchProjectRoot, type RootWatcherHandle } from './watch'
import {
  tsCodeActions,
  tsCompletion,
  tsCompletionInfo,
  tsDefinition,
  tsDiagnostics,
  tsFormat,
  tsQuickInfo,
  tsReferences,
  tsRename,
  tsResolveIdentifiers,
  disposeTsService,
  setTsFileListProvider,
  type TsDeclTarget,
} from './ts-service'
import { createImportResolver, type ImportResolver } from './resolve'
import { javaMember, resolveJavaCall, resolveJavaType, type JrFile, type JrImport, type JrSupertype, type JrSymbol, type JrWorld } from './java-resolve'
import { matchesGlobs, parseGlobList, rootRelativePath } from './path-glob'
import { KIND_WEIGHT, isTestPath, rankSameFileSymbols, rankPoolByImport } from './rank'
import { indexBuildingNote } from './progress-note'
import { foldGroupBuckets, GRAPH_GROUP_MAX_BUCKETS } from './grouping'
import { refineJavaCandidates } from './java-context'
import { discoverModules, moduleKeyForPath } from './modules'

import * as store from '../storage/code-symbols.db'
import { parseRgLine, ripgrepBinary } from '../utils/ripgrep'

// TS 语义层无 tsconfig 时的文件表来源（注入避免 ts-service 直接依赖 DB）
setTsFileListProvider((root) => [...store.listIndexedFiles(root).keys()])

/** TS ScriptElementKind → CodeSymbolKind（同形直传，别名收编）。 */
const TS_KIND_MAP: Record<string, DefinitionCandidate['kind']> = {
  class: 'class',
  interface: 'interface',
  enum: 'enum',
  'enum member': 'property',
  type: 'type',
  method: 'method',
  function: 'function',
  property: 'property',
  var: 'variable',
  let: 'variable',
  const: 'variable',
  module: 'module',
}

/** TS ScriptElementKind → CM Completion.type 归一化（未知归 text）。 */
const TS_COMPLETION_KIND: Record<string, string> = {
  class: 'class',
  interface: 'interface',
  enum: 'enum',
  'enum member': 'enum',
  type: 'type',
  'type parameter': 'type',
  'primitive type': 'type',
  method: 'method',
  function: 'function',
  'local function': 'function',
  'get accessor': 'property',
  'set accessor': 'property',
  property: 'property',
  var: 'variable',
  let: 'variable',
  const: 'constant',
  'local var': 'variable',
  parameter: 'variable',
  module: 'namespace',
  keyword: 'keyword',
  string: 'text',
  alias: 'variable',
  label: 'text',
  'script element': 'text',
}

const STALE_MS = 10 * 60 * 1000
export const ENSURE_WAIT_MS = 8000
const MAX_CANDIDATES = 8
const MAX_COMPLETIONS = 200
const REF_CAP_HITS = 400
const REF_CAP_FILES = 50
const WRITE_DEBOUNCE_MS = 300
/** 应用内写入的 fs.watch 回声窗（毫秒）：同路径的 watcher 事件在这个窗口内
 *  跳过（写路径自己已排了刷新），避免一次写入跑两遍 refreshOne。 */
const SELF_WRITE_ECHO_MS = 1500
const PARSE_CACHE_MAX = 40
/** 事件循环让步预算（毫秒）：扫描/边解析每跑满这么久就让一拍主进程事件循环。 */
const YIELD_BUDGET_MS = 12
/** 边回填写库批量（事务）：边解析边攒，到批即写入，避免收尾一个超大事务。 */
const EDGE_UPDATE_BATCH = 2000
/** 扫描落库批大小（文件）：全量首扫把 922 次事务提交压成 ~29 次。 */
const SCAN_UPSERT_BATCH = 32
/** 首次全量索引达到这个文件数时，扫描窗口撤下非唯一二级索引、扫完重建。 */
const BULK_INDEX_DEFER_MIN_FILES = 64
/** 解析批达到这个文件数才加载一次全项目「名字 → 符号 id」快照（小批按名查库）。 */
const EDGE_SNAPSHOT_MIN_FILES = 8

// ── 每项目状态 ──

interface ProjectState {
  status: 'idle' | 'scanning' | 'ready' | 'error'
  scanPromise: Promise<void> | null
  filesIndexed: number
  filesSkipped: number
  skipStats: { excludedDir: number; ignored: number; unsupported: number; oversize: number; unreadable: number; capped: number }
  /** 超大文件样本（2027-01-02 体验优化二刀）：coverage 文案点名漏掉的文件 */
  oversizeFiles: ScanOversizeFile[]
  capReached: boolean
  unsupportedCodeFiles: number
  unsupportedCodeExts: Array<{ ext: string; count: number }>
  lastScanAt: number | null
  /** 进度可视化（2027-01-01）：状态快照经 codeIndexStatus 轮询给渲染端徽标。 */
  filesTotal: number
  filesDone: number
  scanPhase?: 'walking' | 'scanning' | 'resolving'
  currentFile: string | null
  error?: string
  pendingWrites: Map<string, ReturnType<typeof setTimeout>>
  /** watcher 小批合并刷新：同一 300ms 窗口内的多个路径一次落库、一次边解析。 */
  pendingBatchRefresh: Set<string>
  pendingBatchTimer: ReturnType<typeof setTimeout> | null
  dirtyDuringScan: boolean
}

const projects = new Map<string, ProjectState>()
/** 项目根 → 递归 watcher（扫描起步时挂；forgetProjectIndex 关）。 */
const watchers = new Map<string, RootWatcherHandle>()
/** 应用内写入时间戳（绝对路径 → ms）：外部批里回声去重用。 */
const selfWriteAt = new Map<string, number>()

const normalizeRoot = (root: string): string => resolve(root)

function getState(root: string): ProjectState {
  let st = projects.get(root)
  if (!st) {
    st = {
      status: 'idle',
      scanPromise: null,
      filesIndexed: 0,
      filesSkipped: 0,
      skipStats: { excludedDir: 0, ignored: 0, unsupported: 0, oversize: 0, unreadable: 0, capped: 0 },
      oversizeFiles: [],
      capReached: false,
      unsupportedCodeFiles: 0,
      unsupportedCodeExts: [],
      lastScanAt: null,
      filesTotal: 0,
      filesDone: 0,
      currentFile: null,
      pendingWrites: new Map(),
      pendingBatchRefresh: new Set(),
      pendingBatchTimer: null,
      dirtyDuringScan: false,
    }
    projects.set(root, st)
  }
  return st
}

function snapshot(root: string): CodeIndexStatus {
  const st = getState(root)
  return {
    root,
    state: st.status,
    filesIndexed: st.filesIndexed,
    filesSkipped: st.filesSkipped,
    skipStats: { ...st.skipStats },
    capReached: st.capReached,
    unsupportedCodeFiles: st.unsupportedCodeFiles,
    unsupportedCodeExts: st.unsupportedCodeExts.map((x) => ({ ...x })),
    lastScanAt: st.lastScanAt,
    filesTotal: st.filesTotal,
    filesDone: st.filesDone,
    ...(st.status === 'scanning' ? { scanPhase: st.scanPhase ?? 'walking', currentFile: st.currentFile } : {}),
    ...(st.error ? { error: st.error } : {}),
  }
}

const yieldLoop = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

// ── 解析 LRU ──

interface ParsedEntry {
  tree: Tree
  extract: ExtractResult
  text: string
  lineStarts: number[]
  lang: CodeIndexLang
}

const parseCache = new Map<string, ParsedEntry>()

function parseAndExtract(path: string, text: string): ParsedEntry | null {
  const lang = langForPath(path)
  if (!lang) return null
  const hash = sha1(text)
  const key = `${path}\u0000${hash}`
  const cached = parseCache.get(key)
  if (cached) {
    parseCache.delete(key)
    parseCache.set(key, cached) // 触达前移
    return cached
  }
  const tree = parserFor(lang).parse(text)
  const entry: ParsedEntry = {
    tree,
    extract: extractFile(lang, text, tree),
    text,
    lineStarts: computeLineStarts(text),
    lang,
  }
  parseCache.set(key, entry)
  if (parseCache.size > PARSE_CACHE_MAX) {
    const oldest = parseCache.keys().next().value
    if (oldest !== undefined) parseCache.delete(oldest)
  }
  return entry
}

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex')

// ── 扫描 ──

function indexOne(root: string, path: string, text: string, size: number, mtimeMs: number): void {
  const parsed = parseAndExtract(path, text)
  if (!parsed) return
  store.upsertIndexedFile(root, path, parsed.lang, sha1(text), size, mtimeMs, parsed.extract.symbols, parsed.extract.imports, parsed.extract.edges, parsed.extract.package)
}

// ── 跨文件边解析（2026-12-31 第四刀；2027-01-01 第七刀按调用形态分家）──
//
// 落库的边先有 target_name；扫完/单文件刷新后把能确定的边连到真实目标符号
// （target_symbol_id）。第四刀的四层裁决对所有调用一视同仁，实测出成体系的
// 假解析：方法调用 `x.foo()` 只记裸名 foo，外部 API 的方法名只要在项目里有一处
// 同名声明（几乎总在测试桩里——桩就是在模仿那个 API）就被 ④ 层连过去（本仓
// `path.resolve` 的 393 条边全连到 ImportResolver.resolve；DOM createElement /
// removeEventListener 连到 tests/ 的 StubDoc / FakeEl；裸调用 `invoke()` 连到
// 测试里的 PresetRunner.invoke）。于是按调用形态分两套证据：
//
// 裸调用 foo()（receiver NULL）——foo 必在词法作用域里（同文件/导入/全局），
// 唯一性是合理代理；四层的候选都只认**顶层**声明（方法/属性不可能是裸调用的
// 目标，「外部同名方法 → 测试桩」整类假解析由这道门拦掉）：
//   ① 同文件唯一顶层同名符号；Java/C++ 先沿所在容器链找可调用成员（隐式 this）；
//   ② 直名 import（import 的简单名 === 目标名）→ 解析 import 源文件 → 该文件里
//      唯一同名顶层符号；
//   ③ 任意 import 候选文件里的唯一同名顶层符号；
//   ④ 全项目唯一同名顶层符号兜底（路径别名 / 同包无 import 等）。
// 带接收者 r.foo()（receiver 非空）——r 的类型语法层推不出，唯一性不是证据：
//   ⓪ r ∈ {this, self, cls, Self} → 所在容器链上唯一的同名成员（由内向外）；
//   ②′ r 是具名容器：同文件声明 / 导入简单名解析到的符号 → 其唯一同名成员；
//      导入名在目标文件无同名符号时按命名空间导入处理（mod.fn() → 顶层 fn）；
//   ③′ import 上下文里唯一同名符号，且其容器名是本文件的导入简单名或同文件
//      声明（Java `f.hello()`：Foo 已导入——保留这类合法解析）；
//   其余保持 NULL。
// 任一层多候选即停（不猜）→ target_symbol_id 保持 NULL，查询层按名字级兜底。
// extends/implements 边不走这套：类型名不是调用，维持第四刀的 ①–④ 全量口径。

type FileSymbolRow = ReturnType<typeof store.getFileSymbols>[number] & { file: string }

/** 一份文件的符号行索引：按名分组 + 按 id（沿 container 链向上走要用）。
 *  `indexed` = 该路径在索引里（resolver 回的候选都在；world.file 对未索引回 null）；
 *  `pkg` = 文件级包名（Java 刀）。 */
interface FileIndex {
  indexed: boolean
  pkg: string | null
  byName: Map<string, FileSymbolRow[]>
  byId: Map<number, FileSymbolRow>
}

interface EdgeResolveCaches {
  allFiles: string[]
  /** 一次解析批共用的 import 解析器（索引 + (file, lang, source) 结果缓存） */
  resolver: ImportResolver
  files: Map<string, FileIndex>
  /** name → 全项目**顶层**同名符号（④ 层缓存） */
  projectNames: Map<string, { id: number; path: string }[]>
  /** 大批解析一次加载的全项目「名字 → 符号 id」快照；小批为 null 走按名查库 */
  nameSnapshot: Map<string, store.ProjectNameIdIndex> | null
  /** file → 边行（types/calls 两趟共用，避免每文件每趟重查） */
  fileEdges: Map<string, ReturnType<typeof store.listFileEdgeRows>>
  /** Java 刀：跨文件符号（父类型上溯用）、文件导入、包内文件、父类型边 */
  symbolById: Map<number, FileSymbolRow | null>
  importsByFile: Map<string, { name: string; source: string | null; line: number; isStatic: boolean }[]>
  packageFiles: Map<string, string[]>
  supertypes: Map<number, JrSupertype[]>
  /** 回调边解析目标限定可调用符号时的 kind 缓存 */
  symbolKinds: Map<number, string>
}

function fileIndex(root: string, path: string, caches: EdgeResolveCaches): FileIndex {
  let idx = caches.files.get(path)
  if (!idx) {
    const rec = store.getIndexedFile(root, path)
    idx = { indexed: rec != null, pkg: rec?.packageName ?? null, byName: new Map(), byId: new Map() }
    if (rec) {
      for (const sym of store.getFileSymbols(root, path)) {
        const row: FileSymbolRow = { ...sym, file: path }
        idx.byId.set(sym.id, row)
        caches.symbolById.set(sym.id, row)
        const list = idx.byName.get(sym.name)
        if (list) list.push(row)
        else idx.byName.set(sym.name, [row])
      }
    }
    caches.files.set(path, idx)
  }
  return idx
}

/** Java 解析世界（java-resolve 的 JrWorld）：全部走缓存，底层是索引 + 解析器。 */
function javaWorld(root: string, caches: EdgeResolveCaches): JrWorld {
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return {
    file: (p) => {
      const idx = fileIndex(root, p, caches)
      return idx.indexed ? idx : null
    },
    imports: (p) => {
      let list = caches.importsByFile.get(p)
      if (!list) {
        list = store.getFileImports(root, p)
        caches.importsByFile.set(p, list)
      }
      return list
    },
    importFiles: (imp, from) => caches.resolver.resolve({ name: imp.name, source: imp.source }, 'java', from),
    packageFiles: (pkg) => {
      let list = caches.packageFiles.get(pkg)
      if (!list) {
        const re = new RegExp(`/${pkg.split('.').map(escapeRe).join('/')}/[^/]+\\.java$`)
        list = caches.allFiles.filter((f) => re.test(f))
        caches.packageFiles.set(pkg, list)
      }
      return list
    },
    supertypes: (id) => {
      let list = caches.supertypes.get(id)
      if (!list) {
        list = store.listHierarchyBySrc(root, [id]).map((e) => ({ kind: e.kind as 'extends' | 'implements', targetId: e.targetId }))
        caches.supertypes.set(id, list)
      }
      return list
    },
    symbol: (id) => {
      const hit = caches.symbolById.get(id)
      if (hit !== undefined) return hit
      const row = store.getSymbolsById(root, [id])[0] ?? null
      caches.symbolById.set(id, row)
      return row
    },
  }
}

/** 同文件候选裁决：唯一命中；多命中只认唯一顶层声明，否则不猜。 */
function pickSameFileSymbol(rows: FileSymbolRow[] | undefined): number | null {
  if (!rows || rows.length === 0) return null
  if (rows.length === 1) return rows[0].id
  const top = rows.filter((r) => r.containerId === -1)
  if (top.length === 1) return top[0].id
  return null
}

/** 裸调用的候选必须是**顶层**声明（模块级函数/类/常量）：方法与属性不可能被裸
 *  调用命中——Java/C++ 的隐式 this 成员走容器链（先于这里），TS/Python/Rust/Go
 *  的类成员裸调用根本不成立。同文件恰有一个同名方法时若不设此门，`resolve(x)`
 *  会连到同文件的 `ResolverLike.resolve`。 */
function pickTopLevelSameFile(rows: FileSymbolRow[] | undefined): number | null {
  const top = (rows ?? []).filter((r) => r.containerId === -1)
  return top.length === 1 ? top[0].id : null
}

/** `this`/`self` 系接收者 → 所在容器链（由内向外）上唯一的同名成员。 */
const SELF_RECEIVERS: Partial<Record<CodeIndexLang, string[]>> = {
  typescript: ['this'],
  tsx: ['this'],
  javascript: ['this'],
  java: ['this'],
  cpp: ['this'],
  python: ['self', 'cls'],
  rust: ['self', 'Self'],
}

/** 隐式 this 的语言：裸调用 `m()` 先找所在容器链上的可调用成员。 */
const IMPLICIT_SELF = new Set<CodeIndexLang>(['java', 'cpp'])
const CALLABLE_KINDS = new Set(['method', 'function'])

/** 某个容器**直属**的同名成员恰一个 → 其 id；零个或多个 → null（不上溯、不猜）。 */
function memberIn(idx: FileIndex, name: string, containerId: number, kinds?: Set<string>): number | null {
  let hit: number | null = null
  let n = 0
  for (const m of idx.byName.get(name) ?? []) {
    if (m.containerId !== containerId) continue
    if (kinds && !kinds.has(m.kind)) continue
    hit = m.id
    n++
  }
  return n === 1 ? hit : null
}

/** 沿容器链由内向外找唯一同名成员：某层恰有一个即命中，某层多个即停。 */
function chainMember(idx: FileIndex, name: string, startContainerId: number, kinds?: Set<string>): number | null {
  let cid = startContainerId
  for (let hop = 0; cid >= 0 && hop < 32; hop++) {
    let hits = 0
    let hit: number | null = null
    for (const m of idx.byName.get(name) ?? []) {
      if (m.containerId !== cid) continue
      if (kinds && !kinds.has(m.kind)) continue
      hit = m.id
      hits++
    }
    if (hits === 1) return hit
    if (hits > 1) return null
    cid = idx.byId.get(cid)?.containerId ?? -1
  }
  return null
}

interface ImportCandidate {
  sym: FileSymbolRow
  file: string
}

/** 裸调用的 import 候选只认顶层声明（理由同 pickTopLevelSameFile）。 */
function topLevelCandidate(c: ImportCandidate): boolean {
  return c.sym.containerId === -1
}

/** 本文件 import 解析出的文件里与 name 同名的符号（exact = 只看简单名相同的
 *  直名 import）。跨文件按 id 去重。 */
function importCandidates(
  root: string,
  imports: { name: string; source: string | null }[],
  name: string,
  exact: boolean,
  lang: CodeIndexLang,
  path: string,
  caches: EdgeResolveCaches,
): ImportCandidate[] {
  const seen = new Set<number>()
  const out: ImportCandidate[] = []
  for (const imp of imports) {
    if (!imp.source) continue
    if (exact && imp.name !== name) continue
    for (const f of caches.resolver.resolve(imp, lang, path)) {
      for (const sym of fileIndex(root, f, caches).byName.get(name) ?? []) {
        if (seen.has(sym.id)) continue
        seen.add(sym.id)
        out.push({ sym, file: f })
      }
    }
  }
  return out
}

/** 调用边的裁决（上面头注释的两套证据；Java 走自己的名字查找规则）。 */
function resolveCall(
  root: string,
  path: string,
  lang: CodeIndexLang | null,
  edge: { srcId: number; targetName: string; receiver: string | null; arity: number | null; line: number },
  own: FileIndex,
  imports: { name: string; source: string | null }[],
  caches: EdgeResolveCaches,
): number | null {
  const name = edge.targetName
  // Java：包感知 + 按声明类型解析接收者 + 重载按实参个数消歧（java-resolve）。
  // 不再回落到下面的名字级弱证据——Java 的证据足够，宁缺毋滥。
  if (lang === 'java') return resolveJavaCall(javaWorld(root, caches), path, edge)?.id ?? null
  if (!lang) return pickSameFileSymbol(own.byName.get(name))

  if (edge.receiver != null) {
    // ⓪ this/self/cls/Self → 所在容器链
    if ((SELF_RECEIVERS[lang] ?? []).includes(edge.receiver)) {
      const src = own.byId.get(edge.srcId)
      if (src) {
        const hit = chainMember(own, name, src.containerId)
        if (hit != null) return hit
      }
    } else {
      // ②′ 具名容器：同文件声明 → 其直属的唯一同名成员（容器在、成员不在就停，
      //    不去别处找）
      const local = pickSameFileSymbol(own.byName.get(edge.receiver))
      if (local != null) return memberIn(own, name, local)
      // ②′ 导入简单名 → 目标文件里的同名容器 → 其唯一同名成员；无同名容器 =
      //    命名空间导入（import * as mod / import mod）→ 那些文件顶层的唯一同名
      const carriers = importCandidates(root, imports, edge.receiver, true, lang, path, caches)
      if (carriers.length > 1) return null
      if (carriers.length === 1) return memberIn(fileIndex(root, carriers[0].file, caches), name, carriers[0].sym.id)
      const nsFiles = new Set<string>()
      for (const imp of imports) {
        if (imp.name === edge.receiver && imp.source) for (const f of caches.resolver.resolve(imp, lang, path)) nsFiles.add(f)
      }
      if (nsFiles.size > 0) {
        const tops = new Set<number>()
        for (const f of nsFiles) for (const m of fileIndex(root, f, caches).byName.get(name) ?? []) if (m.containerId === -1) tops.add(m.id)
        if (tops.size === 1) return [...tops][0]
      }
    }
    // ③′ import 上下文唯一同名，且其容器名是本文件的导入简单名或同文件声明
    const cands = importCandidates(root, imports, name, false, lang, path, caches)
    if (cands.length === 1) {
      const c = cands[0]
      const cname = c.sym.containerId >= 0 ? (fileIndex(root, c.file, caches).byId.get(c.sym.containerId)?.name ?? null) : null
      if (cname && (own.byName.has(cname) || imports.some((i) => i.name === cname))) return c.sym.id
    }
    return null
  }

  // 裸调用。① 同文件唯一**顶层**声明（Java/C++ 先沿容器链找隐式 this 的可调用成员）
  if (IMPLICIT_SELF.has(lang)) {
    const src = own.byId.get(edge.srcId)
    if (src) {
      const hit = chainMember(own, name, src.containerId, CALLABLE_KINDS)
      if (hit != null) return hit
    }
  }
  const same = pickTopLevelSameFile(own.byName.get(name))
  if (same != null) return same
  // ② 直名 import 定向（候选同样只认顶层）
  const direct = new Set(
    importCandidates(root, imports, name, true, lang, path, caches)
      .filter(topLevelCandidate)
      .map((c) => c.sym.id),
  )
  if (direct.size === 1) return [...direct][0]
  // ③ 任意 import 候选文件里的唯一同名**顶层**符号
  const any = new Set(
    importCandidates(root, imports, name, false, lang, path, caches)
      .filter(topLevelCandidate)
      .map((c) => c.sym.id),
  )
  if (any.size === 1) return [...any][0]
  // ④ 全项目唯一同名**顶层**符号兜底（仅裸调用：方法不可能是裸调用的目标）
  let rows = caches.projectNames.get(name)
  if (!rows) {
    rows = projectNameRows(root, name, true, caches)
    caches.projectNames.set(name, rows)
  }
  return rows.length === 1 ? rows[0].id : null
}

/** 全项目同名符号查找：大批解析用一次加载的内存快照，小批走 prepared 按名查询。 */
function projectNameRows(
  root: string,
  name: string,
  topLevelOnly: boolean,
  caches: EdgeResolveCaches,
): { id: number; path: string }[] {
  if (caches.nameSnapshot) {
    const entry = caches.nameSnapshot.get(name)
    const ids = topLevelOnly ? (entry?.top ?? []) : (entry?.all ?? [])
    return ids.map((id) => ({ id, path: '' }))
  }
  return store.lookupSymbolIdsByName(root, name, topLevelOnly)
}

/** extends/implements 边：类型名不是调用，维持第四刀的 ①–④ 全量口径；Java 换成
 *  它自己的查找规则（单类型导入 > 同包 > 通配包里唯一），不再用全项目唯一兜底。 */
function resolveType(
  root: string,
  path: string,
  lang: CodeIndexLang | null,
  edge: { targetName: string },
  own: FileIndex,
  imports: { name: string; source: string | null }[],
  caches: EdgeResolveCaches,
): number | null {
  const name = edge.targetName
  if (lang === 'java') return resolveJavaType(javaWorld(root, caches), path, name)?.id ?? null
  const same = pickSameFileSymbol(own.byName.get(name))
  if (same != null || !lang) return same
  const direct = new Set(importCandidates(root, imports, name, true, lang, path, caches).map((c) => c.sym.id))
  if (direct.size === 1) return [...direct][0]
  const any = new Set(importCandidates(root, imports, name, false, lang, path, caches).map((c) => c.sym.id))
  if (any.size === 1) return [...any][0]
  let rows = caches.projectNames.get(`type:${name}`)
  if (!rows) {
    rows = projectNameRows(root, name, false, caches)
    caches.projectNames.set(`type:${name}`, rows)
  }
  return rows.length === 1 ? rows[0].id : null
}

/** 动态派发边（callback / prop / renders，2027-01-01 第八刀）的裁决：值引用只认
 *  限定证据——同文件唯一顶层声明 / 直名 import 解析出的目标文件顶层唯一同名 /
 *  任意 import 候选文件的唯一顶层同名；**不开放 ④ 全项目唯一兜底**（局部变量名与
 *  外部 API 同名太常见）。带接收者的（`this.fn`、`mod.fn`）走限定容器/命名空间
 *  证据。返回 null = 未解析——该行留在库里（重扫自愈），但查询侧不收（store 的
 *  CALL_EDGE_KINDS_SQL）。 */
function resolveValueRef(
  root: string,
  path: string,
  lang: CodeIndexLang | null,
  edge: { srcId: number; targetName: string; receiver: string | null },
  own: FileIndex,
  imports: { name: string; source: string | null }[],
  caches: EdgeResolveCaches,
): number | null {
  const name = edge.targetName
  if (!lang) return null
  if (edge.receiver != null) {
    if ((SELF_RECEIVERS[lang] ?? []).includes(edge.receiver)) {
      const src = own.byId.get(edge.srcId)
      if (!src) return null
      return chainMember(own, name, src.containerId)
    }
    const local = pickSameFileSymbol(own.byName.get(edge.receiver))
    if (local != null) return memberIn(own, name, local)
    const carriers = importCandidates(root, imports, edge.receiver, true, lang, path, caches)
    if (carriers.length === 1) return memberIn(fileIndex(root, carriers[0].file, caches), name, carriers[0].sym.id)
    const nsFiles = new Set<string>()
    for (const imp of imports) {
      if (imp.name === edge.receiver && imp.source) for (const f of caches.resolver.resolve(imp, lang, path)) nsFiles.add(f)
    }
    if (nsFiles.size > 0) {
      const tops = new Set<number>()
      for (const f of nsFiles) for (const m of fileIndex(root, f, caches).byName.get(name) ?? []) if (m.containerId === -1) tops.add(m.id)
      if (tops.size === 1) return [...tops][0]
    }
    return null
  }
  const same = pickTopLevelSameFile(own.byName.get(name))
  if (same != null) return same
  const direct = new Set(
    importCandidates(root, imports, name, true, lang, path, caches)
      .filter(topLevelCandidate)
      .map((c) => c.sym.id),
  )
  if (direct.size === 1) return [...direct][0]
  const any = new Set(
    importCandidates(root, imports, name, false, lang, path, caches)
      .filter(topLevelCandidate)
      .map((c) => c.sym.id),
  )
  if (any.size === 1) return [...any][0]
  return null
}

/** 调用族边（calls + 动态派发边）——b 批解析在 phase='calls' 处理；其余
 *  （extends/implements）在 phase='types'。 */
function isCallFamilyKind(kind: string): boolean {
  return kind === 'calls' || kind === 'callback' || kind === 'prop' || kind === 'renders'
}

/** 边解析分两趟（Java 刀）：类型边（extends/implements）整体落库之后才算调用边。
 *  Java 的调用裁决沿父类型上溯（javaMember / `super.m()`），读的是父类型边的
 *  target_symbol_id——而边是按批落库的，单趟里先处理的文件算调用时、后处理文件的
 *  父类型边还没写进库（探针实测：Main.java 的 `b.go()` 解析不到 Base.go，只因为
 *  Bar.java 在路径序上排在它后面）。两趟后调用边看到的父类型图是完整的。 */
type EdgePhase = 'types' | 'calls'

/** 回调边只连可调用符号（函数/方法）——2027-01-02 提速刀对齐 CodeGraph
 *  function-ref 的「只匹配 function/method」精度约定，顺带把 import 里同名
 *  常量/类误配挡掉。 */
const CALLBACK_TARGET_KINDS = new Set(['function', 'method'])

function isCallableSymbol(root: string, id: number, caches: EdgeResolveCaches): boolean {
  let kind = caches.symbolKinds.get(id)
  if (kind === undefined) {
    kind = store.getSymbolsById(root, [id])[0]?.kind ?? ''
    caches.symbolKinds.set(id, kind)
  }
  return CALLBACK_TARGET_KINDS.has(kind)
}

function computeEdgeUpdates(root: string, path: string, caches: EdgeResolveCaches, phase: EdgePhase): Array<{ rid: number; symbolId: number | null }> {
  let allEdges = caches.fileEdges.get(path)
  if (!allEdges) {
    allEdges = store.listFileEdgeRows(root, path)
    caches.fileEdges.set(path, allEdges)
  }
  const edges = allEdges.filter((e) => (phase === 'calls' ? isCallFamilyKind(e.kind) : !isCallFamilyKind(e.kind)))
  if (edges.length === 0) return []
  const lang = langForPath(path)
  let imports = caches.importsByFile.get(path)
  if (!imports) {
    imports = lang ? store.getFileImports(root, path) : []
    caches.importsByFile.set(path, imports)
  }
  const own = fileIndex(root, path, caches)
  const updates: Array<{ rid: number; symbolId: number | null }> = []
  for (const edge of edges) {
    let symbolId: number | null
    if (edge.kind === 'calls') {
      symbolId = resolveCall(root, path, lang, edge, own, imports, caches)
    } else if (isCallFamilyKind(edge.kind)) {
      symbolId = resolveValueRef(root, path, lang, edge, own, imports, caches)
      if (symbolId != null && edge.kind === 'callback' && !isCallableSymbol(root, symbolId, caches)) symbolId = null
    } else {
      symbolId = resolveType(root, path, lang, edge, own, imports, caches)
    }
    // 只回写真正变化的边（或需把 semantic 裁决清回语法层的边）：老路径每趟
    // 全量 20 万条 UPDATE，实测占解析 ~4s。
    if (edge.targetSymbolId === symbolId && edge.semantic === 0) continue
    updates.push({ rid: edge.rid, symbolId })
  }
  return updates
}

async function resolveEdgesForPaths(root: string, paths: string[], allFiles?: string[]): Promise<void> {
  const files = allFiles ?? [...store.listIndexedFiles(root).keys()]
  const caches: EdgeResolveCaches = {
    allFiles: files,
    resolver: createImportResolver(files),
    files: new Map(),
    projectNames: new Map(),
    nameSnapshot: paths.length >= EDGE_SNAPSHOT_MIN_FILES ? store.loadProjectSymbolNameIds(root) : null,
    fileEdges: new Map(),
    symbolById: new Map(),
    importsByFile: new Map(),
    packageFiles: new Map(),
    supertypes: new Map(),
    symbolKinds: new Map(),
  }
  // 两趟（见 EdgePhase）：类型边全部 flush 之后才进调用趟——中间这次落库不能省
  for (const phase of ['types', 'calls'] as const) {
    let updates: Array<{ rid: number; symbolId: number | null }> = []
    let lastYieldAt = Date.now()
    for (const p of paths) {
      updates.push(...computeEdgeUpdates(root, p, caches, phase))
      if (updates.length >= EDGE_UPDATE_BATCH) {
        store.setEdgeTargets(root, updates)
        updates = []
      }
      if (Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
        await yieldLoop()
        lastYieldAt = Date.now()
      }
    }
    if (updates.length > 0) store.setEdgeTargets(root, updates)
  }
}

/** 全项目重解析（扫描收尾；TTL 重扫也会跑——名字变了能自愈）。 */
async function resolveProjectEdges(root: string, allFiles: string[]): Promise<void> {
  await resolveEdgesForPaths(root, allFiles, allFiles)
}

/** 单文件刷新后的定向重解析：本文件 + 目标名命中本文件符号的调用方文件
 *  （索引 upsert 先删后插会 CASCADE 把同 id 符号的入边 target_symbol_id 置
 *  NULL——不重解析的话别人的调用会掉回名字级）。 */
async function resolveEdgesAfterRefresh(root: string, path: string): Promise<void> {
  await resolveEdgesAfterRefreshBatch(root, [path])
}

/** 多文件刷新后的定向重解析：并集一次进入解析器，避免 watcher 小批逐文件
 *  重复解析同一批调用方。 */
async function resolveEdgesAfterRefreshBatch(root: string, paths: string[]): Promise<void> {
  const names = new Set<string>()
  const affected = new Set<string>(paths)
  for (const path of paths) for (const s of store.getFileSymbols(root, path)) names.add(s.name)
  if (names.size > 0) {
    for (const p of store.listEdgeOwnerPathsByTargetNames(root, [...names])) affected.add(p)
  }
  await resolveEdgesForPaths(root, [...affected])
}

async function doScan(root: string): Promise<void> {
  const st = getState(root)
  // 扫描起步即挂 watcher：扫描期间的外部改动也能置 dirtyDuringScan 触发二轮收口
  ensureRootWatcher(root)
  const { files, skippedCount, skipStats, oversizeFiles, capped, unsupportedCodeFiles, unsupportedCodeExts } = await scanProject(root)
  const prev = store.listIndexedFiles(root)
  const seen = new Set<string>()
  let unreadable = 0
  let changedCount = 0
  let lastYieldAt = Date.now()
  // 进度可视化（2027-01-01）：walking（scanProject 枚举中）→ scanning（逐文件）→ resolving（边解析）
  st.scanPhase = 'scanning'
  st.filesTotal = files.length
  st.filesDone = 0

  // 2027-01-02 加速刀：首次全量索引（无既有行）窗口撤下非唯一二级索引，扫完
  // 一次表扫描重建（借 CodeGraph bulk-load 取舍）。已有行时不撤——删除与
  // CASCADE 依赖 file_id 索引，撤了反而全表扫。落库按 32 文件一批事务提交。
  const bulk = prev.size === 0 && files.length >= BULK_INDEX_DEFER_MIN_FILES
  if (bulk) store.beginBulkCodeIndexWrite(root)
  const pending: store.IndexedFileUpsert[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    store.upsertIndexedFiles(root, pending.splice(0, pending.length))
  }

  try {
    for (let idx = 0; idx < files.length; idx++) {
      const cand = files[idx]
      st.filesDone = idx
      st.currentFile = relative(root, cand.path)
      seen.add(cand.path)
      const before = prev.get(cand.path)
      // mtime+size 快路径：未动过的文件连读都不读
      if (before && before.mtimeMs === cand.mtimeMs && before.size === cand.size) {
        if (Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
          await yieldLoop()
          lastYieldAt = Date.now()
        }
        continue
      }
      try {
        const text = readFileSync(cand.path, 'utf-8')
        const hash = sha1(text)
        if (!before || before.hash !== hash) {
          const parsed = parseAndExtract(cand.path, text)
          if (parsed) {
            pending.push({
              path: cand.path,
              lang: parsed.lang,
              hash,
              size: cand.size,
              mtimeMs: cand.mtimeMs,
              symbols: parsed.extract.symbols,
              imports: parsed.extract.imports,
              edges: parsed.extract.edges,
              pkg: parsed.extract.package,
            })
            changedCount++
            if (pending.length >= SCAN_UPSERT_BATCH) flush()
          }
        }
      } catch {
        unreadable++
      }
      if (Date.now() - lastYieldAt >= YIELD_BUDGET_MS) {
        await yieldLoop()
        lastYieldAt = Date.now()
      }
    }
    flush()
  } finally {
    if (bulk) store.endBulkCodeIndexWrite(root)
  }

  st.filesDone = files.length
  st.currentFile = null
  let deletedCount = 0
  for (const knownPath of prev.keys()) {
    if (!seen.has(knownPath)) {
      store.deleteIndexedFile(root, knownPath)
      deletedCount++
    }
  }
  store.gcUnusedNames(root)
  // TTL 重扫且一个文件都没变（无新增/改内容/删除）：跳过 40s 的全量边解析。
  // 进程内首次扫描（lastScanAt = null）仍照旧解析——半途崩溃恢复不猜。
  const skipResolve = st.lastScanAt !== null && prev.size > 0 && changedCount === 0 && deletedCount === 0
  if (!skipResolve) {
    st.scanPhase = 'resolving'
    try {
      await resolveProjectEdges(
        root,
        files.map((f) => f.path),
      )
    } catch (err) {
      // 边解析失败不把整个扫描打成 error（行已落库；名字级查询照常）
      console.warn('[code-index] resolveProjectEdges failed:', err)
    }
  }

  st.filesIndexed = store.countIndexedFiles(root)
  st.filesSkipped = skippedCount + unreadable
  st.skipStats = { ...skipStats, unreadable: skipStats.unreadable + unreadable }
  st.oversizeFiles = oversizeFiles.map((f) => ({ ...f }))
  st.capReached = capped
  st.unsupportedCodeFiles = unsupportedCodeFiles
  st.unsupportedCodeExts = unsupportedCodeExts
  st.lastScanAt = Date.now()
  st.scanPhase = undefined
  st.currentFile = null
  st.status = 'ready'
}

function startScan(root: string): void {
  const st = getState(root)
  if (st.scanPromise) return
  st.status = 'scanning'
  st.scanPhase = 'walking'
  st.filesTotal = 0
  st.filesDone = 0
  st.currentFile = null
  st.error = undefined
  const promise = doScan(root)
    .catch((err: unknown) => {
      st.status = 'error'
      st.scanPhase = undefined
      st.currentFile = null
      st.error = err instanceof Error ? err.message : String(err)
    })
    .finally(() => {
      st.scanPromise = null
      // 扫描期间落进的写钩子：再来一轮增量，收敛到新鲜
      if (st.dirtyDuringScan) {
        st.dirtyDuringScan = false
        startScan(root)
      }
    })
  st.scanPromise = promise
}

/** 未扫（idle）或过期（ready 且超 TTL）→ 后台起扫（不等待）。 */
function startScanIfStale(root: string): void {
  const st = getState(root)
  const stale = st.status === 'ready' && st.lastScanAt !== null && Date.now() - st.lastScanAt > STALE_MS
  if (st.status === 'idle' || stale) startScan(root)
}

/** 确保项目已索引（未扫/过期则后台起扫），最多等 waitMs 后返回当前快照。 */
export async function ensureCodeIndex(root: string, waitMs = ENSURE_WAIT_MS): Promise<CodeIndexStatus> {
  const r = normalizeRoot(root)
  startScanIfStale(r)
  const st = getState(r)
  if (st.scanPromise) {
    await Promise.race([st.scanPromise, new Promise((r2) => setTimeout(r2, Math.max(waitMs, 0)))])
  }
  return snapshot(r)
}

export function getCodeIndexStatus(root: string): CodeIndexStatus {
  return snapshot(normalizeRoot(root))
}

// ── 写钩子（file-ops 成功路径 fire-and-forget 调用）──

/** 单文件刷新排队（300ms 防抖；扫描期间只置 dirtyDuringScan，扫完再来一轮）。 */
function scheduleRefresh(root: string, abs: string): void {
  const st = getState(root)
  if (st.status === 'scanning') {
    st.dirtyDuringScan = true
    return
  }
  const existing = st.pendingWrites.get(abs)
  if (existing) clearTimeout(existing)
  st.pendingWrites.set(
    abs,
    setTimeout(() => {
      st.pendingWrites.delete(abs)
      if (st.status === 'scanning') {
        st.dirtyDuringScan = true
        return
      }
      void refreshOne(root, abs)
    }, WRITE_DEBOUNCE_MS),
  )
}

// ── 项目根 fs.watch 新鲜度（2027-01-02 第二刀）──

function ensureRootWatcher(root: string): void {
  if (watchers.has(root)) return
  let handle: RootWatcherHandle | null = null
  handle = watchProjectRoot(root, {
    onBatch: (paths) => onExternalBatch(root, paths),
    onBulk: () => onExternalBulk(root),
    onWarn: (msg, err) => console.warn(`[code-index] ${msg}`, err ?? ''),
    onClosed: () => {
      if (handle && watchers.get(root) === handle) watchers.delete(root)
    },
  })
  if (handle) watchers.set(root, handle)
}

/** watcher 小批合并刷新排队：窗口内多个路径批成一次 refreshBatch（一次
 *  批量落库 + 一次定向边解析），避免逐文件重复建 resolver/解析同一批调用方。 */
function scheduleBatchRefresh(root: string, paths: string[]): void {
  const st = getState(root)
  if (paths.length === 0) return
  for (const abs of paths) st.pendingBatchRefresh.add(abs)
  if (st.pendingBatchTimer) clearTimeout(st.pendingBatchTimer)
  st.pendingBatchTimer = setTimeout(() => {
    st.pendingBatchTimer = null
    if (st.pendingBatchRefresh.size === 0) return
    const batch = [...st.pendingBatchRefresh]
    st.pendingBatchRefresh.clear()
    if (st.status === 'scanning') {
      st.dirtyDuringScan = true
      return
    }
    void refreshBatch(root, batch)
  }, WRITE_DEBOUNCE_MS)
}

/** watcher 小批：合并后的文件一同走增量刷新；应用内写入的回声在窗口内跳过。 */
function onExternalBatch(root: string, paths: string[]): void {
  const st = getState(root)
  if (st.status === 'scanning') {
    st.dirtyDuringScan = true
    return
  }
  const now = Date.now()
  const effective: string[] = []
  for (const abs of paths) {
    const seen = selfWriteAt.get(abs)
    if (seen !== undefined && now - seen < SELF_WRITE_ECHO_MS) continue
    effective.push(abs)
  }
  scheduleBatchRefresh(root, effective)
  if (selfWriteAt.size > 256) {
    for (const [p, t] of selfWriteAt) {
      if (now - t >= SELF_WRITE_ECHO_MS) selfWriteAt.delete(p)
    }
  }
}

/** watcher 大批/无法定位的事件/根 .gitignore 变动：全量增量扫描一次收口。 */
function onExternalBulk(root: string): void {
  const st = getState(root)
  if (st.status === 'scanning') {
    st.dirtyDuringScan = true
    return
  }
  startScan(root)
}

function closeRootWatcher(root: string): void {
  const w = watchers.get(root)
  if (!w) return
  w.close()
  watchers.delete(root)
}

/** agent/预览写入后的单文件刷新。找不到归属项目时静默忽略（该项目没索引过）。 */
export function noteFileWrite(path: string): void {
  try {
    const abs = resolve(path)
    if (!langForPath(abs)) return
    const root = owningRoot(abs)
    if (!root) return
    selfWriteAt.set(abs, Date.now())
    scheduleRefresh(root, abs)
  } catch (err) {
    console.warn('[code-index] noteFileWrite failed:', err)
  }
}

/** 删除/改名旧路径：立即摘行（改名的新路径由 noteFileWrite 兜刷新）。 */
export function noteFileDeleted(path: string): void {
  try {
    const abs = resolve(path)
    const root = owningRoot(abs)
    if (!root) return
    store.deleteIndexedFile(root, abs)
    const st = getState(root)
    st.filesIndexed = store.countIndexedFiles(root)
  } catch (err) {
    console.warn('[code-index] noteFileDeleted failed:', err)
  }
}

function owningRoot(abs: string): string | null {
  for (const root of projects.keys()) {
    if (isUnderRoot(root, abs)) return root
  }
  return null
}

async function refreshOne(root: string, path: string): Promise<void> {
  try {
    let text: string
    try {
      text = readFileSync(path, 'utf-8')
    } catch {
      store.deleteIndexedFile(root, path) // 删除/不可读 → 摘行
      getState(root).filesIndexed = store.countIndexedFiles(root)
      return
    }
    let size = 0
    let mtimeMs = 0
    try {
      const st = statSync(path)
      size = st.size
      mtimeMs = Math.round(st.mtimeMs)
    } catch {
      // stat 失败不拦落库（mtime 0 只损失一次快路径）
    }
    indexOne(root, path, text, size, mtimeMs)
    try {
      await resolveEdgesAfterRefresh(root, path)
    } catch (err) {
      console.warn('[code-index] resolveEdgesAfterRefresh failed:', err)
    }
    const st = getState(root)
    st.filesIndexed = store.countIndexedFiles(root)
  } catch (err) {
    console.warn('[code-index] refreshOne failed:', err)
  }
}

/** watcher 小批合并刷新：一个事务落一批文件，随后按名字并集一次定向重解析。 */
async function refreshBatch(root: string, paths: string[]): Promise<void> {
  try {
    const upserts: store.IndexedFileUpsert[] = []
    const changedPaths: string[] = []
    for (const path of paths) {
      try {
        const text = readFileSync(path, 'utf-8')
        const parsed = parseAndExtract(path, text)
        if (!parsed) continue
        let size = 0
        let mtimeMs = 0
        try {
          const st = statSync(path)
          size = st.size
          mtimeMs = Math.round(st.mtimeMs)
        } catch {
          // stat 失败不拦落库（mtime 0 只损失一次快路径）
        }
        upserts.push({
          path,
          lang: parsed.lang,
          hash: sha1(text),
          size,
          mtimeMs,
          symbols: parsed.extract.symbols,
          imports: parsed.extract.imports,
          edges: parsed.extract.edges,
          pkg: parsed.extract.package,
        })
        changedPaths.push(path)
      } catch {
        store.deleteIndexedFile(root, path) // 删除/不可读 → 摘行
      }
    }
    if (upserts.length > 0) {
      store.upsertIndexedFiles(root, upserts)
      try {
        await resolveEdgesAfterRefreshBatch(root, changedPaths)
      } catch (err) {
        console.warn('[code-index] resolveEdgesAfterRefreshBatch failed:', err)
      }
    }
    getState(root).filesIndexed = store.countIndexedFiles(root)
  } catch (err) {
    console.warn('[code-index] refreshBatch failed:', err)
  }
}

// ── 大纲 ──

export function getOutline(root: string, path: string): OutlineResult {
  const r = normalizeRoot(root)
  const st = getState(r)
  const status = st.status
  const lang = langForPath(path)
  if (!lang) return { status, lang: null, nodes: [] }
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return { status, lang, nodes: [] }
  }
  const parsed = parseAndExtract(path, text)
  if (!parsed) return { status, lang, nodes: [] }
  const nodes: OutlineNode[] = parsed.extract.symbols.map((s, i) => ({
    id: i + 1,
    name: s.name,
    kind: s.kind,
    line: s.line,
    col: s.col,
    endLine: s.endLine,
    containerId: s.container >= 0 ? s.container + 1 : -1,
    signature: s.signature,
  }))
  return { status, lang, nodes }
}

// ── Java 跳转/hover 查询（2027-01-01：接入 java-resolve + 当前文本 overlay）──
//
// code_index 的边解析已经走 java-resolve（包感知/通配/父类型/静态导入），但编辑器
// 里的 Cmd+Click / hover 仍是名字级候选 + java-context 文本消歧。这里把当前文件
// 现解析结果合成一份 JrWorld overlay（正数合成 id，避开 -1 顶层哨兵），让查询
// 和边解析用同一套 Java 名字查找规则；解析不到返回 null，调用方再回落到名字级
// 候选管道（JDK/三方库/var/复杂链式仍按原样诚实降级）。

const JAVA_OVERLAY_ID_BASE = 2 ** 40

interface JavaQueryOverlay {
  world: JrWorld
  candidateOf: (sym: JrSymbol) => DefinitionCandidate
}

function javaQueryOverlay(root: string, path: string, parsed: ParsedEntry): JavaQueryOverlay {
  const symbols = parsed.extract.symbols
  const idOf = (idx: number): number => JAVA_OVERLAY_ID_BASE + idx
  const overlayById = new Map<number, JrSymbol>()
  const overlayOrig = new Map<number, ExtractedSymbol>()
  const overlayByIdx = new Map<number, number>()
  const overlayByName = new Map<string, JrSymbol[]>()
  for (let i = 0; i < symbols.length; i++) {
    const s = symbols[i]
    const id = idOf(i)
    const js: JrSymbol = {
      id,
      name: s.name,
      kind: s.kind,
      containerId: s.container < 0 ? -1 : idOf(s.container),
      line: s.line,
      file: path,
      typeName: s.type ?? null,
      params: s.params ?? null,
      locals: s.locals ?? null,
    }
    overlayById.set(id, js)
    overlayOrig.set(id, s)
    overlayByIdx.set(id, i)
    const list = overlayByName.get(s.name)
    if (list) list.push(js)
    else overlayByName.set(s.name, [js])
  }
  const overlayFile: JrFile = { pkg: parsed.extract.package, byName: overlayByName, byId: overlayById }
  const overlayImports: JrImport[] = parsed.extract.imports.map((i) => ({
    name: i.name,
    source: i.source,
    isStatic: !!i.isStatic,
  }))
  const allFiles = [...store.listIndexedFiles(root).keys()]
  if (!allFiles.includes(path)) allFiles.push(path)
  const caches: EdgeResolveCaches = {
    allFiles,
    resolver: createImportResolver(allFiles),
    files: new Map(),
    projectNames: new Map(),
    nameSnapshot: null,
    fileEdges: new Map(),
    symbolById: new Map(),
    importsByFile: new Map(),
    packageFiles: new Map(),
    supertypes: new Map(),
    symbolKinds: new Map(),
  }
  const base = javaWorld(root, caches)
  const overlaySupertypes = new Map<number, JrSupertype[]>()
  const world: JrWorld = {
    file: (p) => (p === path ? overlayFile : base.file(p)),
    imports: (p) => (p === path ? overlayImports : base.imports(p)),
    importFiles: (imp, from) => base.importFiles(imp, from),
    packageFiles: (pkg) => {
      const files = base.packageFiles(pkg)
      if (parsed.extract.package === pkg && !files.includes(path)) return [...files, path]
      return files
    },
    supertypes: (id) => {
      if (!overlayOrig.has(id)) return base.supertypes(id)
      let cached = overlaySupertypes.get(id)
      if (!cached) {
        const idx = overlayByIdx.get(id)
        cached = []
        if (idx != null) {
          for (const e of parsed.extract.edges) {
            if (e.kind !== 'extends' && e.kind !== 'implements') continue
            if (e.src !== idx) continue
            const target = resolveJavaType(world, path, e.target)
            cached.push({ kind: e.kind, targetId: target?.id ?? null })
          }
        }
        overlaySupertypes.set(id, cached)
      }
      return cached
    },
    symbol: (id) => overlayById.get(id) ?? base.symbol(id),
  }
  const candidateOf = (sym: JrSymbol): DefinitionCandidate => {
    const orig = overlayOrig.get(sym.id)
    let col = orig?.col ?? 0
    let signature: string | null = orig?.signature ?? null
    if (!orig) {
      const row = store.getSymbolsById(root, [sym.id])[0]
      if (row) {
        col = row.col
        signature = row.signature
      }
    }
    const containerName = sym.containerId >= 0 ? (world.symbol(sym.containerId)?.name ?? null) : null
    return {
      path: sym.file,
      line: sym.line,
      col,
      name: sym.name,
      kind: sym.kind as DefinitionCandidate['kind'],
      containerName,
      signature,
    }
  }
  return { world, candidateOf }
}

/** 光标处最内层包含符号（调用源）的数组下标；无包含符号返回 -1。 */
function javaEnclosingSymbolIndex(symbols: ExtractedSymbol[], line: number): number {
  let best = -1
  for (let i = 0; i < symbols.length; i++) {
    const s = symbols[i]
    const end = s.endLine ?? s.line
    if (s.line <= line && line <= end) {
      if (best < 0 || s.line > symbols[best].line || (s.line === symbols[best].line && i > best)) best = i
    }
  }
  return best
}

interface JavaLiveResolution {
  candidate: DefinitionCandidate | null
  /** 类型引用经 java-resolve 判定无项目内目标（外部库/不匹配的跨包同名）：
   *  名字级回落里同名的 class/interface/enum 都是假阳性，过滤掉。 */
  suppressTypeFallback: boolean
}

/** Java 精确定义解析：调用点走 java-resolve 的调用裁决（接收者声明类型/通配/
 *  静态导入/父类型上溯/arity），类型引用走包感知类型解析。解析不到返回
 *  candidate=null，调用方再回落到名字级候选管道。 */
function resolveJavaDefinitionLive(
  root: string,
  path: string,
  parsed: ParsedEntry,
  text: string,
  offset: number,
  word: string,
  line: number,
): JavaLiveResolution {
  const overlay = javaQueryOverlay(root, path, parsed)
  const world = overlay.world
  const call = callSiteAt(parsed.tree, text, offset)
  if (call && call.target === word) {
    const srcIdx = javaEnclosingSymbolIndex(parsed.extract.symbols, line)
    if (srcIdx >= 0) {
      const srcId = JAVA_OVERLAY_ID_BASE + srcIdx
      let target = resolveJavaCall(world, path, {
        srcId,
        targetName: word,
        receiver: call.receiver,
        arity: call.arity,
        line,
      })
      if (target && call.isNew) {
        const ctor = javaMember(world, target, word, call.arity)
        if (ctor) target = ctor
      }
      if (target) return { candidate: overlay.candidateOf(target), suppressTypeFallback: false }
    }
  }
  // 类型引用（import/extends/字段类型/接收者类名等）：只对类名习惯的大写开头尝试，
  // 避免把同名小写变量误解析成某个类；声明本行上的符号交给下方同文件排序。
  if (/^[A-Z]/.test(word) && !parsed.extract.symbols.some((s) => s.name === word && s.line === line)) {
    const type = resolveJavaType(world, path, word)
    if (type) return { candidate: overlay.candidateOf(type), suppressTypeFallback: false }
    return { candidate: null, suppressTypeFallback: true }
  }
  return { candidate: null, suppressTypeFallback: false }
}

// ── 跳转定义 ──

export function findDefinition(root: string, path: string, line: number, col: number): DefinitionResult {
  const r = normalizeRoot(root)
  const result: DefinitionResult = { word: '', candidates: [] }
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return result
  }
  const lang = langForPath(path)
  if (!lang) return result
  const offset = lineColToOffset(computeLineStarts(text), line, col)
  const word = wordAt(text, offset)
  if (!word) return result
  result.word = word

  // ⓪ 语义臂（2026-12-31 第三刀）：TS 系且项目带 TS 引擎 → **语义结果整体
  //    替换**（类型感知：`b.open()` → Box.open）；TS 缺席或返回空 → 走语法层。
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
    const sem = tsDefinition(r, path, offset)
    if (sem && sem.length > 0) {
      result.candidates = sem.slice(0, MAX_CANDIDATES).map((h) => ({
        path: h.path,
        line: h.line,
        col: h.col,
        name: word,
        kind: TS_KIND_MAP[h.kind] ?? (h.kind as DefinitionCandidate['kind']),
        containerName: h.containerName,
        signature: null,
      }))
      return result
    }
  }

  const parsed = parseAndExtract(path, text)
  if (!parsed) return result

  // Java ⓪：先走 java-resolve（与 code_index 边解析同源）拿精确目标；解析不到
  // 才落到下面的名字级候选 + java-context 文本消歧（JDK/var/复杂链式兜底）。
  let javaSuppressTypeFallback = false
  if (lang === 'java') {
    const exact = resolveJavaDefinitionLive(r, path, parsed, text, offset, word, line)
    if (exact.candidate) {
      result.candidates = [exact.candidate]
      return result
    }
    javaSuppressTypeFallback = exact.suppressTypeFallback
  }

  // ① 同文件：作用域感知排序（rank.ts 纯函数——遮蔽/就近向上/提升场景）
  const sameFileRanked = rankSameFileSymbols(
    parsed.extract.symbols.filter((s) => s.name === word),
    line,
  )
  const cursorLine = line

  const toCandidate = (
    sym: { name: string; kind: string; line: number; col: number; signature: string | null; container: number },
    symPath: string,
  ): DefinitionCandidate => {
    const containerSym = sym.container >= 0 ? parsed.extract.symbols[sym.container] : null
    return {
      path: symPath,
      line: sym.line,
      col: sym.col,
      name: sym.name,
      kind: sym.kind as DefinitionCandidate['kind'],
      containerName: containerSym ? containerSym.name : null,
      signature: sym.signature,
    }
  }

  const candidates: DefinitionCandidate[] = []
  const seenKey = new Set<string>()
  // Java 要做接收者/重载消歧：先收更宽的候选池，消歧后再截到展示上限——
  // 否则同类重载或噪声靠前的同名符号可能把真正的目标挤在 8 之后。
  const collectLimit = lang === 'java' ? 24 : MAX_CANDIDATES
  const pushUnique = (c: DefinitionCandidate): boolean => {
    const key = `${c.path}:${c.line}:${c.col}`
    if (seenKey.has(key)) return false
    seenKey.add(key)
    candidates.push(c)
    return true
  }

  for (const s of sameFileRanked.slice(0, lang === 'java' ? 8 : 2)) {
    if (candidates.length >= collectLimit) break
    void cursorLine
    pushUnique(toCandidate(s, path))
  }

  // ② import 定向：命中导入名的候选按导入源排序置前
  const importHit = parsed.extract.imports.find((i) => i.name === word)
  if (importHit) {
    const pool = store.lookupSymbolsByName(r, word, 40)
    const ranked = rankPoolByImport(pool, importHit.source, lang, path, r)
    for (const c of ranked) {
      if (candidates.length >= collectLimit) break
      pushUnique({
        path: c.path,
        line: c.line,
        col: c.col,
        name: c.name,
        kind: c.kind,
        containerName: c.containerName,
        signature: c.signature,
      })
    }
  }

  // ③ 名字级兜底（无 import 命中或候选未满）
  if (candidates.length < collectLimit) {
    const pool = store.lookupSymbolsByName(r, word, 60)
    pool.sort((a, b) => {
      const dirA = dirname(a.path) === dirname(path) ? 0 : 1
      const dirB = dirname(b.path) === dirname(path) ? 0 : 1
      return dirA - dirB || (KIND_WEIGHT[a.kind] ?? 9) - (KIND_WEIGHT[b.kind] ?? 9) || a.path.localeCompare(b.path) || a.line - b.line
    })
    for (const c of pool) {
      if (candidates.length >= collectLimit) break
      pushUnique({
        path: c.path,
        line: c.line,
        col: c.col,
        name: c.name,
        kind: c.kind,
        containerName: c.containerName,
        signature: c.signature,
      })
    }
  }

  const refined = lang === 'java' ? refineJavaCandidates(text, offset, word, candidates, { currentPath: path, currentLine: line }) : candidates
  const filtered =
    javaSuppressTypeFallback
      ? refined.filter((c) => c.kind !== 'class' && c.kind !== 'interface' && c.kind !== 'enum' && c.kind !== 'type')
      : refined
  result.candidates = filtered.slice(0, MAX_CANDIDATES)
  return result
}

/** import 命中的候选排序：见 rank.ts（纯函数，单测覆盖）。
 *  此处的 pool 是 DB 行（SymbolLookupRow），结构与 PoolRow 兼容。 */

// ── 查找引用 ──

const REF_EXCLUDES = ['-g', '!.pulsemind/**', '-g', '!node_modules/**', '-g', '!.git/**', '-g', '!dist/**', '-g', '!build/**', '-g', '!out/**']

export function findReferences(root: string, path: string, line: number, col: number): ReferencesResult {
  const r = normalizeRoot(root)
  const result: ReferencesResult = { word: '', total: 0, rawTotal: 0, skippedFiles: 0, source: null, groups: [] }
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return result
  }
  const lang = langForPath(path)
  if (!lang) return result
  const offset = lineColToOffset(computeLineStarts(text), line, col)
  const word = wordAt(text, offset)
  if (!word) return result
  result.word = word

  // ⓪ 语义臂（2026-12-31 第三刀）：TS 系且带 TS 引擎 → 语义引用**整体替换**
  //    rg+角色过滤（精确到类型：同名不同类不混）；TS 缺席/无结果 → 语法层。
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
    const sem = tsReferences(r, path, offset)
    if (sem && sem.length > 0) {
      // 声明位对照：tsDefinition 的首批命中即声明 span，重合的标 declaration
      const defs = tsDefinition(r, path, offset) ?? []
      const defKeys = new Set(defs.map((d) => `${d.path}:${d.line}:${d.col}`))
      const textCache = new Map<string, string[]>()
      const lineText = (p: string, ln: number): string => {
        let lines = textCache.get(p)
        if (!lines) {
          try {
            lines = readFileSync(p, 'utf-8').split('\n')
          } catch {
            lines = []
          }
          textCache.set(p, lines)
        }
        return (lines[ln - 1] ?? '').trim().slice(0, 200)
      }
      const byPath = new Map<string, ReferenceHit[]>()
      for (const h of sem) {
        const hit: ReferenceHit = {
          line: h.line,
          col: h.col,
          text: lineText(h.path, h.line),
          role: defKeys.has(`${h.path}:${h.line}:${h.col}`) ? 'declaration' : 'reference',
        }
        const list = byPath.get(h.path)
        if (list) list.push(hit)
        else byPath.set(h.path, [hit])
      }
      const groups: ReferenceGroup[] = [...byPath.keys()].sort().map((p) => ({
        path: p,
        hits: (byPath.get(p) ?? []).sort((a, b) => a.line - b.line || a.col - b.col),
      }))
      const total = groups.reduce((n, g) => n + g.hits.length, 0)
      return { ...result, total, rawTotal: total, skippedFiles: 0, source: 'semantic', groups }
    }
  }

  const args = ['-n', '--no-heading', '--max-columns', '300', '--max-columns-preview', '--sort', 'path', '-w', ...REF_EXCLUDES, '--', word, r]
  let stdout = ''
  try {
    // 同步等一拍（rg 退出码 1 = 无命中，execFileSync 抛的错里带 stdout 照用）
    stdout = execFileSync(ripgrepBinary(), args, { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }).toString()
  } catch (err: unknown) {
    const e = err as { stdout?: Buffer | string }
    const partial = typeof e?.stdout === 'string' ? e.stdout : e?.stdout ? (e.stdout as Buffer).toString() : ''
    if (!partial) return result // rg 起不来/超时且无部分结果：诚实返回空
    stdout = partial
  }

  const rawHits: { path: string; line: number; text: string }[] = []
  for (const l of stdout.split('\n')) {
    if (!l) continue
    const parsed = parseRgLine(l)
    if (!parsed || parsed.lineNum <= 0) continue
    rawHits.push({ path: parsed.absPath, line: parsed.lineNum, text: parsed.content })
    if (rawHits.length >= REF_CAP_HITS) break
  }
  result.rawTotal = rawHits.length

  const byPath = new Map<string, { line: number; text: string }[]>()
  for (const h of rawHits) {
    const list = byPath.get(h.path)
    if (list) list.push({ line: h.line, text: h.text })
    else byPath.set(h.path, [{ line: h.line, text: h.text }])
  }

  const paths = [...byPath.keys()].sort()
  const verified = paths.slice(0, REF_CAP_FILES)
  result.skippedFiles = paths.length - verified.length

  const groups: ReferenceGroup[] = []
  let total = 0
  for (const p of verified) {
    const fileLang = langForPath(p)
    let parsedFile: ParsedEntry | null = null
    let fileText: string | null = null
    try {
      fileText = readFileSync(p, 'utf-8')
      parsedFile = fileLang ? parseAndExtract(p, fileText) : null
    } catch {
      parsedFile = null
    }
    const starts = parsedFile ? parsedFile.lineStarts : fileText ? computeLineStarts(fileText) : null
    const hits: ReferenceHit[] = []
    for (const hit of byPath.get(p) ?? []) {
      if (!fileText || !starts) continue // 不可读文件：命中丢弃，skippedFiles 只记文件级
      // rg 无列号：行内顺序找词（同行多次出现按位置推进）
      const lineTextStart = starts[hit.line - 1] ?? 0
      const lineEnd = hit.line < starts.length ? starts[hit.line] - 1 : fileText.length
      const lineRaw = fileText.slice(lineTextStart, lineEnd)
      let colInLine = 0
      let found = -1
      // 该行此前可能已消费过若干命中位置
      const prior = hits.filter((h) => h.line === hit.line).length
      for (let attempt = 0; attempt <= prior; attempt++) {
        found = lineRaw.indexOf(word, colInLine)
        if (found < 0) break
        colInLine = found + word.length
      }
      if (found < 0) found = 0
      const offsetInFile = lineTextStart + found
      if (!fileLang || !parsedFile) continue
      const role = identifyRole(fileLang, fileText, parsedFile.tree, offsetInFile)
      if (role === 'other') continue // 字符串/注释——正是要滤的噪音
      hits.push({ line: hit.line, col: found, text: lineRaw.trim().slice(0, 200), role })
    }
    if (hits.length > 0) {
      groups.push({ path: p, hits })
      total += hits.length
    }
  }
  result.total = total
  result.groups = groups
  result.source = total > 0 ? 'syntax' : null
  return result
}

// ── 符号图查询（2026-12-31 第二刀；2027-01-01 第七刀加 references 与范围参数）──

const GRAPH_ROW_CAP = 200
const DECL_CANDIDATE_CAP = 12

/** callers/callees/hierarchy/references 四查询。callers/callees 在 TS/JS 项目
 *  先过语义边补强（2027-01-02 第三刀：TS checker 裁决落库 target_symbol_id），
 *  其余语言/hierarchy 仍是名字级语义：同名异物是设计上限——`container` 收窄、
 *  未解析行如实计数（unresolved），agent 拿到候选集后自行读源码排错；
 *  references 走 findReferences（TS 系语义层精确到类型）。扫描中给出的结果可能
 *  不全（indexState 如实携带）。 */
export function queryCodeGraph(root: string, input: CodeGraphInput): CodeGraphResult {
  const t0 = Date.now()
  const r = normalizeRoot(root)
  let out: CodeGraphResult | undefined
  let failure: string | null = null
  try {
    out = runCodeGraphQuery(r, input)
    if (!out.error) {
      const notes: string[] = []
      // scanning 进度（2027-01-02）：不再只给永久的 "still building"，给出 phase + done/total
      const st = getState(r)
      if (out.indexState === 'scanning') {
        if (st.status === 'scanning') notes.push(indexBuildingNote(basename(r), st))
        else notes.push(`workspace index finished building during this query — retry for complete results`)
      }
      const caveat = indexCoverageCaveat(r)
      if (caveat) notes.push(caveat)
      if (notes.length > 0) {
        const extra = notes.join('\n')
        out.note = out.note ? `${out.note}\n${extra}` : extra
      }
    }
    return out
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
    throw err
  } finally {
    try {
      store.recordCodeIndexQuery({
        projectRoot: r,
        action: String(input?.action ?? 'unknown'),
        indexState: out?.indexState ?? getState(r).status,
        total: out?.total ?? 0,
        unresolved: out?.unresolved ?? 0,
        truncated: out?.truncated === true,
        error: out?.error ?? failure,
        durationMs: Date.now() - t0,
      })
    } catch (err) {
      console.warn('[code-index] usage telemetry write failed:', err)
    }
  }
}

/** coverage 时间戳（UTC ISO 截到分钟；lastScanAt 为空时不编造时间）。 */
function formatCoverageTime(ms: number | null): string {
  if (!ms) return 'unknown'
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z')
}

function formatOversizeMb(size: number): string {
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** 每条就绪查询的结构化覆盖率提示（2027-01-02 体验优化二刀；同日 Netty 反馈刀
 *  起未支持语言计数恒在 coverage 行披露——不再只等空结果才说，缺口要能被主动
 *  看见）：带已索引文件数、索引时间、未支持语言扩展名计数，以及被跳过的超大
 *  文件样本（路径+大小），让模型能判断「查不到」是不是索引边界而不是「不存在」。 */
function indexCoverageCaveat(root: string): string | null {
  const st = getState(root)
  if (st.status !== 'ready') return null
  const notes: string[] = []
  if (st.capReached) {
    const skippedBeyond = st.skipStats.capped
    notes.push(
      `workspace index hit the ${MAX_FILES}-file cap${skippedBeyond > 0 ? ` (${skippedBeyond} additional source files skipped)` : ''} — results may be incomplete; narrow with include/exclude globs or split the workspace`,
    )
  }
  if (st.skipStats.oversize > 0) {
    const maxMb = Math.round(MAX_FILE_BYTES / (1024 * 1024))
    const shown = st.oversizeFiles.slice(0, 5)
    const samples = shown.map((f) => `${f.path} (${formatOversizeMb(f.size)})`).join(', ')
    const more = st.skipStats.oversize > shown.length ? ` (+${st.skipStats.oversize - shown.length} more)` : ''
    notes.push(
      `${st.skipStats.oversize} source file(s) larger than ${maxMb} MB were not indexed${samples ? `: ${samples}${more}` : ''} — callers/impact/explore may miss declarations or call sites inside them; use references/search/read to check them`,
    )
  }
  const exts = st.unsupportedCodeExts.map((e) => `${e.ext}×${e.count}`).join(', ')
  const notIndexed =
    st.unsupportedCodeFiles > 0
      ? ` · ${st.unsupportedCodeFiles} source file(s) in unsupported languages were not indexed${exts ? ` (${exts})` : ''} — use search/read for them`
      : ''
  const header = `coverage: ${st.filesIndexed} files indexed · index updated ${formatCoverageTime(st.lastScanAt)}${notIndexed}`
  return notes.length > 0 ? `${header}\n${notes.join('\n')}` : header
}

/** input.tests === false 时追加的测试路径排除模式（与 rank.isTestPath 同口径的
 *  glob 表达；归一化后直接进 store SQL 与 JS matchesGlobs 两侧）。 */
const TEST_PATH_EXCLUDE_GLOBS = [
  'tests/**',
  'test/**',
  '__tests__/**',
  'spec/**',
  'specs/**',
  'e2e/**',
  'fixtures/**',
  'fixture/**',
  '**/tests/**',
  '**/test/**',
  '**/__tests__/**',
  '**/spec/**',
  '**/specs/**',
  '**/e2e/**',
  '**/fixtures/**',
  '**/fixture/**',
  '**/*.test.*',
  '**/*.spec.*',
  '**/test_*',
  '**/*_test.*',
  '**/*_spec.*',
  '**/*Test.java',
  '**/*Tests.java',
  '**/*Test.cs',
  '**/*Test.kt',
  '**/*Test.php',
  '**/*Test.rb',
  '**/*Test.swift',
]

/** 索引里同名声明位置摘要（0 结果三分法 / 跨查自检共用）。 */
function indexedDeclarationSummary(
  root: string,
  symbol: string,
  container: string,
  include: string[],
  exclude: string[],
): string | null {
  const decls = store
    .lookupSymbolsByName(root, symbol, 20)
    .filter((d) => (!container || d.containerName === container) && matchesGlobs(rootRelativePath(root, d.path), include, exclude))
  if (decls.length === 0) return null
  const preview = decls
    .slice(0, 3)
    .map((d) => `${d.containerName ? `${d.containerName}.` : ''}${d.path}:${d.line}`)
    .join(', ')
  return decls.length > 3 ? `${preview} (+${decls.length - 3} more)` : preview
}

const GRAPH_GROUP_SCAN_CAP = 5000

function groupKeyForRow(root: string, path: string, groupBy: CodeGraphGroupBy, modules: ReturnType<typeof discoverModules>): string {
  const rel = rootRelativePath(root, path)
  if (groupBy === 'file') return rel
  if (groupBy === 'dir') {
    const slash = rel.lastIndexOf('/')
    return slash > 0 ? rel.slice(0, slash) : '.'
  }
  return moduleKeyForPath(root, path, modules)
}

/** group_by 聚合视图（2027-01-02 Netty 反馈刀）：行集先在服务层按 file/dir/module
 *  分桶，result.rows 清空、result.groups 带 count/files/unresolved/sample；桶按命中
 *  数降序，下一层用 include 下钻。 */
function applyGrouping(root: string, result: CodeGraphResult, groupBy: CodeGraphGroupBy): CodeGraphResult {
  const rows = result.rows
  result.groupBy = groupBy
  if (rows.length === 0) {
    result.groups = []
  } else {
    const modules = groupBy === 'module' ? discoverModules(root) : []
    const acc = new Map<string, { count: number; files: Set<string>; unresolved: number; sample: string }>()
    for (const row of rows) {
      const rel = rootRelativePath(root, row.path)
      const key = groupKeyForRow(root, row.path, groupBy, modules)
      let bucket = acc.get(key)
      if (!bucket) {
        bucket = { count: 0, files: new Set(), unresolved: 0, sample: `${rel}:${row.line}` }
        acc.set(key, bucket)
      }
      bucket.count++
      bucket.files.add(rel)
      if (!row.resolved) bucket.unresolved++
    }
    const allGroups: CodeGraphGroup[] = [...acc.entries()]
      .map(([key, b]) => ({ key, count: b.count, files: b.files.size, unresolved: b.unresolved, sample: b.sample }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    // 桶数过多时折成 top 10 + 其余合并（2027-01-02 Netty 反馈：dir 29 桶太长）
    const { groups, folded } = foldGroupBuckets(allGroups, GRAPH_GROUP_MAX_BUCKETS)
    result.groups = groups
    result.total = rows.length
    result.unresolved = rows.filter((row) => !row.resolved).length
    result.rows = []
    if (groupBy === 'module' && modules.length === 0) {
      const hint = 'no Maven pom.xml / Gradle build.gradle* modules found — grouped by top-level directory'
      result.note = result.note ? `${result.note}\n${hint}` : hint
    }
    const drill = groupBy === 'file' ? 'include="<file>"' : 'include="<bucket>/**"'
    const foldNote =
      folded > 0
        ? ` (${folded} smaller bucket(s) folded into the last row; narrow with include/container or use group_by=module)`
        : ''
    const note = `grouped by ${groupBy} into ${allGroups.length} bucket(s) with ${result.total} row(s) — drill down with ${drill} or container${foldNote}`
    result.note = result.note ? `${result.note}\n${note}` : note
  }
  return result
}

/** modules 动作：Maven pom.xml / Gradle build.gradle* 模块清单 + 内部依赖边。
 *  include/exclude 过滤模块清单路径（模块仍按清单全量解析依赖，只影响返回）。 */
function moduleQueryRows(root: string, include: string[], exclude: string[], result: CodeGraphResult): CodeGraphResult {
  const modules = discoverModules(root).filter((m) => matchesGlobs(m.manifest, include, exclude))
  result.modules = modules.map((m) => ({
    key: m.key,
    kind: m.kind,
    manifest: m.manifest,
    ...(m.artifactId ? { artifactId: m.artifactId } : {}),
    dependsOn: m.dependsOn,
  }))
  result.total = modules.length
  if (modules.length === 0) {
    result.note = 'no Maven pom.xml or Gradle build.gradle* modules were discovered in this workspace — use search/read on build files instead'
  } else if (modules.every((m) => m.dependsOn.length === 0)) {
    result.note = `discovered ${modules.length} module(s) but no internal module-to-module dependencies were found (Maven artifactId / Gradle project(...) references did not line up)`
  }
  return result
}

function runCodeGraphQuery(r: string, input: CodeGraphInput): CodeGraphResult {
  const symbol = typeof input.symbol === 'string' ? input.symbol.trim() : ''
  const result: CodeGraphResult = {
    action: input.action,
    symbol,
    total: 0,
    rows: [],
    indexState: getState(r).status,
  }
  const rawGroupBy = input.group_by
  if (rawGroupBy !== undefined && rawGroupBy !== 'file' && rawGroupBy !== 'dir' && rawGroupBy !== 'module') {
    result.error = 'group_by must be one of file | dir | module'
    return result
  }
  const groupBy = rawGroupBy as CodeGraphGroupBy | undefined
  startScanIfStale(r)
  result.indexState = getState(r).status
  const container = typeof input.container === 'string' ? input.container.trim() : ''
  const include = parseGlobList(input.include)
  const exclude = parseGlobList(input.exclude)
  if (input.tests === false) {
    for (const pat of TEST_PATH_EXCLUDE_GLOBS) if (!exclude.includes(pat)) exclude.push(pat)
  }
  if (input.action === 'modules') return moduleQueryRows(r, include, exclude, result)
  if (!symbol) {
    result.error = 'empty symbol'
    return result
  }
  if (groupBy && input.action === 'explore') {
    result.error = 'group_by is not supported for explore (explore returns source/candidates, not graph rows)'
    return result
  }
  const brief = input.brief === true
  // brief 模式不带源码块；单符号摘要由 executor 压成一行位置
  const includeSource = input.include_source !== false && !brief
  if (input.action === 'explore') return exploreRows(r, symbol, container, include, exclude, includeSource, brief, result)
  const graphCap = groupBy ? GRAPH_GROUP_SCAN_CAP : GRAPH_ROW_CAP
  const ready = getState(r).status === 'ready'
  const scanning = getState(r).status === 'scanning'
  if (input.action === 'references') {
    referenceRows(r, symbol, container, include, exclude, result, graphCap)
  } else if (input.action === 'impact') {
    impactRows(r, symbol, container, include, exclude, input.depth, result, graphCap)
  } else {
    const opts: store.GraphQueryOpts = {
      ...(container ? { container } : {}),
      ...(include.length > 0 ? { include } : {}),
      ...(exclude.length > 0 ? { exclude } : {}),
      unique: input.action === 'callees' && input.unique === true,
    }
    const CAP = graphCap
    let rows: store.GraphEdgeRow[]
    try {
      if (input.action === 'callers') {
        if (ready) {
          try {
            refineSemanticEdges(r, store.listUnsemanticCallEdgesByTargetName(r, symbol, SEMANTIC_REFINE_CAP))
          } catch (err) {
            console.warn('[code-index] semantic refine (callers) failed:', err)
          }
        }
        rows = store.lookupCallersByName(r, symbol, CAP + 1, opts)
      } else if (input.action === 'callees') {
        if (ready) {
          try {
            refineSemanticEdges(r, store.listUnsemanticCallEdgesBySrcName(r, symbol, container || null, SEMANTIC_REFINE_CAP))
          } catch (err) {
            console.warn('[code-index] semantic refine (callees) failed:', err)
          }
        }
        rows = store.lookupCalleesByName(r, symbol, CAP + 1, opts)
      } else {
        rows = store.lookupHierarchyByName(r, symbol, CAP + 1, opts)
      }
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err)
      return result
    }
    // 多取一行判截断（原 `rows.length >= CAP` 把恰好 200 行也报成截断）
    result.truncated = rows.length > CAP
    if (result.truncated) rows = rows.slice(0, CAP)
    // 方向语义在 SQL 层完成（callees 的 name=target_name；hierarchy 的 name 恒为
    // 另一端、incoming 带 `-by` 后缀）。callees 行的 kind/container 描述的是
    // 调用者（边归属符号），对被调方是误导——置空只留调用点坐标。
    result.rows = rows.map((row) => ({
      name: row.name,
      // callees 的边归属符号是调用者（上下文无关），解析到目标后改报目标自身的 kind/容器
      kind: input.action === 'callees' ? (row.resolved ? (row.targetKind ?? '') : '') : row.kind,
      containerName: input.action === 'callees' ? (row.resolved ? row.targetContainerName : null) : row.containerName,
      path: row.path,
      line: row.line,
      relation: row.relation,
      lang: langForPath(row.path),
      resolved: row.resolved,
      targetPath: row.targetPath,
      targetLine: row.targetLine,
      count: row.count,
    }))
    result.total = result.rows.length
    result.unresolved = result.rows.filter((row) => !row.resolved).length
    if (container && result.unresolved > 0 && input.action !== 'callees') {
      result.note = `${result.unresolved} of ${result.total} rows are unverified name-level candidates (the call could not be bound to ${container}.${symbol}) — rows without -> target are candidates, not confirmations`
    }
    // 0 结果三分法（2027-01-02 体验优化二刀）：hierarchy 区分「已声明但无关系」
    // 与「索引里没有声明」；callers/callees 同理区分「已声明但没查到边」与「无声明」。
    // 索引重建期（scanning）零行**不是**「不存在」：跳过全部终局措辞，由 wrapper
    // 的 indexBuildingNote 统一给出重建/重试提示（2027-01-02 Netty 反馈）。
    if (!scanning && input.action === 'hierarchy' && result.total === 0) {
      try {
        const decl = indexedDeclarationSummary(r, symbol, container, include, exclude)
        const msg =
          decl === null
            ? `no indexed declaration of \`${symbol}\`${container ? ` inside \`${container}\`` : ''} — hierarchy cannot tell whether it has no relations or is outside the index (dependency, unsupported language, oversized file, or not scanned yet); use \`search\`/\`explore\` to locate it`
            : `\`${symbol}\` is indexed (${decl}) but has no indexed extends/implements relations`
        result.note = result.note ? `${result.note}\n${msg}` : msg
      } catch {
        // 声明查询失败不覆盖主结果（保持空结果原样）
      }
    } else if (!scanning && (input.action === 'callers' || input.action === 'callees') && result.total === 0) {
      try {
        const decl = indexedDeclarationSummary(r, symbol, container, include, exclude)
        const msg =
          decl !== null
            ? `\`${symbol}\` is indexed (${decl}) but no indexed ${input.action} rows were found — the symbol may be unused, called dynamically, or referenced from outside the indexed graph; try \`references\`/\`search\``
            : `no indexed declaration of \`${symbol}\`${container ? ` inside \`${container}\`` : ''} in the index — it may come from a dependency (not indexed), an unsupported language, an oversized file, or be produced dynamically; use \`search\` to locate it`
        result.note = result.note ? `${result.note}\n${msg}` : msg
      } catch {
        // 同上：声明查询失败不覆盖主结果
      }
    }
  }
  // callers ↔ references 数量互校（2027-01-02 体验优化二刀）：索引不完整/零结果时
  // 顺手跑一次 references（与动作同源语义），若引用数明显多于已解析调用边则警告
  // 模型用 references 复核——Otto 的「callers 20 条漏 3 个主循环调用点」就是靠这个
  // 能提前发现。只在风险场景跑，避免每次 callers 都多付一次检索成本。
  if (input.action === 'callers' && ready && !result.truncated) {
    try {
      const st = getState(r)
      const risky = result.total === 0 || st.skipStats.oversize > 0 || st.capReached
      if (risky) {
        const refRes: CodeGraphResult = { action: 'references', symbol, total: 0, rows: [], indexState: st.status }
        referenceRows(r, symbol, container, include, exclude, refRes)
        if (!refRes.error) {
          const refRows = refRes.rows.filter((row) => row.relation !== 'declaration')
          if (refRows.length > result.total) {
            const sample = refRows
              .slice(0, 3)
              .map((row) => `${row.path}:${row.line}`)
              .join(', ')
            const warn = `callers(${result.total}) < references(${refRows.length})${sample ? ` (e.g. ${sample})` : ''} — some references may not be indexed as call edges (e.g. call sites in skipped/oversized files or unbound receivers); use \`references\`/\`search\` to verify`
            result.note = result.note ? `${result.note}\n${warn}` : warn
          }
        }
      }
    } catch {
      // 自检失败不影响主结果
    }
  }
  return groupBy ? applyGrouping(r, result, groupBy) : result
}

/** 声明行上符号名的列（词边界首匹配）。索引里的 col 是声明节点起点（`export`
 *  /`public`/`def`），不是标识符位置——findReferences 要落在名字上。找不到 → -1。 */
function nameColumnOnLine(text: string, lineStarts: number[], line: number, symbol: string): number {
  const start = lineStarts[line - 1]
  if (start === undefined) return -1
  const end = line < lineStarts.length ? lineStarts[line] : text.length
  const lineText = text.slice(start, end)
  const re = new RegExp(`(^|[^A-Za-z0-9_$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`)
  const m = re.exec(lineText)
  return m ? m.index + m[1].length : -1
}

/** references：定位声明（container / include 收窄）→ 在声明标识符处跑
 *  findReferences → 行。同名声明多于一个时不猜：回候选清单让模型带 container 重问。 */
function referenceRows(root: string, symbol: string, container: string, include: string[], exclude: string[], result: CodeGraphResult, rowCap = GRAPH_ROW_CAP): CodeGraphResult {
  const decls = store
    .lookupSymbolsByName(root, symbol, 60)
    .filter((d) => (!container || d.containerName === container) && matchesGlobs(rootRelativePath(root, d.path), include, exclude))
  if (decls.length === 0) {
    if (getState(root).status === 'scanning') return result
    result.note = container
      ? `no indexed declaration of \`${symbol}\` inside \`${container}\` — it may be outside the index (dependency, unsupported language, oversized file, or not scanned yet); use \`search\` to locate it`
      : `no indexed declaration of \`${symbol}\` in the index — it may come from a dependency (not indexed), an unsupported language, an oversized file, or be produced dynamically; use \`search\` for the bare name instead`
    return result
  }
  if (decls.length > 1) {
    result.ambiguous = decls.slice(0, DECL_CANDIDATE_CAP).map((d) => ({ path: d.path, line: d.line, kind: d.kind, containerName: d.containerName }))
    const preview = decls
      .slice(0, 6)
      .map((d) => `${d.containerName ?? '(top level)'} @ ${d.path}:${d.line}`)
      .join('; ')
    result.note = `${decls.length} declarations named \`${symbol}\` — pass \`container\` (the enclosing class/namespace/object) or \`include\` to pick one: ${preview}`
    return result
  }
  const d = decls[0]
  let text: string
  try {
    text = readFileSync(d.path, 'utf-8')
  } catch {
    result.error = `declaration file unreadable: ${d.path}`
    return result
  }
  const col = nameColumnOnLine(text, computeLineStarts(text), d.line, symbol)
  if (col < 0) {
    result.error = `could not locate the identifier \`${symbol}\` on ${d.path}:${d.line}`
    return result
  }
  const refs = findReferences(root, d.path, d.line, col)
  if (refs.word !== symbol) {
    result.error = `${d.path}:${d.line}:${col} is not on \`${symbol}\` (found \`${refs.word}\`)`
    return result
  }
  const precise = refs.source === 'semantic'
  const CAP = rowCap
  const all = refs.groups
    .filter((g) => matchesGlobs(rootRelativePath(root, g.path), include, exclude))
    .flatMap((g) =>
      g.hits.map((h): CodeGraphRow => ({
        name: symbol,
        kind: d.kind,
        containerName: d.containerName,
        path: g.path,
        line: h.line,
        relation: h.role,
        lang: langForPath(g.path),
        // 语法层的行是名字级（同名异物可能混入）：不画目标箭头，如实标候选
        resolved: precise,
        targetPath: precise ? d.path : null,
        targetLine: precise ? d.line : null,
        count: 1,
      })),
    )
  result.truncated = all.length > CAP
  result.rows = all.slice(0, CAP)
  result.total = result.rows.length
  result.precise = precise
  result.unresolved = precise ? 0 : result.rows.length
  const notes: string[] = []
  if (result.total === 0) {
    notes.push(
      `\`${symbol}\` is declared (${d.containerName ? `${d.containerName}.` : ''}${d.path}:${d.line}) but has 0 references in indexed files — it may be unused, or references come from dependencies/unindexed or oversized files`,
    )
  }
  if (!precise) notes.push('syntax-level references (name match + role filter): same-name symbols from other containers may be listed — verify with read')
  if (refs.skippedFiles > 0) notes.push(`${refs.skippedFiles} file(s) hit the verification cap and are not listed`)
  if (notes.length > 0) result.note = notes.join('; ')
  return result
}

// ── TS 语义边补强（2027-01-02 第三刀）──
//
// 语法层边的上限是接收者类型推不出（`b.open()` 落不了 ToolBox.open）。TS/JS
// 项目里，callers/callees/impact/explore 查询在走 SQL 之前，先对**本次查询会
// 触碰到的**未裁决边跑一次 TS 语义裁决（program/checker 直接拿声明目标），
// 结果写回 edge.target_symbol_id 并标 semantic=1——同一批边只裁一次，之后
// 查询直接吃 SQL 里的解析结果（容器过滤/去重/截断口径原样保留）。
// 边界：单次查询最多裁 SEMANTIC_REFINE_CAP 条边（超大同名边集随查询次数收敛）；
// 语义确定解析不到项目内声明（外部 API/局部变量）的边标 semantic=1 且 NULL，
// 查询侧不再将其当名字级候选；TS 无答案/映射失败的边标 semantic=2 保留语法
// 结果（仍作名字级候选，且不反复重试）；无 TS 引擎（打包后项目不带
// typescript）或不带 TS 的文件一律保持语法层结果。

const SEMANTIC_REFINE_CAP = 400
const TS_SEMANTIC_LANGS = new Set<CodeIndexLang>(['typescript', 'tsx', 'javascript'])

type FileSymbolsCache = Map<string, ReturnType<typeof store.getFileSymbols>>

/** 在 edge.line 这一行上定位 targetName 的标识符起始偏移（多候选时 receiver
 *  非空优先 `.xxx` 成员位——member access 的调用边）。 */
function locateCallOffsetsOnLine(
  text: string,
  lineStarts: number[],
  line: number,
  targetName: string,
  receiver: string | null,
): number[] {
  const start = lineStarts[line - 1]
  if (start === undefined) return []
  const end = line < lineStarts.length ? lineStarts[line] : text.length
  const lineText = text.slice(start, end)
  const re = /[A-Za-z_$][\w$]*/g
  const hits: Array<{ offset: number; afterDot: boolean }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(lineText)) !== null) {
    if (m[0] !== targetName) continue
    let j = m.index - 1
    while (j >= 0 && (lineText[j] === ' ' || lineText[j] === '\t')) j--
    hits.push({ offset: start + m.index, afterDot: j >= 0 && lineText[j] === '.' })
  }
  if (hits.length > 1 && receiver != null) hits.sort((a, b) => Number(b.afterDot) - Number(a.afterDot))
  return hits.map((h) => h.offset)
}

type TsTargetMapping =
  | { status: 'mapped'; id: number }
  | { status: 'unindexed' }
  | { status: 'unmapped' }

/** 把 TS 声明目标映射回索引符号 id：同名同声明行（多项时按容器/列距消歧），
 *  多行声明按声明区间容差，再退到不同名同容器唯一符号；索引文件内映射不出 =
 *  unmapped（保守回退语法边），文件不在索引/项目外/局部声明 = unindexed（权威
 *  null，不回落同名顶层符号）。 */
function mapTsDeclTargetToSymbol(root: string, target: TsDeclTarget, cache: FileSymbolsCache): TsTargetMapping {
  if (!isUnderRoot(root, target.path)) return { status: 'unindexed' }
  // 局部声明（函数体内变量/形参/箭头函数）不在索引粒度：权威「落到未索引」，
  // 不能回落到同文件同名顶层声明（否则局部同名函数会错连到顶层符号）。
  if (target.local) return { status: 'unindexed' }
  if (!store.getIndexedFile(root, target.path)) return { status: 'unindexed' }
  let rows = cache.get(target.path)
  if (!rows) {
    rows = store.getFileSymbols(root, target.path)
    cache.set(target.path, rows)
  }
  if (rows.length === 0) return { status: 'unmapped' }
  const containerNameOf = (r: (typeof rows)[number]): string | null => {
    if (r.containerId < 0) return null
    return rows!.find((x) => x.id === r.containerId)?.name ?? null
  }
  if (target.name) {
    const byLineName = rows.filter((r) => r.line === target.line && r.name === target.name)
    if (byLineName.length > 0) {
      if (byLineName.length === 1) return { status: 'mapped', id: byLineName[0].id }
      const withContainer = byLineName.filter((r) => containerNameOf(r) === target.containerName)
      const pool = withContainer.length > 0 ? withContainer : byLineName
      const sorted = [...pool].sort((a, b) => Math.abs(a.col - target.col) - Math.abs(b.col - target.col))
      return { status: 'mapped', id: sorted[0].id }
    }
    // 多行声明：TS 声明起点所在行落在索引符号的声明区间内（且不是同名的另一
    // 个声明）→ 仍唯一认它
    const inSpan = rows.filter((r) => r.name === target.name && target.line >= r.line && target.line <= (r.endLine ?? r.line))
    if (inSpan.length === 1) return { status: 'mapped', id: inSpan[0].id }
    const byContainer = rows.filter((r) => r.name === target.name && containerNameOf(r) === target.containerName)
    if (byContainer.length === 1) return { status: 'mapped', id: byContainer[0].id }
    return { status: 'unmapped' }
  }
  const byLine = rows.filter((r) => r.line === target.line)
  if (byLine.length === 1) return { status: 'mapped', id: byLine[0].id }
  return { status: 'unmapped' }
}

/** 对一批未裁决调用族边跑 TS 语义裁决并写回库；TS 不可用时整批不动（保持
 *  语法边与 semantic=0）。只处理 TS/JS 文件——其他语言/路径零开销。 */
function refineSemanticEdges(root: string, candidates: store.SemanticEdgeCandidate[]): void {
  if (candidates.length === 0) return
  const byPath = new Map<string, store.SemanticEdgeCandidate[]>()
  let count = 0
  for (const c of candidates) {
    if (count >= SEMANTIC_REFINE_CAP) break
    const lang = langForPath(c.path)
    if (!lang || !TS_SEMANTIC_LANGS.has(lang)) continue
    const list = byPath.get(c.path)
    if (list) list.push(c)
    else byPath.set(c.path, [c])
    count++
  }
  if (byPath.size === 0) return
  const updates: Array<{ rid: number; symbolId: number | null; semantic?: 0 | 1 | 2 }> = []
  const cache: FileSymbolsCache = new Map()
  for (const [path, list] of byPath) {
    let text: string
    try {
      text = readFileSync(path, 'utf-8')
    } catch {
      // 文件已不可读：保留语法结果并标 semantic=2（避免反复尝试，名字级候选照旧）
      for (const c of list) updates.push({ rid: c.rid, symbolId: c.targetSymbolId, semantic: 2 })
      continue
    }
    const lineStarts = computeLineStarts(text)
    const flat: Array<{ item: store.SemanticEdgeCandidate; offsets: number[] }> = []
    const offsets: number[] = []
    for (const item of list) {
      const offs = locateCallOffsetsOnLine(text, lineStarts, item.line, item.targetName, item.receiver)
      flat.push({ item, offsets: offs })
      offsets.push(...offs)
    }
    let answers: (TsDeclTarget[] | null)[] | null
    try {
      answers = offsets.length > 0 ? tsResolveIdentifiers(root, path, offsets) : null
    } catch {
      answers = null
    }
    if (!answers) {
      // TS 引擎不可用/program 未就绪：整文件不改库（保持语法边，semantic 仍 0）
      continue
    }
    let cursor = 0
    for (const { item, offsets: offs } of flat) {
      const perOffset = answers.slice(cursor, cursor + offs.length)
      cursor += offs.length
      if (offs.length === 0 || perOffset.every((a) => a === null)) {
        // TS 无答案（位置对不上/未识别语法）：保留语法结果（semantic=2，查询仍收名字级候选）
        updates.push({ rid: item.rid, symbolId: item.targetSymbolId, semantic: 2 })
        continue
      }
      let mapped: number | null = null
      let sawUnindexed = false
      let sawUnmapped = false
      for (const targets of perOffset) {
        if (!targets) continue
        for (const t of targets) {
          const r = mapTsDeclTargetToSymbol(root, t, cache)
          if (r.status === 'mapped') {
            mapped = r.id
            break
          }
          if (r.status === 'unindexed') sawUnindexed = true
          else sawUnmapped = true
        }
        if (mapped != null) break
      }
      if (mapped != null) updates.push({ rid: item.rid, symbolId: mapped, semantic: 1 })
      else if (sawUnindexed && !sawUnmapped) updates.push({ rid: item.rid, symbolId: null, semantic: 1 })
      else updates.push({ rid: item.rid, symbolId: item.targetSymbolId, semantic: 2 })
    }
  }
  if (updates.length > 0) store.setSemanticEdgeTargets(root, updates)
}

// ── impact / explore（2027-01-01 第八刀，对齐 CodeGraph MCP 的前两项）──

const IMPACT_DEFAULT_DEPTH = 2
const IMPACT_MAX_DEPTH = 5

/** `receiver.member` / `Class::member` / `obj#member` → 限定词 + 成员名。 */
function splitQualifiedSymbol(symbol: string): { qualifier: string; member: string } | null {
  const m = /^(.+?)(?:::|[.#])([^:#.]+)$/.exec(symbol.trim())
  if (!m) return null
  const qualifier = m[1].trim()
  const member = m[2].trim()
  return qualifier && member ? { qualifier, member } : null
}

/** 限定词与文件名的弱匹配（模块级实例 `registry.dispatch` 常出现在 registry.ts）。 */
function qualifierPathScore(path: string, qualifier: string): number {
  const q = qualifier.toLowerCase()
  if (!q || q === 'self' || q === 'this') return 0
  const base = path.replace(/\\/g, '/').split('/').pop()?.replace(/\.[^.]+$/, '').toLowerCase() ?? ''
  if (base === q) return 150
  if (base.startsWith(q) || base.endsWith(q)) return 100
  return base.includes(q) ? 70 : 0
}

/** 影响传播（impact）：从唯一声明出发，沿**已解析**入边做 BFS——calls +
 *  动态派发边（callback/prop/renders）+ extends/implements（子类/实现者）。
 *  未解析的名字级 calls/hierarchy 行留作叶子候选（resolved=false，不续层）；
 *  未解析的动态边不进图（store 侧过滤）。层数 depth 1–5（默认 2），行带层级，
 *  同一来源符号只报一次（第一次被影响的那条边），200 行上限。 */
function impactRows(
  root: string,
  symbol: string,
  container: string,
  include: string[],
  exclude: string[],
  depthIn: number | undefined,
  result: CodeGraphResult,
  rowCap = GRAPH_ROW_CAP,
): CodeGraphResult {
  const filterDecl = (d: ReturnType<typeof store.lookupSymbolsByName>[number]): boolean =>
    (!container || d.containerName === container) && matchesGlobs(rootRelativePath(root, d.path), include, exclude)
  let lookupName = symbol
  let qualifier = ''
  let qualifiedFallback = false
  let decls = store.lookupSymbolsByName(root, symbol, 60).filter(filterDecl)
  // `registry.dispatch` / `ToolBox.open`：实例/模块是值不是声明符号；退到最后的
  // 成员名查声明，再用限定词匹配容器名或文件名消歧（唯一声明直接用）。仍多个 = 歧义。
  if (decls.length === 0) {
    const split = splitQualifiedSymbol(symbol)
    if (split) {
      const all = store.lookupSymbolsByName(root, split.member, 60).filter(filterDecl)
      if (all.length > 0) {
        lookupName = split.member
        qualifier = split.qualifier
        qualifiedFallback = true
        if (all.length === 1) {
          decls = all
        } else {
          const scored = all.map((d) => ({
            d,
            score: Math.max(
              d.containerName ? nameMatchScore(d.containerName, split.qualifier.toLowerCase()) : 0,
              qualifierPathScore(d.path, split.qualifier),
            ),
          }))
          const max = Math.max(...scored.map((x) => x.score))
          const best = max > 0 ? scored.filter((x) => x.score === max).map((x) => x.d) : []
          if (best.length > 0) decls = best
        }
      }
    }
  }
  if (decls.length === 0) {
    if (getState(root).status === 'scanning') return result
    result.note = container
      ? `no indexed declaration of \`${symbol}\` inside \`${container}\` — it may be outside the index (dependency, unsupported language, oversized file, or not scanned yet); use \`search\` to locate it`
      : `no indexed declaration of \`${symbol}\` in the index — it may come from a dependency (not indexed), an unsupported language, an oversized file, or be produced dynamically; use \`search\` for the bare name instead`
    return result
  }
  if (decls.length > 1) {
    result.ambiguous = decls.slice(0, DECL_CANDIDATE_CAP).map((d) => ({ path: d.path, line: d.line, kind: d.kind, containerName: d.containerName }))
    const preview = decls
      .slice(0, 6)
      .map((d) => `${d.containerName ?? '(top level)'} @ ${d.path}:${d.line}`)
      .join('; ')
    const fallbackHint = qualifiedFallback
      ? ` (qualified symbol \`${symbol}\` was interpreted as member \`${lookupName}\`${qualifier ? ` with qualifier \`${qualifier}\`` : ''})`
      : ''
    result.note = `${decls.length} declarations named \`${symbol}\`${fallbackHint} — pass \`container\` (the enclosing class/namespace/object) or \`include\` to pick one: ${preview}`
    return result
  }
  const start = decls[0]
  const rawDepth = typeof depthIn === 'number' && Number.isFinite(depthIn) ? Math.floor(depthIn) : IMPACT_DEFAULT_DEPTH
  const depth = Math.max(1, Math.min(IMPACT_MAX_DEPTH, rawDepth))
  const CAP = rowCap
  const scope = {
    ...(include.length > 0 ? { include } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
  }
  // emitted = 已出行（去重：同一来源符号只报第一次）；expanded = 已入 BFS 队列
  const emitted = new Set<number>([start.id])
  const expanded = new Set<number>([start.id])
  let frontier: Array<{ id: number; name: string }> = [{ id: start.id, name: start.name }]
  const rows: CodeGraphRow[] = []
  let truncated = false
  for (let level = 1; level <= depth && frontier.length > 0; level++) {
    const ids = frontier.map((f) => f.id)
    const frontierNames = [...new Set(frontier.map((f) => f.name))]
    // 未解析名字级候选只在「该名全项目唯一声明」时纳入（不猜同名异物）
    const names: string[] = []
    for (const n of frontierNames) {
      if (store.lookupSymbolIdsByName(root, n).length === 1) names.push(n)
    }
    if (getState(root).status === 'ready') {
      try {
        refineSemanticEdges(root, store.listUnsemanticIncomingCallEdges(root, ids, frontierNames, SEMANTIC_REFINE_CAP))
      } catch (err) {
        console.warn('[code-index] semantic refine (impact) failed:', err)
      }
    }
    const want = CAP + 1 - rows.length
    if (want <= 0) {
      truncated = true
      break
    }
    const incoming = store.listIncomingEdgesForImpact(root, ids, names, scope, want)
    if (incoming.length >= want) truncated = true
    const next: Array<{ id: number; name: string }> = []
    for (const e of incoming) {
      if (rows.length >= CAP) {
        truncated = true
        break
      }
      if (emitted.has(e.srcId)) continue
      emitted.add(e.srcId)
      rows.push({
        name: e.name,
        kind: e.kind,
        containerName: e.containerName,
        path: e.path,
        line: e.line,
        relation: e.relation,
        lang: langForPath(e.path),
        resolved: e.resolved,
        targetPath: e.targetPath,
        targetLine: e.targetLine,
        count: 1,
        depth: level,
      })
      if (e.resolved && !expanded.has(e.srcId)) {
        expanded.add(e.srcId)
        next.push({ id: e.srcId, name: e.name })
      }
    }
    frontier = next
  }
  result.rows = rows
  result.total = rows.length
  result.unresolved = rows.filter((row) => !row.resolved).length
  result.truncated = truncated || undefined
  const notes: string[] = []
  if (rows.length === 0) {
    const declLoc = `${start.containerName ? `${start.containerName}.` : ''}${start.path}:${start.line}`
    notes.push(
      `\`${symbol}\` is indexed (${declLoc}) but no dependents were found within ${depth} level(s): only resolved call/callback/prop/JSX-render/subclass edges are traversed — try a deeper \`depth\` or \`references\`/\`search\``,
    )
  } else if (result.unresolved !== undefined && result.unresolved > 0) {
    notes.push(`${result.unresolved} of ${result.total} rows are name-level candidates without a bound target (no \`-> target\`) — verify with \`read\``)
  }
  if (qualifiedFallback) {
    const target = `${start.containerName ? `${start.containerName}.` : ''}${start.name} (${start.path}:${start.line})`
    notes.push(
      `resolved qualified \`${symbol}\` via member \`${lookupName}\`${qualifier ? ` and qualifier \`${qualifier}\`` : ''} → ${target}; receiver/instance values are not declarations — verify with \`read\``,
    )
  }
  notes.push(`impact follows resolved edges (calls, callbacks, JSX props/renders, extends/implements) up to ${depth} level(s); module-level calls and plain value passes outside callbacks are not edges`)
  result.note = notes.join('; ')
  return result
}

// ── explore：查询串 → 索引检索 → 现读源码切片 + 符号间边 + 依赖面 ──

const EXPLORE_MAX_SYMBOLS = 20
const EXPLORE_MAX_FILES = 12
const EXPLORE_MAX_CHARS = 24_000
const EXPLORE_PER_FILE_CHARS = 8_000
const EXPLORE_PER_BLOCK_LINES = 300
const EXPLORE_MAX_LINKS = 40
const EXPLORE_MAX_DEPENDENTS = 12
/** 测试桩/测试覆盖在 explore 排序里的权重（生产定义优先，测试仍可命中但不占前位）。 */
const TEST_PATH_PENALTY = 0.35
const EXPLORE_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on', 'of', 'to', 'for', 'with', 'from', 'by', 'at', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that', 'these', 'those', 'do', 'does', 'did',
  'how', 'what', 'where', 'which', 'who', 'why', 'when', 'can', 'could', 'should', 'would', 'will', 'not', 'no',
  'use', 'used', 'uses', 'call', 'called', 'calls', 'find', 'show', 'explain', 'work', 'works', 'working',
  'code', 'file', 'files', 'function', 'functions', 'method', 'methods', 'class', 'classes', 'module', 'modules',
  'try', 'into', 'about', 'i', 'my', 'me', 'we', 'you',
])
// 中文提问虚词/通用词的大二元组（第一道去噪；实词如「会话」「恢复」保留，IDF 再按
// 项目内频次加权——满屏词的地板 0.25 就是慢词过滤）。
const EXPLORE_CJK_STOP = new Set([
  '怎么', '怎样', '什么', '哪些', '哪里', '哪个', '如何', '为何', '为什', '这个', '那个', '这些', '那些',
  '一个', '一种', '可以', '能否', '是否', '不是', '没有', '就是', '还是', '只是', '已经', '然后', '但是',
  '因为', '所以', '如果', '以及', '或者', '我们', '你们', '他们', '它们', '现在', '这里', '那里', '时候',
  '工作', '实现', '代码', '文件', '函数', '方法', '模块', '逻辑', '流程', '处理', '相关', '部分', '情况', '问题',
])

const EXPLORE_MAX_TOKENS = 20
const EXPLORE_ASCII_TOKEN_RE = /[A-Za-z_$][A-Za-z0-9_$-]*/g
const EXPLORE_CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g

interface ExploreToken {
  text: string
  /** 词片权重：完整标识符 1；驼峰/连字符/下划线拆出的片段 <1（整词命中优先） */
  weight: number
}

/** 标识符拆词片：camelCase（HTTPServer → HTTP·Server）/ snake_case / kebab-case。 */
function splitIdentifierParts(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[ _-]+/)
    .filter((p) => p.length > 0)
}

/** 查询串 → 检索词（2027-01-02 探索召回刀）：ASCII 标识符（含 camel/snake/kebab
 *  拆片）+ 中文连续串的二元组（「会话是怎么恢复的」→ 会话/是怎/恢复…，停用
 *  二元组丢弃——中文提问不再是零词条直接空手）。过短（<2）与停用词丢掉。 */
function exploreTokens(query: string): ExploreToken[] {
  const out: ExploreToken[] = []
  const seen = new Set<string>()
  const push = (raw: string, weight: number): void => {
    const low = raw.toLowerCase()
    if (low.length < 2 || EXPLORE_STOPWORDS.has(low) || EXPLORE_CJK_STOP.has(low) || seen.has(low)) return
    seen.add(low)
    out.push({ text: low, weight })
  }
  for (const raw of query.match(EXPLORE_ASCII_TOKEN_RE) ?? []) {
    push(raw, 1)
    const parts = splitIdentifierParts(raw)
    if (parts.length > 1) for (const part of parts) push(part, 0.55)
  }
  for (const run of query.match(EXPLORE_CJK_RUN_RE) ?? []) {
    if (run.length <= 2) {
      push(run, 1)
      continue
    }
    for (let i = 0; i + 1 < run.length; i++) push(run.slice(i, i + 2), 0.85)
  }
  return out.slice(0, EXPLORE_MAX_TOKENS)
}

/** 名字命中打分（2027-01-02 探索召回刀）：精确 > 前缀 > 驼峰/分隔符边界 > 子串。
 *  边界命中（session 之于 SessionManager）比任意子串（man 之于 Manager）高。
 *  token 不在名字里 → 0（容器名匹配等被动比较也用它，不能把无关名字当 60 分）。 */
function nameMatchScore(name: string, token: string): number {
  const low = name.toLowerCase()
  if (!low.includes(token)) return 0
  if (low === token) return 200
  if (low.startsWith(token)) return 120
  if (camelBoundaryHit(name, low, token)) return 90
  return 60
}

function camelBoundaryHit(name: string, low: string, token: string): boolean {
  let from = 0
  while (true) {
    const idx = low.indexOf(token, from)
    if (idx < 0) return false
    const prev = idx > 0 ? name[idx - 1] : ''
    const at = name[idx] ?? ''
    if (idx === 0 || prev === '_' || prev === '-' || prev === '$' || (/[a-z0-9]/.test(prev) && /[A-Z]/.test(at))) {
      return true
    }
    from = idx + 1
  }
}

/** 多个独立符号名的查询（2027-01-02 Netty 反馈刀）：`explore` 曾把 7 个平铺类名
 *  静默拆成 container=ServerBootstrap + symbol=group，返回一批偏题构造器。这里识别
 *  「符号名袋」：
 *  - ≥2 个类型名样式（首字母大写）→ 一定是多符号查询（即使周围有英文问词）；
 *  - 或整条查询全是 symbol-like 词（驼峰/下划线/首字母大写）且不是 `Class method`
 *    两词对（`AIAgent run_conversation` 仍走既有拆解）；
 *  返回去重后的符号名列表；不是多符号查询返回 null。 */
function multiSymbolQueryNames(query: string): string[] | null {
  const raw = query.match(EXPLORE_ASCII_TOKEN_RE) ?? []
  if (raw.length < 2) return null
  const uniq = [...new Set(raw)]
  const isTypeLike = (t: string): boolean => /^[A-Z]/.test(t)
  const isSymbolLike = (t: string): boolean => /^[A-Z]/.test(t) || /[a-z][A-Z]/.test(t) || t.includes('_')
  const typeLike = uniq.filter(isTypeLike)
  if (typeLike.length >= 2) {
    const names = uniq.filter(isSymbolLike)
    return names.length >= 2 ? names : null
  }
  // Class + method 自然写法（`AIAgent run_conversation` / `ToolBox.open`）保留拆解
  if (uniq.length === 2 && typeLike.length === 1 && isSymbolLike(uniq[1]) && !isTypeLike(uniq[1])) return null
  if (uniq.length >= 2 && uniq.every(isSymbolLike)) return uniq
  return null
}

const EXPLORE_MULTI_CANDIDATES = 5

/** 多符号 explore：逐名返回精确同名候选组（不猜合并 top match）。源码/路径留给
 *  模型按组重查单符号时再取（候选组只给 kind/name/container/path:line/signature）。 */
function exploreMultiSymbolRows(
  root: string,
  names: string[],
  container: string,
  include: string[],
  exclude: string[],
  brief: boolean,
  result: CodeGraphResult,
): CodeGraphResult {
  const groups: CodeGraphExploreGroup[] = []
  const scanning = getState(root).status === 'scanning'
  const candidateLimit = brief ? 1 : EXPLORE_MULTI_CANDIDATES
  let truncated = false
  for (const queryName of names) {
    const all = store
      .lookupSymbolsByName(root, queryName, 60)
      .filter(
        (d) =>
          (!container || d.containerName === container) &&
          matchesGlobs(rootRelativePath(root, d.path), include, exclude),
      )
      .sort(
        (a, b) =>
          Number(isTestPath(a.path)) - Number(isTestPath(b.path)) ||
          a.path.localeCompare(b.path) ||
          a.line - b.line,
      )
    if (all.length > candidateLimit) truncated = true
    const candidates: CodeGraphExploreSymbol[] = all.slice(0, candidateLimit).map((d) => ({
      name: d.name,
      kind: d.kind,
      containerName: d.containerName ?? null,
      path: d.path,
      line: d.line,
      signature: brief ? null : (d.signature ?? null),
    }))
    groups.push({ query: queryName, total: all.length, candidates })
    result.total += all.length
  }
  const missing = groups.filter((g) => g.total === 0).map((g) => g.query)
  const notes = [
    `${brief ? 'brief mode: one location per name; ' : ''}multi-symbol query: ${names.length} symbol names detected (${names.join(', ')}) — returned candidate groups per name instead of guessing one container+symbol match; call explore with one name at a time (or pass container + symbol) for source and links`,
  ]
  // 重建期零命中不是「没有声明」——不写终局结论（wrapper 的 rebuilding note 为准）
  if (missing.length > 0 && !scanning) notes.push(`no indexed declaration found for: ${missing.join(', ')}`)
  if (container) notes.push(`candidates filtered to container \`${container}\``)
  result.note = notes.join('; ')
  result.truncated = truncated || undefined
  result.explore = { files: [], links: [], dependents: [], groups }
  return result
}

/** explore：一次调用返回「相关符号的逐字源码（与 read 同形 N<tab>line）+ 它们
 *  之间的调用路径 + 依赖面（blast radius 摘要）」——替代 grep/read 循环。
 *  检索走索引（名字子串 + 注释/签名 trigram FTS + 文件名命中该文件顶层符号），
 *  逐 token 按 IDF 加权（稀有词吃重、满屏词压地板），多词覆盖加成，打分
 *  「精确 > 前缀 > 驼峰边界 > 子串」；切片**现读磁盘**（不看索引缓存，外部改动
 *  立即生效）；预算：12 文件 / 20 符号 / 24K 字符（单文件 8K、单块 300 行）
 *  超限如实截断。 */
function exploreRows(
  root: string,
  query: string,
  container: string,
  include: string[],
  exclude: string[],
  includeSource: boolean,
  brief: boolean,
  result: CodeGraphResult,
): CodeGraphResult {
  const tokens = exploreTokens(query)
  if (tokens.length === 0) {
    result.note = `no searchable terms in \`${query}\` — pass symbol names, file names, or a short question`
    return result
  }
  const multiNames = multiSymbolQueryNames(query)
  if (multiNames && multiNames.length >= 2) {
    return exploreMultiSymbolRows(root, multiNames, container, include, exclude, brief, result)
  }
  // 候选：每符号累计分 + 命中的不同 token 集合（覆盖加成用）
  const cands = new Map<number, { row: store.FuzzySymbolRow; score: number; hits: Set<string> }>()
  const totalSymbols = Math.max(1, store.countSymbolsInProject(root))
  const kindBoost = (kind: string): number => 10 - (KIND_WEIGHT[kind] ?? 9)
  const pathHitFiles = new Set<string>()
  for (const tk of tokens) {
    const t = tk.text
    // 取更宽的候选池：测试桩可能同名很多，排名在 JS 侧降权后仍要让生产定义进入池子
    const nameHits = store.searchSymbolsFuzzy(root, t, 60)
    const docMatches = store.searchDocMatches(root, t, 50)
    const filePaths = store.searchFilesByName(root, t, 4)
    if (nameHits.length === 0 && docMatches.length === 0 && filePaths.length === 0) {
      // 没命中的 token（中文二元组的噪音、泛词）不查 df——省两次 COUNT
      continue
    }
    // IDF：df = 名字命中 + 注记命中（近似文档频率）；地板 0.25 / 封顶 3.5。
    // 只有文件名命中的 token 不做 COUNT（路径命中已足够直达该文件顶层符号）
    const df = Math.min(
      totalSymbols,
      (nameHits.length > 0 ? store.countSymbolNameMatches(root, t) : 0) +
        (docMatches.length > 0 ? store.countDocMatches(root, t) : 0),
    )
    const idf = Math.max(0.25, Math.min(3.5, Math.log(1 + totalSymbols / (1 + df))))
    const perToken = new Map<number, { row: store.FuzzySymbolRow; score: number }>()
    const offer = (row: store.FuzzySymbolRow, score: number): void => {
      if (container && row.containerName !== container) return
      if (!matchesGlobs(rootRelativePath(root, row.path), include, exclude)) return
      const cur = perToken.get(row.id)
      if (!cur || score > cur.score) perToken.set(row.id, { row, score })
    }
    // ① 名字命中：精确 > 前缀 > 驼峰/分隔符边界 > 子串
    for (const row of nameHits) {
      offer(row, (nameMatchScore(row.name, t) + kindBoost(row.kind)) * idf * tk.weight)
    }
    // ② 注记/签名命中：领域词写在注释里、名字不含它也能找到（签名 > 注释，都低于
    //    名字子串——名字命中始终更直接）
    for (const row of docMatches) {
      const sigHit = (row.signature ?? '').toLowerCase().includes(t)
      const docHit = (row.doc ?? '').toLowerCase().includes(t)
      if (!sigHit && !docHit) continue
      const base = Math.max(sigHit ? 45 : 0, docHit ? 40 : 0)
      offer(row, (base + kindBoost(row.kind)) * idf * tk.weight)
    }
    // ③ 文件名命中 → 该文件的顶层符号补位（名字不匹配检索词也算相关）
    for (const p of filePaths) {
      if (pathHitFiles.size >= EXPLORE_MAX_FILES && !pathHitFiles.has(p)) continue
      pathHitFiles.add(p)
      for (const row of store.listTopLevelSymbolsOfFiles(root, [p], 8)) {
        offer(row, (45 + kindBoost(row.kind)) * idf * tk.weight)
      }
    }
    for (const [id, hit] of perToken) {
      const cur = cands.get(id)
      if (cur) {
        cur.score += hit.score
        cur.hits.add(t)
      } else {
        cands.set(id, { row: hit.row, score: hit.score, hits: new Set([t]) })
      }
    }
  }
  if (cands.size === 0) {
    // 重建期零命中不是「没有」——不写终局措辞，wrapper 的 rebuilding note 说明原因
    if (getState(root).status === 'scanning') return result
    result.note = `no indexed symbol or file matched \`${query}\` (dependency directories and unsupported file types are not indexed) — try symbol or file names from the question`
    return result
  }
  // 类名 + 方法名混写（`AIAgent run_conversation` / `AIAgent.run_conversation`）：
  // 候选的 containerName 命中查询词时给加成，并把该词计入覆盖；如果符号名命中
  // 另一个 token（真正的「类名 + 方法名」自然写法），再给一笔强拆解加成——
  // 等价于自动按 container=X + symbol=Y 重查一次，仍无结果才会落回逐 token 名
  // 字级匹配。
  for (const c of cands.values()) {
    if (!c.row.containerName) continue
    let best = 0
    let bestToken = ''
    for (const tk of tokens) {
      const s = nameMatchScore(c.row.containerName, tk.text)
      if (s <= 0) continue
      c.hits.add(tk.text)
      if (s * tk.weight > best) {
        best = s * tk.weight
        bestToken = tk.text
      }
    }
    c.score += best * 0.35
    if (best > 0) {
      const symbolTokens = tokens.filter((tk) => tk.text !== bestToken && nameMatchScore(c.row.name, tk.text) >= 90)
      if (symbolTokens.length > 0) {
        c.score += 240
        for (const tk of symbolTokens) c.hits.add(tk.text)
      }
    }
  }
  // 多词覆盖加成：命中越多检索词越相关（IDF 已把满屏词压到地板）；测试文件里的
  // 同名覆盖/测试桩降权，生产定义优先（仍可被命中，不会消失）。
  const finalScore = (c: { row: store.FuzzySymbolRow; score: number; hits: Set<string> }): number =>
    c.score * (isTestPath(c.row.path) ? TEST_PATH_PENALTY : 1) * (1 + 0.3 * (c.hits.size - 1))
  const ranked = [...cands.values()].sort(
    (a, b) => finalScore(b) - finalScore(a) || a.row.path.localeCompare(b.row.path) || a.row.line - b.row.line,
  )
  const testCandidateCount = ranked.filter((c) => isTestPath(c.row.path)).length
  const decomposedNote = (() => {
    if (tokens.length < 2) return null
    const top = ranked[0]
    if (!top?.row.containerName) return null
    const containerToken = tokens.find((tk) => nameMatchScore(top.row.containerName ?? '', tk.text) > 0)
    if (!containerToken) return null
    const symbolToken = tokens.find((tk) => tk !== containerToken && nameMatchScore(top.row.name, tk.text) >= 90)
    if (!symbolToken) return null
    return `interpreted query as container \`${top.row.containerName}\` + symbol \`${top.row.name}\` (top match)`
  })()
  const chosen: store.FuzzySymbolRow[] = []
  const fileSet = new Set<string>()
  let truncated = false
  for (const c of ranked) {
    if (chosen.length >= EXPLORE_MAX_SYMBOLS) {
      truncated = true
      break
    }
    if (!fileSet.has(c.row.path)) {
      if (fileSet.size >= EXPLORE_MAX_FILES) {
        truncated = true
        continue
      }
      fileSet.add(c.row.path)
    }
    chosen.push(c.row)
  }
  // TS 语义边补强（第三刀）：命中符号的出/入边在邻居、路径与依赖面查询前先裁决
  const refineExploreEdges = (list: Array<{ id: number; name: string }>): void => {
    if (getState(root).status !== 'ready' || list.length === 0) return
    try {
      const idsPre = list.map((r) => r.id)
      const namesPre = [...new Set(list.map((r) => r.name))]
      refineSemanticEdges(root, store.listUnsemanticCallEdgesBySrcIds(root, idsPre, SEMANTIC_REFINE_CAP))
      refineSemanticEdges(root, store.listUnsemanticIncomingCallEdges(root, idsPre, namesPre, SEMANTIC_REFINE_CAP))
    } catch (err) {
      console.warn('[code-index] semantic refine (explore) failed:', err)
    }
  }
  refineExploreEdges(chosen)
  // 邻居扩展（第八刀）：主命中符号的直连邻居（出边目标 + 已解析入边来源）补进
  // 命中集——「一次给源码 + 路径」要求路径两端都在源码里，只命中一端时路径无从
  // 展示。预算与主命中共享（20 符号 / 12 文件），排在主命中之后。
  try {
    const chosenIdsForNeighbors = chosen.map((r) => r.id)
    const neighborIds = new Set<number>()
    for (const e of store.listOutgoingEdgesForSymbols(root, chosenIdsForNeighbors)) {
      if (e.targetSymbolId != null) neighborIds.add(e.targetSymbolId)
    }
    for (const e of store.listIncomingEdgesForImpact(root, chosenIdsForNeighbors, [], {}, 60)) {
      if (e.resolved) neighborIds.add(e.srcId)
    }
    const addIds = [...neighborIds].filter((id) => !chosen.some((r) => r.id === id))
    if (addIds.length > 0) {
      const rowsById = store.getSymbolsById(root, addIds)
      for (const row of rowsById) {
        if (chosen.length >= EXPLORE_MAX_SYMBOLS) {
          truncated = true
          break
        }
        if (!matchesGlobs(rootRelativePath(root, row.file), include, exclude)) continue
        if (!fileSet.has(row.file)) {
          if (fileSet.size >= EXPLORE_MAX_FILES) {
            truncated = true
            continue
          }
          fileSet.add(row.file)
        }
        chosen.push({
          id: row.id,
          name: row.name,
          kind: row.kind,
          line: row.line,
          endLine: row.endLine,
          signature: row.signature,
          path: row.file,
          containerName: null,
        })
      }
    }
  } catch {
    // 邻居查询失败不毁主命中结果
  }
  // 切片：现读磁盘 + 合并重叠/相邻区间（类与其方法合成一块）
  const textCache = new Map<string, string[] | null>()
  const readLines = (path: string): string[] | null => {
    if (textCache.has(path)) return textCache.get(path) ?? null
    try {
      const lines = readFileSync(path, 'utf-8').split('\n')
      textCache.set(path, lines)
      return lines
    } catch {
      textCache.set(path, null)
      return null
    }
  }
  const byFile = new Map<string, store.FuzzySymbolRow[]>()
  const fileOrder: string[] = []
  for (const row of chosen) {
    if (!byFile.has(row.path)) {
      byFile.set(row.path, [])
      fileOrder.push(row.path)
    }
    byFile.get(row.path)!.push(row)
  }
  const files: NonNullable<CodeGraphExplore['files']> = []
  let charsUsed = 0
  for (const path of fileOrder) {
    const syms = byFile.get(path) ?? []
    if (!includeSource) {
      files.push({ path, lang: langForPath(path), symbols: syms.map((s) => s.name), totalLines: 0, blocks: [] })
      continue
    }
    const lines = readLines(path)
    if (!lines) continue
    const startsInFile = store.getFileSymbols(root, path).map((s) => s.line).sort((a, b) => a - b)
    const ranges = syms
      .map((s) => {
        const nextStart = startsInFile.find((l) => l > s.line)
        const rawEnd = s.endLine ?? (nextStart ? nextStart - 1 : Math.min(lines.length, s.line + 30))
        return { start: s.line, end: Math.max(s.line, Math.min(rawEnd, lines.length)), name: s.name }
      })
      .sort((a, b) => a.start - b.start)
    const merged: Array<{ start: number; end: number; symbols: string[] }> = []
    for (const rg of ranges) {
      const last = merged[merged.length - 1]
      if (last && rg.start <= last.end + 1) {
        last.end = Math.max(last.end, rg.end)
        if (!last.symbols.includes(rg.name)) last.symbols.push(rg.name)
      } else {
        merged.push({ start: rg.start, end: rg.end, symbols: [rg.name] })
      }
    }
    const blocks: NonNullable<CodeGraphExplore['files']>[number]['blocks'] = []
    let fileChars = 0
    for (const m of merged) {
      const budget = Math.min(EXPLORE_MAX_CHARS - charsUsed, EXPLORE_PER_FILE_CHARS - fileChars)
      if (budget <= 0) {
        truncated = true
        break
      }
      let endLine = Math.min(m.end, m.start + EXPLORE_PER_BLOCK_LINES - 1)
      if (endLine < m.end) truncated = true
      const cut = lines.slice(m.start - 1, endLine)
      let text = cut.join('\n')
      if (text.length > budget) {
        const kept: string[] = []
        let len = 0
        for (const ln of cut) {
          if (len + ln.length + 1 > budget) break
          kept.push(ln)
          len += ln.length + 1
        }
        if (kept.length === 0) {
          truncated = true
          break
        }
        text = kept.join('\n')
        endLine = m.start + kept.length - 1
        truncated = true
      }
      charsUsed += text.length + 1
      fileChars += text.length + 1
      blocks.push({ startLine: m.start, endLine, text })
    }
    if (blocks.length > 0) {
      // 行数口径与 read 一致（一个尾换行是终止符，不是新空行）——executor 用它
      // 判断 explore 块是否覆盖整文件并回填 read-before-write 台账。
      const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
      files.push({ path, lang: langForPath(path), symbols: syms.map((s) => s.name), totalLines, blocks })
    }
  }
  // 符号之间的调用路径（只列两端都在命中集里的边）
  refineExploreEdges(chosen)
  const chosenIds = chosen.map((r) => r.id)
  const chosenIdSet = new Set(chosenIds)
  const nameSet = new Set(chosen.map((r) => r.name))
  const links: NonNullable<CodeGraphExplore['links']> = []
  const seenLinks = new Set<string>()
  try {
    for (const e of store.listOutgoingEdgesForSymbols(root, chosenIds)) {
      const toShown = e.targetSymbolId != null ? chosenIdSet.has(e.targetSymbolId) : nameSet.has(e.targetName)
      if (!toShown) continue
      const key = `${e.srcPath}:${e.line}:${e.kind}:${e.targetName}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      links.push({
        from: e.srcName,
        fromContainer: e.srcContainerName,
        fromPath: e.srcPath,
        fromLine: e.line,
        to: e.targetName,
        relation: e.kind,
        path: e.srcPath,
        line: e.line,
        resolved: e.targetSymbolId != null,
      })
    }
  } catch {
    // 边查询失败不毁源码结果
  }
  links.sort((a, b) => a.fromPath.localeCompare(b.fromPath) || a.fromLine - b.fromLine)
  if (links.length > EXPLORE_MAX_LINKS) truncated = true
  const finalLinks = links.slice(0, EXPLORE_MAX_LINKS)
  // 依赖面（blast radius 摘要）：命中符号的名字级入边数 + 最近几个调用者
  const scope = {
    ...(include.length > 0 ? { include } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
  }
  const dependents: NonNullable<CodeGraphExplore['dependents']> = []
  const seenDep = new Set<string>()
  for (const row of chosen.slice(0, EXPLORE_MAX_DEPENDENTS)) {
    if (seenDep.has(row.name)) continue
    seenDep.add(row.name)
    const count = store.countCallersByName(root, row.name, scope)
    if (count === 0) continue
    const callers = [...new Set(store.lookupCallersByName(root, row.name, 5, scope).map((c) => c.name))].slice(0, 5)
    dependents.push({ name: row.name, count, callers })
  }
  const summarySymbols = includeSource
    ? undefined
    : chosen.map((r) => ({
        name: r.name,
        kind: r.kind,
        containerName: r.containerName ?? null,
        path: r.path,
        line: r.line,
        signature: r.signature ?? null,
      }))
  result.explore = { files, links: finalLinks, dependents, ...(summarySymbols ? { symbols: summarySymbols } : {}) }
  result.total = chosen.length
  result.truncated = truncated || undefined
  const notes: string[] = []
  if (decomposedNote) notes.push(decomposedNote)
  if (truncated) {
    const shownIds = new Set(chosen.map((r) => r.id))
    const firstUnshown = ranked.find((c) => !shownIds.has(c.row.id))
    const restCount = Math.max(0, ranked.length - chosen.length)
    let nextStep = 'refine the query or read a specific file for the rest'
    if (firstUnshown) {
      const rel = rootRelativePath(root, firstUnshown.row.path)
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      const hints: string[] = []
      if (firstUnshown.row.containerName) hints.push(`container="${firstUnshown.row.containerName}"`)
      if (dir) hints.push(`include="${dir}/**"`)
      if (hints.length === 0) hints.push(`include="${rel}"`)
      nextStep = `next try ${hints.join(' or ')} (${restCount} more candidate(s); top unshown: ${rel}:${firstUnshown.row.line}) or read a specific file`
    }
    notes.push(
      `output capped at ${EXPLORE_MAX_FILES} files / ${EXPLORE_MAX_SYMBOLS} symbols / ${EXPLORE_MAX_CHARS} chars — ${ranked.length} candidate symbol(s) matched, ${chosen.length} shown; ${nextStep}`,
    )
  }
  if (testCandidateCount > 0) {
    notes.push(`${testCandidateCount} test-file match(es) were down-ranked — pass tests=false to exclude tests or include="tests/**" to inspect them`)
    // 如果查询本身就在要测试（例如 include 只指 tests），仍会命中；提示不改变结果
  }
  if (!includeSource) {
    notes.push(
      brief
        ? 'brief mode: one concise location per hit, no source blocks — call explore without brief (or pass include_source=true) for verbatim source'
        : 'source blocks omitted (include_source=false) — pass include_source=true to return verbatim source',
    )
  }
  if (finalLinks.length === 0 && chosen.length > 1) {
    notes.push('no edges were found among the shown symbols — they may connect through code not shown; try code_index callers/references or read')
  }
  if (notes.length > 0) result.note = notes.join('; ')
  return result
}

/** 悬浮签名（2026-12-31 第三刀）：TS 语义签名优先（类型/签名/文档），
 *  TS 缺席或返回空 → Lezer 大纲签名回落（该位置符号的 signature ?? kind name）。 */
export function getHover(root: string, path: string, line: number, col: number): HoverResult {
  const r = normalizeRoot(root)
  const result: HoverResult = { word: '', content: null, kind: null, containerName: null, source: null }
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return result
  }
  const lang = langForPath(path)
  if (!lang) return result
  const offset = lineColToOffset(computeLineStarts(text), line, col)
  const word = wordAt(text, offset)
  if (!word) return result
  result.word = word

  // 语义档：TS 系且带 TS 引擎（kind/container 从语义定义目标取，不用本文件
  // 的语法符号——`b.open()` 处本文件根本没有 open 声明）
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
    const qi = tsQuickInfo(r, path, offset)
    if (qi) {
      result.content = qi
      result.source = 'semantic'
      const defs = tsDefinition(r, path, offset)
      const d = defs && defs[0]
      if (d) {
        result.kind = TS_KIND_MAP[d.kind] ?? (d.kind as CodeSymbolKind)
        result.containerName = d.containerName
      }
      return result
    }
  }

  // 语法档：Lezer 大纲签名（该位置声明符号优先；否则包含该行的最内层符号）
  const parsed = parseAndExtract(path, text)
  if (parsed) {
    const syms = parsed.extract.symbols
    let sym = syms.find((s) => s.name === word && s.line === line)
    if (!sym && lang === 'java') {
      // Java 调用点 hover：解析到索引目标并展示目标签名（旧逻辑落到包含该行的
      // 最内层符号，会把 `DateUtils.formatNow()` 显示成所在方法 getUserInfo 的签名）。
      // 目标解析不到时不回落外层符号（那一定是误导信息）。
      const def = findDefinition(r, path, line, col)
      const target = def.candidates[0]
      if (target) {
        result.kind = target.kind
        result.containerName = target.containerName
        result.content = target.signature ?? `${target.kind} ${target.name}`
        result.source = 'syntax'
      }
      return result
    }
    if (!sym) {
      let best: (typeof syms)[number] | null = null
      for (const s of syms) {
        if (s.endLine == null) continue
        if (s.line <= line && line <= s.endLine && (!best || s.line >= best.line)) best = s
      }
      sym = best ?? undefined
    }
    if (sym) {
      result.kind = sym.kind
      result.containerName = sym.container >= 0 ? (syms[sym.container]?.name ?? null) : null
      result.content = sym.signature ?? `${sym.kind} ${sym.name}`
      result.source = 'syntax'
    }
  }
  return result
}

/** 语法/索引名字级补全（2026-12-31 第二刀）：当前文件声明符号 + 文档内
 *  标识符词 + import 解析出的已索引文件符号 + 项目索引前缀查询。仅当前缀
 *  非空时工作（空前缀留给语言包自带源/点号后首字符输入后的第二次调用）。 */
const DOC_SKIP_NODES = new Set([
  'String',
  'TemplateString',
  'LineComment',
  'BlockComment',
  'Comment',
  'RegExp',
  'Number',
  'PrivatePropertyName',
  'StringLiteral',
  'TextBlock',
  'RawString',
  'CharLiteral',
  'SystemLibString',
])
const DOC_IDENT_NODES = new Set([
  'VariableDefinition',
  'PropertyDefinition',
  'TypeDefinition',
  'VariableName',
  'PropertyName',
  'TypeName',
  'Definition',
  'Identifier',
  'MethodName',
  'FieldIdentifier',
  'FieldName',
  'DefName',
  'TypeIdentifier',
  'BoundIdentifier',
  'DestructorName',
  'PackedIdentifier',
])

function isCompletionIdentCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 0x80
}

function completionPrefix(text: string, offset: number): string {
  let start = Math.min(Math.max(offset, 0), text.length)
  const end = start
  while (start > 0 && isCompletionIdentCode(text.charCodeAt(start - 1))) start--
  return text.slice(start, end)
}

function collectDocumentWords(parsed: ParsedEntry): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  try {
    parsed.tree.iterate({
      enter(node) {
        if (DOC_SKIP_NODES.has(node.name)) return false
        if (!DOC_IDENT_NODES.has(node.name)) return
        const name = parsed.text.slice(node.from, node.to)
        if (!name || name.length > 120 || seen.has(name)) return
        if (!isCompletionIdentCode(name.charCodeAt(0))) return
        seen.add(name)
        out.push(name)
      },
    })
  } catch {
    // 语法树遍历失败不拦补全（至少还有声明/索引层）
  }
  return out
}

/** TS 返回的是**全量**候选（全局补全可达上千条，且不按输入前缀过滤）——
 *  必须在前缀非空时先筛再截断：前缀命中（保持 TS 相关性序）优先，其次
 *  子序列命中（对齐 CM 模糊匹配口径），封顶 MAX_COMPLETIONS。否则按字母
 *  序截前 200 会把 `Math`/`JSON` 等后段符号整段丢掉。 */
function isSubsequence(haystack: string, needle: string): boolean {
  let j = 0
  for (let i = 0; i < haystack.length && j < needle.length; i++) {
    if (haystack[i] === needle[j]) j++
  }
  return j === needle.length
}

function filterTsCompletions<T extends { name: string }>(items: T[], prefix: string): T[] {
  if (!prefix) return items.slice(0, MAX_COMPLETIONS)
  const lower = prefix.toLowerCase()
  const primary: T[] = []
  const secondary: T[] = []
  for (const item of items) {
    const nameLower = item.name.toLowerCase()
    if (nameLower.startsWith(lower)) {
      if (primary.length < MAX_COMPLETIONS) primary.push(item)
      if (primary.length >= MAX_COMPLETIONS) break
    } else if (secondary.length < MAX_COMPLETIONS && isSubsequence(nameLower, lower)) {
      secondary.push(item)
    }
  }
  return [...primary, ...secondary].slice(0, MAX_COMPLETIONS)
}

function collectSyntaxCompletions(root: string, path: string, lang: CodeIndexLang, text: string, offset: number, prefix: string): CompletionItem[] {
  if (!prefix) return []
  const lower = prefix.toLowerCase()
  const items: CompletionItem[] = []
  const seen = new Set<string>()
  const push = (name: string, kind: string): void => {
    if (!name || seen.has(name) || items.length >= MAX_COMPLETIONS) return
    if (!name.toLowerCase().startsWith(lower)) return
    seen.add(name)
    items.push({ label: name, kind: kind === 'module' ? 'namespace' : kind })
  }

  const parsed = parseAndExtract(path, text)
  const imports = parsed?.extract.imports ?? []
  let importedPaths = new Set<string>()
  if (parsed && imports.length > 0) {
    try {
      const allFiles = [...store.listIndexedFiles(root).keys()]
      const resolver = createImportResolver(allFiles)
      for (const imp of imports) {
        for (const f of resolver.resolve(imp, lang, path)) importedPaths.add(f)
      }
    } catch {
      importedPaths = new Set()
    }
  }

  if (parsed) {
    // ① 当前文件声明符号（Lezer 现解析未落盘文本）
    for (const sym of parsed.extract.symbols) push(sym.name, sym.kind)
    // ② import 解析出的已索引文件里的符号（优先级高于项目其余）
    for (const p of importedPaths) {
      try {
        for (const sym of store.getFileSymbols(root, p)) push(sym.name, sym.kind)
      } catch {
        // 未扫描/文件已删：跳过该 import 源
      }
    }
    // ③ 文档内标识符词（补齐函数体局部变量/参数——extractor 大纲粒度不含它们）
    for (const word of collectDocumentWords(parsed)) push(word, 'variable')
  }
  // ④ import 简单名本身（import 源未索引时也能补出导入名）
  for (const imp of imports) push(imp.name, 'text')
  // ⑤ 项目索引前缀查询（名字级，同项目其余符号兜底）
  if (items.length < MAX_COMPLETIONS) {
    try {
      for (const row of store.searchSymbolsByPrefix(root, prefix, 300)) push(row.name, row.kind)
    } catch {
      // 未建库/未扫描：静默降级为本地语法层
    }
  }
  return items
}

/** 语义/语法补全（2026-12-31 第六刀）：TS/TSX/JS 先走进程内 LanguageService
 *  （getCompletionsAtPosition，类型感知；`text` 为编辑器当前未落盘文本的
 *  内存 overlay）；TS 引擎缺席或非 TS 系 → Lezer 局部符号 + import 源 +
 *  code_index 名字级回落。source=null 时渲染端返回 null，语言包自带源照常。 */
export function getCompletions(root: string, path: string, line: number, col: number, text?: string): CompletionsResult {
  const r = normalizeRoot(root)
  const result: CompletionsResult = { source: null, items: [] }
  const lang = langForPath(path)
  if (!lang) return result
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      return result
    }
  }
  const offset = lineColToOffset(computeLineStarts(fileText), line, col)
  const prefix = completionPrefix(fileText, offset)
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
    const raw = tsCompletion(r, path, offset, fileText)
    if (raw) {
      result.source = 'semantic'
      result.items = filterTsCompletions(raw, prefix).map((item) => ({
        label: item.name,
        kind: TS_COMPLETION_KIND[item.kind] ?? 'text',
        ...(item.insertText ? { insertText: item.insertText } : {}),
        ...(item.hasAction ? { autoImport: true } : {}),
        ...(item.source ? { source: item.source } : {}),
        ...(item.data !== undefined ? { data: item.data } : {}),
      }))
      return result
    }
  }
  const fallback = collectSyntaxCompletions(r, path, lang, fileText, offset, prefix)
  if (fallback.length > 0) {
    result.source = 'syntax'
    result.items = fallback
  }
  return result
}

/** 补全项详情（2026-12-31 手感刀）：选中时按名字取 TS 签名/JSDoc，仅 TS 系。
 *  自动导入条目（2027-01-02 刀二）另带 source/data 回传 TS，产出 import 编辑。 */
export function getCompletionInfo(
  root: string,
  path: string,
  line: number,
  col: number,
  name: string,
  text?: string,
  source?: string,
  data?: unknown,
): CompletionInfoResult {
  const result: CompletionInfoResult = { content: null }
  if (!name) return result
  const lang = langForPath(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') return result
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      return result
    }
  }
  const offset = lineColToOffset(computeLineStarts(fileText), line, col)
  const info = tsCompletionInfo(normalizeRoot(root), path, offset, name, fileText, source, data)
  if (!info) return result
  result.content = [info.signature, info.documentation].filter(Boolean).join('\n\n') || null
  const firstAction = info.codeActions.find((a) => a.changes.length > 0)
  if (firstAction) {
    const files = groupTsChanges(path, fileText, firstAction.changes)
    if (files.length > 0) result.imports = files
  }
  return result
}

// ── 格式化 / 重命名 / 快速修复（2027-01-02 刀二）──

/** 偏移形态的文本替换 → 行/列契约（line 1-based、col 0-based UTF-16）。 */
function toTextEdit(lineStarts: number[], start: number, length: number, newText: string): TextEdit {
  const s = offsetToLineCol(lineStarts, Math.max(0, start))
  const e = offsetToLineCol(lineStarts, Math.max(0, start + Math.max(0, length)))
  return { line: s.line, col: s.col, endLine: e.line, endCol: e.col, newText }
}

/** TS 跨文件偏移编辑 → TextEditFile[]。当前文件用调用方文本（未落盘 overlay
 *  的行列）；其他文件现读盘文，读不到的跳过（不猜）。 */
function groupTsChanges(
  path: string,
  currentText: string,
  changes: Array<{ fileName: string; start: number; length: number; newText: string }>,
): TextEditFile[] {
  const current = resolve(path)
  const currentStarts = computeLineStarts(currentText)
  const byFile = new Map<string, { outPath: string; starts: number[]; edits: TextEdit[] }>()
  for (const c of changes) {
    const file = resolve(c.fileName)
    const isCurrent = file === current
    let bucket = byFile.get(file)
    if (!bucket) {
      let starts: number[] | null = null
      if (isCurrent) starts = currentStarts
      else {
        try {
          starts = computeLineStarts(readFileSync(file, 'utf-8'))
        } catch {
          starts = null
        }
      }
      if (!starts) continue
      bucket = { outPath: isCurrent ? path : c.fileName, starts, edits: [] }
      byFile.set(file, bucket)
    }
    bucket.edits.push(toTextEdit(bucket.starts, c.start, c.length, c.newText))
  }
  return [...byFile.values()].map((b) => ({ path: b.outPath, edits: b.edits })).filter((f) => f.edits.length > 0)
}

/** 格式化（TS getFormattingEditsForDocument）；非 TS 系/无 TS 引擎 → source=null。 */
export function formatDocument(root: string, path: string, text?: string, formatOpts?: CodeFormatOptions): FormatResult {
  const result: FormatResult = { source: null, files: [] }
  const lang = langForPath(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') return result
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      return result
    }
  }
  const changes = tsFormat(normalizeRoot(root), path, typeof text === 'string' ? text : undefined, formatOpts)
  if (changes === null) return result
  result.source = 'semantic'
  if (changes.length > 0) {
    const starts = computeLineStarts(fileText)
    result.files = [{ path, edits: changes.map((c) => toTextEdit(starts, c.start, c.length, c.newText)) }]
  }
  return result
}

/** 符号重命名（TS findRenameLocations）：跨文件分组，当前文件按 overlay 文本
 *  换算行列。文件重命名（fileToRename）不支持——返回 canRename=false。 */
export function renameSymbol(root: string, path: string, line: number, col: number, newName: string, text?: string): RenameResult {
  const result: RenameResult = { canRename: false, files: [] }
  const lang = langForPath(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') {
    result.reason = 'unsupported'
    return result
  }
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      result.reason = 'no-engine'
      return result
    }
  }
  const offset = lineColToOffset(computeLineStarts(fileText), line, col)
  const raw = tsRename(normalizeRoot(root), path, offset, newName, typeof text === 'string' ? text : undefined)
  if (raw === null) {
    result.reason = 'no-engine'
    return result
  }
  if (!raw.canRename) {
    result.reason = raw.reason ?? 'cannot'
    return result
  }
  result.canRename = true
  result.files = groupTsChanges(
    path,
    fileText,
    raw.locations.map((l) => ({
      fileName: l.fileName,
      start: l.start,
      length: l.length,
      newText: `${l.prefixText ?? ''}${newName}${l.suffixText ?? ''}`,
    })),
  )
  return result
}

/** 光标处诊断的快速修复（TS getCodeFixesAtPosition）。 */
export function getCodeActions(root: string, path: string, line: number, col: number, text?: string): CodeActionsResult {
  const result: CodeActionsResult = { source: null, actions: [] }
  const lang = langForPath(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') return result
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      return result
    }
  }
  const offset = lineColToOffset(computeLineStarts(fileText), line, col)
  const raw = tsCodeActions(normalizeRoot(root), path, offset, typeof text === 'string' ? text : undefined)
  if (raw === null) return result
  result.source = 'semantic'
  const actions: CodeActionItem[] = []
  for (const a of raw) {
    const files = groupTsChanges(path, fileText, a.changes)
    if (files.length > 0) actions.push({ description: a.description, files })
  }
  result.actions = actions
  return result
}

/** 诊断（2027-01-02 刀一）：TS/TSX/JS 走 TS LanguageService 的语法 + 语义
 *  诊断（text = 编辑器未落盘文本 overlay）；其余语言或无 TS 引擎 → source=null
 *  （诚实降级，不画波浪线）。诊断偏移按当前文本换算行列，overlay 与盘文
 *  不会错位。 */
export function getDiagnostics(root: string, path: string, text?: string): DiagnosticsResult {
  const result: DiagnosticsResult = { source: null, items: [] }
  const lang = langForPath(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') return result
  let fileText = text
  if (typeof fileText !== 'string') {
    try {
      fileText = readFileSync(path, 'utf-8')
    } catch {
      return result
    }
  }
  const raw = tsDiagnostics(normalizeRoot(root), path, typeof text === 'string' ? text : undefined)
  if (raw === null) return result
  result.source = 'semantic'
  const starts = computeLineStarts(fileText)
  const items: DiagnosticItem[] = []
  for (const d of raw) {
    const start = offsetToLineCol(starts, d.start)
    const end = offsetToLineCol(starts, d.start + Math.max(d.length, 0))
    items.push({
      line: start.line,
      col: start.col,
      endLine: end.line,
      endCol: end.col,
      severity: d.severity,
      message: d.message,
      ...(d.code != null ? { code: d.code } : {}),
    })
  }
  result.items = items
  return result
}

/** 项目删除时清掉它的索引（project.handler 的 delete 路径调用）。 */
export function forgetProjectIndex(root: string): void {
  const r = normalizeRoot(root)
  closeRootWatcher(r)
  store.deleteProjectIndex(r)
  disposeTsService(r)
  const st = projects.get(r)
  if (st) {
    for (const t of st.pendingWrites.values()) clearTimeout(t)
    st.pendingWrites.clear()
    if (st.pendingBatchTimer) clearTimeout(st.pendingBatchTimer)
    st.pendingBatchTimer = null
    st.pendingBatchRefresh.clear()
    projects.delete(r)
  }
  for (const p of [...selfWriteAt.keys()]) {
    if (isUnderRoot(r, p)) selfWriteAt.delete(p)
  }
}
