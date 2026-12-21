import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_BACKGROUND_TIMER_MS,
  backgroundTimeoutMsFromSeconds,
  formatBackgroundDuration,
  normalizeBackgroundTimeoutMs,
} from '../src/shared/background-timeout'
import { backgroundStartNote } from '../src/shared/background-notice'
import { buildRunningBackgroundTasksSection } from '../src/renderer/src/agent/system-prompt-builder'
import { SCRIPT_SIGNATURES } from '../src/main/script/signatures'
import { getScriptDocument } from '../src/main/script/documentation'
import { SCRIPT_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/script'
import { toolInstructions } from '../src/renderer/src/tools/tool-instructions'

const src = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')

describe('background-timeout helpers', () => {
  it('normalizes positive finite durations and ignores invalid input', () => {
    expect(normalizeBackgroundTimeoutMs(1500)).toBe(1500)
    expect(normalizeBackgroundTimeoutMs(1500.9)).toBe(1500)
    expect(normalizeBackgroundTimeoutMs('60000')).toBe(60000)
    expect(normalizeBackgroundTimeoutMs(0)).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs(-1)).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs('')).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs('abc')).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs(Infinity)).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs(NaN)).toBeUndefined()
    expect(normalizeBackgroundTimeoutMs(MAX_BACKGROUND_TIMER_MS + 999)).toBe(MAX_BACKGROUND_TIMER_MS)
  })

  it('converts exec seconds to milliseconds', () => {
    expect(backgroundTimeoutMsFromSeconds(600)).toBe(600_000)
    expect(backgroundTimeoutMsFromSeconds('90')).toBe(90_000)
    expect(backgroundTimeoutMsFromSeconds(0)).toBeUndefined()
    expect(backgroundTimeoutMsFromSeconds(-5)).toBeUndefined()
    expect(backgroundTimeoutMsFromSeconds('nope')).toBeUndefined()
  })

  it('formats elapsed durations compactly', () => {
    expect(formatBackgroundDuration(0)).toBe('0s')
    expect(formatBackgroundDuration(59_900)).toBe('59s')
    expect(formatBackgroundDuration(60_000)).toBe('1m')
    expect(formatBackgroundDuration(125_000)).toBe('2m 5s')
    expect(formatBackgroundDuration(3_660_000)).toBe('1h 1m')
    expect(formatBackgroundDuration(7_200_000)).toBe('2h')
  })
})

describe('background start note + state block elapsed', () => {
  it('mentions the optional wall-clock limit only when a timeout is set', () => {
    const withLimit = backgroundStartNote(42, 'started', 600_000)
    expect(withLimit).toContain('Background process started: pid=42')
    expect(withLimit).toContain('Wall-clock limit: killed automatically after 10m if still running')
    expect(withLimit).toContain('you still receive the exit notification')
    const without = backgroundStartNote(42, 'started')
    expect(without).not.toContain('Wall-clock limit')
    const promoted = backgroundStartNote(42, 'promoted')
    expect(promoted).toContain('Moved to background by the user: pid=42')
  })

  it('renders elapsed running time when startedAt is known and warns about stuck jobs', () => {
    const now = 1_000_000
    const text = buildRunningBackgroundTasksSection([
      { pid: 7, name: 'pytest', startedAt: now - 125_000 },
      { pid: 8, name: 'legacy' },
    ], now)
    expect(text).toContain('## Background Tasks (running)')
    expect(text).toContain('do not assume their outcome')
    expect(text).toContain('If one has run much longer than expected')
    expect(text).toContain('pid=7 `pytest` · running 2m 5s')
    expect(text).toContain('pid=8 `legacy` — still running')
  })
})

describe('background visibility + timeout wiring', () => {
  it('engine merges main-side ownership table (execList) with the engine ledger, keeping execAlive fallback', () => {
    const engine = src('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('const listed = await host.execList()')
    expect(engine).toContain('if (!row.alive) continue')
    expect(engine).toMatch(/startedAt:\s*row\.startedAt/)
    expect(engine).toContain('getHost().execAlive(pid)')
    expect(engine).toContain('runningBackgroundTasks')
  })

  it('main terminal arms a cleaned-up wall-clock timer only when timeoutMs is supplied', () => {
    const terminal = src('src/main/services/terminal.ts')
    expect(terminal).toContain(
      'export async function svcExecuteBackground(command: string, cwd?: string, shellKey?: string, name?: string, timeoutMs?: number)',
    )
    expect(terminal).toContain('const wallLimitMs = normalizeBackgroundTimeoutMs(timeoutMs)')
    expect(terminal).toContain('entry.backgroundTimer = setTimeout(() => {')
    expect(terminal).toContain('background wall-clock limit: killed after')
    expect(terminal).toContain('terminateWithEscalation(entry)')
    expect(terminal).toContain('entry.backgroundTimer.unref?.()')
    expect(terminal.split('clearTimeout(entry.backgroundTimer)').length - 1).toBeGreaterThanOrEqual(2)
  })

  it('host/bridge/exec dispatchers and script service forward timeoutMs', () => {
    expect(src('src/shared/types/electron-bridge.ts')).toContain(
      'executeBackground: (command: string, cwd?: string, shellKey?: string, name?: string, timeoutMs?: number) => Promise<{ pid: number }>',
    )
    expect(src('src/main/agent/main-host.ts')).toContain(
      'executeBackground: async (command, cwd, shellKey, name, timeoutMs) => svcExecuteBackground(command, cwd, shellKey, name, timeoutMs)',
    )
    const domain = src('src/renderer/src/agent/executors/domain-tools.ts')
    expect(domain).toContain('backgroundTimeoutMsFromSeconds(t.input.timeout)')
    expect(domain).toContain('getHost().executeBackground(command, cwd || undefined, ex.opts.conversationId, typeof t.input?.name === \'string\' ? t.input.name : undefined, bgTimeoutMs)')
    expect(backgroundTimeoutMsFromSeconds(undefined)).toBeUndefined()
    const flow = src('src/renderer/src/agent/engine/execution-flow.ts')
    expect(flow).toContain('backgroundTimeoutMsFromSeconds(targetBlock.input.timeout)')
    expect(flow).toContain('backgroundStartNote(pid, \'started\', bgTimeoutMs)')
    const facade = src('src/main/script/facade.ts')
    expect(facade).toContain('background: async (command: string, opts?: { cwd?: string; name?: string; timeoutMs?: number })')
    expect(facade).toContain('s.executeBackground(command, opts?.cwd, opts?.name, opts?.timeoutMs)')
    expect(src('src/main/script/service.ts')).toContain(
      'executeBackground: (command, cwd, name, timeoutMs) => svcExecuteBackground(command, cwd, shellKey, name, timeoutMs)',
    )
  })

  it('tool schema and manuals teach the background timeout', () => {
    const tools = src('src/renderer/src/tools/built-in-tools.ts')
    expect(tools).toContain('With background:true: wall-clock limit in seconds')
    expect(toolInstructions.exec).toContain('With `background: true`, `timeout` is the total wall-clock limit in seconds')
    expect(toolInstructions.script).toContain('background(cmd, { cwd?, name?, timeoutMs? })')
    expect(SCRIPT_SIGNATURES['shell.background'].sig).toContain('timeoutMs?')
    expect(getScriptDocument('shell')).toContain('background(command, { cwd?, name?, timeoutMs? })')
    expect(SCRIPT_SKILL_PROMPT).toContain('background(command, { cwd?, name?, timeoutMs? })')
    expect(SCRIPT_SKILL_PROMPT.endsWith('\n')).toBe(false)
  })
})
