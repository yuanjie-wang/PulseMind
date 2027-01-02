// ── Java 跨文件解析（2027-01-01 Java 刀）──
//
// Java 的类型全写在源码里，名字查找规则本身就是语法级的——这两件事让 Java 成为
// 六种语言里唯一能不靠类型检查器做到精确解析的：
//   ① 包感知类型解析：单类型导入 > 同包 > 通配导入包里唯一 > 否则（java.lang /
//      外部库）不解析。替换掉对 Java 类型名（extends/implements 目标、new Foo()）
//      的「全项目唯一」兜底——项目里有 com.app.Thread 时，别处的 `extends Thread`
//      （指 java.lang.Thread）不再被连过去；跨包同名类（User/Config/Util）不混。
//   ② 按声明类型解析接收者：`x.m()` 的 x 按作用域找声明（参数 → 局部变量/模式
//      变量 → 所在类的字段），拿到静态类型 T，再在 T 的成员里找 m；重载按实参
//      个数消歧（可变参数按 ≥ n-1）；T 自己没有时沿 extends/implements 上溯
//      （BFS，同级多个只认 extends 链上唯一的）。一跳链式 `foo.getBar().baz()`
//      沿 foo 的类型 → getBar 的返回类型再走一跳；`this.f.m()` 的接收者是字段 f。
//   ③ 静态导入（`import static a.b.U.m` / `a.b.U.*`）是裸调用 `m()` 的限定证据；
//      `super.m()` 落父类型成员；`Utils.<T>convert()` 的接收者是 Utils（extract
//      已剥掉类型实参）；嵌套类 `Outer.Inner.create()` / `import a.b.Outer.Inner`。
// 纯函数：世界（文件符号/导入/包/解析器/父类型边）由 service 注入，vitest 直测
// （tests/java-resolve.test.ts）。任一处多候选即停（不猜）。
// 诚实边界：`var`、cast、超过一跳的链、下标表达式接收者（`list.get(0).m()` 是一跳
// 可以，`arr[0].m()` 不行）、反射、Lombok/运行时生成的成员——保持未解析。

/** 方法体内带类型的名字（与 extract 的 ExtractedLocal 同形；本地定义以免碰存储层） */
export interface JrLocal {
  name: string
  type: string | null
  line: number
  kind: 'param' | 'local' | 'pattern'
}

export interface JrSymbol {
  id: number
  name: string
  kind: string
  /** -1 = 顶层 */
  containerId: number
  line: number
  file: string
  /** 字段/record 组件的类型名、方法的返回类型名 */
  typeName: string | null
  /** 形参类型名列表（可变参数以 `...` 结尾） */
  params: string[] | null
  locals: JrLocal[] | null
}

export interface JrFile {
  pkg: string | null
  byName: Map<string, JrSymbol[]>
  byId: Map<number, JrSymbol>
}

export interface JrImport {
  name: string
  source: string | null
  isStatic: boolean
}

export interface JrSupertype {
  kind: 'extends' | 'implements'
  targetId: number | null
}

/** 解析世界：service 用索引 + 缓存实现；测试用内存对象。 */
export interface JrWorld {
  /** 已索引文件的符号索引 + 包名；未索引 → null */
  file(path: string): JrFile | null
  imports(path: string): JrImport[]
  /** import → 候选目标文件（resolve.ts：FQN 后缀匹配 + 嵌套/静态导入退一段） */
  importFiles(imp: JrImport, fromPath: string): string[]
  /** 某包下的全部已索引文件（通配导入 / 同包） */
  packageFiles(pkg: string): string[]
  /** 符号的 extends/implements 边 */
  supertypes(symId: number): JrSupertype[]
  /** 按 id 取任意文件里的符号 */
  symbol(id: number): JrSymbol | null
}

const CLASSLIKE = new Set(['class', 'interface', 'enum'])
const SIMPLE = /^[A-Za-z_$][\w$]*$/
const DOTTED = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/
const CALL_CHAIN = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\(([^()]*)\)$/
const MAX_SUPERTYPE_DEPTH = 8

/** 重载按实参个数消歧：可变参数（末位 `...`）按 ≥ n-1；任一侧未知不过滤。 */
export function arityMatches(params: string[] | null, arity: number | null): boolean {
  if (params == null || arity == null) return true
  const last = params[params.length - 1]
  if (last != null && last.endsWith('...')) return arity >= params.length - 1
  return params.length === arity
}

/** 一组文件里**顶层**唯一同名的类/接口/枚举（同包 / 通配 / 导入三种查找共用）。 */
function uniqueTopLevelClass(world: JrWorld, files: string[], name: string): JrSymbol | null {
  let found: JrSymbol | null = null
  for (const f of files) {
    const idx = world.file(f)
    if (!idx) continue
    for (const s of idx.byName.get(name) ?? []) {
      if (s.containerId !== -1 || !CLASSLIKE.has(s.kind)) continue
      if (found) return null
      found = s
    }
  }
  return found
}

/** 导入的嵌套类：`import a.b.Outer.Inner` 退一段落到 Outer.java，Inner 的容器名必须是
 *  FQN 倒数第二段。 */
function uniqueNestedClass(world: JrWorld, files: string[], name: string, outerName: string): JrSymbol | null {
  let found: JrSymbol | null = null
  for (const f of files) {
    const idx = world.file(f)
    if (!idx) continue
    for (const s of idx.byName.get(name) ?? []) {
      if (s.containerId < 0 || !CLASSLIKE.has(s.kind)) continue
      if (idx.byId.get(s.containerId)?.name !== outerName) continue
      if (found) return null
      found = s
    }
  }
  return found
}

/** 类的直属成员里唯一同名、arity 相符的可调用符号。 */
function memberDirect(idx: JrFile, cls: JrSymbol, name: string, arity: number | null): JrSymbol | null {
  const cands = (idx.byName.get(name) ?? []).filter((s) => s.containerId === cls.id && s.kind === 'method' && arityMatches(s.params, arity))
  return cands.length === 1 ? cands[0] : null
}

/** 类型名 → 类/接口/枚举/record 符号（Java 自己的查找规则）。点分名：先把整名
 *  当 FQN 找文件（源码里写全限定名 `com.x.Foo`），落空再解析前缀、下钻嵌套类
 *  （`Outer.Inner`）；`java.util.Optional` 两种都落空 → null（外部库，不猜）。 */
export function resolveJavaType(world: JrWorld, fromPath: string, name: string): JrSymbol | null {
  if (name.includes('.')) {
    const whole = uniqueTopLevelClass(world, world.importFiles({ name, source: name, isStatic: false }, fromPath), name.slice(name.lastIndexOf('.') + 1))
    if (whole) return whole
    const dot = name.lastIndexOf('.')
    const outer = resolveJavaType(world, fromPath, name.slice(0, dot))
    const inner = name.slice(dot + 1)
    if (!outer) return null
    const idx = world.file(outer.file)
    if (!idx) return null
    const nested = (idx.byName.get(inner) ?? []).filter((s) => s.containerId === outer.id && CLASSLIKE.has(s.kind))
    return nested.length === 1 ? nested[0] : null
  }
  const imports = world.imports(fromPath)
  // ① 单类型导入（含嵌套类导入）
  let imported: JrSymbol | null = null
  for (const imp of imports) {
    if (imp.isStatic || imp.name !== name || !imp.source) continue
    const files = world.importFiles(imp, fromPath)
    const segs = imp.source.split('.').filter(Boolean)
    const hit =
      segs.length >= 3 && segs[segs.length - 1] === name
        ? (uniqueTopLevelClass(world, files, name) ?? uniqueNestedClass(world, files, name, segs[segs.length - 2]))
        : uniqueTopLevelClass(world, files, name)
    if (hit) {
      // 同一个类经两条导入可达（如重复导入）算一个；不同的类才算多候选
      if (imported && imported.id !== hit.id) return null
      imported = hit
    }
  }
  if (imported) return imported
  // ② 同包
  const pkg = world.file(fromPath)?.pkg
  if (pkg) {
    const hit = uniqueTopLevelClass(world, world.packageFiles(pkg), name)
    if (hit) return hit
  }
  // ③ 通配导入包里唯一（多个通配包都有 → 不猜）
  let found: JrSymbol | null = null
  for (const imp of imports) {
    if (imp.isStatic || imp.name !== '*' || !imp.source) continue
    const hit = uniqueTopLevelClass(world, world.packageFiles(imp.source), name)
    if (hit) {
      if (found && found.id !== hit.id) return null
      found = hit
    }
  }
  return found
}

/** 成员查找：直属 → 沿 extends/implements 上溯（BFS，带环保护）。同一层多个命中
 *  时只认 extends 链（类继承）上唯一的那个——Java 的方法解析里类链优先于接口。 */
export function javaMember(world: JrWorld, cls: JrSymbol, name: string, arity: number | null): JrSymbol | null {
  const seen = new Set<number>([cls.id])
  let frontier: JrSymbol[] = [cls]
  for (let depth = 0; depth <= MAX_SUPERTYPE_DEPTH && frontier.length > 0; depth++) {
    const next: JrSymbol[] = []
    const hits: Array<{ sym: JrSymbol; via: 'extends' | 'implements' }> = []
    for (const c of frontier) {
      const idx = world.file(c.file)
      if (!idx) continue
      const own = memberDirect(idx, c, name, arity)
      if (own) return own
      for (const sup of world.supertypes(c.id)) {
        if (sup.targetId == null || seen.has(sup.targetId)) continue
        seen.add(sup.targetId)
        const sc = world.symbol(sup.targetId)
        if (!sc) continue
        next.push(sc)
        const sf = world.file(sc.file)
        const hit = sf ? memberDirect(sf, sc, name, arity) : null
        if (hit) hits.push({ sym: hit, via: sup.kind })
      }
    }
    if (hits.length === 1) return hits[0].sym
    if (hits.length > 1) {
      const viaExtends = hits.filter((h) => h.via === 'extends')
      return viaExtends.length === 1 ? viaExtends[0].sym : null
    }
    frontier = next
  }
  return null
}

/** 所在容器链（由内向外）：方法 → 类 → 外部类… */
function containerChain(world: JrWorld, src: JrSymbol): JrSymbol[] {
  const out: JrSymbol[] = []
  let cid = src.containerId
  for (let hop = 0; cid >= 0 && hop < 32; hop++) {
    const c = world.symbol(cid)
    if (!c) break
    out.push(c)
    cid = c.containerId
  }
  return out
}

/** 字段（所在容器链上最近的同名属性）的声明类型：undefined = 没有这个字段；
 *  null = 有但类型未知。 */
function fieldType(world: JrWorld, src: JrSymbol, name: string): string | null | undefined {
  for (const c of containerChain(world, src)) {
    const idx = world.file(c.file)
    if (!idx) continue
    const fields = (idx.byName.get(name) ?? []).filter((s) => s.containerId === c.id && s.kind === 'property')
    if (fields.length === 1) return fields[0].typeName
    if (fields.length > 1) return null
  }
  return undefined
}

/** 局部名字（参数/局部变量/模式变量/资源变量）的声明类型：取调用点之前最近的
 *  一条；同名多条类型不一致 → null；最近的一条类型未知（var）→ null（局部变量
 *  遮蔽字段，不去字段上猜）。 */
function localType(src: JrSymbol, name: string, line: number): string | null {
  const cands = (src.locals ?? []).filter((l) => l.name === name)
  if (cands.length === 0) return null
  const before = cands.filter((l) => l.line <= line)
  const pick = before.length > 0 ? before[before.length - 1] : cands[0]
  if (pick.type == null) return null
  const types = new Set(cands.map((l) => l.type ?? ''))
  return types.size === 1 ? pick.type : null
}

/** 接收者表达式的静态类型（解析成类符号）。 */
function receiverClass(world: JrWorld, fromPath: string, src: JrSymbol, receiver: string, line: number, depth: number): JrSymbol | null {
  if (depth > 2) return null
  if (receiver === 'this') {
    const chain = containerChain(world, src)
    return chain[0] ?? null
  }
  if (receiver === 'super') {
    const chain = containerChain(world, src)
    const owner = chain[0]
    if (!owner) return null
    const ext = world.supertypes(owner.id).find((s) => s.kind === 'extends' && s.targetId != null)
    return ext ? world.symbol(ext.targetId as number) : null
  }
  if (receiver.startsWith('this.')) {
    const t = fieldType(world, src, receiver.slice(5))
    return t ? resolveJavaType(world, fromPath, t) : null
  }
  const chain = CALL_CHAIN.exec(receiver)
  if (chain) {
    const base = receiverClass(world, fromPath, src, chain[1], line, depth + 1)
    if (!base) return null
    const args = chain[3].trim()
    let arity = 0
    if (args) {
      arity = 1
      let nest = 0
      for (const ch of args) {
        if (ch === '(' || ch === '[' || ch === '{') nest++
        else if (ch === ')' || ch === ']' || ch === '}') nest--
        else if (ch === ',' && nest === 0) arity++
      }
    }
    const idx = world.file(base.file)
    const m = idx ? javaMember(world, base, chain[2], arity) : null
    return m?.typeName ? resolveJavaType(world, fromPath, m.typeName) : null
  }
  if (SIMPLE.test(receiver)) {
    // 作用域优先级：局部名字（参数/局部变量）→ 字段 → 类型名（静态调用 Utils.convert()）
    if ((src.locals ?? []).some((l) => l.name === receiver)) {
      const t = localType(src, receiver, line)
      return t ? resolveJavaType(world, fromPath, t) : null
    }
    const ft = fieldType(world, src, receiver)
    if (ft !== undefined) return ft ? resolveJavaType(world, fromPath, ft) : null
    return resolveJavaType(world, fromPath, receiver)
  }
  if (DOTTED.test(receiver)) return resolveJavaType(world, fromPath, receiver)
  return null
}

/** 静态导入成员：`import static a.b.U.m` → U.m；`import static a.b.U.*` → U 的成员里
 *  唯一（按 arity）。多条静态导入都命中 → 不猜。 */
function staticImportMember(world: JrWorld, fromPath: string, name: string, arity: number | null): JrSymbol | null {
  // 同一成员经多条静态导入可达（`U.*` + `U.m`）算一个；不同的成员才算多候选
  const hits = new Map<number, JrSymbol>()
  for (const imp of world.imports(fromPath)) {
    if (!imp.isStatic || !imp.source) continue
    if (imp.name !== '*' && imp.name !== name) continue
    // 单成员静态导入的 source 含成员名：类名 = 去掉末段
    const clsName = imp.name === '*' ? imp.source : imp.source.slice(0, imp.source.lastIndexOf('.'))
    const cls = clsName ? resolveJavaType(world, fromPath, clsName) : null
    const hit = cls ? javaMember(world, cls, name, arity) : null
    if (hit) hits.set(hit.id, hit)
  }
  return hits.size === 1 ? [...hits.values()][0] : null
}

/** 调用边的裁决（头注释的三件事）。返回目标符号；null = 未解析（不猜）。 */
export function resolveJavaCall(
  world: JrWorld,
  fromPath: string,
  edge: { srcId: number; targetName: string; receiver: string | null; arity: number | null; line: number },
): JrSymbol | null {
  const src = world.symbol(edge.srcId)
  if (!src) return null
  const name = edge.targetName
  const arity = edge.arity
  if (edge.receiver == null) {
    // 裸调用：隐式 this（所在容器链由内向外，含继承成员，按 arity）→ 静态导入
    // → 类型（构造器 new Foo()）
    for (const c of containerChain(world, src)) {
      if (!world.file(c.file)) continue
      const own = javaMember(world, c, name, arity)
      if (own) return own
    }
    const st = staticImportMember(world, fromPath, name, arity)
    if (st) return st
    const t = resolveJavaType(world, fromPath, name)
    return t && CLASSLIKE.has(t.kind) ? t : null
  }
  const receiver = edge.receiver
  // super.m()：从父类型自己的成员起找（不含本类）
  const base = receiver === 'super' ? receiverClass(world, fromPath, src, 'super', edge.line, 0) : receiverClass(world, fromPath, src, receiver, edge.line, 0)
  return base ? javaMember(world, base, name, arity) : null
}
