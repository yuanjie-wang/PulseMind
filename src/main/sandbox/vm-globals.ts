// ── vm 沙盒的纯数据内置（script / browser 两个内核共用的一份事实源）──
// 两个内核各造各的 context，但「沙盒里哪些纯计算 API 可用」必须只有一个答案，
// 否则同一段代码在 script 里能跑、在 browser code 里报错 —— 正是 hand-kept
// 文档漂移的老毛病（webfetch 的教训）。
//
// 判据：零 I/O、零世界接触、纯数据变换。facade 仍是唯一的「世界」通道，
// 路径监狱 / 审计 / URL 白名单全靠这条不变量。
//
// 为什么不给 Buffer：它本身也无 I/O，但会让脚本以为自己在一个 Node 进程里
// ——Buffer 旁边却没有 require/process——语义误导比缺功能更贵，故走教学
// hint 指向 TextEncoder（2026-12-08 用户裁定 A 方案）。为什么不给
// process/require/fetch/定时器：它们要么碰得到世界，要么能无限等待。

import { atob, btoa } from 'node:buffer'
import { TextDecoder, TextEncoder } from 'node:util'

/** 沙盒里允许的纯数据内置。每次调用返回新对象，调用方直接展开进 sandbox。 */
export function pureDataGlobals(): Record<string, unknown> {
  return { TextEncoder, TextDecoder, atob, btoa, structuredClone }
}

/** 沙盒刻意不注入的定时器族 —— 模型按 Node/浏览器习惯摸到时的教学锚点。 */
const TIMER_GLOBALS = new Set([
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'queueMicrotask',
])

/**
 * 给「X is not defined」补一句沙盒语境的教学提示：定时器族指向各自内核唯一
 * 的等待原语（waitHint 由调用方给），Buffer 指向纯数据内置里的等价物。
 *
 * 其它未定义名**原样返回**——泛化提示会盖掉真正有价值的原始报错（browser
 * kernel 的「leaves unrelated reference errors untouched」钉子守的就是这条）。
 */
export function hintForMissingGlobal(message: string, waitHint: string): string {
  // vm 跨 realm 传回的 ReferenceError 自带 "ReferenceError: " 前缀，两态都接。
  const missing = /^(?:[A-Za-z]+Error: )?(\w+) is not defined$/.exec(message)?.[1]
  if (!missing) return message
  if (TIMER_GLOBALS.has(missing)) return `${message} —— ${waitHint}`
  if (missing === 'Buffer') {
    return `${message} —— 沙盒没有 Buffer：按 UTF-8 算字节数用 new TextEncoder().encode(s).length，base64 用 btoa(str) / atob(str)`
  }
  return message
}

/** 「await is only valid in async functions …」的教学分级（2026-12-08 实报）：
 *  顶层 await 在两个内核里都合法（代码整体包在 async IIFE 里跑），这条
 *  SyntaxError 的唯一来源是 await 落进了**非 async** 的函数/回调（典型：
 *  `.map(el => { return await el })`）——编译期就在 vm.Script 抛出。教学落点
 *  是「给回调标 async；串行等待用 for…of（forEach 等不了 await）」。page 侧
 *  Chromium 的同款报错带 "SyntaxError: " 前缀，两种形态都接。 */
const AWAIT_OUTSIDE_ASYNC_RE =
  /^(?:[A-Za-z]+Error: )?await is only valid in async functions and the top level bodies of modules$/

export function hintForAwaitOutsideAsync(message: string): string {
  return AWAIT_OUTSIDE_ASYNC_RE.test(message)
    ? `${message} —— 沙盒支持顶层 await；这条报错说明 await 落在了非 async 的函数/回调里（如 .map(el => { return await el })）：给回调标上 async（.map(async el => { return await el })），需要逐步等待用 for…of 循环（forEach 不会等 await）`
    : message
}
