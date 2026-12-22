// notify 的 sink 路由（utils/notify-core.ts）：绑定/解绑语义 + 两个失败
// 助手的留痕契约。antd 不进测试进程 —— notify.tsx 的绑定壳由应用启动路径
// 覆盖（menu-wiring 扫描）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { setNotifySink, resolveNotifySink, notifyFailure, reportSilentFailure, failureToastText, type NotifySink } from '../src/renderer/src/utils/notify-core'
import { setI18nLocale } from '../src/renderer/src/i18n'

function makeSink(): NotifySink & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    success: (m) => calls.push(`success:${m}`),
    error: (m) => calls.push(`error:${m}`),
    warning: (m) => calls.push(`warning:${m}`),
    info: (m) => calls.push(`info:${m}`),
  }
}

afterEach(() => {
  setNotifySink(null)
  setI18nLocale('zh')
  vi.restoreAllMocks()
})

describe('sink 绑定', () => {
  it('未绑定时 resolveNotifySink 为 null（调用方回退静态 sink）', () => {
    expect(resolveNotifySink()).toBeNull()
  })
  it('绑定后返回同一实例；传 null 解绑', () => {
    const sink = makeSink()
    setNotifySink(sink)
    expect(resolveNotifySink()).toBe(sink)
    setNotifySink(null)
    expect(resolveNotifySink()).toBeNull()
  })
  it('重复绑定以最后一次为准（NotifyBridge 卸载/重挂）', () => {
    const a = makeSink()
    const b = makeSink()
    setNotifySink(a)
    setNotifySink(b)
    expect(resolveNotifySink()).toBe(b)
  })
})

describe('notifyFailure —— 用户主动操作失败：toast + 留痕', () => {
  // 2026-12-22 契约：toast 以人话句开头、原始错误作附注，绝不再把 err.message
  // 单独甩给用户。
  it('有 sink 时 toast 以用户文案开头、原始信息作附注，同时打 [notify][scope] 标签', () => {
    const sink = makeSink()
    setNotifySink(sink)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    notifyFailure('memory.search', new Error('boom'), '搜索失败')
    expect(sink.calls).toEqual(['error:搜索失败：boom'])
    expect(spy).toHaveBeenCalledWith('[notify][memory.search]', expect.any(Error))
  })
  it('用户文案已经带着原始信息时不重复附注（调用方自己拼过的句子 / 把服务端错误串当文案）', () => {
    const sink = makeSink()
    setNotifySink(sink)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    notifyFailure('voice', new Error('模型未导入'), '语音识别失败：模型未导入')
    notifyFailure('mcp', 'spawn ENOENT', 'spawn ENOENT')
    expect(sink.calls).toEqual(['error:语音识别失败：模型未导入', 'error:spawn ENOENT'])
  })
  it('userMessage 缺省时以通用句「操作未完成」开头、原始信息作附注；非 Error 也走 String', () => {
    const sink = makeSink()
    setNotifySink(sink)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    notifyFailure('x', new Error('plain'))
    notifyFailure('y', 'stringy')
    expect(sink.calls).toEqual(['error:操作未完成：plain', 'error:操作未完成：stringy'])
  })
  it('英文界面下句子与标点随 locale 切换', () => {
    const sink = makeSink()
    setNotifySink(sink)
    setI18nLocale('en')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    notifyFailure('x', new Error('plain'))
    notifyFailure('y', new Error('boom'), 'Rename failed')
    expect(sink.calls).toEqual(["error:That didn't work: plain", 'error:Rename failed: boom'])
  })
  it('原始信息为空时只出句子，不留悬空的分隔符', () => {
    expect(failureToastText(new Error(''), '保存失败')).toBe('保存失败')
    expect(failureToastText(new Error(''))).toBe('操作未完成')
    expect(failureToastText(undefined, '保存失败')).toBe('保存失败')
  })
  it('错误信息里的 $ 替换模式不被插值改写（分隔符走 locale 键而非 t() 插值）', () => {
    // t() 的插值用 String.replace(str) 做替换，$& / $' 会被当成替换模式；
    // 这里必须原样透出。
    expect(failureToastText(new Error("sed: s/$&/x/: bad flag"), '保存失败')).toBe('保存失败：sed: s/$&/x/: bad flag')
    expect(failureToastText(new Error("can't find $' here"), '保存失败')).toBe("保存失败：can't find $' here")
  })
  it('无 sink（未绑定）时不 toast、不抛错，留痕仍在', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => notifyFailure('scope.x', new Error('e'), 'msg')).not.toThrow()
    expect(spy).toHaveBeenCalledWith('[notify][scope.x]', expect.any(Error))
  })
})

describe('reportSilentFailure —— 后台任务失败：不 toast，只留痕', () => {
  it('绝不触碰 sink，打 [silent-failure][scope] 标签', () => {
    const sink = makeSink()
    setNotifySink(sink)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    reportSilentFailure('mcp-summary', new Error('bg'))
    expect(sink.calls).toEqual([])
    expect(spy).toHaveBeenCalledWith('[silent-failure][mcp-summary]', expect.any(Error))
  })
})
