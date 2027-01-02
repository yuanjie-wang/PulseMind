// ── 代码符号索引：六语言提取器 fixtures（2026-12-31 第一刀）──
//
// 本文件是 @lezer 语法包节点名映射的钉子：任何 @lezer 升级改变节点形状
// （如 interface 的名字子节点不再是 TypeDefinition）都会在这里先红，而不是
// 让索引静默劣化成空。fixture 期望值全部来自 2026-12-31 的真实转储探针。

import { describe, expect, it } from 'vitest'
import { parserFor, langForPath } from '../src/main/code-index/langs'
import { callSiteAt, extractFile, identifyRole, wordAt, computeLineStarts, lineColToOffset, offsetToLineCol } from '../src/main/code-index/extract'

const extract = (lang: Parameters<typeof extractFile>[0], text: string) => {
  const tree = parserFor(lang).parse(text)
  return extractFile(lang, text, tree)
}

// ── TypeScript ──

describe('code-index extract: typescript', () => {
  const TS_SRC = `import { EventEmitter } from 'node:events'
import type { Foo } from './foo'
export interface Bar { run(x: number): void }
export type Alias = string
export enum Mode { A, B }
export class Engine extends EventEmitter {
  private count = 0
  constructor(public id: string) { super() }
  run(x: number): void { this.count++ }
  static create(): Engine { return new Engine('e') }
}
export const helper = async (a: string) => a.trim()
export function topFn(n: number) { return n }
const internal = 5
function localOnly() { const nested = 1; return nested }
`

  it('提取 interface/type/enum（名字子节点 TypeDefinition）', () => {
    const r = extract('typescript', TS_SRC)
    expect(r.symbols.find((s) => s.name === 'Bar')).toMatchObject({ kind: 'interface', line: 3 })
    expect(r.symbols.find((s) => s.name === 'Alias')).toMatchObject({ kind: 'type', line: 4 })
    expect(r.symbols.find((s) => s.name === 'Mode')).toMatchObject({ kind: 'enum', line: 5 })
  })

  it('提取 class + 方法 + 属性（容器链正确）', () => {
    const r = extract('typescript', TS_SRC)
    const engine = r.symbols.find((s) => s.name === 'Engine')
    expect(engine).toMatchObject({ kind: 'class', line: 6 })
    const engineIdx = r.symbols.indexOf(engine!)
    // 类体内的方法挂在类下（遮蔽解析的作用域链）；interface Bar 里也有 run，
    // 必须按容器区分而不是按名字拿第一个
    const run = r.symbols.find((s) => s.name === 'run' && s.kind === 'method' && s.container === engineIdx)
    expect(run).toBeTruthy()
    expect(r.symbols.find((s) => s.name === 'count' && s.kind === 'property')).toBeTruthy()
    expect(r.symbols.find((s) => s.name === 'create' && s.kind === 'method')).toBeTruthy()
  })

  it('const 箭头函数记 function；模块级 const 记 variable；函数体内局部变量不进', () => {
    const r = extract('typescript', TS_SRC)
    expect(r.symbols.find((s) => s.name === 'helper')).toMatchObject({ kind: 'function' })
    expect(r.symbols.find((s) => s.name === 'internal')).toMatchObject({ kind: 'variable' })
    expect(r.symbols.find((s) => s.name === 'topFn')).toMatchObject({ kind: 'function' })
    expect(r.symbols.find((s) => s.name === 'nested')).toBeUndefined()
  })

  it('import 语句给出简单名 + 模块源', () => {
    const r = extract('typescript', TS_SRC)
    expect(r.imports).toContainEqual({ name: 'EventEmitter', source: 'node:events', line: 1 })
    expect(r.imports).toContainEqual({ name: 'Foo', source: './foo', line: 2 })
  })

  it('endLine 覆盖类体（容器行范围是遮蔽排序的依据）', () => {
    const r = extract('typescript', TS_SRC)
    const engine = r.symbols.find((s) => s.name === 'Engine')!
    expect(engine.endLine).toBeGreaterThanOrEqual(10)
  })
})

describe('code-index extract: tsx', () => {
  it('组件箭头函数与默认导出函数组件', () => {
    const SRC = `import type { ReactNode } from 'react'
export const Button = (props: { label: string }): ReactNode => <b>{props.label}</b>
export default function Card({ children }: { children: ReactNode }) { return <div>{children}</div> }
`
    const r = extract('tsx', SRC)
    expect(r.symbols.find((s) => s.name === 'Button')).toMatchObject({ kind: 'function' })
    expect(r.symbols.find((s) => s.name === 'Card')).toMatchObject({ kind: 'function' })
  })
})

// ── Java ──

describe('code-index extract: java', () => {
  const JAVA_SRC = `package com.example.core;
import java.util.List;
import java.util.*;
public class Greeter extends Base implements Runnable {
  private static final int LIMIT = 10;
  public List<String> items;
  public Greeter(String name) { }
  @Override public void run() { }
  private int count(List<String> xs) { return xs.size(); }
}
interface Speaker { void speak(); }
public enum Color { RED, GREEN }
`

  it('package 进 detail；import 拆简单名；通配导入记 * + 包名（Java 刀）', () => {
    const r = extract('java', JAVA_SRC)
    expect(r.package).toBe('com.example.core')
    expect(r.imports).toContainEqual({ name: 'List', source: 'java.util.List', line: 2, isStatic: false })
    // 通配导入不给简单名但保留包名：包感知类型解析的「通配包里唯一」一档
    expect(r.imports).toContainEqual({ name: '*', source: 'java.util', line: 3, isStatic: false })
    expect(r.imports.find((i) => i.source === 'java.util.*')).toBeUndefined()
    const greeter = r.symbols.find((s) => s.name === 'Greeter')!
    expect(greeter.detail).toBe('com.example.core')
  })

  it('类/接口/枚举 + 方法/构造器/字段（Java 名字节点是 Definition）', () => {
    const r = extract('java', JAVA_SRC)
    expect(r.symbols.find((s) => s.name === 'Greeter')).toMatchObject({ kind: 'class' })
    expect(r.symbols.find((s) => s.name === 'Speaker')).toMatchObject({ kind: 'interface' })
    expect(r.symbols.find((s) => s.name === 'Color')).toMatchObject({ kind: 'enum' })
    expect(r.symbols.find((s) => s.name === 'run' && s.kind === 'method')).toBeTruthy()
    expect(r.symbols.find((s) => s.name === 'Greeter' && s.kind === 'method')).toBeTruthy() // 构造器记 method
    expect(r.symbols.find((s) => s.name === 'LIMIT')).toMatchObject({ kind: 'property' })
    expect(r.symbols.find((s) => s.name === 'items')).toMatchObject({ kind: 'property' })
    expect(r.symbols.find((s) => s.name === 'count')).toMatchObject({ kind: 'method' })
    // 接口方法（无 Block 体）也要进来
    expect(r.symbols.find((s) => s.name === 'speak')).toMatchObject({ kind: 'method' })
    // 枚举常量
    expect(r.symbols.find((s) => s.name === 'RED')).toMatchObject({ kind: 'property' })
  })
})

// ── Java 刀（2027-01-01）：声明类型 / 形参 / 局部名 / arity / 静态导入 / record ──

describe('code-index extract: java 刀', () => {
  const SRC = `package com.x;
import static com.x.Utils.helper;
import static com.x.Utils.*;
import com.x.Outer.Inner;
class Outer {
  class Inner { static Inner create() { return null; } }
}
record Point(int x, String label) {}
class Service extends Base {
  private final List<String> names;
  private java.util.Optional<Foo> opt;
  UserService svc;
  void varargs(String fmt, Object... args) {}
  List<Foo> find(int page) {
    UserService local = svc; var inferred = svc;
    for (Foo f : list) { f.go(); }
    try (Foo r = open(); Foo r2 = open()) { } catch (IOException e) { } catch (RuntimeException | Error e2) { }
    if (opt instanceof Foo pat) { }
    list.forEach((Foo it) -> it.go());
    this.svc.handle(local, 1);
    svc.handle();
    new Inner(); new Outer.Inner(); Utils.<T>convert(local); outer.getInner().create(); svc.find(1).size();
    svc.a(1, svc.b(2, 3), 4);
    return null;
  }
}
`
  const r = extract('java', SRC)

  it('静态导入带 isStatic（单成员保留整条 FQN；通配的 source 是类名）；嵌套类导入按简单名', () => {
    expect(r.imports).toContainEqual({ name: 'helper', source: 'com.x.Utils.helper', line: 2, isStatic: true })
    expect(r.imports).toContainEqual({ name: '*', source: 'com.x.Utils', line: 3, isStatic: true })
    expect(r.imports).toContainEqual({ name: 'Inner', source: 'com.x.Outer.Inner', line: 4, isStatic: false })
  })

  it('字段/返回类型/形参：去泛型与数组、保留限定段、可变参数以 ... 结尾；void 与构造器无类型', () => {
    expect(r.symbols.find((s) => s.name === 'names')).toMatchObject({ kind: 'property', type: 'List' })
    expect(r.symbols.find((s) => s.name === 'opt')).toMatchObject({ type: 'java.util.Optional' })
    expect(r.symbols.find((s) => s.name === 'varargs')).toMatchObject({ kind: 'method', type: null, params: ['String', 'Object...'] })
    const find = r.symbols.find((s) => s.name === 'find')!
    expect(find).toMatchObject({ kind: 'method', type: 'List', params: ['int'] })
  })

  it('方法体内带类型的名字：局部变量/资源/for-each/模式变量/catch/lambda 参数；var 与多 catch 类型为 null', () => {
    const locals = r.symbols.find((s) => s.name === 'find')!.locals!
    const at = (name: string) => locals.find((l) => l.name === name)
    expect(at('page')).toMatchObject({ type: 'int', kind: 'param' })
    expect(at('local')).toMatchObject({ type: 'UserService', kind: 'local' })
    expect(at('inferred')).toMatchObject({ type: null, kind: 'local' })
    expect(at('f')).toMatchObject({ type: 'Foo', kind: 'local' })
    expect(at('r')).toMatchObject({ type: 'Foo', kind: 'local' })
    expect(at('e')).toMatchObject({ type: 'IOException', kind: 'local' })
    expect(at('e2')).toMatchObject({ type: null, kind: 'local' })
    expect(at('pat')).toMatchObject({ type: 'Foo', kind: 'pattern' })
    expect(at('it')).toMatchObject({ type: 'Foo', kind: 'param' })
  })

  it('record 是类符号、组件合成访问器（类型 = 组件类型、无参）', () => {
    expect(r.symbols.find((s) => s.name === 'Point')).toMatchObject({ kind: 'class', detail: 'com.x' })
    expect(r.symbols.find((s) => s.name === 'x' && s.kind === 'method')).toMatchObject({ type: 'int', params: [] })
    expect(r.symbols.find((s) => s.name === 'label' && s.kind === 'method')).toMatchObject({ type: 'String', params: [] })
  })

  it('调用边带 arity：嵌套调用按最外层实参个数；接收者剥 <T>、一跳链式保留原文、this.f 是字段访问', () => {
    const calls = r.edges.filter((e) => e.kind === 'calls')
    const one = (target: string, receiver: string | null) => {
      const hits = calls.filter((e) => e.target === target && e.receiver === receiver)
      expect(hits.length, `${target} / ${receiver}`).toBeGreaterThanOrEqual(1)
      return hits[0]
    }
    expect(one('go', 'f').arity).toBe(0)
    expect(one('go', 'it').arity).toBe(0)
    expect(one('handle', 'this.svc').arity).toBe(2)
    expect(one('handle', 'svc').arity).toBe(0)
    expect(one('Inner', null).arity).toBe(0) // new Inner()
    expect(one('Inner', null).target).toBe('Inner')
    expect(one('convert', 'Utils').arity).toBe(1) // Utils.<T>convert → 接收者 Utils
    expect(one('create', 'outer.getInner()').arity).toBe(0)
    expect(one('size', 'svc.find(1)').arity).toBe(0)
    expect(one('forEach', 'list').arity).toBe(1) // lambda 是一个实参
    expect(one('a', 'svc').arity).toBe(3) // svc.a(1, svc.b(2, 3), 4)
    expect(one('b', 'svc').arity).toBe(2)
    expect(calls.filter((e) => e.target === 'Inner' && e.receiver === null).length).toBe(2) // new Inner() + new Outer.Inner()
  })
})

// ── Python ──

describe('code-index extract: python', () => {
  const PY_SRC = `import os
from pathlib import Path
from . import sibling

CONSTANT = 10

class Widget(Base):
    size = 0
    def __init__(self, name):
        self.name = name
    def render(self, indent):
        return indent

def top_level(x, y=2):
    def inner():
        return 1
    return inner()
`

  it('import 两种形态（含 from-relative）', () => {
    const r = extract('python', PY_SRC)
    expect(r.imports).toContainEqual({ name: 'os', source: null, line: 1 })
    expect(r.imports).toContainEqual({ name: 'Path', source: 'pathlib', line: 2 })
    expect(r.imports).toContainEqual({ name: 'sibling', source: '.', line: 3 })
  })

  it('类/方法/模块函数；类属性记 variable；嵌套函数不进；模块级赋值记 variable', () => {
    const r = extract('python', PY_SRC)
    const widget = r.symbols.find((s) => s.name === 'Widget')!
    const widgetIdx = r.symbols.indexOf(widget)
    expect(widget).toMatchObject({ kind: 'class', line: 7 })
    const init = r.symbols.find((s) => s.name === '__init__')!
    expect(init).toMatchObject({ kind: 'method' })
    expect(init.container).toBe(widgetIdx)
    expect(r.symbols.find((s) => s.name === 'render')).toMatchObject({ kind: 'method' })
    expect(r.symbols.find((s) => s.name === 'top_level')).toMatchObject({ kind: 'function' })
    expect(r.symbols.find((s) => s.name === 'inner')).toBeUndefined() // 嵌套函数不进
    expect(r.symbols.find((s) => s.name === 'CONSTANT')).toMatchObject({ kind: 'variable' })
    expect(r.symbols.find((s) => s.name === 'size')).toMatchObject({ kind: 'variable' })
  })
})

// ── Go ──

describe('code-index extract: go', () => {
  const GO_SRC = `package core

import (
	"fmt"
	al "os"
)

type Reader interface {
	Read(p []byte) (int, error)
}

type Config struct {
	Name string
}

type Alias = string

func NewConfig(name string) *Config { return &Config{Name: name} }

func (c *Config) Validate() error { return nil }
`

  it('package 子句 + import（含别名取别名，否则取路径末段）', () => {
    const r = extract('go', GO_SRC)
    expect(r.package).toBe('core')
    // 行号归 ImportSpec 自身（组形态多行时各归各行）
    expect(r.imports).toContainEqual({ name: 'fmt', source: 'fmt', line: 4 })
    expect(r.imports).toContainEqual({ name: 'al', source: 'os', line: 5 })
  })

  it('interface/struct/type/func/method（方法容器反查接收者类型）', () => {
    const r = extract('go', GO_SRC)
    const config = r.symbols.find((s) => s.name === 'Config')!
    const configIdx = r.symbols.indexOf(config)
    expect(config).toMatchObject({ kind: 'class' })
    expect(r.symbols.find((s) => s.name === 'Reader')).toMatchObject({ kind: 'interface' })
    expect(r.symbols.find((s) => s.name === 'Alias')).toMatchObject({ kind: 'type' })
    expect(r.symbols.find((s) => s.name === 'NewConfig')).toMatchObject({ kind: 'function' })
    const validate = r.symbols.find((s) => s.name === 'Validate')!
    expect(validate).toMatchObject({ kind: 'method' })
    expect(validate.container).toBe(configIdx) // 接收者 Config 反查容器
  })
})

// ── Rust ──

describe('code-index extract: rust', () => {
  const RS_SRC = `use std::collections::HashMap;
pub mod util;

pub struct Config {
    pub name: String,
}

pub enum Mode { A, B }

pub trait Runner {
    fn run(&self);
}

impl Runner for Config {
    fn run(&self) { }
}

pub fn build(name: &str) -> Config { Config { name: name.to_string() } }
`

  it('use 声明拆 :: 末段（文本级解析）', () => {
    const r = extract('rust', RS_SRC)
    expect(r.imports).toContainEqual({ name: 'HashMap', source: 'std::collections::HashMap', line: 1 })
  })

  it('struct/enum/trait/mod + impl 方法容器反查', () => {
    const r = extract('rust', RS_SRC)
    const config = r.symbols.find((s) => s.name === 'Config')!
    const configIdx = r.symbols.indexOf(config)
    expect(config).toMatchObject({ kind: 'class' })
    expect(r.symbols.find((s) => s.name === 'Mode')).toMatchObject({ kind: 'enum' })
    expect(r.symbols.find((s) => s.name === 'Runner')).toMatchObject({ kind: 'interface' })
    expect(r.symbols.find((s) => s.name === 'util')).toMatchObject({ kind: 'module' })
    expect(r.symbols.find((s) => s.name === 'build')).toMatchObject({ kind: 'function' })
    // trait 和 impl 各有一个 run（文档序 trait 在前），impl 的那个按容器区分
    const run = r.symbols.find((s) => s.name === 'run' && s.container === configIdx)!
    expect(run).toMatchObject({ kind: 'method' })
    const traitRun = r.symbols.find((s) => s.name === 'run' && s.kind === 'method')!
    expect(traitRun.container).toBe(r.symbols.indexOf(r.symbols.find((s) => s.name === 'Runner')!))
  })
})

// ── C++ ──

describe('code-index extract: cpp', () => {
  const CPP_SRC = `#include <vector>
#include "local.h"

namespace app {

class Widget : public Base {
public:
    Widget(int id);
    int id() const;
private:
    int id_;
};

int compute(int x);

enum class Kind { A, B };
}
`

  it('#include 给 import（名字去扩展名）', () => {
    const r = extract('cpp', CPP_SRC)
    expect(r.imports).toContainEqual({ name: 'vector', source: 'vector', line: 1 })
    expect(r.imports).toContainEqual({ name: 'local', source: 'local.h', line: 2 })
  })

  it('namespace 容器 + 类成员方法/字段 + 自由函数 + enum', () => {
    const r = extract('cpp', CPP_SRC)
    const ns = r.symbols.find((s) => s.name === 'app')!
    const nsIdx = r.symbols.indexOf(ns)
    expect(ns).toMatchObject({ kind: 'module' })
    const widget = r.symbols.find((s) => s.name === 'Widget')!
    expect(widget).toMatchObject({ kind: 'class' })
    expect(widget.container).toBe(nsIdx)
    expect(r.symbols.find((s) => s.name === 'id' && s.kind === 'method')).toBeTruthy()
    expect(r.symbols.find((s) => s.name === 'id_')).toMatchObject({ kind: 'property' })
    expect(r.symbols.find((s) => s.name === 'compute')).toMatchObject({ kind: 'function' })
    expect(r.symbols.find((s) => s.name === 'Kind')).toMatchObject({ kind: 'enum' })
  })
})

// ── 语言映射 / 坐标 / 角色判定 ──

describe('code-index langs & helpers', () => {
  it('langForPath 覆盖六语言扩展名', () => {
    expect(langForPath('/a/b.ts')).toBe('typescript')
    expect(langForPath('/a/b.TSX')).toBe('tsx')
    expect(langForPath('/a/b.mjs')).toBe('javascript')
    expect(langForPath('/a/b.java')).toBe('java')
    expect(langForPath('/a/b.py')).toBe('python')
    expect(langForPath('/a/b.go')).toBe('go')
    expect(langForPath('/a/b.rs')).toBe('rust')
    expect(langForPath('/a/b.hpp')).toBe('cpp')
    expect(langForPath('/a/b.md')).toBeNull()
    expect(langForPath('/a/noext')).toBeNull()
  })

  it('lineColToOffset / offsetToLineCol 往返一致（UTF-16 同源约定）', () => {
    const text = 'ab\ncd\n\n ef'
    const starts = computeLineStarts(text)
    expect(offsetToLineCol(starts, 0)).toEqual({ line: 1, col: 0 })
    expect(offsetToLineCol(starts, 3)).toEqual({ line: 2, col: 0 })
    // offset 6 是第 3 行行首（'ab\ncd\n' 之后）；offset 5 是第 2 行末尾的 \n
    expect(offsetToLineCol(starts, 6)).toEqual({ line: 3, col: 0 })
    expect(offsetToLineCol(starts, 5)).toEqual({ line: 2, col: 2 })
    expect(lineColToOffset(starts, 2, 1)).toBe(4)
    // 越界钳制
    expect(lineColToOffset(starts, 99, 0)).toBeLessThanOrEqual(text.length)
    expect(lineColToOffset(starts, 2, 999)).toBeLessThan(starts[3])
  })

  it('wordAt 双向扫描标识符', () => {
    const text = 'const fooBar = obj.baz_1;'
    expect(wordAt(text, 8)).toBe('fooBar')
    expect(wordAt(text, text.indexOf('baz_1') + 2)).toBe('baz_1')
    expect(wordAt(text, text.indexOf('= '))).toBe('')
  })

  it('identifyRole：TS 代码/字符串/注释分流', () => {
    const text = `const x = getValue();\nconst s = "getValue in string";\n// getValue in comment\n`
    const tree = parserFor('typescript').parse(text)
    const codeOffset = text.indexOf('getValue')
    expect(identifyRole('typescript', text, tree, codeOffset)).toBe('reference')
    const stringOffset = text.indexOf('"getValue') + 1
    expect(identifyRole('typescript', text, tree, stringOffset)).toBe('other')
    const commentOffset = text.indexOf('// getValue') + 3
    expect(identifyRole('typescript', text, tree, commentOffset)).toBe('other')
  })

  it('identifyRole：Java 声明节点（Definition）判 declaration', () => {
    const text = `class A {\n  void run() { run(); }\n}\n`
    const tree = parserFor('java').parse(text)
    const declOffset = text.indexOf('run()') // 方法声明
    expect(identifyRole('java', text, tree, declOffset)).toBe('declaration')
    const callOffset = text.indexOf('run();', declOffset + 1) // 方法调用
    expect(identifyRole('java', text, tree, callOffset)).toBe('reference')
  })
})

// ── 边提取（2026-12-31 第二刀：calls / extends / implements）──

describe('code-index extract: edges', () => {
  it('TS：extends/implements 分流 + 调用目标取成员末端', () => {
    const r = extract('typescript', `class A extends B implements C, D {\n  run() {\n    helper(1)\n    obj.method(2)\n    new ToolBox().open()\n  }\n}\n`)
    const classIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'B', kind: 'extends' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'C', kind: 'implements' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'D', kind: 'implements' }))
    const runIdx = r.symbols.findIndex((s) => s.name === 'run')
    const calls = r.edges.filter((e) => e.kind === 'calls').map((e) => `${e.src}:${e.target}`)
    expect(calls).toContain(`${runIdx}:helper`)
    expect(calls).toContain(`${runIdx}:method`) // obj.method → 成员末端
    expect(calls).toContain(`${runIdx}:ToolBox`) // new ToolBox() → 构造器
    expect(calls).toContain(`${runIdx}:open`) // new ToolBox().open() → 方法
  })

  it('Java：Superclass/SuperInterfaces + MethodInvocation 取 MethodName', () => {
    const r = extract('java', `class A extends B implements C {\n  void run() {\n    helper(1);\n    obj.method(2);\n  }\n}\n`)
    const classIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'B', kind: 'extends' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'C', kind: 'implements' }))
    const runIdx = r.symbols.findIndex((s) => s.name === 'run' && s.kind === 'method')
    expect(r.edges.filter((e) => e.kind === 'calls')).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: runIdx, target: 'helper' }), expect.objectContaining({ src: runIdx, target: 'method' })]),
    )
  })

  it('Java：interface extends 走 Superinterfaces（implements 语义）', () => {
    const r = extract('java', `interface I extends J, K {}\n`)
    const iIdx = r.symbols.findIndex((s) => s.name === 'I')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: iIdx, target: 'J', kind: 'implements' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: iIdx, target: 'K', kind: 'implements' }))
  })

  it('Python：ArgList 基类 + Call 目标', () => {
    const r = extract('python', `class A(Base, Mixin):\n    def run(self):\n        helper(1)\n        obj.method(2)\n`)
    const classIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'Base', kind: 'extends' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: classIdx, target: 'Mixin', kind: 'extends' }))
    const runIdx = r.symbols.findIndex((s) => s.name === 'run')
    expect(r.edges.filter((e) => e.kind === 'calls')).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: runIdx, target: 'helper' }), expect.objectContaining({ src: runIdx, target: 'method' })]),
    )
  })

  it('Go：struct/interface embed = extends；CallExpr 取 SelectorExpr 末端', () => {
    const r = extract('go', `type A struct {\n\tB\n\tName string\n}\ntype I interface {\n\tJ\n}\nfunc run() {\n\thelper(1)\n\tobj.Method(2)\n}\n`)
    const aIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: aIdx, target: 'B', kind: 'extends' }))
    // 具名字段 Name 不是 embed
    expect(r.edges.find((e) => e.target === 'Name')).toBeUndefined()
    const iIdx = r.symbols.findIndex((s) => s.name === 'I')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: iIdx, target: 'J', kind: 'extends' }))
    const runIdx = r.symbols.findIndex((s) => s.name === 'run')
    expect(r.edges.filter((e) => e.kind === 'calls')).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: runIdx, target: 'helper' }), expect.objectContaining({ src: runIdx, target: 'Method' })]),
    )
  })

  it('Rust：impl Trait for Type = implements（src 反查 self-type）', () => {
    const r = extract('rust', `struct A {}\nimpl T for A {\n    fn t(&self) {\n        helper(1);\n        self.method(2);\n    }\n}\n`)
    const aIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: aIdx, target: 'T', kind: 'implements' }))
    const tIdx = r.symbols.findIndex((s) => s.name === 't')
    expect(r.edges.filter((e) => e.kind === 'calls')).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: tIdx, target: 'helper' }), expect.objectContaining({ src: tIdx, target: 'method' })]),
    )
  })

  it('C++：BaseClassClause 基类 + Call 取 FieldExpression 末端', () => {
    const r = extract('cpp', `class A : public B, private C {\npublic:\n    void run() {\n        helper(1);\n        obj.method(2);\n    }\n};\n`)
    const aIdx = r.symbols.findIndex((s) => s.name === 'A')
    expect(r.edges).toContainEqual(expect.objectContaining({ src: aIdx, target: 'B', kind: 'extends' }))
    expect(r.edges).toContainEqual(expect.objectContaining({ src: aIdx, target: 'C', kind: 'extends' }))
    const runIdx = r.symbols.findIndex((s) => s.name === 'run')
    expect(r.edges.filter((e) => e.kind === 'calls')).toEqual(
      expect.arrayContaining([expect.objectContaining({ src: runIdx, target: 'helper' }), expect.objectContaining({ src: runIdx, target: 'method' })]),
    )
  })
})

// ── 调用接收者（2027-01-01 第七刀）：跨文件解析按 receiver 分两套证据 ──

describe('code-index extract: call receiver', () => {
  it('TS：裸调用 null / obj.method → obj / this / 命名空间 / new Foo() 裸 / new Foo().m() → Foo / 表达式接收者 → (expr)', () => {
    const r = extract(
      'typescript',
      [
        "import * as mod from './m'",
        'function f(box: any, fns: Record<string, () => void>, ws: any) {',
        '  helper(1)',
        '  box.open(2)',
        '  this.close()',
        '  mod.run()',
        '  new ToolBox()',
        '  new ToolBox().open()',
        '  getList()(3)',
        "  fns['x']()",
        '  ws?.close()',
        '}',
        '',
      ].join('\n'),
    )
    const calls = (line: number) => r.edges.filter((e) => e.kind === 'calls' && e.line === line)
    const fIdx = r.symbols.findIndex((s) => s.name === 'f')
    expect(fIdx).toBeGreaterThan(-1)
    expect(calls(3)).toEqual([expect.objectContaining({ src: fIdx, target: 'helper', receiver: null })])
    expect(calls(4)).toEqual([expect.objectContaining({ src: fIdx, target: 'open', receiver: 'box' })])
    expect(calls(5)).toEqual([expect.objectContaining({ src: fIdx, target: 'close', receiver: 'this' })])
    expect(calls(6)).toEqual([expect.objectContaining({ src: fIdx, target: 'run', receiver: 'mod' })])
    expect(calls(7)).toEqual([expect.objectContaining({ target: 'ToolBox', receiver: null })])
    // new ToolBox().open()：内层 new 是一条裸边，外层接收者归一成类名
    expect(calls(8)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'ToolBox', receiver: null }),
        expect.objectContaining({ target: 'open', receiver: 'ToolBox' }),
      ]),
    )
    expect(calls(8)).toHaveLength(2)
    // 调用结果再调用 / 下标再调用：接收者是表达式，不是容器（不享受 new X() 的类名归一）
    expect(calls(9)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'getList', receiver: null }),
        expect.objectContaining({ target: 'getList', receiver: '(expr)' }),
      ]),
    )
    expect(calls(10)).toEqual([expect.objectContaining({ receiver: '(expr)' })])
    expect(calls(11)).toEqual([expect.objectContaining({ target: 'close', receiver: 'ws' })])
    // 继承边不带 receiver
    expect(r.edges.every((e) => e.kind === 'calls' || e.receiver === undefined)).toBe(true)
  })

  it('Java/Python/Rust/C++：this·self·Self → 容器链；:: 与 -> 取前段；new 恒裸', () => {
    const shape = (r: ReturnType<typeof extract>) =>
      r.edges
        .filter((e) => e.kind === 'calls')
        .map((e) => `${e.target}:${e.receiver}`)
        .sort()
    const j = extract('java', 'class A {\n  void run(Foo f) {\n    this.go();\n    f.hello();\n    new Foo();\n  }\n  void go() {}\n}\n')
    expect(shape(j)).toEqual(['Foo:null', 'go:this', 'hello:f'])
    const py = extract('python', 'class W:\n    def run(self):\n        self.draw()\n        Widget.make()\n')
    expect(shape(py)).toEqual(['draw:self', 'make:Widget'])
    const rs = extract('rust', 'fn run() {\n    Foo::bar(1);\n    self.baz();\n}\n')
    expect(shape(rs)).toEqual(['bar:Foo', 'baz:self'])
    const cpp = extract('cpp', 'void run(Foo f) {\n    this->go();\n    ns::helper(1);\n    f.m();\n}\n')
    expect(shape(cpp)).toEqual(['go:this', 'helper:ns', 'm:f'])
    const go = extract('go', 'func run(s S) {\n\thelper(1)\n\ts.Method(2)\n}\n')
    expect(shape(go)).toEqual(['Method:s', 'helper:null'])
  })
})

describe('code-index extract: 动态派发边（第八刀：callback / JSX prop / renders）', () => {
  it('TS/JSX：回调实参产出 callback 边（调用边仍照常产出）', () => {
    const src = [
      'declare function handler(x: number): void',
      'declare function runLater(): void',
      'function run(items: number[]) {',
      '  items.map(handler)',
      '  setTimeout(runLater, 10)',
      '  items.map((x) => x + 1)',
      '}',
      '',
    ].join('\n')
    const r = extract('typescript', src)
    const cb = r.edges.filter((e) => e.kind === 'callback')
    expect(cb).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'handler', receiver: null, line: 4 }),
        expect.objectContaining({ target: 'runLater', receiver: null, line: 5 }),
      ]),
    )
    // 内联箭头函数不是标识符实参，不强造边
    expect(cb).toHaveLength(2)
    // 调用边本身不丢
    expect(r.edges.filter((e) => e.kind === 'calls').map((e) => e.target)).toEqual(expect.arrayContaining(['map', 'setTimeout']))
  })

  it('TSX：JSX 组件标签 → renders（含成员表达式），属性/子表达式里的标识符 → prop', () => {
    const src = [
      'function Parent() {',
      '  return (',
      '    <Wrap onDone={handleDone}>',
      '      <Child />',
      '      <UI.Card />',
      '      <div>{label}</div>',
      '    </Wrap>',
      '  )',
      '}',
      '',
    ].join('\n')
    const r = extract('tsx', src)
    const renders = r.edges.filter((e) => e.kind === 'renders')
    expect(renders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'Wrap', receiver: null }),
        expect.objectContaining({ target: 'Child', receiver: null }),
        expect.objectContaining({ target: 'Card', receiver: 'UI' }),
      ]),
    )
    // 小写 HTML 内置标签（JSXBuiltin）不产出 renders
    expect(renders.some((e) => e.target === 'div')).toBe(false)
    const prop = r.edges.filter((e) => e.kind === 'prop')
    expect(prop).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: 'handleDone', receiver: null }),
        expect.objectContaining({ target: 'label', receiver: null }),
      ]),
    )
    // 非简单表达式（调用/三元）不猜
    const ternary = extract('tsx', 'function A() { return <X v={ok ? a : b} /> }')
    expect(ternary.edges.filter((e) => e.kind === 'prop')).toHaveLength(0)
  })

  it('非 TS 语言：实参标识符只在同文件声明/import 时产出 callback 边；receiver 为 null', () => {
    const j = extract('java', 'class A {\n  void handler() {}\n  void run(Handler h) {\n    register(handler);\n    register(h);\n    register(() -> {});\n  }\n}\n')
    expect(j.edges.filter((e) => e.kind === 'callback')).toEqual([
      expect.objectContaining({ target: 'handler', receiver: null, line: 4 }),
    ])
    const py = extract('python', 'from tasks import handler\ndef run(xs):\n    apply(handler)\n    apply(cb)\n')
    expect(py.edges.filter((e) => e.kind === 'callback')).toEqual([
      expect.objectContaining({ target: 'handler', receiver: null, line: 3 }),
    ])
  })
})

describe('callSiteAt（Java 跳转/hover 接入 java-resolve 的现场调用识别）', () => {
  const src = 'class A {\n  void run(Foo f) {\n    f.helper(1, 2);\n    new Foo();\n    f.getBar().go();\n  }\n}\n'
  const tree = parserFor('java').parse(src)
  const at = (needle: string) => callSiteAt(tree, src, src.indexOf(needle))

  it('识别接收者、实参个数与构造调用；方法声明不误判为调用', () => {
    expect(at('helper')).toMatchObject({ target: 'helper', receiver: 'f', arity: 2, isNew: false })
    expect(at('new Foo')).toMatchObject({ target: 'Foo', receiver: null, arity: 0, isNew: true })
    expect(at('go')).toMatchObject({ target: 'go', receiver: 'f.getBar()', arity: 0, isNew: false })
    expect(callSiteAt(tree, src, src.indexOf('run'))).toBeNull()
  })

  it('嵌套调用取包含光标的最内层节点', () => {
    const nested = 'class A { void f() { outer(inner(1), 2); } }'
    const t = parserFor('java').parse(nested)
    expect(callSiteAt(t, nested, nested.indexOf('inner'))).toMatchObject({ target: 'inner', arity: 1 })
    expect(callSiteAt(t, nested, nested.indexOf('outer'))).toMatchObject({ target: 'outer', arity: 2 })
  })
})

// ── 声明注记（2027-01-02 探索召回）──

describe('code-index extract: 声明注记（doc）', () => {
  it('TS：JSDoc 块注释 / 连续 // 行 / 空行即停 / 装饰器上方仍能取到', () => {
    const src = `/**
 * Renew the session token.
 */
export function renewSession(): void {}

// First line
// second line
export class SessionManager {}

// too far away

export function orphan(): void {}

/** Decorated */
@component
export function decorated(): void {}
`
    const r = extract('typescript', src)
    expect(r.symbols.find((s) => s.name === 'renewSession')?.doc).toBe('Renew the session token.')
    expect(r.symbols.find((s) => s.name === 'SessionManager')?.doc).toBe('First line second line')
    expect(r.symbols.find((s) => s.name === 'orphan')?.doc).toBeUndefined()
    expect(r.symbols.find((s) => s.name === 'decorated')?.doc).toBe('Decorated')
  })

  it('Python：docstring（跨行/前缀/单行）与上方 # 注释；无注记不伪造', () => {
    const src = `def make(n):
    """Make a value.

    Doubles it.
    """
    return n * 2

class Widget:
    # Draws the widget
    def draw(self):
        r'''draw doc'''
        return 1

    @decorator
    def redraw(self):
        return self.draw()

def node():
    return 1
`
    const r = extract('python', src)
    expect(r.symbols.find((s) => s.name === 'make')?.doc).toBe('Make a value. Doubles it.')
    expect(r.symbols.find((s) => s.name === 'draw')?.doc).toBe('Draws the widget draw doc')
    expect(r.symbols.find((s) => s.name === 'redraw')?.doc).toBeUndefined()
    expect(r.symbols.find((s) => s.name === 'node')?.doc).toBeUndefined()
  })

  it('Java：javadoc + @Override 注解行跳过；Rust #[attr] 跳过；Go/C++ // 与 /* */', () => {
    const java = extract('java', `public class A {
  /** Says hello. */
  @Override
  public void run() { }
}
`)
    expect(java.symbols.find((s) => s.name === 'run')?.doc).toBe('Says hello.')

    const rust = extract('rust', `/// Adds two numbers.
#[derive(Debug)]
pub fn add(a: i32, b: i32) -> i32 { a + b }
`)
    expect(rust.symbols.find((s) => s.name === 'add')?.doc).toBe('Adds two numbers.')

    const go = extract('go', `package main
// Run does work
func Run() {}
`)
    expect(go.symbols.find((s) => s.name === 'Run')?.doc).toBe('Run does work')

    const cpp = extract('cpp', `/* Computes value */
int compute() { return 1; }
`)
    expect(cpp.symbols.find((s) => s.name === 'compute')?.doc).toBe('Computes value')
  })

  it('注记超长截断（1000 字符帽）且空白归一化', () => {
    const long = 'x'.repeat(1500)
    const r = extract('typescript', `// ${long}\nexport function bigDoc(): void {}\n`)
    const doc = r.symbols.find((s) => s.name === 'bigDoc')?.doc
    expect(doc).toBeDefined()
    expect(doc!.length).toBe(1000)
  })
})
