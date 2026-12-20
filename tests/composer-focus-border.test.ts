// ── Composer 聚焦不换边框色（2026-12-20）──
// user：「焦点在对话消息发送区时，不用将边框高亮」。此前卡片唯一的聚焦回应是
// `.pm-composer-root .ant-sender:focus-within { border-color: strong }`——12-18
// 把静置边框压到 veil-weak 之后，这一档跳变更显眼。本文件钉住它不回来：聚焦时
// 边框原样留在 veil-weak（光标即焦点信号），状态色只认拖放虚线与语音两条类。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
/** 样式表正文：剥掉块注释，负扫只盯真正会下发的规则，不盯解释性文字。 */
const composer = read('src/renderer/src/components/chat/Composer.tsx').replace(/\/\*[\s\S]*?\*\//g, '')

describe('composer card: focus does not repaint the border', () => {
  it('has no focus-keyed rule on the card', () => {
    expect(composer).not.toMatch(/ant-sender:focus/)
    // Sender 自身不带聚焦边框、内部 textarea 是 borderless——卡片这边不再有
    // 任何聚焦选择器，聚焦就真的什么都不画。
    expect(composer).not.toMatch(/:focus-within/)
  })

  it('rests on veil-weak and never paints the strong border', () => {
    // 基线规则块里有 ${isWin ? …} 模板表达式（自带 }），所以用惰性匹配而不排 }。
    expect(composer).toMatch(/\.ant-sender \{[\s\S]*?border: 1px solid var\(--pm-border-veil-weak\);/)
    expect(composer).not.toContain('--pm-border-strong')
  })

  it('keeps the two state colours, neither keyed on focus', () => {
    // 拖放虚线与语音红边是状态色，不是聚焦信号。两者的优先级都高过静置边框
    // （2 类 / 3 类 vs 1 类），聚焦与否都照常落色。
    expect(composer).toMatch(/\.pm-drop-active \.ant-sender \{[^}]*border-style: dashed;/)
    expect(composer).toMatch(/\.pm-composer-root\.pm-voice-busy \.ant-sender \{[^}]*border-color: var\(--pm-rec-accent\)/)
  })
})
