// ── Java 跨文件解析（2027-01-01 Java 刀）：java-resolve 的纯函数钉 ──
//
// Java 的类型全写在源码里：按作用域找接收者的声明拿静态类型，再按 Java 自己的
// 名字查找规则（单类型导入 > 同包 > 通配包里唯一）找类与成员。世界（文件符号/
// 导入/包/解析器/父类型边）用内存对象注入，importFiles 镜像 resolve.ts 的 Java 臂
// （FQN 后缀匹配 + ≥3 段时退一段）。真库端到端在 probe-code-index-db 的 Java 夹具。

import { describe, expect, it } from 'vitest'
import { arityMatches, javaMember, resolveJavaCall, resolveJavaType, type JrFile, type JrImport, type JrSymbol, type JrSupertype, type JrWorld } from '../src/main/code-index/java-resolve'

let nextId = 1
const sym = (file: string, name: string, kind: string, container: JrSymbol | null, extra: Partial<JrSymbol> = {}): JrSymbol => ({
  id: nextId++,
  name,
  kind,
  containerId: container ? container.id : -1,
  line: 0,
  file,
  typeName: null,
  params: null,
  locals: null,
  ...extra,
})

class World implements JrWorld {
  files = new Map<string, { pkg: string | null; symbols: JrSymbol[] }>()
  importMap = new Map<string, JrImport[]>()
  sup = new Map<number, JrSupertype[]>()
  add(path: string, pkg: string | null, ...symbols: JrSymbol[]): void {
    this.files.set(path, { pkg, symbols })
  }
  setImports(path: string, ...imps: JrImport[]): void {
    this.importMap.set(path, imps)
  }
  setSupertypes(s: JrSymbol, ...sup: JrSupertype[]): void {
    this.sup.set(s.id, sup)
  }
  file(path: string): JrFile | null {
    const f = this.files.get(path)
    if (!f) return null
    const byName = new Map<string, JrSymbol[]>()
    const byId = new Map<number, JrSymbol>()
    for (const s of f.symbols) {
      byId.set(s.id, s)
      const list = byName.get(s.name)
      if (list) list.push(s)
      else byName.set(s.name, [s])
    }
    return { pkg: f.pkg, byName, byId }
  }
  imports(path: string): JrImport[] {
    return this.importMap.get(path) ?? []
  }
  importFiles(imp: JrImport): string[] {
    const segs = (imp.source ?? '').split('.').filter(Boolean)
    const direct = [...this.files.keys()].filter((p) => p.endsWith(`/${segs.join('/')}.java`))
    if (direct.length > 0 || segs.length < 3) return direct
    return [...this.files.keys()].filter((p) => p.endsWith(`/${segs.slice(0, -1).join('/')}.java`))
  }
  packageFiles(pkg: string): string[] {
    // 与 service 同形：包的直接子文件（子包不算）
    const re = new RegExp(`/${pkg.replace(/\./g, '/')}/[^/]+\\.java$`)
    return [...this.files.keys()].filter((p) => re.test(p))
  }
  supertypes(id: number): JrSupertype[] {
    return this.sup.get(id) ?? []
  }
  symbol(id: number): JrSymbol | null {
    for (const f of this.files.values()) {
      const s = f.symbols.find((x) => x.id === id)
      if (s) return s
    }
    return null
  }
}

const w = new World()
const MAIN = '/src/com/x/Main.java'
const PEER = '/src/com/x/outer/Peer.java'
const Y_FOO = '/src/com/x/y/Foo.java'
const OTHER_FOO = '/src/com/other/Foo.java'
const OTHER_THREAD = '/src/com/other/Thread.java'
const X_BAR = '/src/com/x/Bar.java'
const X_BASE = '/src/com/x/Base.java'
const X_IFACE = '/src/com/x/Iface.java'
const UTIL = '/src/com/x/util/U.java'
const UTIL2 = '/src/com/x/util2/V.java'
const OUTER = '/src/com/x/outer/Outer.java'
const Z_ZED = '/src/com/z/Zed.java'

const foo = sym(Y_FOO, 'Foo', 'class')
const fooSave1 = sym(Y_FOO, 'save', 'method', foo, { params: ['int'], line: 3 })
const fooSave2 = sym(Y_FOO, 'save', 'method', foo, { params: ['int', 'String'], line: 4 })
const fooGetBar = sym(Y_FOO, 'getBar', 'method', foo, { typeName: 'Bar', params: [] })
const otherFoo = sym(OTHER_FOO, 'Foo', 'class')
const otherThread = sym(OTHER_THREAD, 'Thread', 'class')
const base = sym(X_BASE, 'Base', 'class')
const baseGo = sym(X_BASE, 'go', 'method', base, { params: [] })
const iface = sym(X_IFACE, 'Iface', 'interface')
const ifaceDef = sym(X_IFACE, 'def', 'method', iface, { params: [] })
const bar = sym(X_BAR, 'Bar', 'class', null)
const barDef = sym(X_BAR, 'def', 'method', bar, { params: [] })
const barRun = sym(X_BAR, 'runInBar', 'method', bar, { params: [] })
const u = sym(UTIL, 'U', 'class')
const uHelper = sym(UTIL, 'helper', 'method', u, { params: [] })
const uUtil = sym(UTIL, 'util', 'method', u, { params: [] })
const uDup = sym(UTIL, 'dup', 'method', u, { params: [] })
const uFmt = sym(UTIL, 'fmt', 'method', u, { params: ['String', 'Object...'] })
const v = sym(UTIL2, 'V', 'class')
const vDup = sym(UTIL2, 'dup', 'method', v, { params: [] })
const outer = sym(OUTER, 'Outer', 'class')
const inner = sym(OUTER, 'Inner', 'class', outer)
const innerCreate = sym(OUTER, 'create', 'method', inner, { params: [] })
const main = sym(MAIN, 'Main', 'class')
const mainOwn = sym(MAIN, 'own', 'method', main, { params: [] })
const mainF = sym(MAIN, 'f', 'property', main, { typeName: 'Foo' })
const mainIt = sym(MAIN, 'it', 'property', main, { typeName: 'Iface' })
const mainShadow = sym(MAIN, 'shadow', 'property', main, { typeName: 'Foo' })
const mainRun = sym(MAIN, 'run', 'method', main, {
  params: ['Foo', 'Bar'],
  locals: [
    { name: 'p', type: 'Foo', line: 10, kind: 'param' },
    { name: 'b', type: 'Bar', line: 10, kind: 'param' },
    { name: 'loc', type: 'Foo', line: 12, kind: 'local' },
    { name: 'inferred', type: null, line: 13, kind: 'local' },
    { name: 'shadow', type: 'Bar', line: 14, kind: 'local' },
  ],
})
const zed = sym(Z_ZED, 'Zed', 'class')

w.add(MAIN, 'com.x', main, mainOwn, mainF, mainIt, mainShadow, mainRun)
w.add(PEER, 'com.x.outer', sym(PEER, 'Peer', 'class'))
w.add(Y_FOO, 'com.x.y', foo, fooSave1, fooSave2, fooGetBar)
w.add(OTHER_FOO, 'com.other', otherFoo)
w.add(OTHER_THREAD, 'com.other', otherThread)
w.add(X_BASE, 'com.x', base, baseGo)
w.add(X_IFACE, 'com.x', iface, ifaceDef)
w.add(X_BAR, 'com.x', bar, barDef, barRun)
w.add(UTIL, 'com.x.util', u, uHelper, uUtil, uDup, uFmt)
w.add(UTIL2, 'com.x.util2', v, vDup)
w.add(OUTER, 'com.x.outer', outer, inner, innerCreate)
w.add(Z_ZED, 'com.z', zed)
w.setSupertypes(bar, { kind: 'extends', targetId: base.id }, { kind: 'implements', targetId: iface.id })
w.setImports(
  MAIN,
  { name: 'Foo', source: 'com.x.y.Foo', isStatic: false },
  { name: 'U', source: 'com.x.util.U', isStatic: false },
  { name: '*', source: 'com.z', isStatic: false },
  { name: 'helper', source: 'com.x.util.U.helper', isStatic: true },
  { name: '*', source: 'com.x.util.U', isStatic: true },
  { name: '*', source: 'com.x.util2.V', isStatic: true },
  { name: 'Inner', source: 'com.x.outer.Outer.Inner', isStatic: false },
)

const call = (targetName: string, receiver: string | null, arity: number | null, line = 20, src: JrSymbol = mainRun): JrSymbol | null =>
  resolveJavaCall(w, MAIN, { srcId: src.id, targetName, receiver, arity, line })

describe('java-resolve：包感知类型解析', () => {
  it('单类型导入 > 同包 > 通配包里唯一；跨包同名类（com.x.y.Foo / com.other.Foo）不串', () => {
    expect(resolveJavaType(w, MAIN, 'Foo')?.id).toBe(foo.id)
    expect(resolveJavaType(w, MAIN, 'Bar')?.id).toBe(bar.id)
    expect(resolveJavaType(w, MAIN, 'Zed')?.id).toBe(zed.id)
    // 同包视角：com.other 里看 Foo 是 com.other.Foo
    expect(resolveJavaType(w, OTHER_FOO, 'Foo')?.id).toBe(otherFoo.id)
  })

  it('没有导入也不是同包的同名类不解析——java.lang.Thread 不连到项目里的 com.other.Thread', () => {
    expect(resolveJavaType(w, MAIN, 'Thread')).toBeNull()
    expect(resolveJavaType(w, MAIN, 'String')).toBeNull()
  })

  it('嵌套类：导入嵌套类直接命中；同包文件可按 Outer.Inner 下钻；外部库的限定名不解析', () => {
    expect(resolveJavaType(w, MAIN, 'Inner')?.id).toBe(inner.id)
    expect(resolveJavaType(w, PEER, 'Outer.Inner')?.id).toBe(inner.id)
    // Outer 未导入时 Main 里写不了 Outer.Inner（Java 本身也不允许）——同语义
    expect(resolveJavaType(w, MAIN, 'Outer.Inner')).toBeNull()
    expect(resolveJavaType(w, PEER, 'java.util.List')).toBeNull()
  })
})

describe('java-resolve：按声明类型解析接收者 + 重载按 arity', () => {
  it('参数 / 字段 / 局部变量 / this.f 的声明类型 → 成员；重载按实参个数消歧；无此重载不猜', () => {
    expect(call('save', 'p', 1)?.id).toBe(fooSave1.id)
    expect(call('save', 'p', 2)?.id).toBe(fooSave2.id)
    expect(call('save', 'f', 1)?.id).toBe(fooSave1.id)
    expect(call('save', 'loc', 2)?.id).toBe(fooSave2.id)
    expect(call('save', 'this.f', 1)?.id).toBe(fooSave1.id)
    expect(call('save', 'p', 0)).toBeNull()
    // p 的声明在调用点之后（line 20 < 局部 line）→ 取调用点之前的那条仍是参数 p
    expect(call('save', 'loc', 1, 11)?.id).toBe(fooSave1.id)
  })

  it('父类型上溯：extends 链上的成员；实现类自己的声明优先于接口默认方法；接口类型的变量落接口方法', () => {
    expect(call('go', 'b', 0)?.id).toBe(baseGo.id)
    expect(call('def', 'b', 0)?.id).toBe(barDef.id)
    expect(call('def', 'it', 0)?.id).toBe(ifaceDef.id)
    expect(javaMember(w, bar, 'nope', 0)).toBeNull()
  })

  it('作用域：局部变量遮蔽字段；var 停在局部变量上不猜；this 落所在类', () => {
    expect(call('def', 'shadow', 0)?.id).toBe(barDef.id)
    expect(call('save', 'inferred', 1)).toBeNull()
    expect(call('own', 'this', 0)?.id).toBe(mainOwn.id)
    expect(call('def', 'this', 0)).toBeNull()
  })

  it('一跳链式经返回类型；静态类名接收者；导入的嵌套类静态方法', () => {
    expect(call('go', 'p.getBar()', 0)?.id).toBe(baseGo.id)
    expect(call('helper', 'U', 0)?.id).toBe(uHelper.id)
    expect(call('create', 'Inner', 0)?.id).toBe(innerCreate.id)
    // 超过一跳 / 下标表达式 → 不猜
    expect(call('go', 'p.getBar().self()', 0)).toBeNull()
    expect(call('go', '(expr)', 0)).toBeNull()
  })

  it('裸调用：隐式 this → 静态导入（单成员 / 通配）→ 类型（构造器）；多个静态通配同名不猜', () => {
    expect(call('own', null, 0)?.id).toBe(mainOwn.id)
    expect(call('helper', null, 0)?.id).toBe(uHelper.id)
    expect(call('util', null, 0)?.id).toBe(uUtil.id)
    expect(call('dup', null, 0)).toBeNull()
    expect(call('Foo', null, 0)?.id).toBe(foo.id)
    expect(call('Thread', null, 0)).toBeNull()
  })

  it('可变参数按 ≥ n-1 匹配；super.m() 只走父类链（接口默认方法要 Iface.super.m()，不在语法层）', () => {
    expect(call('fmt', 'U', 1)?.id).toBe(uFmt.id)
    expect(call('fmt', 'U', 3)?.id).toBe(uFmt.id)
    expect(call('fmt', 'U', 0)).toBeNull()
    expect(resolveJavaCall(w, X_BAR, { srcId: barRun.id, targetName: 'go', receiver: 'super', arity: 0, line: 5 })?.id).toBe(baseGo.id)
    expect(resolveJavaCall(w, X_BAR, { srcId: barRun.id, targetName: 'def', receiver: 'super', arity: 0, line: 5 })).toBeNull()
  })

  it('arityMatches：可变参数 / 任一侧未知不过滤', () => {
    expect(arityMatches(['int'], 1)).toBe(true)
    expect(arityMatches(['int'], 2)).toBe(false)
    expect(arityMatches(['String', 'Object...'], 1)).toBe(true)
    expect(arityMatches(['String', 'Object...'], 5)).toBe(true)
    expect(arityMatches(['String', 'Object...'], 0)).toBe(false)
    expect(arityMatches(null, 3)).toBe(true)
    expect(arityMatches(['int'], null)).toBe(true)
  })
})
