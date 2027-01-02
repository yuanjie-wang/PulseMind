// ── TS 语义层（2026-12-31 第三刀）──
//
// 进程内直调 TypeScript 编译器 API（IDEA 式：拿到的是语义对象，不是协议）。
// **引擎来源裁定（user 2026-12-31）：项目自带优先**——
//   ① <项目>/node_modules/typescript（版本与项目一致）
//   ② dev 回落仓库自带 devDep（开发机；打包后此路径指向 asar 根，typescript
//      不在 dependencies → require throw → 走 ③）
//   ③ null = 无语义层，service 走语法层兜底（UI 无感）
// 用 node:module 的 createRequire（esbuild 不改写运行期动态 require；静态
// import 会把 8MB TS 打进 main bundle——types-only import 则会被擦除，安全）。
//
// 生命周期：每项目一个 LS，**懒创建**（仅语义查询首次触发；ensureCodeIndex/
// 大纲永不触发——大纲保持 Lezer 现解析），活到项目删除（forgetProjectIndex
// dispose）或应用退出。诚实边界：大 monorepo 的 LS 内存与 tsserver 同量级
// （几百 MB）；首次查询要建 program（大项目秒级，之后走增量）；根级
// tsconfig/jsconfig 一个（嵌套 workspace 降级为默认 options）。

import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { computeLineStarts, offsetToLineCol } from './extract'
import { langForPath } from './langs'

/** typescript 的模块类型（类型层引用会被 esbuild 擦除，不进 bundle）。 */
type TsModule = typeof import('typescript')

export interface TsSemanticHit {
  path: string
  line: number
  col: number
  /** TS ScriptElementKind 直传（class/interface/method/function/property…，
   *  与 CodeSymbolKind 词表基本同形；个别别名在 service 侧映射） */
  kind: string
  containerName: string | null
}

export interface TsCompletionItem {
  name: string
  /** TS ScriptElementKind 原值（service 侧归一化给渲染端） */
  kind: string
  sortText: string
  insertText?: string
  /** 自动导入条目（2027-01-02 刀二）：source/data 需原样回传给
   *  getCompletionEntryDetails 才会产出 import 编辑 */
  hasAction?: boolean
  source?: string
  data?: unknown
}

export interface TsServiceEntry {
  ts: TsModule
  ls: ReturnType<TsModule['createLanguageService']>
  root: string
  /** 用编辑器当前文本覆盖该文件的磁盘快照（completion 用；只保留一个当前
   *  文件——切到别的文件即顶掉旧 overlay，旧文件回落磁盘快照）。 */
  setOverlay(path: string, text: string): void
  /** 清掉 overlay（completion 算完即清——别把未落盘文本泄漏给后面的
   *  hover/definition/references 语义查询）。 */
  clearOverlay(): void
  /** 把当前查询文件登记进 program（solution-style 根 tsconfig 的 fileNames
   *  为空、或文件不在 tsconfig include 时，未登记的 file 会直接被 LS 拒答）。 */
  ensureScriptFile(path: string): void
}

const services = new Map<string, TsServiceEntry>()

const normalizeRoot = (root: string): string => resolve(root)

/** 无 tsconfig 时 scriptFileNames 的来源（store.listIndexedFiles 的过滤结果）。
 *  由 service.ts 在模块加载时注入——本模块不碰 DB，vitest 可直测。 */
type FileListProvider = (root: string) => string[]
let fileListProvider: FileListProvider | null = null
export function setTsFileListProvider(fn: FileListProvider): void {
  fileListProvider = fn
}

/** TS 模块解析序（见文件头），bases 可注入（测试缝）。 */
export function loadTsModuleFrom(bases: string[]): TsModule | null {
  for (const base of bases) {
    try {
      const m = createRequire(base)('typescript') as TsModule | null
      if (m && typeof m.createLanguageService === 'function') return m
    } catch {
      // 该级无 TS，走下一级
    }
  }
  return null
}

/** ① 项目自带 ② dev 回落仓库 devDep（打包态此路 throw → null）。 */
export function loadTsModule(root: string): TsModule | null {
  return loadTsModuleFrom([join(root, 'package.json'), join(__dirname, '../../package.json')])
}

function toSemanticHits(ts: TsModule, fileName: string, spanStart: number, kind: string, containerName: string | null): TsSemanticHit[] {
  try {
    const text = readFileSync(fileName, 'utf-8')
    const starts = computeLineStarts(text)
    const pos = offsetToLineCol(starts, spanStart)
    return [{ path: fileName, line: pos.line, col: pos.col, kind, containerName }]
  } catch {
    return [] // 目标文件不可读（.d.ts 被删等）：丢该条，不炸整批
  }
}

/** 每项目 LS 创建。`scriptFileNames` 可注入（vitest 直测缝——绕开 DB 层）。 */
export function createTsServiceWith(ts: TsModule, root: string, opts?: { scriptFileNames?: string[] }): TsServiceEntry {
  // 配置：根级 tsconfig.json | jsconfig.json（嵌套 workspace 不追——诚实降级）
  let options: import('typescript').CompilerOptions = { allowJs: true, skipLibCheck: true, noEmit: true }
  let configFiles: string[] | null = null
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const p = join(root, name)
    if (!existsSync(p)) continue
    try {
      const parsed = ts.getParsedCommandLineOfConfigFile(
        p,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: () => undefined,
        },
      )
      if (parsed && parsed.errors.length === 0) {
        const files = parsed.fileNames.filter((f) => langForPath(f) != null)
        // solution-style 根 tsconfig（files: [] + references）解析出的 fileNames
        // 为空、options 只剩 configFilePath——不能拿它顶替默认 options，交给下面
        // 的 fileListProvider 回落（与无配置同路）。
        if (files.length > 0) {
          options = parsed.options
          configFiles = files
        }
      }
    } catch {
      // 损坏的 config → 默认 options
    }
    break
  }
  if (!configFiles) {
    // 无配置（纯 JS 项目等）：用符号索引里已知的 ts/tsx/js 文件
    configFiles = (fileListProvider?.(root) ?? []).filter((f) => {
      const l = langForPath(f)
      return l === 'typescript' || l === 'tsx' || l === 'javascript'
    })
  }
  if (opts?.scriptFileNames) configFiles = opts.scriptFileNames

  const scriptFiles = new Set<string>(configFiles ?? [])
  let overlayPath: string | null = null
  let overlayText = ''
  let overlayVersion = 0
  const isOverlay = (f: string): boolean => overlayPath !== null && resolve(f) === overlayPath
  const setOverlay = (path: string, text: string): void => {
    const normalized = resolve(path)
    if (overlayPath === normalized && overlayText === text) return
    overlayPath = normalized
    overlayText = text
    overlayVersion++
    scriptFiles.add(normalized)
  }
  const clearOverlay = (): void => {
    if (overlayPath === null) return
    overlayPath = null
    overlayText = ''
    overlayVersion++
  }
  const ensureScriptFile = (path: string): void => {
    const normalized = resolve(path)
    if (!scriptFiles.has(normalized)) scriptFiles.add(normalized)
  }

  const host: import('typescript').LanguageServiceHost = {
    getScriptFileNames: () => [...scriptFiles],
    getScriptVersion: (f) => {
      if (isOverlay(f)) return `overlay:${overlayVersion}`
      try {
        const st = statSync(f)
        return `${Math.round(st.mtimeMs)}:${st.size}`
      } catch {
        return '0'
      }
    },
    getScriptSnapshot: (f) => {
      if (isOverlay(f)) return ts.ScriptSnapshot.fromString(overlayText)
      try {
        return ts.ScriptSnapshot.fromString(readFileSync(f, 'utf-8'))
      } catch {
        return undefined
      }
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    readDirectory: (p, ext, exclude, include, depth) => ts.sys.readDirectory(p, ext, exclude, include, depth),
    readFile: (p) => {
      if (isOverlay(p)) return overlayText
      try {
        return readFileSync(p, 'utf-8')
      } catch {
        return undefined
      }
    },
    fileExists: (p) => isOverlay(p) || existsSync(p),
    directoryExists: (p) => existsSync(p) && statSync(p).isDirectory(),
    getDirectories: (p) => ts.sys.getDirectories(p),
  }
  const ls = ts.createLanguageService(host)
  return { ts, ls, root: normalizeRoot(root), setOverlay, clearOverlay, ensureScriptFile }
}

/** 每项目懒获取（首查创建 program——大项目秒级，之后增量）。 */
function getService(root: string): TsServiceEntry | null {
  const r = normalizeRoot(root)
  const cached = services.get(r)
  if (cached) return cached
  const ts = loadTsModule(r)
  if (!ts) return null
  const entry = createTsServiceWith(ts, r)
  services.set(r, entry)
  return entry
}

export function disposeTsService(root: string): void {
  const r = normalizeRoot(root)
  const e = services.get(r)
  if (e) {
    try {
      e.ls.dispose()
    } catch {
      // 释放失败不拦项目清理
    }
    services.delete(r)
  }
}

// ── 三查询（TS 不可用 → null，调用方走语法层）──

/** TS 是否真的认识这个位置（符号/标识符）：字符串字面量、注释、空白等
 *  词法上能凑出标识符的位置 quickInfo 为 undefined——语义层必须放行回语法层，
 *  否则字符串里的同名词会把语法层的角色过滤结果整个替换掉（探针实锤）。 */
function hasSymbolAt(e: TsServiceEntry, path: string, offset: number): boolean {
  try {
    return e.ls.getQuickInfoAtPosition(path, offset) != null
  } catch {
    return false
  }
}

/** 语义跳转定义（类型感知：`b.open()` → Box.open）——entry 直测版。 */
export function tsDefinitionWith(e: TsServiceEntry, path: string, offset: number): TsSemanticHit[] | null {
  if (!hasSymbolAt(e, path, offset)) return null
  let defs: readonly import('typescript').DefinitionInfo[] | undefined
  try {
    defs = e.ls.getDefinitionAtPosition(path, offset)
  } catch {
    return null
  }
  if (!defs || defs.length === 0) return null
  const out: TsSemanticHit[] = []
  for (const d of defs) {
    out.push(...toSemanticHits(e.ts, d.fileName, d.textSpan.start, d.kind ?? '', d.containerName ?? null))
  }
  return out
}

/** 语义查找引用（精确到类型；同名不同类不混）——entry 直测版。 */
export function tsReferencesWith(e: TsServiceEntry, path: string, offset: number): TsSemanticHit[] | null {
  if (!hasSymbolAt(e, path, offset)) return null
  let groups: import('typescript').ReferencedSymbol[] | undefined
  try {
    groups = e.ls.findReferences(path, offset)
  } catch {
    return null
  }
  if (!groups || groups.length === 0) return null
  const out: TsSemanticHit[] = []
  for (const g of groups) {
    for (const entry of g.references) {
      out.push(...toSemanticHits(e.ts, entry.fileName, entry.textSpan.start, '', null))
    }
  }
  return out
}

/** 语义补全详情（2026-12-31 手感刀）：按补全名取签名 + JSDoc；自动导入条目
 *  再带出 TS 产出的附加编辑（import 插入，2027-01-02 刀二）。 */
export interface TsCompletionInfo {
  signature: string
  documentation: string | null
  codeActions: TsCodeAction[]
}

export function tsCompletionInfoWith(
  e: TsServiceEntry,
  path: string,
  offset: number,
  name: string,
  source?: string,
  data?: unknown,
  formatOpts?: TsFormatOptions,
): TsCompletionInfo | null {
  try {
    const details = e.ls.getCompletionEntryDetails(
      path,
      offset,
      name,
      formatSettingsOf(formatOpts),
      source,
      undefined,
      data as import('typescript').CompletionEntryData | undefined,
    )
    if (!details) return null
    const signature = e.ts.displayPartsToString(details.displayParts)
    const documentation = details.documentation ? e.ts.displayPartsToString(details.documentation) : ''
    const codeActions: TsCodeAction[] = []
    for (const action of details.codeActions ?? []) {
      const changes: TsFileChange[] = []
      for (const fc of action.changes) {
        for (const tc of fc.textChanges) {
          changes.push({ fileName: fc.fileName, start: tc.span.start, length: tc.span.length, newText: tc.newText })
        }
      }
      if (changes.length > 0) codeActions.push({ description: action.description, changes })
    }
    if (!signature && !documentation && codeActions.length === 0) return null
    return { signature, documentation: documentation || null, codeActions }
  } catch {
    return null
  }
}

export function tsCompletionInfo(
  root: string,
  path: string,
  offset: number,
  name: string,
  text: string,
  source?: string,
  data?: unknown,
  formatOpts?: TsFormatOptions,
): TsCompletionInfo | null {
  const e = getService(root)
  if (!e) return null
  e.setOverlay(path, text)
  try {
    return tsCompletionInfoWith(e, path, offset, name, source, data, formatOpts)
  } finally {
    e.clearOverlay()
  }
}

/** 语义 hover：类型/签名文本（displayParts 拼串）——entry 直测版。 */
export function tsQuickInfoWith(e: TsServiceEntry, path: string, offset: number): string | null {
  try {
    const qi = e.ls.getQuickInfoAtPosition(path, offset)
    if (!qi) return null
    return e.ts.displayPartsToString(qi.displayParts) || null
  } catch {
    return null
  }
}

export function tsDefinition(root: string, path: string, offset: number): TsSemanticHit[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  return tsDefinitionWith(e, path, offset)
}

export function tsReferences(root: string, path: string, offset: number): TsSemanticHit[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  return tsReferencesWith(e, path, offset)
}

export function tsQuickInfo(root: string, path: string, offset: number): string | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  return tsQuickInfoWith(e, path, offset)
}

// ── 语义边补强（2027-01-02 第三刀）：调用点标识符 → 声明目标 ──
//
// 与 tsDefinitionWith 同一套语义（类型感知），但走 program 的 checker 而不
// 是 LS getDefinitionAtPosition：后者每次查询 ~5-8ms（graph 查询要对几十上百
// 条边批量裁决，实测 200 边就是秒级）；checker.getSymbolAtLocation 走已建好
// 的 program/type checker，~0.5ms/边。声明目标带文件/行/列/名/kind/容器，
// 由 service 映射回索引符号 id（本模块仍不碰 DB，vitest 可直测）。

export interface TsDeclTarget {
  path: string
  line: number
  col: number
  name: string
  /** 归一后的词表（class/interface/method/function/property/variable/...） */
  kind: string
  containerName: string | null
  /** 声明在函数/方法体内（局部符号，不在索引粒度内——调用方按「未索引」处理，
   *  不得回落到同文件同名顶层声明）。 */
  local: boolean
}

function declKindOf(ts: TsModule, decl: import('typescript').Declaration): string {
  switch (decl.kind) {
    case ts.SyntaxKind.FunctionDeclaration:
      return 'function'
    case ts.SyntaxKind.MethodDeclaration:
    case ts.SyntaxKind.MethodSignature:
    case ts.SyntaxKind.GetAccessor:
    case ts.SyntaxKind.SetAccessor:
    case ts.SyntaxKind.Constructor:
      return 'method'
    case ts.SyntaxKind.ClassDeclaration:
    case ts.SyntaxKind.ClassExpression:
      return 'class'
    case ts.SyntaxKind.InterfaceDeclaration:
      return 'interface'
    case ts.SyntaxKind.EnumDeclaration:
      return 'enum'
    case ts.SyntaxKind.EnumMember:
      return 'property'
    case ts.SyntaxKind.TypeAliasDeclaration:
      return 'type'
    case ts.SyntaxKind.PropertyDeclaration:
    case ts.SyntaxKind.PropertySignature:
    case ts.SyntaxKind.PropertyAssignment:
      return 'property'
    case ts.SyntaxKind.VariableDeclaration:
    case ts.SyntaxKind.BindingElement: {
      const init = (decl as import('typescript').VariableDeclaration).initializer
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return 'function'
      return 'variable'
    }
    case ts.SyntaxKind.ModuleDeclaration:
      return 'namespace'
    default:
      return 'variable'
  }
}

function declNameOf(decl: import('typescript').Declaration): string {
  const n = (decl as unknown as { name?: { getText?: () => string } }).name
  try {
    return n && typeof n.getText === 'function' ? n.getText() : ''
  } catch {
    return ''
  }
}

function declContainerOf(ts: TsModule, decl: import('typescript').Declaration): string | null {
  let p: import('typescript').Node | undefined = decl.parent
  while (p) {
    if (
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isModuleDeclaration(p)
    ) {
      const n = (p as unknown as { name?: { getText?: () => string } }).name
      try {
        return n && typeof n.getText === 'function' ? n.getText() : null
      } catch {
        return null
      }
    }
    p = p.parent
  }
  return null
}

function declIsLocal(ts: TsModule, decl: import('typescript').Declaration): boolean {
  let p: import('typescript').Node | undefined = decl.parent
  while (p) {
    if (
      ts.isFunctionDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isArrowFunction(p) ||
      ts.isConstructorDeclaration(p) ||
      ts.isGetAccessor(p) ||
      ts.isSetAccessor(p)
    ) {
      return true
    }
    p = p.parent
  }
  return false
}

/** 在 offset 处取标识符节点（DFS 最深的起始位移命中节点；JSX 标签名也是
 *  Identifier 节点）。 */
function identifierNodeAtOffset(
  ts: TsModule,
  sf: import('typescript').SourceFile,
  offset: number,
): import('typescript').Identifier | import('typescript').PrivateIdentifier | null {
  let best: import('typescript').Identifier | import('typescript').PrivateIdentifier | null = null
  const visit = (node: import('typescript').Node): void => {
    if (best) return
    let start: number
    try {
      start = node.getStart(sf)
    } catch {
      return
    }
    if (offset < start || offset >= node.end) return
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && start === offset) {
      best = node
      return
    }
    node.forEachChild(visit)
  }
  visit(sf)
  return best
}

/** 批量标识符语义裁决（entry 直测版）：offsets 是调用族边在源码里的标识符
 *  起始偏移。返回逐项：
 *  - `null` 整批 = LS/program/文件不可用（调用方保持语法层边）；
 *  - 单点 `null` = 该位置没有符号/声明（TS 无答案，保持语法层边）；
 *  - 数组 = TS 的裁决（可能多条声明：重载/声明合并；文件可在项目外）。 */
export function tsResolveIdentifiersWith(
  e: TsServiceEntry,
  path: string,
  offsets: number[],
): (TsDeclTarget[] | null)[] | null {
  let program: import('typescript').Program | undefined
  try {
    program = e.ls.getProgram()
  } catch {
    return null
  }
  if (!program) return null
  const sf = program.getSourceFile(path) ?? program.getSourceFile(resolve(path))
  if (!sf) return null
  let checker: import('typescript').TypeChecker
  try {
    checker = program.getTypeChecker()
  } catch {
    return null
  }
  const ts = e.ts
  return offsets.map((offset) => {
    try {
      const node = identifierNodeAtOffset(ts, sf, offset)
      if (!node) return null
      let sym = checker.getSymbolAtLocation(node)
      if (!sym) return null
      if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
        try {
          sym = checker.getAliasedSymbol(sym)
        } catch {
          // 别名解析失败：保留原 symbol
        }
      }
      const decls = sym.getDeclarations?.() ?? []
      if (decls.length === 0) return null
      const targets: TsDeclTarget[] = []
      for (const decl of decls) {
        try {
          const dsf = decl.getSourceFile()
          const pos = dsf.getLineAndCharacterOfPosition(decl.getStart(dsf))
          targets.push({
            path: dsf.fileName,
            line: pos.line + 1,
            col: pos.character,
            name: declNameOf(decl),
            kind: declKindOf(ts, decl),
            containerName: declContainerOf(ts, decl),
            local: declIsLocal(ts, decl),
          })
        } catch {
          // 单个声明损坏不影响其它声明
        }
      }
      return targets.length > 0 ? targets : null
    } catch {
      return null
    }
  })
}

export function tsResolveIdentifiers(root: string, path: string, offsets: number[]): (TsDeclTarget[] | null)[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  return tsResolveIdentifiersWith(e, path, offsets)
}

// ── 补全（2026-12-31 第六刀）：TS LS 语义补全 + 编辑器内存 overlay ──

/** 语义补全（entry 直测版）。空数组 = LS 可用但该位置无候选；null 只在
 *  调用方拿不到 LS 时出现（service 用它区分「无语义层」与「有层无候选项」）。 */
export function tsCompletionWith(e: TsServiceEntry, path: string, offset: number): TsCompletionItem[] {
  try {
    const info = e.ls.getCompletionsAtPosition(path, offset, {
      includeCompletionsWithInsertText: true,
      includeCompletionsForModuleExports: true,
    })
    if (!info) return []
    return info.entries.map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      sortText: entry.sortText,
      ...(entry.insertText && entry.insertText !== entry.name && !entry.isSnippet ? { insertText: entry.insertText } : {}),
      ...(entry.hasAction ? { hasAction: true } : {}),
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.data ? { data: entry.data } : {}),
    }))
  } catch {
    return []
  }
}

export function tsCompletion(root: string, path: string, offset: number, text: string): TsCompletionItem[] | null {
  const e = getService(root)
  if (!e) return null
  e.setOverlay(path, text)
  try {
    return tsCompletionWith(e, path, offset)
  } finally {
    e.clearOverlay()
  }
}

// ── 诊断（2027-01-02 刀一）：语法 + 语义诊断 → 编辑器波浪线 + 问题条 ──

/** 诊断的偏移形态（start/length 是 UTF-16 偏移；service 侧用当前文本的
 *  lineStarts 换算行列，overlay 与盘文都不会错位）。 */
export interface TsDiagnosticSpan {
  start: number
  length: number
  severity: 'error' | 'warning' | 'info'
  message: string
  code: string | null
}

/** 取文件的语法 + 语义诊断（entry 直测版）。TS 不认识该文件（不在 program
 *  里）时返回 []，不抛。 */
export function tsDiagnosticsWith(e: TsServiceEntry, path: string): TsDiagnosticSpan[] {
  const fileName = resolve(path)
  let raw: import('typescript').Diagnostic[] = []
  try {
    raw = [...e.ls.getSyntacticDiagnostics(fileName), ...e.ls.getSemanticDiagnostics(fileName)]
  } catch {
    return []
  }
  const cat = e.ts.DiagnosticCategory
  const out: TsDiagnosticSpan[] = []
  for (const d of raw) {
    if (d.start == null) continue
    const severity = d.category === cat.Error ? 'error' : d.category === cat.Warning ? 'warning' : 'info'
    const message = e.ts.flattenDiagnosticMessageText(d.messageText, '\n')
    if (!message) continue
    out.push({
      start: d.start,
      length: d.length ?? 0,
      severity,
      message,
      code: d.code != null ? String(d.code) : null,
    })
  }
  out.sort((a, b) => a.start - b.start || b.length - a.length)
  return out
}

/** 诊断查询（null = 拿不到 TS 引擎/服务；[] = 有引擎但无诊断）。text 提供时
 *  用编辑器未落盘文本 overlay 进 LS（与补全同一条纪律，算完即清）。 */
export function tsDiagnostics(root: string, path: string, text?: string): TsDiagnosticSpan[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  const hasOverlay = typeof text === 'string'
  if (hasOverlay) e.setOverlay(path, text)
  try {
    return tsDiagnosticsWith(e, path)
  } finally {
    if (hasOverlay) e.clearOverlay()
  }
}

// ── 格式化 / 重命名 / 快速修复（2027-01-02 刀二）──

export interface TsFormatOptions {
  tabSize?: number
  insertSpaces?: boolean
  newLine?: string
}

/** 文本替换单元（UTF-16 偏移）——service 侧再换算成行/列契约。 */
export interface TsTextChange {
  start: number
  length: number
  newText: string
}

/** 跨文件文本替换单元（重命名/快速修复/自动导入共用）。 */
export interface TsFileChange {
  fileName: string
  start: number
  length: number
  newText: string
}

export interface TsCodeAction {
  description: string
  changes: TsFileChange[]
}

function formatSettingsOf(opts?: TsFormatOptions): import('typescript').FormatCodeSettings {
  const tabSize = Math.min(Math.max(Math.floor(opts?.tabSize ?? 2), 1), 8)
  const convertTabsToSpaces = opts?.insertSpaces !== false
  return {
    tabSize,
    indentSize: tabSize,
    convertTabsToSpaces,
    newLineCharacter: opts?.newLine ?? '\n',
    insertSpaceAfterCommaDelimiter: true,
    insertSpaceAfterSemicolonInForStatements: true,
    insertSpaceBeforeAndAfterBinaryOperators: true,
    insertSpaceAfterConstructor: false,
    insertSpaceAfterKeywordsInControlFlowStatements: true,
    insertSpaceAfterFunctionKeywordForAnonymousFunctions: true,
    insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: false,
    insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
    placeOpenBraceOnNewLineForFunctions: false,
    placeOpenBraceOnNewLineForControlBlocks: false,
  }
}

export function tsFormatWith(e: TsServiceEntry, path: string, formatOpts?: TsFormatOptions): TsTextChange[] {
  try {
    return e.ls.getFormattingEditsForDocument(resolve(path), formatSettingsOf(formatOpts)).map((c) => ({
      start: c.span.start,
      length: c.span.length,
      newText: c.newText,
    }))
  } catch {
    return []
  }
}

/** null = 无 TS 引擎/服务；[] = 有引擎但无需格式化。 */
export function tsFormat(root: string, path: string, text?: string, formatOpts?: TsFormatOptions): TsTextChange[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  const hasOverlay = typeof text === 'string'
  if (hasOverlay) e.setOverlay(path, text)
  try {
    return tsFormatWith(e, path, formatOpts)
  } finally {
    if (hasOverlay) e.clearOverlay()
  }
}

export interface TsRenameLocation {
  fileName: string
  start: number
  length: number
  prefixText: string | null
  suffixText: string | null
}

export interface TsRenameResult {
  canRename: boolean
  reason?: string
  locations: TsRenameLocation[]
}

/** TS 的 isIdentifierText 不拒绝保留字（`class` 也返回 true）——重命名目标
 *  必须另过保留字门。 */
const RESERVED_IDENTIFIER_NAMES = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'implements', 'interface', 'let',
  'package', 'private', 'protected', 'public', 'static', 'yield', 'await',
])

const IDENTIFIER_NAME_RE = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u

export function tsRenameWith(e: TsServiceEntry, path: string, offset: number, newName: string): TsRenameResult {
  if (!newName || RESERVED_IDENTIFIER_NAMES.has(newName) || !IDENTIFIER_NAME_RE.test(newName)) {
    return { canRename: false, reason: 'invalid-name', locations: [] }
  }
  let info: import('typescript').RenameInfo
  try {
    info = e.ls.getRenameInfo(resolve(path), offset, { allowRenameOfImportPath: false })
  } catch {
    return { canRename: false, locations: [] }
  }
  if (!info.canRename) {
    return { canRename: false, reason: info.localizedErrorMessage ?? undefined, locations: [] }
  }
  let locations: readonly import('typescript').RenameLocation[] | undefined
  try {
    locations = e.ls.findRenameLocations(resolve(path), offset, false, false, {
      providePrefixAndSuffixTextForRename: true,
    })
  } catch {
    locations = undefined
  }
  return {
    canRename: true,
    locations: (locations ?? []).map((l) => ({
      fileName: l.fileName,
      start: l.textSpan.start,
      length: l.textSpan.length,
      prefixText: l.prefixText ?? null,
      suffixText: l.suffixText ?? null,
    })),
  }
}

export function tsRename(root: string, path: string, offset: number, newName: string, text?: string): TsRenameResult | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  const hasOverlay = typeof text === 'string'
  if (hasOverlay) e.setOverlay(path, text)
  try {
    return tsRenameWith(e, path, offset, newName)
  } finally {
    if (hasOverlay) e.clearOverlay()
  }
}

/** 光标所在诊断的快速修复（TS getCodeFixesAtPosition）。无诊断/无修复 → []。 */
export function tsCodeActionsWith(e: TsServiceEntry, path: string, offset: number, formatOpts?: TsFormatOptions): TsCodeAction[] {
  let spans: TsDiagnosticSpan[] = []
  try {
    spans = tsDiagnosticsWith(e, path)
  } catch {
    return []
  }
  const at = spans.filter((d) => d.code != null && d.start <= offset && offset <= d.start + Math.max(d.length, 0))
  if (at.length === 0) return []
  const settings = formatSettingsOf(formatOpts)
  const out: TsCodeAction[] = []
  const seen = new Set<string>()
  for (const d of at) {
    const code = Number(d.code)
    if (!Number.isFinite(code)) continue
    let fixes: readonly import('typescript').CodeFixAction[] = []
    try {
      fixes = e.ls.getCodeFixesAtPosition(resolve(path), d.start, d.start + Math.max(d.length, 0), [code], settings, {})
    } catch {
      fixes = []
    }
    for (const fix of fixes) {
      const changes: TsFileChange[] = []
      for (const fc of fix.changes) {
        for (const tc of fc.textChanges) {
          changes.push({ fileName: fc.fileName, start: tc.span.start, length: tc.span.length, newText: tc.newText })
        }
      }
      if (changes.length === 0) continue
      const key = `${fix.fixName}\u0000${fix.description}\u0000${changes
        .map((c) => `${c.fileName}:${c.start}:${c.length}:${c.newText}`)
        .join('|')}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ description: fix.description, changes })
    }
  }
  return out
}

export function tsCodeActions(
  root: string,
  path: string,
  offset: number,
  text?: string,
  formatOpts?: TsFormatOptions,
): TsCodeAction[] | null {
  const e = getService(root)
  if (!e) return null
  e.ensureScriptFile(path)
  const hasOverlay = typeof text === 'string'
  if (hasOverlay) e.setOverlay(path, text)
  try {
    return tsCodeActionsWith(e, path, offset, formatOpts)
  } finally {
    if (hasOverlay) e.clearOverlay()
  }
}
