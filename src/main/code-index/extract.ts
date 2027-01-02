// ── 代码符号索引：语法提取器（2026-12-31 第一刀）──
//
// 纯函数模块：text → {symbols, imports, package}，不碰 DB、不碰 fs——vitest
// 直测（tests/code-index-extract.test.ts 的 fixtures 就是各语法包节点名的
// 钉子，@lezer 升级打破节点形状时这里先红）。
//
// 节点形状全部来自真实转储探针（2026-12-31，六语言 fixture 解析）：
// - @lezer/javascript 的 TS/JSX 变体是 dialect（'ts' / 'ts jsx' / 'jsx'），
//   interface/type alias/enum 的名字子节点是 TypeDefinition（不是
//   VariableDefinition——那是类/函数名）。
// - Java 所有声明的名字子节点统一叫 Definition；包/导入是 ScopedIdentifier。
// - Go 用 DefName；Rust 声明名是 TypeIdentifier / BoundIdentifier；
//   C++ 成员名 FieldIdentifier（同时是成员引用节点，role 判定归 reference）。
//
// 坐标约定：line 1-based、col 0-based，均为 UTF-16 偏移（Lezer/CM 同源）。

import type { SyntaxNode, Tree } from '@lezer/common'
import type { CodeIndexLang, CodeSymbolKind } from '../../shared/types/code-index'

// ── 公共类型 ──

export interface ExtractedSymbol {
  name: string
  kind: CodeSymbolKind
  line: number
  col: number
  endLine: number | null
  /** 容器符号在 symbols 数组中的下标（-1 = 顶层）——作用域链的存储形态 */
  container: number
  signature: string | null
  /** Java 包名等语言级附加信息 */
  detail: string | null
  /** 声明类型（2027-01-01 Java 刀）：字段/record 组件的类型名、方法的返回类型名。
   *  去掉泛型实参、数组维数、可变参数标记后的点分名（`List<String>` → List、
   *  `Outer.Inner` / `java.util.Optional` 保留限定段）；`void`/构造器/其它语言不填。 */
  type?: string | null
  /** 形参类型名列表（方法/构造器；可变参数以 `...` 结尾）——重载按实参个数消歧 */
  params?: string[] | null
  /** 方法体内可见的带类型名字（参数/局部变量/模式变量/资源变量），name-level
   *  ——`x.m()` 的 x 按作用域找声明拿静态类型 */
  locals?: ExtractedLocal[] | null
  /** 声明注记（2027-01-02 探索召回）：紧邻声明上方的注释块 / Python docstring，
   *  供 FTS 检索（explore 按领域词找符号）。文本启发式提取，无注记 = 缺席。 */
  doc?: string | null
}

export interface ExtractedLocal {
  name: string
  /** 声明类型名（同 ExtractedSymbol.type 的归一；`var`/多 catch 为 null） */
  type: string | null
  line: number
  kind: 'param' | 'local' | 'pattern'
}

export interface ExtractedImport {
  /** 导入的简单名（Java `java.util.List` → `List`；通配符为 '*'） */
  name: string
  /** 模块源串（TS 的 'node:events'、Java 的 FQN、C++ 的 include 目标）。Java
   *  通配导入 = 包名（`import a.b.*` → `a.b`）或类名（`import static a.b.U.*` → `a.b.U`） */
  source: string | null
  line: number
  /** Java `import static`（2027-01-01 Java 刀）：目标是类的静态成员而非类型 */
  isStatic?: boolean
}

/** 边（2026-12-31 第二刀）：调用/继承/实现。src 是 symbols 数组下标；target
 *  是**名字级**目标（无类型推断——`obj.method()` 记 method，同名异物是设计
 *  上限，agent 侧用「候选集+读源码排错」消化）。
 *  2027-01-01 第八刀：动态派发边 callback（调用实参里的标识符/成员引用，六语言）、
 *  prop（JSX 属性/子表达式引用）、renders（JSX 组件标签）——TS/JS 动态边解析到
 *  声明才进图查询（未解析的不上报，局部变量名不污染 callers）。 */
export interface ExtractedEdge {
  src: number
  target: string
  kind: 'calls' | 'extends' | 'implements' | 'callback' | 'prop' | 'renders'
  line: number
  /** 调用接收者（2027-01-01 第七刀；calls 边）：`obj.method()` → `obj`、
   *  `this.m()` → `this`、`mod.fn()` → `mod`；裸调用 `foo()` 为 null。跨文件
   *  解析只对裸调用开放「同文件唯一 / 全项目唯一」两条弱证据——带接收者的
   *  调用必须拿出限定证据（service.computeEdgeUpdates）。继承边不带。
   *  动态边也带（`items.map(fmt.format)` → target format, receiver fmt）。 */
  receiver?: string | null
  /** 实参个数（命名子节点数；仅 calls 边）——Java 重载按实参个数消歧 */
  arity?: number | null
}

export interface ExtractResult {
  symbols: ExtractedSymbol[]
  imports: ExtractedImport[]
  /** Java package / Go package 子句等（detail 级信息） */
  package: string | null
  /** 第二刀：调用与继承边（独立第二遍扫描，不依赖 visitor 的 body 剪枝） */
  edges: ExtractedEdge[]
}

export type IdentifierRole = 'declaration' | 'reference' | 'other'

// ── 文本坐标工具 ──

/** 预计算行首偏移表（一个文件建一次，行号查询全走它）。 */
export function computeLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

export function offsetToLineCol(lineStarts: number[], offset: number): { line: number; col: number } {
  // 二分：最后一个 <= offset 的行首
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return { line: lo + 1, col: offset - lineStarts[lo] }
}

export function lineColToOffset(lineStarts: number[], line: number, col: number): number {
  const idx = Math.min(Math.max(line, 1), lineStarts.length) - 1
  const start = lineStarts[idx]
  const lineEnd = idx + 1 < lineStarts.length ? lineStarts[idx + 1] - 1 : Number.MAX_SAFE_INTEGER
  return Math.min(start + Math.max(col, 0), lineEnd)
}

function isIdentChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 ||
    code === 36 || // _ $
    code >= 0x80 // 非 ASCII 近似当作标识符字符（Python/注释场景，宁多勿漏）
  )
}

/** 光标/命中位置的标识符词（双向扫描）。 */
export function wordAt(text: string, offset: number): string {
  let start = Math.min(offset, text.length)
  let end = start
  while (start > 0 && isIdentChar(text.charCodeAt(start - 1))) start--
  while (end < text.length && isIdentChar(text.charCodeAt(end))) end++
  return text.slice(start, end)
}

// ── 提取器主体 ──

const SIGNATURE_MAX = 120

/** 声明签名：声明文本截到第一个 `{";` 之前（不含函数体），超长截断。 */
function buildSignature(text: string, node: SyntaxNode): string | null {
  let end = Math.min(node.to, node.from + SIGNATURE_MAX)
  for (let i = node.from; i < end; i++) {
    const ch = text[i]
    if (ch === '{' || ch === ';') {
      end = i
      break
    }
  }
  const sig = text.slice(node.from, end).trim()
  return sig.length > 0 ? sig.slice(0, SIGNATURE_MAX) : null
}

/** 提取过程共用的收集器：container 栈 = 当前作用域链的 symbols 下标。 */
class Sink {
  symbols: ExtractedSymbol[] = []
  private stack: number[] = []

  push(sym: Omit<ExtractedSymbol, 'container'>): number {
    const container = this.stack.length > 0 ? this.stack[this.stack.length - 1] : -1
    this.symbols.push({ ...sym, container })
    return this.symbols.length - 1
  }

  enter(index: number): void {
    this.stack.push(index)
  }

  leave(): void {
    this.stack.pop()
  }

  /** 当前作用域链顶的符号（无容器时 null）——嵌套函数/impl 方法判定用。 */
  topSymbol(): ExtractedSymbol | null {
    return this.stack.length > 0 ? this.symbols[this.stack[this.stack.length - 1]] : null
  }
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = []
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c)
  return out
}

function childNamed(node: SyntaxNode, names: string[]): SyntaxNode | null {
  for (const name of names) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.name === name) return c
    }
  }
  return null
}

/** 深度受限的子树查找：目标节点常隔 wrapper（Go 的 Parameter → PointerType）。 */
function findDeep(root: SyntaxNode, names: string[], maxDepth: number, pick: (n: SyntaxNode) => string | null): string | null {
  const visit = (node: SyntaxNode, depth: number): string | null => {
    if (depth > maxDepth) return null
    if (names.includes(node.name)) {
      const got = pick(node)
      if (got) return got
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      const found = visit(c, depth + 1)
      if (found) return found
    }
    return null
  }
  return visit(root, 0)
}

function identText(text: string, node: SyntaxNode | null): string | null {
  if (!node) return null
  const raw = text.slice(node.from, node.to)
  return raw.length > 0 && isIdentChar(raw.charCodeAt(0)) ? raw : null
}

function unquote(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'" || t[0] === '`') && t[t.length - 1] === t[0]) {
    return t.slice(1, -1)
  }
  return t
}

// ── TS / JS ──
// 节点名（探针实测）：ClassDeclaration→VariableDefinition；InterfaceDeclaration
// /TypeAliasDeclaration/EnumDeclaration→TypeDefinition；FunctionDeclaration→
// VariableDefinition；MethodDeclaration/PropertyDeclaration→PropertyDefinition；
// VariableDeclaration→VariableDefinition（值是 ArrowFunction/FunctionExpression
// 时按 function 记）。容器栈只进 ClassBody。

function extractTs(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  const lineStarts = computeLineStarts(text)

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'ImportDeclaration': {
        // 名字来源：ImportGroup 内的 VariableDefinition（具名）+ 直接子
        // VariableDefinition（默认/namespace 别名）。source = String 子节点。
        const sourceNode = childNamed(node, ['String'])
        const source = sourceNode ? unquote(text.slice(sourceNode.from, sourceNode.to)) : null
        for (const c of children(node)) {
          if (c.name === 'ImportGroup') {
            for (const g of children(c)) {
              if (g.name === 'VariableDefinition') {
                const name = identText(text, g)
                if (name) imports.push({ name, source, line: offsetToLineCol(lineStarts, c.from).line })
              }
            }
          } else if (c.name === 'VariableDefinition') {
            const name = identText(text, c)
            if (name) imports.push({ name, source, line: offsetToLineCol(lineStarts, c.from).line })
          }
        }
        return // import 行里没有声明
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const name = identText(text, childNamed(node, ['VariableDefinition']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'class',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        // 继承边（dump6 实测）：extends kw 之后的 VariableName 是父类，
        // implements kw 之后的 TypeName* 是接口
        let mode: 'extends' | 'implements' | null = null
        for (const c of children(node)) {
          if (c.name === 'extends') mode = 'extends'
          else if (c.name === 'implements') mode = 'implements'
          else if (c.name === 'ClassBody') {
            mode = null
            break
          } else if (mode && (c.name === 'VariableName' || c.name === 'TypeName')) {
            const t = identText(text, c)
            if (t) edges.push({ src: idx, target: t, kind: mode, line: offsetToLineCol(lineStarts, c.from).line })
          }
        }
        sink.enter(idx)
        const body = childNamed(node, ['ClassBody'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'InterfaceDeclaration': {
        const name = identText(text, childNamed(node, ['TypeDefinition']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'interface',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        sink.enter(idx)
        const body = childNamed(node, ['ObjectType'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'TypeAliasDeclaration': {
        const name = identText(text, childNamed(node, ['TypeDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'type',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'EnumDeclaration': {
        const name = identText(text, childNamed(node, ['TypeDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'enum',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'FunctionDeclaration':
      case 'AmbientFunctionDeclaration': {
        const name = identText(text, childNamed(node, ['VariableDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'function',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return // 函数体不进大纲
      }
      case 'MethodDeclaration': {
        const name = identText(text, childNamed(node, ['PropertyDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'method',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'PropertyDeclaration': {
        const name = identText(text, childNamed(node, ['PropertyDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'property',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'MethodType': {
        // interface 成员方法：ObjectType 内的 MethodType（名字也是 PropertyDefinition）
        const name = identText(text, childNamed(node, ['PropertyDefinition']))
        if (name) {
          sink.push({
            name,
            kind: 'method',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'PropertySignature': {
        const name = identText(text, childNamed(node, ['PropertyDefinition']) ?? childNamed(node, ['PropertyName']))
        if (name) {
          sink.push({
            name,
            kind: 'property',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'VariableDeclaration': {
        // 只有模块级（父 Script / ExportDeclaration）的声明进大纲——函数体内的
        // 局部变量不是符号表的粒度。值是箭头函数/函数表达式时记 function。
        const parent = node.parent
        if (!parent || (parent.name !== 'Script' && parent.name !== 'ExportDeclaration')) return
        const name = identText(text, childNamed(node, ['VariableDefinition']))
        if (!name) return
        let kind: CodeSymbolKind = 'variable'
        for (const c of children(node)) {
          if (c.name === 'ArrowFunction' || c.name === 'FunctionExpression') kind = 'function'
        }
        sink.push({
          name,
          kind,
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        return
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return {
    symbols: sink.symbols,
    imports,
    package: null,
    edges: [
      ...edges,
      ...collectCalls(CALL_NODES.ts, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.ts, imports),
      ...collectTsDynamics(text, tree, sink.symbols, lineStarts),
    ],
  }
}

// ── Java ──
// 名字子节点统一叫 Definition；import/package 是 ScopedIdentifier（末段=简单名）。
//
// 2027-01-01 Java 刀：Java 的类型全写在源码里——字段/形参/局部变量的声明类型、
// 方法的返回类型与形参、方法体内带类型的名字、通配/静态导入、record 组件——这些
// 此前都被丢掉。补齐后跨文件解析可以按 Java 自己的名字查找规则走（包感知 +
// 按声明类型解析接收者 + 重载按实参个数消歧），不需要类型检查器。

const JAVA_TYPE_NODES = new Set(['TypeName', 'GenericType', 'ArrayType', 'PrimitiveType', 'ScopedTypeName', 'CatchType'])
const JAVA_TYPE_LEAF = ['GenericType', 'ArrayType', 'ScopedTypeName', 'TypeName', 'PrimitiveType']

/** 类型节点文本 → 点分类型名：去嵌套泛型实参、数组维数、可变参数标记，保留限定段
 *  （`Outer.Inner` / `java.util.Optional`——包感知解析按整名找）。多 catch
 *  （`A | B`）与空文本 → null（不猜 LUB）。 */
function javaTypeName(text: string, node: SyntaxNode | null): string | null {
  if (!node) return null
  const raw = text.slice(node.from, node.to)
  let out = ''
  let depth = 0
  for (const ch of raw) {
    if (ch === '<') {
      depth++
      continue
    }
    if (ch === '>') {
      if (depth > 0) depth--
      continue
    }
    if (depth === 0) out += ch
  }
  const name = out
    .replace(/\[\s*\]/g, '')
    .replace(/\.\.\./g, '')
    .replace(/\s+/g, '')
  return name && !name.includes('|') ? name : null
}

/** stopAt 节点之前、跳过 Modifiers/TypeParameters 的类型节点（字段、形参、局部
 *  变量、资源变量、for-each 变量、模式变量、方法返回类型共用一个形状）。 */
function javaTypeBefore(text: string, node: SyntaxNode, stopAt: string): string | null {
  const kids = children(node)
  const i = kids.findIndex((c) => c.name === stopAt)
  for (let j = i - 1; j >= 0; j--) {
    const c = kids[j]
    if (c.name === 'Modifiers' || c.name === 'TypeParameters') continue
    return JAVA_TYPE_NODES.has(c.name) ? javaTypeName(text, c) : null
  }
  return null
}

/** 方法/构造器体内可见的带类型名字：参数（含 lambda 的具名参数）、局部变量、
 *  资源变量、for-each 变量、instanceof/switch 模式变量、catch 变量。匿名类/局部类
 *  的方法没有独立符号，其参数记到外层方法；同名多声明由解析层按「类型一致才
 *  用」消歧。 */
function javaLocals(text: string, node: SyntaxNode, lineStarts: number[]): ExtractedLocal[] {
  const out: ExtractedLocal[] = []
  const push = (nameNode: SyntaxNode | null, type: string | null, kind: ExtractedLocal['kind']): void => {
    const name = identText(text, nameNode)
    if (name && nameNode && out.length < 400) out.push({ name, type, kind, line: offsetToLineCol(lineStarts, nameNode.from).line })
  }
  const walk = (n: SyntaxNode, depth: number): void => {
    if (out.length >= 400 || depth > 600) return
    switch (n.name) {
      case 'FormalParameter':
        push(childNamed(n, ['Definition']), javaTypeBefore(text, n, 'Definition'), 'param')
        return
      case 'SpreadParameter': {
        const t = javaTypeName(text, childNamed(n, JAVA_TYPE_LEAF))
        push(childNamed(childNamed(n, ['VariableDeclarator']) ?? n, ['Definition']), t ? `${t}...` : null, 'param')
        return
      }
      case 'Resource':
      case 'CatchFormalParameter':
      case 'ForSpec':
        push(childNamed(n, ['Definition']), javaTypeBefore(text, n, 'Definition'), 'local')
        return
      case 'TypePattern':
        push(childNamed(n, ['Definition']), javaTypeBefore(text, n, 'Definition'), 'pattern')
        return
      case 'LocalVariableDeclaration': {
        const type = javaTypeBefore(text, n, 'VariableDeclarator')
        for (const c of children(n)) if (c.name === 'VariableDeclarator') push(childNamed(c, ['Definition']), type, 'local')
        return
      }
      default:
        for (const c of children(n)) walk(c, depth + 1)
    }
  }
  for (const c of children(node)) walk(c, 0)
  return out
}

/** 形参类型名列表：可变参数以 `...` 结尾（重载消歧时按 ≥ n-1 个实参匹配）。 */
function javaParams(text: string, node: SyntaxNode): string[] {
  const formal = childNamed(node, ['FormalParameters'])
  const params: string[] = []
  if (!formal) return params
  for (const c of children(formal)) {
    if (c.name === 'SpreadParameter') {
      const t = javaTypeName(text, childNamed(c, JAVA_TYPE_LEAF))
      if (t) params.push(`${t}...`)
    } else if (c.name === 'FormalParameter') {
      const t = javaTypeBefore(text, c, 'Definition')
      if (t) params.push(t)
    }
  }
  return params
}

function extractJava(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  let pkg: string | null = null
  const lineStarts = computeLineStarts(text)

  const lastSegment = (fqn: string): string => {
    const dot = fqn.lastIndexOf('.')
    return dot >= 0 ? fqn.slice(dot + 1) : fqn
  }

  /** 继承/实现边：Superclass 的 TypeName = extends；SuperInterfaces/
   *  Superinterfaces 下 InterfaceTypeList 的 TypeName* = implements（dump6）。 */
  const inheritanceEdges = (node: SyntaxNode, src: number): void => {
    for (const c of children(node)) {
      if (c.name === 'Superclass') {
        for (const t of children(c)) {
          if (t.name === 'TypeName') {
            const name = identText(text, t)
            if (name) edges.push({ src, target: name, kind: 'extends', line: offsetToLineCol(lineStarts, t.from).line })
          }
        }
      } else if (c.name === 'SuperInterfaces' || c.name === 'Superinterfaces' || c.name === 'ExtendsInterfaces') {
        // ExtendsInterfaces = interface I extends J, K（dump7 实测——与类的
        // SuperInterfaces 是两个节点名，语义同为 implements）
        for (const t of children(c)) {
          if (t.name !== 'InterfaceTypeList') continue
          for (const tn of children(t)) {
            if (tn.name === 'TypeName') {
              const name = identText(text, tn)
              if (name) edges.push({ src, target: name, kind: 'implements', line: offsetToLineCol(lineStarts, tn.from).line })
            }
          }
        }
      }
    }
  }

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'PackageDeclaration': {
        const sid = childNamed(node, ['ScopedIdentifier'])
        if (sid) pkg = text.slice(sid.from, sid.to).trim()
        return
      }
      case 'ImportDeclaration': {
        const sid = childNamed(node, ['ScopedIdentifier'])
        if (!sid) return
        // 通配的 `*` 是 ScopedIdentifier 的兄弟节点（Asterisk），不在其文本里
        const fqn = text.slice(sid.from, sid.to).trim()
        const wildcard = text.slice(node.from, node.to).includes('*')
        const line = offsetToLineCol(lineStarts, node.from).line
        // `import static`：目标是类的静态成员而非类型（裸调用 helper() 的限定证据）
        const isStatic = children(node).some((c) => c.name === 'static')
        if (wildcard) {
          // 通配导入不给简单名但保留包/类：`import a.b.*` → source a.b；`import static
          // a.b.U.*` → source a.b.U。包感知类型解析（同包 > 通配包里唯一）与静态
          // 通配（成员唯一）靠它。
          imports.push({ name: '*', source: fqn, line, isStatic })
          return
        }
        imports.push({ name: lastSegment(fqn), source: fqn, line, isStatic })
        return
      }
      case 'ClassDeclaration':
      case 'RecordDeclaration': {
        const name = identText(text, childNamed(node, ['Definition']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'class',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: pkg,
        })
        inheritanceEdges(node, idx)
        sink.enter(idx)
        // record 的组件就是访问器：`p.x()` 的声明在源码里不存在，按组件合成
        if (node.name === 'RecordDeclaration') {
          const header = childNamed(node, ['RecordHeader'])
          if (header) {
            for (const rc of children(header)) {
              if (rc.name !== 'RecordComponent') continue
              const cname = identText(text, childNamed(rc, ['Definition']))
              if (cname) {
                sink.push({
                  name: cname,
                  kind: 'method',
                  ...positionOf(lineStarts, rc),
                  endLine: endLineOf(lineStarts, rc),
                  signature: buildSignature(text, rc),
                  detail: null,
                  type: javaTypeBefore(text, rc, 'Definition'),
                  params: [],
                })
              }
            }
          }
        }
        const body = childNamed(node, ['ClassBody', 'RecordBody'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'InterfaceDeclaration': {
        const name = identText(text, childNamed(node, ['Definition']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'interface',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: pkg,
        })
        inheritanceEdges(node, idx) // interface extends J, K 走 Superinterfaces 同型
        sink.enter(idx)
        const body = childNamed(node, ['InterfaceBody'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'EnumDeclaration': {
        const name = identText(text, childNamed(node, ['Definition']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'enum',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: pkg,
        })
        sink.enter(idx)
        const body = childNamed(node, ['EnumBody'])
        if (body) {
          for (const c of children(body)) {
            if (c.name === 'EnumConstant') {
              const cname = identText(text, childNamed(c, ['Definition']))
              if (cname) {
                sink.push({
                  name: cname,
                  kind: 'property',
                  ...positionOf(lineStarts, c),
                  endLine: endLineOf(lineStarts, c),
                  signature: null,
                  detail: null,
                })
              }
            } else {
              visit(c, depth + 1) // 枚举体的字段/方法与类成员同形
            }
          }
        }
        sink.leave()
        return
      }
      case 'MethodDeclaration':
      case 'ConstructorDeclaration': {
        const name = identText(text, childNamed(node, ['Definition']))
        if (name) {
          sink.push({
            name,
            kind: 'method',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
            type: node.name === 'MethodDeclaration' ? javaTypeBefore(text, node, 'Definition') : null,
            params: javaParams(text, node),
            locals: javaLocals(text, node, lineStarts),
          })
        }
        return // 方法体不进（体内带类型的名字已由 javaLocals 收走）
      }
      case 'FieldDeclaration': {
        // 可含多个 VariableDeclarator（int a, b;）；声明类型落在每个变量上
        const type = javaTypeBefore(text, node, 'VariableDeclarator')
        for (const c of children(node)) {
          if (c.name !== 'VariableDeclarator') continue
          const name = identText(text, childNamed(c, ['Definition']))
          if (name) {
            sink.push({
              name,
              kind: 'property',
              ...positionOf(lineStarts, c),
              endLine: endLineOf(lineStarts, c),
              signature: null,
              detail: null,
              type,
            })
          }
        }
        return
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return { symbols: sink.symbols, imports, package: pkg, edges: [...edges, ...collectCalls(CALL_NODES.java, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.java, imports)] }
}

// ── Python ──
// 名字子节点是 VariableName（与引用同型，靠容器区分）；模块级 Assignment 记 variable。

function extractPython(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  const lineStarts = computeLineStarts(text)

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 600) return
    switch (node.name) {
      case 'ImportStatement': {
        // 两种形态：`import a, b as c` 与 `from mod import a, b`。from 型的模块
        // 名取「from 关键字与 import 关键字之间的原文」——`from . import x` 的
        // '.' 是匿名 token 没有变量节点，靠文本切片才拿得到。
        const kids = children(node)
        const importKw = kids.find((c) => c.name === 'import')
        const fromKw = kids.find((c) => c.name === 'from')
        const line = offsetToLineCol(lineStarts, node.from).line
        if (fromKw && importKw) {
          const module = text.slice(fromKw.to, importKw.from).trim() || null
          for (const c of kids) {
            if (c.name !== 'VariableName' || c.from < importKw.from) continue
            const name = text.slice(c.from, c.to)
            if (name && name !== '*') imports.push({ name, source: module, line })
          }
        } else {
          for (const c of kids) {
            if (c.name !== 'VariableName') continue
            const name = text.slice(c.from, c.to)
            if (name) imports.push({ name, source: null, line })
          }
        }
        return
      }
      case 'ClassDefinition': {
        const name = identText(text, childNamed(node, ['VariableName']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'class',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        // 基类边：ArgList 里的直接 VariableName（dotted 基类由 calls 泛型兜不住
        // 的极端形态放弃——名字级边的设计上限）
        const argList = childNamed(node, ['ArgList'])
        if (argList) {
          for (const b of children(argList)) {
            if (b.name === 'VariableName') {
              const t = identText(text, b)
              if (t) edges.push({ src: idx, target: t, kind: 'extends', line: offsetToLineCol(lineStarts, b.from).line })
            }
          }
        }
        sink.enter(idx)
        const body = childNamed(node, ['Body'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'FunctionDefinition': {
        // 只记 类方法 / 模块函数；函数内嵌套函数不是大纲粒度。
        const top = sink.topSymbol()
        if (top && top.kind !== 'class') return
        const name = identText(text, childNamed(node, ['VariableName']))
        if (!name) return
        sink.push({
          name,
          kind: top ? 'method' : 'function',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        return // 方法体不进
      }
      case 'AssignStatement': {
        // 模块级/类体赋值记 variable（节点名 dump4 实测是 AssignStatement）；
        // 函数体内的赋值（含 self.x = …）不是大纲粒度。
        const top = sink.topSymbol()
        if (top && top.kind !== 'class') return
        const name = identText(text, childNamed(node, ['VariableName']))
        if (name) {
          sink.push({
            name,
            kind: 'variable',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return { symbols: sink.symbols, imports, package: null, edges: [...edges, ...collectCalls(CALL_NODES.python, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.python, imports)] }
}

// ── Go ──
// 声明名 DefName；方法容器按接收者 TypeName 反查已记录的 type 符号。

function extractGo(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  let pkg: string | null = null
  const lineStarts = computeLineStarts(text)

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'PackageClause': {
        const name = identText(text, childNamed(node, ['DefName']))
        if (name) pkg = name
        return
      }
      case 'ImportDecl': {
        // 组形态：ImportDecl → SpecList → ImportSpec*；单行形态：ImportDecl →
        // ImportSpec。两级都接。
        const collect = (parent: SyntaxNode): void => {
          for (const c of children(parent)) {
            if (c.name === 'SpecList') {
              collect(c)
              continue
            }
            if (c.name !== 'ImportSpec') continue
            const sourceNode = childNamed(c, ['String'])
            if (!sourceNode) continue
            const source = unquote(text.slice(sourceNode.from, sourceNode.to))
            // 别名：String 之前的具名子节点（DefName "al"）；否则取路径末段
            let name: string | null = null
            for (const a of children(c)) {
              if (a === sourceNode) break
              const t = identText(text, a)
              if (t) name = t
            }
            if (!name) {
              const base = source.split('/').pop() ?? source
              name = base || null
            }
            // 行号取 ImportSpec 自身（组形态多行时各归各行，ImportDecl 的行不对）
            if (name) imports.push({ name, source, line: offsetToLineCol(lineStarts, c.from).line })
          }
        }
        collect(node)
        return
      }
      case 'TypeDecl': {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.name !== 'TypeSpec') continue
          const name = identText(text, childNamed(c, ['DefName']))
          if (!name) continue
          let kind: CodeSymbolKind = 'type'
          if (childNamed(c, ['InterfaceType'])) kind = 'interface'
          else if (childNamed(c, ['StructType'])) kind = 'class'
          const idx = sink.push({
            name,
            kind,
            ...positionOf(lineStarts, c),
            endLine: endLineOf(lineStarts, c),
            signature: buildSignature(text, c),
            detail: pkg,
          })
          // 内嵌边（Go 无继承，embed 是最近语义）：StructBody 的 FieldDecl /
          // InterfaceBody 的 MethodElem——有 TypeName 而无 FieldName 的即 embed；
          // InterfaceBody 的**直接 TypeName 子节点**也是裸 embed（dump7：
          // `type I interface { J }` 的 J 不包 MethodElem）
          const structBody = childNamed(c, ['StructType', 'InterfaceType'])
          if (structBody) {
            const scanEmbeds = (container: SyntaxNode, depth: number): void => {
              if (depth > 3) return
              for (const m of children(container)) {
                if (m.name === 'TypeName') {
                  // 裸 embed 只存在于 InterfaceBody（StructBody 的字段类型走
                  // FieldDecl 包裹，不会以裸 TypeName 出现）
                  if (container.name !== 'InterfaceBody') continue
                  const typeName = identText(text, m)
                  if (typeName) edges.push({ src: idx, target: typeName, kind: 'extends', line: offsetToLineCol(lineStarts, m.from).line })
                  continue
                }
                if (m.name === 'FieldDecl' || m.name === 'MethodElem') {
                  const fieldName = childNamed(m, ['FieldName'])
                  if (fieldName) continue // 具名字段/方法不是 embed
                  const typeName = findDeep(m, ['TypeName', 'PackedIdentifier'], 2, (n) => identText(text, n))
                  if (typeName) edges.push({ src: idx, target: typeName, kind: 'extends', line: offsetToLineCol(lineStarts, m.from).line })
                } else if (m.name === 'StructBody' || m.name === 'InterfaceBody') {
                  scanEmbeds(m, depth + 1)
                }
              }
            }
            scanEmbeds(structBody, 0)
          }
        }
        return
      }
      case 'FunctionDecl': {
        const name = identText(text, childNamed(node, ['DefName']))
        if (name) {
          sink.push({
            name,
            kind: 'function',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: pkg,
          })
        }
        return
      }
      case 'MethodDecl': {
        const name = identText(text, childNamed(node, ['FieldName']))
        if (!name) return
        // 接收者类型：第一个 Parameters 的深层找 TypeName——
        // `(c *Config)` 是 Parameters → Parameter → PointerType → TypeName
        // （dump3 实测，TypeName 不是 Parameters 直接子节点）。
        let receiver: string | null = null
        const params = childNamed(node, ['Parameters'])
        if (params) receiver = findDeep(params, ['TypeName'], 4, (n) => identText(text, n))
        const containerIdx = receiver ? sink.symbols.findIndex((s) => s.name === receiver && (s.kind === 'class' || s.kind === 'interface')) : -1
        const idx = sink.push({
          name,
          kind: 'method',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        if (containerIdx >= 0) sink.symbols[idx].container = containerIdx
        return
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return { symbols: sink.symbols, imports, package: pkg, edges: [...edges, ...collectCalls(CALL_NODES.go, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.go, imports)] }
}

// ── Rust ──
// struct/enum/trait/mod 名是 TypeIdentifier/Identifier；函数名 BoundIdentifier；
// impl 内 FunctionItem 是 method（容器反查 self-type）。use 树语法分支多，
// 文本级解析（按逗号切、取 :: 末段）比树遍历更稳。

function extractRust(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  const lineStarts = computeLineStarts(text)
  const seenImports = new Set<string>()

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'UseDeclaration': {
        // `use a::b::{c, d};` → 文本切分：每段去前缀/取 :: 末段；`as X` 取别名
        const raw = text.slice(node.from, node.to)
        for (const partRaw of raw
          .replace(/^\s*pub\s+/, '')
          .replace(/^use\s+/, '')
          .replace(/;\s*$/, '')
          .split(',')) {
          const part = partRaw.trim()
          if (!part || part.startsWith('{') || part === '}') continue
          const asMatch = /\s+as\s+([A-Za-z0-9_]+)\s*$/.exec(part)
          const name = asMatch ? asMatch[1] : (part.split('::').pop() ?? '').replace(/[{}*\s]/g, '')
          if (!name || name === '*' || name === 'self' || name === 'crate' || name === 'super') continue
          const key = `${name}@${node.from}`
          if (seenImports.has(key)) continue
          seenImports.add(key)
          imports.push({ name, source: part, line: offsetToLineCol(lineStarts, node.from).line })
        }
        return
      }
      case 'StructItem': {
        const name = identText(text, childNamed(node, ['TypeIdentifier']))
        if (name) {
          sink.push({
            name,
            kind: 'class',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'EnumItem': {
        const name = identText(text, childNamed(node, ['TypeIdentifier']))
        if (name) {
          sink.push({
            name,
            kind: 'enum',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'TraitItem': {
        const name = identText(text, childNamed(node, ['TypeIdentifier']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'interface',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        sink.enter(idx)
        const body = childNamed(node, ['DeclarationList'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'ModItem': {
        const name = identText(text, childNamed(node, ['BoundIdentifier', 'Identifier']))
        if (name) {
          sink.push({
            name,
            kind: 'module',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'ImplItem': {
        // impl <Trait?> for <Type>：self-type = for 后那个 TypeIdentifier（缺席
        // 时是唯一/第一个 TypeIdentifier）。方法容器反查已记录的类型符号。
        const typeIds = children(node).filter((c) => c.name === 'TypeIdentifier')
        const hasFor = children(node).some((c) => c.name === 'for')
        const selfNode = hasFor && typeIds.length >= 2 ? typeIds[typeIds.length - 1] : (typeIds[0] ?? null)
        const selfName = identText(text, selfNode)
        const containerIdx = selfName ? sink.symbols.findIndex((s) => s.name === selfName && (s.kind === 'class' || s.kind === 'enum')) : -1
        // implements 边：trait = for 前那个 TypeIdentifier
        if (hasFor && typeIds.length >= 2 && selfName) {
          const traitName = identText(text, typeIds[0])
          const selfIdx = containerIdx >= 0 ? containerIdx : sink.symbols.length // 伪容器分支下面 push
          edges.push({ src: selfIdx, target: traitName ?? '', kind: 'implements', line: offsetToLineCol(lineStarts, node.from).line })
        }
        sink.enter(
          containerIdx >= 0
            ? containerIdx
            : sink.push({
                name: selfName ?? 'impl',
                kind: 'class',
                ...positionOf(lineStarts, node),
                endLine: endLineOf(lineStarts, node),
                signature: null,
                detail: null,
              }),
        )
        const body = childNamed(node, ['DeclarationList'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'FunctionItem': {
        const name = identText(text, childNamed(node, ['BoundIdentifier']))
        if (!name) return
        const top = sink.topSymbol()
        sink.push({
          name,
          kind: top && (top.kind === 'class' || top.kind === 'interface' || top.kind === 'enum') ? 'method' : 'function',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        return
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return { symbols: sink.symbols, imports, package: null, edges: [...edges, ...collectCalls(CALL_NODES.rust, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.rust, imports)] }
}

// ── C/C++ ──
// class/struct → ClassSpecifier（名 TypeIdentifier）；成员经 FieldDeclarationList
// 的 Declaration(FunctionDeclarator)/FieldDeclaration/FunctionDefinition；
// 顶层 FunctionDefinition/Declaration+FunctionDeclarator → function；
// namespace → NamespaceDefinition（module，只下钻 CompoundStatement）。

function cppDeclaratorName(text: string, declarator: SyntaxNode | null): string | null {
  if (!declarator) return null
  for (let c = declarator.firstChild; c; c = c.nextSibling) {
    if (c.name === 'Identifier' || c.name === 'FieldIdentifier' || c.name === 'DestructorName') {
      return identText(text, c)
    }
    // 嵌套 declarator（指针/数组包裹）
    if (c.name === 'PointerDeclarator' || c.name === 'ArrayDeclarator' || c.name === 'ParenthesizedDeclarator') {
      const nested = cppDeclaratorName(text, c)
      if (nested) return nested
    }
  }
  return null
}

function extractCpp(text: string, tree: Tree): ExtractResult {
  const sink = new Sink()
  const imports: ExtractedImport[] = []
  const edges: ExtractedEdge[] = []
  const lineStarts = computeLineStarts(text)

  const visitClassMember = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'Declaration':
      case 'FieldDeclaration': {
        const fd = childNamed(node, ['FunctionDeclarator'])
        if (fd) {
          const name = cppDeclaratorName(text, fd)
          if (name) {
            sink.push({
              name,
              kind: 'method',
              ...positionOf(lineStarts, node),
              endLine: endLineOf(lineStarts, node),
              signature: buildSignature(text, node),
              detail: null,
            })
          }
          return
        }
        const fieldIdent = childNamed(node, ['FieldIdentifier'])
        if (fieldIdent) {
          const name = identText(text, fieldIdent)
          if (name) {
            sink.push({
              name,
              kind: 'property',
              ...positionOf(lineStarts, node),
              endLine: endLineOf(lineStarts, node),
              signature: null,
              detail: null,
            })
          }
        }
        return
      }
      case 'FunctionDefinition': {
        const fd = childNamed(node, ['FunctionDeclarator'])
        const name = cppDeclaratorName(text, fd)
        if (name) {
          sink.push({
            name,
            kind: 'method',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return // 函数体不进
      }
      case 'EnumSpecifier': {
        const name = identText(text, childNamed(node, ['TypeIdentifier']))
        if (name) {
          sink.push({
            name,
            kind: 'enum',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'ClassSpecifier': {
        const name = identText(text, childNamed(node, ['TypeIdentifier']))
        if (!name) return
        const idx = sink.push({
          name,
          kind: 'class',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: buildSignature(text, node),
          detail: null,
        })
        // 基类边：BaseClassClause 的 TypeIdentifier*（dump6：`: public B, private C`）
        const baseClause = childNamed(node, ['BaseClassClause'])
        if (baseClause) {
          for (const b of children(baseClause)) {
            if (b.name === 'TypeIdentifier') {
              const t = identText(text, b)
              if (t) edges.push({ src: idx, target: t, kind: 'extends', line: offsetToLineCol(lineStarts, b.from).line })
            }
          }
        }
        sink.enter(idx)
        const body = childNamed(node, ['FieldDeclarationList'])
        if (body) for (const c of children(body)) visitClassMember(c, depth + 1)
        sink.leave()
        return
      }
      default:
        return
    }
  }

  const visit = (node: SyntaxNode, depth: number): void => {
    if (depth > 400) return
    switch (node.name) {
      case 'PreprocDirective': {
        const raw = text.slice(node.from, node.to)
        const m = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/.exec(raw)
        if (m) {
          const source = m[1]
          const base = source.split('/').pop() ?? source
          imports.push({
            name: base.replace(/\.(h|hpp|hxx)$/i, '') || source,
            source,
            line: offsetToLineCol(lineStarts, node.from).line,
          })
        }
        return
      }
      case 'NamespaceDefinition': {
        const name = identText(text, childNamed(node, ['Identifier']))
        const idx = sink.push({
          name: name ?? '(anonymous)',
          kind: 'module',
          ...positionOf(lineStarts, node),
          endLine: endLineOf(lineStarts, node),
          signature: null,
          detail: null,
        })
        sink.enter(idx)
        const body = childNamed(node, ['CompoundStatement'])
        if (body) for (const c of children(body)) visit(c, depth + 1)
        sink.leave()
        return
      }
      case 'ClassSpecifier': {
        visitClassMember(node, depth)
        return
      }
      case 'EnumSpecifier': {
        visitClassMember(node, depth)
        return
      }
      case 'FunctionDefinition': {
        const fd = childNamed(node, ['FunctionDeclarator'])
        const name = cppDeclaratorName(text, fd)
        if (name) {
          sink.push({
            name,
            kind: 'function',
            ...positionOf(lineStarts, node),
            endLine: endLineOf(lineStarts, node),
            signature: buildSignature(text, node),
            detail: null,
          })
        }
        return
      }
      case 'Declaration': {
        const fd = childNamed(node, ['FunctionDeclarator'])
        if (fd) {
          const name = cppDeclaratorName(text, fd)
          if (name) {
            sink.push({
              name,
              kind: 'function',
              ...positionOf(lineStarts, node),
              endLine: endLineOf(lineStarts, node),
              signature: buildSignature(text, node),
              detail: null,
            })
          }
        }
        return // 变量声明不是大纲粒度
      }
      default: {
        for (const c of children(node)) visit(c, depth + 1)
      }
    }
  }
  visit(tree.topNode, 0)
  return { symbols: sink.symbols, imports, package: null, edges: [...edges, ...collectCalls(CALL_NODES.cpp, text, tree, sink.symbols, lineStarts, CALLBACK_IDENT_NODES.cpp, imports)] }
}

// ── 位置辅助 ──

function positionOf(lineStarts: number[], node: SyntaxNode): { line: number; col: number } {
  return offsetToLineCol(lineStarts, node.from)
}

function endLineOf(lineStarts: number[], node: SyntaxNode): number {
  return offsetToLineCol(lineStarts, Math.max(node.from, node.to - 1)).line
}

// ── 边收集（2026-12-31 第二刀）──

/** 各语言的调用节点集（dump6 实测）：TS NewExpression 也算（new Foo() 是对
 *  构造器的调用边）；Java 的 ObjectCreationExpression 同理。 */
const CALL_NODES: Record<'ts' | 'java' | 'python' | 'go' | 'rust' | 'cpp', Set<string>> = {
  ts: new Set(['CallExpression', 'NewExpression']),
  java: new Set(['MethodInvocation', 'ObjectCreationExpression']),
  python: new Set(['CallExpression']),
  go: new Set(['CallExpr']),
  rust: new Set(['CallExpression']),
  cpp: new Set(['CallExpression']),
}

const CALL_NODE_NAMES = new Set(Object.values(CALL_NODES).flatMap((s) => [...s]))

const IDENT_NODE_NAMES = new Set(['VariableName', 'Identifier', 'MethodName', 'PropertyName', 'FieldIdentifier', 'FieldName', 'DefName', 'TypeName'])

const ARG_LIST_NODES = new Set(['ArgList', 'Arguments', 'ArgumentList', 'ArgumentExpressionList'])

/** 被调表达式的接收者（2027-01-01 第七刀）：去掉末段后的剩余部分——`obj.method`
 *  → obj、`a.b.c` → a.b、`Foo::bar` → Foo、`p->m` → p、`a?.b` → a；裸调用
 *  `foo()` → null。`new Foo().m()` 的接收者是 new 出来的实例，类名即限定证据
 *  → Foo（只在 callee 以 new 起头时归一——`getList().m()` 的接收者仍是表达式）。
 *  Java 刀：泛型方法的类型实参不是接收者的一部分（`Utils.<T>convert` → Utils）；
 *  一跳链式调用 `foo.getBar()` 保留原文（Java 沿 foo 的类型 → getBar 的返回
 *  类型再走一跳）。其它调用结果/下标再调用（`getList()(x)`、`fns[i]()`）与非
 *  `标识符(.标识符)*` 形态记成 `(expr)`：非空（不走裸调用的弱证据）但解析器
 *  认不出容器。 */
function receiverOf(rawCallee: string): string | null {
  const hadNew = /^new\s+/.test(rawCallee)
  const callee = rawCallee.trim().replace(/^new\s+/, '')
  const sep = Math.max(callee.lastIndexOf('.'), callee.lastIndexOf('::'), callee.lastIndexOf('->'))
  let head: string
  if (sep >= 0) head = callee.slice(0, sep).replace(/\?$/, '')
  else if (callee.endsWith(')') || callee.endsWith(']')) head = callee
  else return null
  head = head.replace(/<[^<>]*>$/, '').replace(/\?$/, '')
  const inst = hadNew ? head.match(/^([A-Za-z_$][\w$]*)\(\)$/) : null
  if (inst) return inst[1]
  if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(head)) return head
  const call = head.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\([^()]*\)$/)
  return call && head.length <= 64 ? head : '(expr)'
}

/** 调用目标名（名字级）+ 接收者 + 实参个数：target = ArgList 之前**最后出现**的
 *  标识符节点——`obj.method` 取 method、`Foo::bar` 取 bar、`new Foo()` 取 Foo（dump6
 *  实测）。Java/Go 的 Identifier(obj) 与 MethodName(method) 同层，必须取末位
 *  而不是首位。receiver 取自被调表达式文本（构造调用恒为裸调用）；arity =
 *  最外层 ArgList 的命名子节点数（Java 重载按实参个数消歧）。 */
function callTarget(node: SyntaxNode, text: string): { target: string | null; receiver: string | null; arity: number | null } {
  let found: string | null = null
  const visit = (n: SyntaxNode, depth: number): void => {
    if (depth > 4) return
    if (n.name === 'ArgList' || n.name === 'Arguments' || n.name === 'ArgumentList' || n.name === 'ArgumentExpressionList' || n.name === 'ParameterList') return
    if (IDENT_NODE_NAMES.has(n.name)) {
      const t = text.slice(n.from, n.to)
      if (t.length > 0 && isIdentChar(t.charCodeAt(0))) found = t // 后者覆盖前者
    }
    for (let c = n.firstChild; c; c = c.nextSibling) visit(c, depth + 1)
  }
  let calleeEnd = node.to
  let argList: SyntaxNode | null = null
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (ARG_LIST_NODES.has(c.name)) {
      calleeEnd = c.from
      argList = c
      break
    }
    visit(c, 0)
  }
  let arity: number | null = null
  if (argList) {
    // 标量子节点数：@lezer 没有可靠的 isNamed（标点 token 的 isAnonymous 也是
    // false），按「节点名是标识符形态」筛——括号/逗号/点都不是
    arity = 0
    for (let c = argList.firstChild; c; c = c.nextSibling) if (/^[A-Za-z_][\w]*$/.test(c.name)) arity++
  }
  const isNew = node.name === 'NewExpression' || node.name === 'ObjectCreationExpression'
  if (isNew) return { target: found, receiver: null, arity }
  return { target: found, receiver: receiverOf(text.slice(node.from, calleeEnd)), arity }
}

export interface CallSiteInfo {
  target: string
  receiver: string | null
  arity: number | null
  isNew: boolean
}

/** 光标所在的最内层调用节点（2027-01-01 Java 跳转/hover 接入 java-resolve）。
 *  `callTarget` 的现场版：只查包含 offset 的调用节点里跨度最小者；不在调用
 *  节点内返回 null。 */
export function callSiteAt(tree: Tree, text: string, offset: number): CallSiteInfo | null {
  let best: SyntaxNode | null = null
  let bestSpan = Infinity
  const walk = (node: SyntaxNode, depth: number): void => {
    if (depth > 900) return
    if (CALL_NODE_NAMES.has(node.name) && node.from <= offset && offset <= node.to) {
      const span = node.to - node.from
      if (span < bestSpan) {
        bestSpan = span
        best = node
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c, depth + 1)
  }
  walk(tree.topNode, 0)
  if (!best) return null
  const node = best as SyntaxNode
  const { target, receiver, arity } = callTarget(node, text)
  if (!target) return null
  return {
    target,
    receiver,
    arity,
    isNew: node.name === 'NewExpression' || node.name === 'ObjectCreationExpression',
  }
}

/** line 属于哪个声明符号（最内层覆盖者；无覆盖 → -1）。边必须有符号源——
 *  模块级顶层代码跳过（按下标遍历：原先循环体里的 symbols.indexOf 是 O(n)）。 */
function enclosingSymbolIndex(symbols: ExtractedSymbol[], line: number): number {
  let src = -1
  for (let i = 0; i < symbols.length; i++) {
    const endL = symbols[i].endLine ?? symbols[i].line
    if (symbols[i].line <= line && line <= endL && (src < 0 || symbols[src].line < symbols[i].line)) src = i
  }
  return src
}

/** 调用实参里可直接当回调的标识符节点名（分语言；与提取器节点名同源）。 */
const CALLBACK_IDENT_NODES: Record<'ts' | 'java' | 'python' | 'go' | 'rust' | 'cpp', Set<string>> = {
  ts: new Set(['VariableName']),
  java: new Set(['Identifier']),
  python: new Set(['VariableName']),
  go: new Set(['Identifier']),
  rust: new Set(['Identifier']),
  cpp: new Set(['Identifier']),
}

/** callback 候选门（2027-01-02 提速刀，借 CodeGraph function-ref 的门控）：
 *  调用实参里的裸标识符只有命中「同文件 function/method 声明」或「本文件
 *  import 的绑定名」才产出 callback 边。Python 的 `print(x)`、`foo(a, b)`
 *  实参几乎全是变量名——旧口径 8 万条 callback 边 97% 解析不到、纯噪声。 */
function callbackGate(symbols: ExtractedSymbol[], imports: ExtractedImport[]): Set<string> {
  const allowed = new Set<string>()
  for (const s of symbols) {
    if (s.kind === 'function' || s.kind === 'method') allowed.add(s.name)
  }
  for (const im of imports) {
    if (im.name) allowed.add(im.name)
  }
  return allowed
}

/** 调用边第二遍扫描：全树找调用节点，按行区间归到最内层包含符号（visitor
 *  的 body 剪枝不影响这里——边收集与符号提取解耦）。无覆盖符号的调用
 *  （模块级顶层代码）跳过——边必须有符号源。
 *  2027-01-01 第八刀：同趟为调用实参里的直接标识符产出 `callback` 边
 *  （`arr.map(handler)`、`ipcMain.handle(ch, fn)`、`setTimeout(runLater, 10)`）
 *  ——动态派发边；解析到声明才进图查询（service）。
 *  2027-01-02 加 callbackGate 候选门（同文件可调用声明 / import 绑定名）。 */
function collectCalls(callNodes: Set<string>, text: string, tree: Tree, symbols: ExtractedSymbol[], lineStarts: number[], callbackIdents?: Set<string>, imports?: ExtractedImport[]): ExtractedEdge[] {
  const edges: ExtractedEdge[] = []
  const callbackAllowed = callbackIdents ? callbackGate(symbols, imports ?? []) : null
  const walk = (node: SyntaxNode, depth: number): void => {
    if (depth > 900) return
    if (callNodes.has(node.name)) {
      const line = offsetToLineCol(lineStarts, node.from).line
      const src = enclosingSymbolIndex(symbols, line)
      const { target, receiver, arity } = callTarget(node, text)
      if (target && src >= 0) edges.push({ src, target, kind: 'calls', line, receiver, arity })
      if (callbackIdents && src >= 0) {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (!ARG_LIST_NODES.has(c.name)) continue
          for (const arg of children(c)) {
            if (!callbackIdents.has(arg.name)) continue
            const t = text.slice(arg.from, arg.to)
            if (!/^[A-Za-z_$][\w$]*$/.test(t)) continue
            if (callbackAllowed && !callbackAllowed.has(t)) continue
            edges.push({ src, target: t, kind: 'callback', line, receiver: null })
          }
          break
        }
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c, depth + 1)
  }
  walk(tree.topNode, 0)
  return edges
}

/** 标识符或 `a.b.c` 成员表达式文本 → 值引用（target + receiver）；非简单形态
 *  （调用结果、下标、三元等）→ null（不猜）。 */
function valueRefTarget(raw: string): { target: string; receiver: string | null } | null {
  const t = raw.replace(/\s+/g, '')
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return { target: t, receiver: null }
  if (t.includes('?.') || t.length > 120) return null
  const dot = t.lastIndexOf('.')
  if (dot <= 0) return null
  const head = t.slice(0, dot)
  const tail = t.slice(dot + 1)
  if (!/^[A-Za-z_$][\w$]*$/.test(tail)) return null
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(head)) return null
  return { target: tail, receiver: head }
}

/** TS/JS 动态派发边（2027-01-01 第八刀，对齐 CodeGraph MCP 的动态派发路径）：
 *  - `renders`：JSX 组件标签（大写开头或成员表达式；小写 HTML 内置标签在
 *    JSXBuiltin 里，跳过）
 *  - `prop`：JSX 属性值与子表达式里的标识符/成员引用（`onClick={handleClick}`、
 *    `<Wrap>{h}</Wrap>`）
 *  回调实参由 collectCalls 同趟产出。节点名来自真实转储（2027-01-01）：
 *  JSXElement 的直接子 `JSXOpenTag`/`JSXSelfClosingTag`，标签名 `JSXIdentifier`
 *  / `JSXMemberExpression` / `JSXBuiltin`，表达式容器 `JSXEscape`。 */
function collectTsDynamics(text: string, tree: Tree, symbols: ExtractedSymbol[], lineStarts: number[]): ExtractedEdge[] {
  const edges: ExtractedEdge[] = []
  const pushRef = (at: SyntaxNode, kind: 'prop' | 'renders', target: string, receiver: string | null): void => {
    const line = offsetToLineCol(lineStarts, at.from).line
    const src = enclosingSymbolIndex(symbols, line)
    if (src >= 0) edges.push({ src, target, kind, line, receiver })
  }
  const escapeRef = (escape: SyntaxNode): void => {
    const inner = children(escape).filter((c) => c.name !== '{' && c.name !== '}')
    if (inner.length !== 1) return
    const ref = valueRefTarget(text.slice(inner[0].from, inner[0].to))
    if (ref) pushRef(inner[0], 'prop', ref.target, ref.receiver)
  }
  const walk = (node: SyntaxNode, depth: number): void => {
    if (depth > 900) return
    if (node.name === 'JSXOpenTag' || node.name === 'JSXSelfClosingTag') {
      for (const c of children(node)) {
        if (c.name === 'JSXIdentifier') {
          const tag = text.slice(c.from, c.to)
          if (/^[A-Z_$]/.test(tag)) pushRef(c, 'renders', tag, null)
        } else if (c.name === 'JSXMemberExpression') {
          const ref = valueRefTarget(text.slice(c.from, c.to))
          if (ref) pushRef(c, 'renders', ref.target, ref.receiver)
        }
      }
    } else if (node.name === 'JSXAttribute') {
      const escape = children(node).find((c) => c.name === 'JSXEscape')
      if (escape) escapeRef(escape)
    } else if (node.name === 'JSXEscape') {
      const parent = node.parent
      if (parent && (parent.name === 'JSXElement' || parent.name === 'JSXFragment')) escapeRef(node)
    }
    for (let c = node.firstChild; c; c = c.nextSibling) walk(c, depth + 1)
  }
  walk(tree.topNode, 0)
  return edges
}

// ── 声明注记提取（2027-01-02 探索召回）──
//
// 语言无关的文本扫描（不动各语言 visitor 的节点名映射）：紧贴声明上方、中间
// 没有空行的连续注释块 → doc；Python 另取 def/class 体首条的 docstring。
// 文本启发式与 Lezer 节点名解耦，@lezer 升级不会让注记静默变空。

const DOC_MAX = 1000

function isCommentPrefixLine(lang: CodeIndexLang, trimmed: string): boolean {
  if (!trimmed) return false
  if (lang === 'python') return trimmed.startsWith('#') && !trimmed.startsWith('#!')
  return trimmed.startsWith('//')
}

function stripCommentPrefix(lang: CodeIndexLang, trimmed: string): string {
  return lang === 'python' ? trimmed.replace(/^#+\s?/, '') : trimmed.replace(/^\/\/\/?\s?/, '')
}

/** 紧贴声明的注解/装饰器行（Java @Override、TS @decorator、Rust #[attr]）——
 *  它们夹在注记与声明之间，向上扫描时跳过。 */
function isDecoratorLine(lang: CodeIndexLang, trimmed: string): boolean {
  if (!trimmed) return false
  if (lang === 'java' || lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'python') return trimmed.startsWith('@')
  if (lang === 'rust') return trimmed.startsWith('#[')
  return false
}

function cleanDocText(raw: string): string | null {
  const t = raw.replace(/\s+/g, ' ').trim()
  return t.length > 0 ? t.slice(0, DOC_MAX) : null
}

/** 声明行上方（1-based symLine）的连续注释块：`//` 行注释组，或 `/* … *\/`
 *  块注释（可再叠一层 `//`）。空行/代码行即停。 */
function leadingComment(lang: CodeIndexLang, lines: string[], symLine: number): string | null {
  let idx = symLine - 2
  if (idx < 0) return null
  // 跳过紧贴声明的注解/装饰器行（多行注解的收尾行也按「上面还有 @ 行」保守跳过）
  for (let guard = 0; guard < 20 && idx >= 0; guard++) {
    const t = lines[idx].trim()
    if (isDecoratorLine(lang, t)) {
      idx--
      continue
    }
    break
  }
  if (idx < 0) return null
  const parts: string[] = []
  for (let guard = 0; guard < 80 && idx >= 0; guard++) {
    const trimmed = lines[idx].trim()
    if (!trimmed) break
    if (isCommentPrefixLine(lang, trimmed)) {
      parts.unshift(stripCommentPrefix(lang, trimmed))
      idx--
      continue
    }
    if (lang !== 'python' && trimmed.endsWith('*/')) {
      // 块注释：向上收集到含 '/*' 的行（找不到起始 = 不是块注释，停）
      const block: string[] = []
      let j = idx
      let found = false
      for (let g = 0; g < 80 && j >= 0; g++) {
        const bt = lines[j].trim()
        block.unshift(bt)
        if (bt.includes('/*')) {
          found = true
          j--
          break
        }
        j--
      }
      if (!found) break
      const cleaned = block
        .map((bt) => bt.replace(/^\/\*+/, '').replace(/\*+\/$/, '').replace(/^\*\s?/, ''))
        .join(' ')
      parts.unshift(cleaned)
      idx = j
      // 块注释上方还可以有 // 注释行
      for (let g = 0; g < 40 && idx >= 0; g++) {
        const t2 = lines[idx].trim()
        if (!t2 || !isCommentPrefixLine(lang, t2)) break
        parts.unshift(stripCommentPrefix(lang, t2))
        idx--
      }
      break
    }
    break
  }
  if (parts.length === 0) return null
  return cleanDocText(parts.join(' '))
}

/** 从 (lineIdx, col) 起尝试解析一个 Python docstring（`"""…"""` / `'''…'''`，
 *  可带 r/b/u/f 前缀、可跨行；跨行上限 60 行）。 */
function parseDocstringAt(lines: string[], lineIdx: number, col: number): string | null {
  const line = lines[lineIdx]
  if (line === undefined) return null
  let i = col
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++
  while (i < line.length && /[rRuUbBfF]/.test(line[i])) i++
  const delim = line.startsWith('"""', i) ? '"""' : line.startsWith("'''", i) ? "'''" : null
  if (!delim) return null
  const afterOpen = line.slice(i + delim.length)
  const closeSame = afterOpen.indexOf(delim)
  if (closeSame >= 0) return cleanDocText(afterOpen.slice(0, closeSame))
  const parts: string[] = [afterOpen]
  for (let li = lineIdx + 1; li < Math.min(lines.length, lineIdx + 60); li++) {
    const l = lines[li]
    const close = l.indexOf(delim)
    if (close >= 0) {
      parts.push(l.slice(0, close))
      return cleanDocText(parts.join(' '))
    }
    parts.push(l)
  }
  return null
}

/** Python 函数/类体的首条语句是字符串字面量即 docstring。从声明行起按括号
 *  深度找打开函数体的冒号（跳过字符串与行尾注释），再看冒号后/下一非空行。 */
function pythonDocstring(lines: string[], symLine: number): string | null {
  const startIdx = symLine - 1
  if (startIdx < 0 || startIdx >= lines.length) return null
  let depth = 0
  let quote: string | null = null
  let bodyLine = -1
  let bodyCol = 0
  const maxScan = Math.min(lines.length, startIdx + 80)
  for (let li = startIdx; li < maxScan && bodyLine < 0; li++) {
    const line = lines[li]
    for (let ci = 0; ci < line.length; ci++) {
      const ch = line[ci]
      if (quote) {
        if (ch === '\\') {
          ci++
          continue
        }
        if (line.startsWith(quote, ci)) {
          ci += quote.length - 1
          quote = null
        }
        continue
      }
      if (ch === '#') break
      if (ch === '"' || ch === "'") {
        if (line.startsWith(ch.repeat(3), ci)) {
          quote = ch.repeat(3)
          ci += 2
        } else {
          quote = ch
        }
        continue
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++
        continue
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth = Math.max(0, depth - 1)
        continue
      }
      if (ch === ':' && depth === 0) {
        bodyLine = li
        bodyCol = ci + 1
        break
      }
    }
  }
  if (bodyLine < 0) return null
  // 同一行冒号后已有内容：以 docstring 开头则取（`def f(): """doc"""`），否则停（`def f(): return 1`）
  const same = parseDocstringAt(lines, bodyLine, bodyCol)
  if (same) return same
  if (lines[bodyLine].slice(bodyCol).trim()) return null
  for (let li = bodyLine + 1; li < maxScan; li++) {
    const t = lines[li].trim()
    if (!t) continue
    if (t.startsWith('#')) continue
    return parseDocstringAt(lines, li, lines[li].length - lines[li].trimStart().length)
  }
  return null
}

function attachDocs(lang: CodeIndexLang, text: string, symbols: ExtractedSymbol[]): void {
  if (symbols.length === 0) return
  const lines = text.split('\n')
  for (const sym of symbols) {
    const parts: string[] = []
    const lead = leadingComment(lang, lines, sym.line)
    if (lead) parts.push(lead)
    if (lang === 'python' && (sym.kind === 'function' || sym.kind === 'method' || sym.kind === 'class')) {
      const ds = pythonDocstring(lines, sym.line)
      if (ds) parts.push(ds)
    }
    if (parts.length > 0) {
      const doc = cleanDocText(parts.join(' '))
      if (doc) sym.doc = doc
    }
  }
}

// ── 入口 ──

export function extractFile(lang: CodeIndexLang, text: string, tree: Tree): ExtractResult {
  let result: ExtractResult
  switch (lang) {
    case 'typescript':
    case 'tsx':
    case 'javascript':
      result = extractTs(text, tree)
      break
    case 'java':
      result = extractJava(text, tree)
      break
    case 'python':
      result = extractPython(text, tree)
      break
    case 'go':
      result = extractGo(text, tree)
      break
    case 'rust':
      result = extractRust(text, tree)
      break
    case 'cpp':
      result = extractCpp(text, tree)
      break
  }
  attachDocs(lang, text, result.symbols)
  return result
}

// ── 角色判定（引用查找的噪音过滤）──
//
// skip 链先把字符串/注释判走（这是引用查找真正要滤的），名字节点判
// declaration，其余标识符节点判 reference。分语言集合，节点名与提取器同源
// （探针实测）。

const TS_SKIP = new Set(['String', 'TemplateString', 'LineComment', 'BlockComment', 'Comment', 'RegExp', 'Number', 'PrivatePropertyName'])
const TS_NAME = new Set(['VariableDefinition', 'PropertyDefinition', 'TypeDefinition'])
const TS_IDENT = new Set(['VariableName', 'PropertyName', 'TypeName'])

const JAVA_SKIP = new Set(['StringLiteral', 'LineComment', 'TextBlock', 'Comment'])
const JAVA_NAME = new Set(['Definition'])
const JAVA_IDENT = new Set(['Identifier', 'TypeName'])

const PY_SKIP = new Set(['String', 'Comment'])
const PY_NAME = new Set<string>()
const PY_IDENT = new Set(['VariableName', 'PropertyName'])

const GO_SKIP = new Set(['String', 'RawString', 'Comment', 'LineComment'])
const GO_NAME = new Set(['DefName'])
const GO_IDENT = new Set(['Identifier', 'TypeName', 'FieldName', 'PackedIdentifier'])

const RS_SKIP = new Set(['String', 'RawString', 'LineComment', 'BlockComment', 'CharLiteral'])
const RS_NAME = new Set(['BoundIdentifier'])
const RS_IDENT = new Set(['Identifier', 'TypeIdentifier', 'FieldIdentifier'])

const CPP_SKIP = new Set(['String', 'RawString', 'SystemLibString', 'Comment', 'LineComment', 'Number'])
const CPP_NAME = new Set<string>()
const CPP_IDENT = new Set(['Identifier', 'FieldIdentifier', 'TypeIdentifier', 'DestructorName'])

interface RoleSets {
  skip: Set<string>
  name: Set<string>
  ident: Set<string>
}

const ROLE_SETS: Record<CodeIndexLang, RoleSets> = {
  typescript: { skip: TS_SKIP, name: TS_NAME, ident: TS_IDENT },
  tsx: { skip: TS_SKIP, name: TS_NAME, ident: TS_IDENT },
  javascript: { skip: TS_SKIP, name: TS_NAME, ident: TS_IDENT },
  java: { skip: JAVA_SKIP, name: JAVA_NAME, ident: JAVA_IDENT },
  python: { skip: PY_SKIP, name: PY_NAME, ident: PY_IDENT },
  go: { skip: GO_SKIP, name: GO_NAME, ident: GO_IDENT },
  rust: { skip: RS_SKIP, name: RS_NAME, ident: RS_IDENT },
  cpp: { skip: CPP_SKIP, name: CPP_NAME, ident: CPP_IDENT },
}

/** offset 处标识符的角色：declaration / reference / other（字符串注释等）。
 *  引用查找用它把 rg 的文本命中滤成代码命中。 */
export function identifyRole(lang: CodeIndexLang, text: string, tree: Tree, offset: number): IdentifierRole {
  const sets = ROLE_SETS[lang]
  const word = wordAt(text, offset)
  if (!word) return 'other'
  const node = tree.resolveInner(Math.min(offset, Math.max(text.length - 1, 0)), 1)
  // side=1（右偏）：词首 offset 上 -1/0 会落进前一个 token，1 才落进标识符
  // （dump3 实测：TS 'getValue' 起点 -1→VariableDeclaration，1→VariableName）
  // 字符串/注释：从命中节点向上最多 4 层（覆盖 wrapper）
  for (let n: SyntaxNode | null = node, i = 0; n && i < 5; n = n.parent, i++) {
    if (sets.skip.has(n.name)) return 'other'
  }
  // 名字/引用节点：向下两层 + 向上两层（处理 ScopedIdentifier 之类的 wrapper）
  const candidates: SyntaxNode[] = [node]
  if (node.parent) candidates.push(node.parent)
  if (node.firstChild) candidates.push(node.firstChild)
  for (const c of candidates) {
    if (sets.name.has(c.name)) return 'declaration'
    if (sets.ident.has(c.name)) return 'reference'
  }
  // 兜底：节点文本就是这个词 → 当引用；否则当非代码
  return text.slice(node.from, node.to) === word ? 'reference' : 'other'
}
