/**
 * vm 沙盒纯数据内置（2026-12-08，script + browser 两个内核共用的一份事实源）：
 *
 * 起因是一段再普通不过的脚本 —— `agent.workspace.write(...)` 之后想回报写了
 * 多少字节，写 `Buffer.byteLength(html, 'utf8')` 直接报 `Buffer is not
 * defined`，而 vm.createContext 只补 ECMAScript 内置，连 TextEncoder 这个
 * Web 标准备胎都没有，脚本于是无路可走（只能靠 unescape(encodeURIComponent))
 * 那种没人想得起来的老 hack。更刺眼的是 emitImage(base64, mime?) 是沙盒唯一
 * 的出图通道，它要 base64，沙盒里却没有 btoa/atob。
 *
 * 判据：零 I/O、零世界接触、纯数据变换 —— facade 仍是唯一的世界通道。
 * Buffer 不在其中（它无 I/O 但会把 Node 进程语义带进一个没有 require 的
 * 沙盒），改走教学 hint 指向 TextEncoder。这里同时钉住注入集合与提示分级。
 */
import { describe, expect, it } from 'vitest'
import { hintForAwaitOutsideAsync, hintForMissingGlobal, pureDataGlobals } from '../src/main/sandbox/vm-globals'

describe('pureDataGlobals：注入集合', () => {
  it('只给纯数据变换的五个名字', () => {
    expect(Object.keys(pureDataGlobals()).sort()).toEqual(['TextDecoder', 'TextEncoder', 'atob', 'btoa', 'structuredClone'])
  })

  it('阴性：世界通道与宿主对象一个都不在注入集合里', () => {
    const globals = pureDataGlobals()
    for (const forbidden of ['Buffer', 'process', 'require', 'fetch', 'setTimeout', 'setInterval', 'console', 'agent', 'emitImage']) {
      expect(globals).not.toHaveProperty(forbidden)
    }
  })

  it('每次调用返回新对象（各内核直接展开进自己的 sandbox，互不共享引用）', () => {
    expect(pureDataGlobals()).not.toBe(pureDataGlobals())
  })

  it('注入的实现确实可用（不是拿不到真身）', () => {
    const globals = pureDataGlobals() as { TextEncoder: new () => { encode(s: string): { length: number } }; btoa: (s: string) => string }
    expect(new globals.TextEncoder().encode('你好').length).toBe(6)
    expect(globals.btoa('hi')).toBe('aGk=')
  })
})

describe('hintForMissingGlobal：提示分级', () => {
  it('定时器族 → 调用方给的等待原语（script 是 agent.sleep，browser 是 tab.waitForTimeout）', () => {
    const timers = ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask']
    for (const name of timers) {
      expect(hintForMissingGlobal(`ReferenceError: ${name} is not defined`, 'WAIT')).toBe(`ReferenceError: ${name} is not defined —— WAIT`)
    }
  })

  it('Buffer → 指到 TextEncoder 算字节、btoa/atob 编解码 base64', () => {
    const out = hintForMissingGlobal('ReferenceError: Buffer is not defined', 'WAIT')
    expect(out).toContain('Buffer is not defined')
    expect(out).toContain('new TextEncoder().encode(s).length')
    expect(out).toContain('btoa(str) / atob(str)')
    expect(out).not.toContain('WAIT')
  })

  it('无 "Error: " 前缀的形态也吃到提示（跨 realm 两种传回形态）', () => {
    expect(hintForMissingGlobal('setTimeout is not defined', 'WAIT')).toBe('setTimeout is not defined —— WAIT')
  })

  it('其它未定义名原样返回 —— 泛化提示会盖掉有价值的原始报错', () => {
    expect(hintForMissingGlobal('ReferenceError: undefinedVariable is not defined', 'WAIT')).toBe('ReferenceError: undefinedVariable is not defined')
    expect(hintForMissingGlobal('ReferenceError: nopeVariable is not defined', 'WAIT')).toBe('ReferenceError: nopeVariable is not defined')
  })

  it('非 "is not defined" 的错误一律不改写', () => {
    for (const message of ['TypeError: x is not a function', 'boom', '', '脚本执行超时（120s）']) {
      expect(hintForMissingGlobal(message, 'WAIT')).toBe(message)
    }
  })
})

describe('hintForAwaitOutsideAsync：await 落在非 async 函数的教学分级', () => {
  const RAW = 'await is only valid in async functions and the top level bodies of modules'

  it('裸消息形态吃提示（vm 编译期 SyntaxError 的 err.message 无前缀）', () => {
    const out = hintForAwaitOutsideAsync(RAW)
    expect(out).toContain(RAW)
    expect(out).toContain('async el')
    expect(out).toContain('for…of')
    // 教学的第一句要澄清：顶层 await 本来就是支持的，别让模型误删顶层 await
    expect(out).toContain('沙盒支持顶层 await')
  })

  it('"SyntaxError: " 前缀形态也吃提示（page 侧 Chromium 同款报错）', () => {
    expect(hintForAwaitOutsideAsync(`SyntaxError: ${RAW}`)).toContain('非 async')
  })

  it('其它错误原样返回 —— 泛化提示会盖掉有价值的原始报错', () => {
    for (const message of ['SyntaxError: Unexpected token', 'TypeError: x is not a function', 'boom', '']) {
      expect(hintForAwaitOutsideAsync(message)).toBe(message)
    }
  })
})
