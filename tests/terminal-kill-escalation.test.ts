/**
 * WS5 工具一致性：空闲超时 SIGTERM → SIGKILL 升级与后台任务归属。
 * terminal.ts 依赖 Electron/SQLite，行为探针在 scripts/ 下；这里用源码接线
 * 扫描钉住四条契约（与 persistent-shell.test.ts 第 3 层同款）：
 *  - killProcess 不再被 child.killed 永久短路（force 必须能升级到 SIGKILL）；
 *  - terminateWithEscalation 统一承载 idle/前台 kill/后台 kill/收尾；
 *  - svcExecKill 与 svcExecLogs 同口径（ALS 成员或持久化 owners 表）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (): string => readFileSync(join(__dirname, '..', 'src/main/services/terminal.ts'), 'utf8')

function block(startMarker: string, endMarker: string): string {
  const s = src()
  const a = s.indexOf(startMarker)
  const b = s.indexOf(endMarker, a + startMarker.length)
  expect(a).toBeGreaterThan(-1)
  expect(b).toBeGreaterThan(a)
  return s.slice(a, b)
}

describe('terminal kill escalation', () => {
  it('killProcess guards on exit state, so a SIGTERM (child.killed) can still escalate to SIGKILL', () => {
    const body = block('function killProcess(', '/** Resolve a cross-platform home')
    expect(body).toContain('child.exitCode != null || child.signalCode != null')
    expect(body).toContain('if (child.killed && !force) return')
    expect(body).toContain("force ? 'SIGKILL' : 'SIGTERM'")
  })

  it('terminateWithEscalation sends SIGTERM then SIGKILL after the grace period', () => {
    const body = block('function terminateWithEscalation(', '/** Resolve a cross-platform home')
    expect(body).toContain('killProcess(entry)')
    expect(body).toContain('KILL_ESCALATION_MS')
    expect(body).toContain('killProcess(entry, true)')
    expect(body).toContain('timer.unref?.()')
  })

  it('idle timeouts, foreground kill, background kill and teardown reap all escalate', () => {
    // svcExecuteCommand idle timer + output cap
    const execCmd = block('export async function svcExecuteCommand(', '/** Kill a running process by id')
    expect(execCmd).toContain('terminateWithEscalation(entry)')
    expect(execCmd).not.toContain('killProcess(entry)\n')
    // svcKillCommand
    const killCmd = block('export function svcKillCommand(', 'export async function svcExecSync(')
    expect(killCmd).toContain('terminateWithEscalation(entry)')
    expect(killCmd).not.toContain('setTimeout(() => {')
    // svcExecSync idle timer
    const execSync = block('export async function svcExecSync(', 'export function svcListBackground(')
    expect(execSync).toContain('terminateWithEscalation({ process: child } as ProcessEntry)')
    // svcExecKill + reap
    const execKill = block('export function svcExecKill(', 'export function svcIsBackgroundPidAlive(')
    expect(execKill).toContain('terminateWithEscalation(entry)')
    expect(execKill).toContain('readPidOwners()[String(pid)]?.conversationId === ctx.sessionId')
    expect(execKill).toContain('terminateWithEscalation(entry)')
  })
})
