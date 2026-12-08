// ── plan 节点下钻的转写区对齐主对话（2026-12-07，user「去除光标、展示执行时间等等」）──
// TranscriptView 此前是「半套主对话」：回合统计回落成逐消息数字（没有完成
// 时间戳、没有回合合计）、尾部还带一个主对话早已退役的闪烁光标。现在：
// 回合统计走与 ChatView 同一条 collectTurnMessageStats 规则（回合最后一段
// 下发聚合、中间段撤行、尾回合等运行落定）；运行指示收口为 turnIndicator
// 单源配方——2026-12-08 user「几个助手的对话转写区的风格和主对话区不一致了」
// 把对齐推广到全部助手宿主，并把配方收进 TranscriptView：光标家族全仓退役，
// 「执行中，已运行 X」行是唯一运行指示（全宿主接线见
// tests/assistant-transcript-alignment.test.ts）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const tv = read('src/renderer/src/components/chat/TranscriptView.tsx')
const sub = read('src/renderer/src/components/subagent/SubAgentSessionView.tsx')
const chatView = read('src/renderer/src/components/layout/ChatView.tsx')

describe('drill-in transcript alignment', () => {
  it('computes turn aggregates with the same collector as the main chat', () => {
    expect(tv).toContain('collectTurnMessageStats(messages)')
    expect(chatView).toContain('collectTurnMessageStats(messages)')
    // 回合规则镜像主对话：非 tool_result 的 user 段开新回合
    expect(tv).toMatch(/seg\.msg\.role === 'user' && !\(seg\.msg\.contentBlocks \?\? \[\]\)\.some\(\(b\) => b\.type === 'tool_result'\)/)
  })

  it('hands the aggregate to the turn-final assistant segment and hides the middles', () => {
    expect(tv).toContain('turnStats={turnFinal ? turnStatsById.get(stripMessageIdSuffix(seg.msg.id)) : undefined}')
    expect(tv).toContain('hideStats={isAssistantSingle && !turnFinal ? true : undefined}')
    // 尾回合落定才收敛——运行中没有「完成时间」可言
    expect(tv).toContain('const runLive =')
  })

  it('the run indicator is TranscriptView\'s single-source recipe; the drill-in declares it', () => {
    // turnIndicator：光标熄灭 + 「执行中，已运行 X」行（等人冻结、换「已暂停」）
    expect(tv).toContain('turnIndicator?: boolean | { paused?: boolean }')
    expect(tv).toContain('<TurnElapsedLine')
    expect(tv).not.toContain('StreamingCursor')
    expect(tv).not.toContain('showCursor')
    // 下钻的冻结树真相只在宿主手里（传给 TranscriptView 的状态章是合成的
    // idle）——对象形态覆写 paused
    expect(sub).toContain('turnIndicator={paused ? { paused: true } : true}')
    // 负扫：主对话的转录（ChatBody）不得挂光标
    const body = read('src/renderer/src/components/chat/ChatBody.tsx')
    expect(body).not.toContain('<StreamingCursor')
    expect(body).not.toContain('showCursor')
  })
})
