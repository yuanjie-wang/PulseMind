// ── Java 语法级调用上下文消歧（2027-01-01）──
//
// Java 没有语义层，名字级候选在 IDE 场景下噪音很大：`DateUtils.formatNow()`
// 会把同类名方法全拉出来、点击类型名还会把构造函数一起列出、hover 只能显示
// 外层方法签名。这里做的是**纯语法定向增强**（不引入 JVM/javac 依赖）：
// - 接收者类型：局部/字段/参数声明 + `var x = new Foo()` 推断 → 只留容器的成员；
// - 接收者是类名（`Foo.bar()`）→ 按类名收窄；
// - 构造调用 `new Foo()` → 构造器优先；类型引用 → 排除 constructor 伪方法；
// - 调用参数个数（顶层逗号计数）对照签名参数表 → 重载消歧（含 varargs）。
// 纯函数、无 fs/DB，vitest 直测（tests/java-context.test.ts）。

export interface JavaCandidate {
  name: string
  kind: string
  line: number
  col: number
  path: string
  containerName: string | null
  signature: string | null
}

export interface JavaRefineOptions {
  /** 当前查询文件绝对路径（裸调用优先同文件方法） */
  currentPath?: string
  /** 当前光标行（1-based） */
  currentLine?: number
}

const JAVA_KEYWORDS = new Set([
  'abstract',
  'assert',
  'boolean',
  'break',
  'byte',
  'case',
  'catch',
  'char',
  'class',
  'const',
  'continue',
  'default',
  'do',
  'double',
  'else',
  'enum',
  'extends',
  'final',
  'finally',
  'float',
  'for',
  'goto',
  'if',
  'implements',
  'import',
  'instanceof',
  'int',
  'interface',
  'long',
  'native',
  'new',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'short',
  'static',
  'strictfp',
  'super',
  'switch',
  'synchronized',
  'this',
  'throw',
  'throws',
  'transient',
  'try',
  'void',
  'volatile',
  'while',
  'true',
  'false',
  'null',
  'var',
])

const isIdent = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch)

function wordBounds(text: string, offset: number): { start: number; end: number } | null {
  if (offset < 0 || offset > text.length) return null
  let start = offset
  while (start > 0 && isIdent(text[start - 1])) start--
  let end = offset
  while (end < text.length && isIdent(text[end])) end++
  if (start === end) return null
  return { start, end }
}

function stripCommentsAndStrings(text: string): string {
  // 保留长度（替换为空格），只用于声明扫描，不能改 offset 语义（此函数不产 offset）。
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/"(?:\\.|[^"\\])*"/g, (m) => ' '.repeat(m.length))
    .replace(/'(?:\\.|[^'\\])*'/g, (m) => ' '.repeat(m.length))
}

function simpleTypeName(raw: string): string | null {
  const noGeneric = raw
    .replace(/<[\s\S]*>/g, '')
    .replace(/\[\s*\]/g, '')
    .trim()
  const last = noGeneric.split('.').pop()?.trim() ?? ''
  if (!last || JAVA_KEYWORDS.has(last) || !/^[A-Za-z_$][\w$]*$/.test(last)) return null
  return last
}

/** 扫描文件内的局部变量/字段/参数声明 → `变量名 → 简单类型名`（后声明覆盖前声明）。
 *  另补 `var x = new Foo()` 推断。只服务接收者消歧，不做作用域精确解析。 */
export function collectJavaVarTypes(text: string): Map<string, string> {
  const types = new Map<string, string>()
  const clean = stripCommentsAndStrings(text)
  const modifiers =
    '(?:(?:public|protected|private|static|final|transient|volatile|synchronized|abstract|native|strictfp|default)\\s+|@[\\w$.]+(?:\\([^)]*\\))?\\s+)*'
  // 前置边界：行首/语句分隔/参数列表分隔。类型支持泛型与数组，变量名后必须是
  // 声明终止符（= ; , ) :）——排除方法声明（变量名后是 `(`）。
  const decl = new RegExp(
    `(?:^|[;{}(,]\\s*)${modifiers}([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*(?:\\s*<[^;{}()=]*>)?(?:\\s*\\[\\s*\\])*)\\s+([A-Za-z_$][\\w$]*)\\s*(?=[=;,:)])`,
    'gm',
  )
  let m: RegExpExecArray | null
  while ((m = decl.exec(clean)) !== null) {
    const type = simpleTypeName(m[1])
    if (type) types.set(m[2], type)
  }
  const varNew = /\bvar\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+([A-Za-z_$][\w$.]*(?:\s*<[^;{}()=]*>)?)\s*\(/g
  while ((m = varNew.exec(clean)) !== null) {
    const type = simpleTypeName(m[2])
    if (type) types.set(m[1], type)
  }
  return types
}

function countTopLevelCommas(inner: string): number {
  let depth = 0
  let angle = 0
  let commas = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
    else if (ch === '<') angle++
    else if (ch === '>' && angle > 0) angle--
    else if (ch === ',' && depth === 0 && angle === 0) commas++
  }
  return commas
}

/** 调用点实际参数个数：从 word 后的 `(` 起按括号/字符串/注释配对扫描。 */
export function countJavaCallArgs(text: string, openParen: number): number | null {
  if (text[openParen] !== '(') return null
  let depth = 0
  let commas = 0
  let angle = 0
  let nonWs = false
  for (let i = openParen; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '"' || ch === "'") {
      // 字符串/字符字面量（含 text block """…"""）：跳过闭合引号，保守处理转义
      const quote = ch
      const triple = quote === '"' && text[i + 1] === '"' && text[i + 2] === '"'
      nonWs = true
      i += triple ? 2 : 0
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') {
          i++
          continue
        }
        if (triple) {
          if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
            i += 2
            break
          }
        } else if (text[i] === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      if (depth > 1) nonWs = true
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return nonWs ? commas + 1 : 0
      continue
    }
    // 泛型实参里的逗号不算参数分隔（`new Map<String, Integer>()`）；只在 `<`
    // 紧跟大写类型名前缀/`?` 时进入泛型态，避免把比较运算符 `a < b` 当泛型。
    if (ch === '<' && depth >= 1) {
      const before = text.slice(Math.max(0, i - 32), i)
      const prevWord = /([A-Za-z_$][\w$]*)\s*$/.exec(before)?.[1] ?? ''
      if (prevWord === 'new' || prevWord === '?') continue
      if (prevWord && (/^[A-Z]/.test(prevWord) || /^\?\s*(extends|super)$/.test(prevWord))) {
        const next = text.slice(i + 1, i + 8).trimStart()
        if (/^[A-Z?]/.test(next)) angle++
      }
      continue
    }
    if (ch === '>' && angle > 0) {
      angle--
      continue
    }
    if (depth === 1 && angle === 0 && ch === ',') commas++
    if (!/\s/.test(ch)) nonWs = true
  }
  return null
}

interface JavaParamInfo {
  count: number
  varargs: boolean
}

/** 提取签名参数表（注解里的括号不算：从末尾 `)` 反向配平到方法参数 `(`）。 */
export function javaSignatureParams(signature: string | null): JavaParamInfo | null {
  if (!signature) return null
  const close = signature.lastIndexOf(')')
  if (close < 0) return null
  let depth = 0
  let open = -1
  for (let i = close; i >= 0; i--) {
    const ch = signature[i]
    if (ch === ')') depth++
    else if (ch === '(') {
      depth--
      if (depth === 0) {
        open = i
        break
      }
    }
  }
  if (open < 0) return null
  const inner = signature.slice(open + 1, close).trim()
  if (inner === '') return { count: 0, varargs: false }
  const count = countTopLevelCommas(inner) + 1
  return { count, varargs: /\.\.\./.test(inner) }
}

function isConstructor(c: JavaCandidate): boolean {
  return c.kind === 'method' && c.containerName != null && c.containerName === c.name
}

function filterByArity<T extends JavaCandidate>(list: T[], argCount: number | null): T[] {
  if (argCount == null || list.length === 0) return list
  const matched = list.filter((c) => {
    const info = javaSignatureParams(c.signature)
    if (!info) return false
    if (info.varargs) return argCount >= info.count - 1
    return argCount === info.count
  })
  return matched.length > 0 ? matched : list
}

function receiverBefore(text: string, start: number): string | null {
  const window = text.slice(Math.max(0, start - 240), start)
  const m = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*)(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*$/.exec(window)
  if (!m) return null
  const parts = m[1]
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : null
}

/** 对 Java 名字级候选做调用上下文消歧（纯函数；无可靠信号时按原顺序原样返回）。 */
export function refineJavaCandidates<T extends JavaCandidate>(text: string, offset: number, word: string, candidates: T[], opts: JavaRefineOptions = {}): T[] {
  if (candidates.length <= 1) return candidates
  const bounds = wordBounds(text, offset)
  if (!bounds) return candidates
  const actual = text.slice(bounds.start, bounds.end)
  if (actual && actual !== word) return candidates

  const before = text.slice(0, bounds.start)
  const after = text.slice(bounds.end)
  const receiver = receiverBefore(text, bounds.start)
  const isNew = /\bnew\s+$/.test(before)
  const followedByDot = /^\s*\./.test(after)
  const callMatch = /^\s*\(/.exec(after)
  const isCall = callMatch != null
  let argCount: number | null = null
  if (callMatch) {
    const openIdx = bounds.end + callMatch[0].length - 1
    argCount = countJavaCallArgs(text, openIdx)
  }

  let list = [...candidates]

  if (isNew) {
    // `new Foo(...)`：构造器优先，其次类声明（无显式构造器时跳类）
    const ctors = list.filter((c) => isConstructor(c) && c.name === word)
    const classes = list.filter((c) => (c.kind === 'class' || c.kind === 'enum') && c.name === word)
    if (ctors.length > 0) return filterByArity(ctors, argCount)
    if (classes.length > 0) return classes
    return list
  }

  if (followedByDot && !receiver) {
    // 类型引用作为成员访问的接收者（`DateUtils.formatNow`）：排除构造函数伪方法
    const types = list.filter((c) => c.kind === 'class' || c.kind === 'interface' || c.kind === 'enum' || c.kind === 'type')
    if (types.length > 0) list = types
  } else if (!receiver && !isCall) {
    // 普通类型引用（`DateUtils d;`）：有类/接口声明时排除同名构造函数
    const nonCtors = list.filter((c) => !isConstructor(c))
    if (nonCtors.length > 0 && nonCtors.length !== list.length) list = nonCtors
  }

  if (receiver) {
    let receiverType: string | null = null
    if (receiver !== 'this' && receiver !== 'super') {
      const localTypes = collectJavaVarTypes(text)
      receiverType = localTypes.get(receiver) ?? (/^[A-Z]/.test(receiver) ? receiver : null)
    }
    if (receiverType) {
      const members = list.filter((c) => {
        if (c.containerName !== receiverType) return false
        if (isCall) return c.kind === 'method'
        return c.kind === 'method' || c.kind === 'property' || c.kind === 'variable'
      })
      if (members.length > 0) list = members
    }
  } else if (isCall) {
    // 裸调用：同文件同名方法优先（同类的 this 调用 / 静态导入前先看本文件）
    if (opts.currentPath) {
      const sameFile = list.filter((c) => c.path === opts.currentPath && c.kind === 'method')
      if (sameFile.length > 0) list = sameFile
    }
  }

  return filterByArity(list, argCount)
}
