/**
 * Script steering 钉子（2026-12-08 首用成功率刀 2/3）：script 与原子工具共存
 * 时模型不主动选脚本——本刀给中段转向（第 2 次同族原子调用的结果尾部教学行）
 * 与回合小结（≥5 次独立调用 → 下一回合 state block 的一次性 Tool Batching 节）。
 *
 * 纯逻辑层（TurnToolSteer）真驱动；引擎/构建器接线用源码扫描（house style）。
 * 红线：观测与教学，绝不阻断——这里没有任何一行为会改变工具结果正文。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STEER_FAMILY_HINT_AT, STEER_REVIEW_MIN_CALLS, TurnToolSteer } from '../src/renderer/src/agent/engine/script-steering'

const root = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf-8')

describe('TurnToolSteer：计入口径', () => {
  it('只计 script facade 覆盖的原子面：workspace/shell/git/browser/mcp', () => {
    const t = new TurnToolSteer()
    expect(t.record('read', false).family).toBe('workspace')
    expect(t.record('exec', false).family).toBe('shell')
    expect(t.record('git_status', false).family).toBe('git')
    expect(t.record('browser', false).family).toBe('browser')
    expect(t.record('some_mcp_tool', true).family).toBe('mcp')
    // 不计入：script 自己、meta、facade 没有的域
    expect(t.record('script', false).line).toBeNull()
    expect(t.record('ask_user', false).family).toBeNull()
    expect(t.record('todo_write', false).family).toBeNull()
    expect(t.record('webfetch', false).family).toBeNull()
    expect(t.record('ocr', false).family).toBeNull()
    expect(t.record('office_read', false).family).toBeNull()
    expect(t.record('page_click', false).family).toBeNull()
    expect(t.record('memory_save', false).family).toBeNull()
    expect(t.record('install', false).family).toBeNull()
  })

  it('首个计入调用不落行；脚本调用计入 scriptCalls', () => {
    const t = new TurnToolSteer()
    expect(t.record('read', false).line).toBeNull()
    t.record('script', false)
    t.record('script', false)
    expect(t.summaryNote()).toBeNull() // 未达阈值，但下面的小结断言需要 scriptCalls
    const t2 = new TurnToolSteer()
    for (let i = 0; i < STEER_REVIEW_MIN_CALLS; i++) t2.record('read', false)
    t2.record('script', false)
    const note = t2.summaryNote()
    expect(note).toContain('script 已用 1 次')
  })
})

describe('TurnToolSteer：第 2 次同族落转向行（每族一次）', () => {
  it('同族第 2 次 → 带计数与按工具的教学；之后不再落裸计数行', () => {
    const t = new TurnToolSteer()
    expect(t.record('read', false).line).toBeNull()
    const second = t.record('read', false)
    expect(second.line).toContain(`[tool-steer] 本回合第 ${STEER_FAMILY_HINT_AT} 次工具调用`)
    expect(second.line).toContain('agent.workspace.read')
    expect(second.line).not.toContain('agent.recipes') // 2026-12-13 摘教学：recipes 只留在 documentation()/help 按需通道
    const third = t.record('search', false)
    expect(third.line).toBeNull() // 2026-12-19：同族已提示，不再落裸计数行
    // 计数照常累计（summaryNote 仍看到全部调用数）
    for (let i = 0; i < 3; i++) expect(t.record('read', false).line).toBeNull()
    expect(t.summaryNote()).toContain('上一回合发了 6 次独立工具调用')
  })

  it('不同族各自获得一次教学；他族首调不落行', () => {
    const t = new TurnToolSteer()
    t.record('read', false)
    t.record('read', false) // workspace 教学在此触发
    const otherFirst = t.record('exec', false) // shell 族首调 → 无行
    expect(otherFirst.line).toBeNull()
    const execHint = t.record('exec', false) // shell 族第 2 次 → 教学行
    expect(execHint.line).toContain('agent.shell.exec')
    t.record('mcp_echo', true)
    const mcpHint = t.record('mcp_other', true)
    expect(mcpHint.line).toContain('agent.mcp.call')
    // 没有按工具条目的族回落族级提示（git/browser 各一条）
    t.record('git_commit', false)
    const gitHint = t.record('git_diff', false)
    expect(gitHint.line).toContain('agent.git')
    t.record('browser', false)
    const browserHint = t.record('browser', false)
    expect(browserHint.line).toContain('agent.browsers')
  })

  it('reset 清空全部计数与已提示族', () => {
    const t = new TurnToolSteer()
    t.record('read', false)
    t.record('read', false)
    t.reset()
    expect(t.record('read', false).line).toBeNull()
    expect(t.summaryNote()).toBeNull()
  })
})

describe('TurnToolSteer：回合小结（state block 一次性通道）', () => {
  it('低于阈值 → null；达标 → 分族计数 + script 计数 + 指向 help（recipes 不再进常驻教学）', () => {
    const t = new TurnToolSteer()
    for (let i = 0; i < STEER_REVIEW_MIN_CALLS - 1; i++) t.record('read', false)
    expect(t.summaryNote()).toBeNull()
    t.record('exec', false)
    const note = t.summaryNote()
    expect(note).not.toBeNull()
    expect(note).toContain('## Tool Batching')
    expect(note).toContain(`上一回合发了 ${STEER_REVIEW_MIN_CALLS} 次独立工具调用`)
    expect(note).toContain('workspace 4 / shell 1')
    expect(note).toContain("agent.help('domain.method')")
    expect(note).not.toContain('agent.recipes') // 2026-12-13 摘教学：recipes 只留在 documentation()/help 按需通道
  })

  it('阈值边界：恰好达标触发；reset 后归零', () => {
    const t = new TurnToolSteer()
    for (let i = 0; i < STEER_REVIEW_MIN_CALLS; i++) t.record('exec', false)
    expect(t.summaryNote()).not.toBeNull()
    t.reset()
    expect(t.summaryNote()).toBeNull()
  })
})

describe('接线扫描（源码契约）', () => {
  const engine = () => read('src/renderer/src/agent/AgentEngine.ts')

  it('addToolResult 在 loop-guard 之后落转向行（同一条工具结果尾部通道）', () => {
    const src = engine()
    expect(src).toContain('this.scriptSteer.record(callBlock.name, this.mcpToolOwner.has(callBlock.name))')
    const guardIdx = src.indexOf('formatRepeatHint(level, count)')
    const steerIdx = src.indexOf('scriptSteer.record(')
    expect(guardIdx).toBeGreaterThan(-1)
    expect(steerIdx).toBeGreaterThan(guardIdx)
  })

  it('prepareTurn：小结铸于 reset 之前（计数还热着）', () => {
    const src = engine()
    const summaryIdx = src.indexOf('this.scriptSteer.summaryNote()')
    const resetIdx = src.indexOf('this.scriptSteer.reset()')
    expect(summaryIdx).toBeGreaterThan(-1)
    expect(resetIdx).toBeGreaterThan(summaryIdx)
  })

  it('prepareLoopRequest 透传 scriptSteerNote 并在 build 后清空（一次性）', () => {
    const src = engine()
    expect(src).toContain('scriptSteerNote: isSubagent ? undefined : this.pendingScriptSteerNote ?? undefined')
    const passIdx = src.indexOf('scriptSteerNote: isSubagent ? undefined : this.pendingScriptSteerNote ?? undefined')
    const clearIdx = src.indexOf('this.pendingScriptSteerNote = null')
    expect(clearIdx).toBeGreaterThan(passIdx)
  })

  it('loadConversation 换历史即弃（旧会话的小结不骑进新会话）', () => {
    const src = engine()
    const loadIdx = src.indexOf('loadConversation = (msgs: AgentMessage[]): void => {')
    const segment = src.slice(loadIdx, loadIdx + 2000)
    expect(segment).toContain('this.scriptSteer.reset()')
    expect(segment).toContain('this.pendingScriptSteerNote = null')
  })

  it('buildStateBlock 落 Tool Batching 节，位次在 continuationNudge 之前（last-but-clock）', () => {
    const builder = read('src/renderer/src/agent/system-prompt-builder.ts')
    expect(builder).toContain('if (scriptSteerNote) sections.push(scriptSteerNote)')
    const steerIdx = builder.indexOf('if (scriptSteerNote) sections.push(scriptSteerNote)')
    const nudgeIdx = builder.indexOf('if (continuationNudge) sections.push(continuationNudgeSection(continuationNudge))')
    expect(steerIdx).toBeGreaterThan(-1)
    expect(nudgeIdx).toBeGreaterThan(steerIdx)
    // 参数链三站齐全：engine → buildSystemPrompt → buildStateBlock
    expect(builder).toContain('scriptSteerNote,')
  })
})
