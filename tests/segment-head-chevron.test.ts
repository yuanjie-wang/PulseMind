/**
 * 段头展开箭头的位置（2026-11-28 用户报告：「每一轮 loop 第一个 segment 的展开
 * 箭头都是右对齐的，但之后都不是」）。
 *
 * 真因只在直播思考段头：它的尾巴 span 写的是 `flex: 1`，会吃掉整行剩余空间，
 * 箭头因此永远贴右缘；后面各段（settled 分支）用的是 `flexShrink: 1`——不涨、
 * 只在放不下时收缩，箭头就一直紧跟文本。真 Chromium 实测：直播态箭头距文本墨迹
 * 323px（行宽 952），改后 4px，与历史行一致。
 *
 * 这里钉住形态：直播尾巴不涨、箭头不自带 `auto` 外边距（否则又会被推到右缘）。
 * 布局行为本身由 `scripts/probe-chat-ask-user.mjs` 的几何断言覆盖——量的是文本
 * 墨迹右缘而不是元素边缘（flex:1 时元素边缘贴着箭头，量元素会得到假的 4px）。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 剥注释再扫：本文件的历史注释里就写着 `flex: 1` / key={displayText}，
// 直接对全文做 indexOf/负扫会被注释本身命中。
const SRC = readFileSync('src/renderer/src/components/chat/ExecutionSegment.tsx', 'utf-8')
const CODE = SRC.split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n')

/** 取 `from` 起的那段 JSX 属性块（到 style 对象的 `}}` 收口为止）。 */
const blockFrom = (src: string, marker: string): string => {
  const start = src.indexOf(marker)
  expect(start).toBeGreaterThan(-1)
  const end = src.indexOf('}}', start)
  expect(end).toBeGreaterThan(start)
  return src.slice(start, end)
}

describe('段头展开箭头紧跟文本', () => {
  it('直播思考尾巴不涨（flexShrink: 1，不是 flex: 1）', () => {
    const tail = blockFrom(CODE, 'key={rotatingTail}')
    expect(tail).toContain('flexShrink: 1')
    expect(tail).not.toContain('flex: 1')
  })

  it('两个分支同一收缩口径（settled 文本也不涨）', () => {
    const settled = blockFrom(CODE, 'key={displayText}')
    expect(settled).toContain('flexShrink: 1')
    expect(settled).not.toContain('flex: 1')
  })

  it('箭头不带 auto 外边距（那是把箭头钉到右缘的另一条路）', () => {
    const start = CODE.indexOf('<RightOutlined')
    expect(start).toBeGreaterThan(-1)
    const chev = CODE.slice(start, CODE.indexOf('/>', start))
    expect(chev).toContain('flexShrink: 0')
    expect(chev).toContain('marginLeft: 4')
    expect(CODE).not.toContain("marginLeft: 'auto'")
  })
})
