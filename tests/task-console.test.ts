// ── 任务终端（2027-01-02 刀四）──
// Pure helpers + the controller's event-parking contract (the bug class the
// agent span already documents: subscribe → execute → claim), plus wiring scans.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  TASK_COMMAND_HISTORY_LIMIT,
  TASK_OUTPUT_MAX_CHARS,
  TASK_OUTPUT_MAX_LINES,
  appendTaskOutput,
  joinWorkspacePath,
  parsePackageScripts,
  parseTaskHistory,
  pushTaskHistory,
  startTaskCommand,
  type TaskBridge,
  type TaskEvent,
} from '../src/renderer/src/components/workbench/task-console'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

function makeBridge(execute: TaskBridge['executeCommand']): {
  bridge: TaskBridge
  emitOutput: (data: { processId: string; type: 'stdout' | 'stderr'; data: string }) => void
  emitExit: (data: { processId: string; code: number | null; signal: string | null }) => void
  emitError: (data: { processId: string; message: string }) => void
  subscriptions: () => number
  killCommand: ReturnType<typeof vi.fn>
} {
  const out = new Set<(d: { processId: string; type: 'stdout' | 'stderr'; data: string }) => void>()
  const exit = new Set<(d: { processId: string; code: number | null; signal: string | null }) => void>()
  const err = new Set<(d: { processId: string; message: string }) => void>()
  const killCommand = vi.fn().mockResolvedValue(undefined)
  const bridge: TaskBridge = {
    executeCommand: execute,
    killCommand,
    onTerminalOutput: (cb) => {
      out.add(cb)
      return () => out.delete(cb)
    },
    onTerminalExit: (cb) => {
      exit.add(cb)
      return () => exit.delete(cb)
    },
    onTerminalError: (cb) => {
      err.add(cb)
      return () => err.delete(cb)
    },
  }
  return {
    bridge,
    emitOutput: (d) => out.forEach((cb) => cb(d)),
    emitExit: (d) => exit.forEach((cb) => cb(d)),
    emitError: (d) => err.forEach((cb) => cb(d)),
    subscriptions: () => out.size + exit.size + err.size,
    killCommand,
  }
}

const tick = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('task console pure helpers', () => {
  it('joins workspace paths with the separator the directory already uses', () => {
    expect(joinWorkspacePath('/ws/app', 'package.json')).toBe('/ws/app/package.json')
    expect(joinWorkspacePath('/ws/app/', 'package.json')).toBe('/ws/app/package.json')
    expect(joinWorkspacePath('C:\\ws\\app', 'package.json')).toBe('C:\\ws\\app\\package.json')
    expect(joinWorkspacePath('C:\\ws\\app\\', 'package.json')).toBe('C:\\ws\\app\\package.json')
  })

  it('parses package scripts with the matching package manager and skips junk', () => {
    const raw = JSON.stringify({
      scripts: {
        dev: 'vite',
        'test:unit': 'vitest run',
        empty: '  ',
        numeric: 3,
        'bad name': 'echo nope',
      },
    })
    expect(parsePackageScripts(raw)).toEqual([
      { name: 'dev', command: 'npm run dev' },
      { name: 'test:unit', command: 'npm run test:unit' },
    ])
    expect(parsePackageScripts(JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: { dev: 'vite' } }))[0].command)
      .toBe('pnpm run dev')
    expect(parsePackageScripts(JSON.stringify({ packageManager: 'yarn@4.0.0', scripts: { dev: 'vite' } }))[0].command)
      .toBe('yarn run dev')
    expect(parsePackageScripts(JSON.stringify({ packageManager: 'bun@1.1.0', scripts: { dev: 'vite' } }))[0].command)
      .toBe('bun run dev')
  })

  it('returns no scripts for malformed / missing package.json content', () => {
    expect(parsePackageScripts(null)).toEqual([])
    expect(parsePackageScripts('{not json')).toEqual([])
    expect(parsePackageScripts('[]')).toEqual([])
    expect(parsePackageScripts(JSON.stringify({ scripts: ['dev'] }))).toEqual([])
    expect(parsePackageScripts(JSON.stringify({ name: 'x' }))).toEqual([])
  })

  it('history trims, dedupes to front, and caps at the limit', () => {
    expect(pushTaskHistory(['b', 'a'], '  c  ')).toEqual(['c', 'b', 'a'])
    expect(pushTaskHistory(['b', 'a'], 'a')).toEqual(['a', 'b'])
    expect(pushTaskHistory(['a'], '   ')).toEqual(['a'])
    const full = Array.from({ length: TASK_COMMAND_HISTORY_LIMIT }, (_, i) => `cmd-${i}`)
    const next = pushTaskHistory(full, 'new')
    expect(next).toHaveLength(TASK_COMMAND_HISTORY_LIMIT)
    expect(next[0]).toBe('new')
    expect(next).not.toContain(`cmd-${TASK_COMMAND_HISTORY_LIMIT - 1}`)
  })

  it('parseTaskHistory tolerates corrupt storage and filters non-strings', () => {
    expect(parseTaskHistory(null)).toEqual([])
    expect(parseTaskHistory('not-json')).toEqual([])
    expect(parseTaskHistory(JSON.stringify({ a: 1 }))).toEqual([])
    expect(parseTaskHistory(JSON.stringify(['a', 3, '  ', 'b']))).toEqual(['a', 'b'])
  })

  it('appendTaskOutput merges same-stream chunks and enforces both caps', () => {
    let lines = appendTaskOutput([], 'stdout', 'hello ')
    lines = appendTaskOutput(lines, 'stdout', 'world')
    expect(lines).toEqual([{ stream: 'stdout', text: 'hello world' }])
    lines = appendTaskOutput(lines, 'stderr', 'bad')
    expect(lines).toEqual([
      { stream: 'stdout', text: 'hello world' },
      { stream: 'stderr', text: 'bad' },
    ])
    const many = appendTaskOutput(
      [
        { stream: 'stdout', text: '1' },
        { stream: 'stderr', text: '2' },
        { stream: 'stdout', text: '3' },
        { stream: 'stderr', text: '4' },
      ],
      'stdout',
      '5',
      3,
    )
    expect(many).toHaveLength(3)
    expect(many.map((line) => line.text)).toEqual(['3', '4', '5'])
    const capped = appendTaskOutput([], 'stdout', 'a'.repeat(50), TASK_OUTPUT_MAX_LINES, 10)
    expect(capped[0].text).toBe('a'.repeat(10))
    const tail = appendTaskOutput([{ stream: 'stdout', text: 'a'.repeat(TASK_OUTPUT_MAX_CHARS) }], 'stdout', 'tail')
    expect(tail[0].text.length).toBe(TASK_OUTPUT_MAX_CHARS)
    expect(tail[0].text.endsWith('tail')).toBe(true)
  })
})

describe('startTaskCommand controller', () => {
  it('subscribes before executing, parks early events by pid, and streams output/exit', async () => {
    let resolveExec: (pid: string) => void = () => {}
    const executeCommand = vi.fn(
      () => new Promise<string>((resolve) => { resolveExec = resolve }),
    )
    const fake = makeBridge(executeCommand)
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, {
      command: 'npm test',
      cwd: '/ws',
      onEvent: (e) => events.push(e),
    })
    expect(fake.subscriptions()).toBe(3)
    expect(executeCommand).toHaveBeenCalledWith('npm test', '/ws')
    // Output arrives before executeCommand resolves: must be parked, not lost.
    fake.emitOutput({ processId: 'p1', type: 'stdout', data: 'early\n' })
    expect(events).toEqual([])
    resolveExec('p1')
    await tick()
    expect(handle.getProcessId()).toBe('p1')
    expect(events).toEqual([{ type: 'output', stream: 'stdout', data: 'early\n' }])
    // Foreign process events are ignored.
    fake.emitOutput({ processId: 'other', type: 'stderr', data: 'nope' })
    fake.emitError({ processId: 'other', message: 'nope' })
    fake.emitOutput({ processId: 'p1', type: 'stderr', data: 'late' })
    fake.emitExit({ processId: 'p1', code: 1, signal: null })
    expect(events).toEqual([
      { type: 'output', stream: 'stdout', data: 'early\n' },
      { type: 'output', stream: 'stderr', data: 'late' },
      { type: 'exit', code: 1, signal: null, stopped: false },
    ])
    await expect(handle.finished).resolves.toEqual({ code: 1, signal: null, stopped: false })
  })

  it('stop kills a claimed pid and marks the exit as stopped', async () => {
    const fake = makeBridge(vi.fn().mockResolvedValue('p1'))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'sleep 9', cwd: '/ws', onEvent: (e) => events.push(e) })
    await tick()
    await handle.stop()
    expect(fake.killCommand).toHaveBeenCalledWith('p1')
    fake.emitExit({ processId: 'p1', code: null, signal: 'SIGTERM' })
    expect(events).toEqual([{ type: 'exit', code: null, signal: 'SIGTERM', stopped: true }])
  })

  it('stop before execute resolves kills once the pid arrives', async () => {
    let resolveExec: (pid: string) => void = () => {}
    const fake = makeBridge(vi.fn(() => new Promise<string>((resolve) => { resolveExec = resolve })))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'slow', cwd: '/ws', onEvent: (e) => events.push(e) })
    await handle.stop()
    expect(fake.killCommand).not.toHaveBeenCalled()
    resolveExec('p2')
    await tick()
    expect(fake.killCommand).toHaveBeenCalledWith('p2')
    fake.emitExit({ processId: 'p2', code: null, signal: 'SIGTERM' })
    expect(events).toEqual([{ type: 'exit', code: null, signal: 'SIGTERM', stopped: true }])
  })

  it('execute rejection (declined dialog) reports error and settles null', async () => {
    const fake = makeBridge(vi.fn().mockRejectedValue(new Error('Execution declined by the user')))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'rm -rf /', cwd: '/ws', onEvent: (e) => events.push(e) })
    await tick()
    expect(events).toEqual([{ type: 'error', message: 'Execution declined by the user' }])
    await expect(handle.finished).resolves.toBeNull()
  })

  it('synchronous throw from executeCommand is surfaced as an error', async () => {
    const fake = makeBridge(vi.fn(() => { throw 'nope' }))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'x', cwd: '/ws', onEvent: (e) => events.push(e) })
    await tick()
    expect(events).toEqual([{ type: 'error', message: 'nope' }])
    await expect(handle.finished).resolves.toBeNull()
  })

  it('dispose unsubscribes and never leaks a late spawn', async () => {
    let resolveExec: (pid: string) => void = () => {}
    const fake = makeBridge(vi.fn(() => new Promise<string>((resolve) => { resolveExec = resolve })))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'x', cwd: '/ws', onEvent: (e) => events.push(e) })
    handle.dispose()
    expect(fake.subscriptions()).toBe(0)
    resolveExec('late-pid')
    await tick()
    expect(fake.killCommand).toHaveBeenCalledWith('late-pid')
    expect(events).toEqual([])
  })

  it('error events mid-run pass through without ending the stream', async () => {
    const fake = makeBridge(vi.fn().mockResolvedValue('p3'))
    const events: TaskEvent[] = []
    const handle = startTaskCommand(fake.bridge, { command: 'x', cwd: '/ws', onEvent: (e) => events.push(e) })
    await tick()
    fake.emitError({ processId: 'p3', message: 'spawn failed' })
    fake.emitExit({ processId: 'p3', code: null, signal: 'SIGTERM' })
    expect(events).toEqual([
      { type: 'error', message: 'spawn failed' },
      { type: 'exit', code: null, signal: 'SIGTERM', stopped: false },
    ])
    await expect(handle.finished).resolves.toEqual({ code: null, signal: 'SIGTERM', stopped: false })
  })
})

describe('task panel wiring', () => {
  const PANEL = read('src/renderer/src/components/workbench/TaskPanel.tsx')
  const PANE = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
  const ZH = read('src/renderer/src/i18n/locales/zh.ts')
  const EN = read('src/renderer/src/i18n/locales/en.ts')

  it('WorkspacePane renders the panel below the workspace row whenever a workspace exists', () => {
    expect(PANE).toContain("from './TaskPanel'")
    expect(PANE).toContain('{workspaceDir && <TaskPanel workspaceDir={workspaceDir} />}')
  })

  it('TaskPanel runs through the shared controller (existing confirmed IPC), not a new channel', () => {
    expect(PANEL).toContain('startTaskCommand(bridge')
    expect(PANEL).toContain('cwd: workspaceDir')
    expect(PANEL).toContain('readFile(joinWorkspacePath(workspaceDir, \'package.json\'))')
    expect(PANEL).toContain('data-pm-task-panel')
    expect(PANEL).toContain('data-pm-task-input')
    expect(PANEL).toContain('data-pm-task-run')
    expect(PANEL).toContain('data-pm-task-stop')
    expect(PANEL).toContain('data-pm-task-clear')
    expect(PANEL).toContain('data-pm-task-output')
    expect(PANEL).not.toContain('execCommandSync')
    expect(PANEL).not.toContain('ipcRenderer')
  })

  it('panel strings live in both locales (no hardcoded Chinese)', () => {
    for (const key of [
      'taskPanel.title',
      'taskPanel.run',
      'taskPanel.runHint',
      'taskPanel.stop',
      'taskPanel.clear',
      'taskPanel.placeholder',
      'taskPanel.empty',
      'taskPanel.running',
      'taskPanel.done',
      'taskPanel.failed',
      'taskPanel.failedCode',
      'taskPanel.cancelled',
      'taskPanel.error',
    ]) {
      expect(PANEL).toContain(key)
    }
    for (const locale of [ZH, EN]) {
      expect(locale).toContain('taskPanel: {')
      for (const key of ['title:', 'run:', 'runHint:', 'stop:', 'clear:', 'placeholder:', 'empty:', 'running:', 'done:', 'failed:', 'failedCode:', 'cancelled:', 'error:']) {
        expect(locale).toContain(key)
      }
    }
    expect(PANEL).not.toContain("'终端'")
    expect(PANEL).not.toContain("'运行中…'")
  })
})
