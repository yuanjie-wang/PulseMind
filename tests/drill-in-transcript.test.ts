// ── plan 节点下钻的转写区对齐主对话（2026-12-07，user「去除光标、展示执行时间等等」）──
// TranscriptView 此前是「半套主对话」：回合统计回落成逐消息数字（没有完成
// 时间戳、没有回合合计）、尾部还带一个主对话早已退役的闪烁光标。现在：
// 回合统计走与 ChatView 同一条 collectTurnMessageStats 规则（回合最后一段
// 下发聚合、中间段撤行、尾回合等运行落定）；光标改 showCursor 门，下钻关、
// 其它宿主默认开。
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

  it('the foot cursor is an opt-out, and the drill-in opts out', () => {
    expect(tv).toContain('showCursor = true')
    expect(tv).toContain('show={showCursor && isRequesting && !hasLiveTextTail(segments)}')
    expect(sub).toContain('showCursor={false}')
    // 负扫：主对话的转录（ChatBody）不得挂光标，也不得借 showCursor 复活
    const body = read('src/renderer/src/components/chat/ChatBody.tsx')
    expect(body).not.toContain('<StreamingCursor')
    expect(body).not.toContain('showCursor')
  })
})

describe('the live elapsed line', () => {
  const line = read('src/renderer/src/components/chat/TurnElapsedLine.tsx')

  it('mirrors the main badge — same icon, same wording key, same row shape', () => {
    const body = read('src/renderer/src/components/chat/ChatBody.tsx')
    // 同一枚秒表图标（独立模块，两个宿主共用）
    expect(line).toContain("from './TurnStopwatchIcon'")
    expect(body).toContain("from './TurnStopwatchIcon'")
    // 同一句文案（i18n key 就是「执行中，已运行 {{time}}」）
    expect(line).toContain('chatView.turnElapsedPaused')
    expect(line).toContain('chatView.turnElapsed')
    expect(line).toContain('data-pm-turn-elapsed')
    // 暂停 = 拆 interval 冻结 lastTick（Date.now 只活在 tick 回调里，render
    // 期取当前时间是 react-hooks 判定的不纯渲染）
    expect(line).toMatch(/if \(paused \|\| !startedAt\) return/)
    expect(line).not.toMatch(/useEffect\(\(\) => \{\s*set(FrozenMs|Tick)\(/)
  })

  it('rides the transcript foot slot, not a fixed footer', () => {
    // 流内（跟随尾部时可见），与主对话徽章同位
    expect(tv).toContain('{foot}')
    expect(tv).toContain('foot?: React.ReactNode')
    expect(sub).toContain('foot={live && !loading ? <TurnElapsedLine startedAt={turnStartedAt} paused={paused} /> : undefined}')
    // 起点 = 最后一条普通 user 消息（回合统计同一条规则），回落首条消息
    expect(sub).toMatch(/m\.role === 'user' && !\(m\.contentBlocks \?\? \[\]\)\.some\(\(b\) => b\.type === 'tool_result'\)/)
    expect(sub).toContain('turnStartedAt = messages[0]?.createdAt')
  })
})

describe('the live elapsed line', () => {
  const line = read('src/renderer/src/components/chat/TurnElapsedLine.tsx')

  it('mirrors the main badge — same icon, same wording keys, same row shape', () => {
    const body = read('src/renderer/src/components/chat/ChatBody.tsx')
    // 同一枚秒表图标（独立模块，两个宿主共用）
    expect(line).toContain("from './TurnStopwatchIcon'")
    expect(body).toContain("from './TurnStopwatchIcon'")
    expect(body).not.toMatch(/function TurnStopwatchIcon/)
    // 同一句文案（i18n key 就是「执行中，已运行 {{time}}」/「已暂停…」）
    expect(line).toContain('chatView.turnElapsedPaused')
    expect(line).toContain('chatView.turnElapsed')
    expect(line).toContain('data-pm-turn-elapsed')
    // 暂停 = 拆 interval 冻结 lastTick（Date.now 只活在 tick 回调里，render
    // 期取当前时间是 react-hooks 判定的不纯渲染）
    expect(line).toMatch(/if \(paused \|\| !startedAt\) return/)
    expect(line).toContain('const elapsed = Math.max(0, (lastTick ?? startMs) - startMs)')
  })

  it('rides the transcript foot slot, not a fixed footer', () => {
    // 流内（跟随尾部时可见），与主对话徽章同位
    expect(tv).toContain('{foot}')
    expect(tv).toContain('foot?: React.ReactNode')
    expect(sub).toContain('foot={live && !loading ? <TurnElapsedLine startedAt={turnStartedAt} paused={paused} /> : undefined}')
    // 起点 = 最后一条普通 user 消息（回合统计同一条规则），回落首条消息
    expect(sub).toMatch(/m\.role === 'user' && !\(m\.contentBlocks \?\? \[\]\)\.some\(\(b\) => b\.type === 'tool_result'\)/)
    expect(sub).toContain('turnStartedAt = messages[0]?.createdAt')
  })
})
