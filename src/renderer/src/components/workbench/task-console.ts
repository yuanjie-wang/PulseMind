// ── Task console controller（2027-01-02 刀四）──
// One command runner over the existing renderer terminal IPC: renderer-originated
// execution keeps its native confirmation gate in main, while events are parked
// by processId until `executeCommand` resolves (subscribe → execute → claim,
// same contract as agent/terminal-span.ts). Pure helpers stay dependency-free so
// the panel, tests and probes share one behavior.

export interface TaskOutputEvent {
  processId: string
  type: 'stdout' | 'stderr'
  data: string
}

export interface TaskExitEvent {
  processId: string
  code: number | null
  signal: string | null
}

export interface TaskErrorEvent {
  processId: string
  message: string
}

/** Structural subset of window.electronAPI (keeps this module testable). */
export interface TaskBridge {
  executeCommand: (command: string, cwd?: string, timeoutMs?: number) => Promise<string>
  killCommand: (processId: string) => Promise<void>
  onTerminalOutput: (callback: (data: TaskOutputEvent) => void) => () => void
  onTerminalExit: (callback: (data: TaskExitEvent) => void) => () => void
  onTerminalError: (callback: (data: TaskErrorEvent) => void) => () => void
}

export type TaskOutputStream = 'stdout' | 'stderr' | 'system'

export interface TaskOutputLine {
  stream: TaskOutputStream
  text: string
}

export interface TaskExitInfo {
  code: number | null
  signal: string | null
  /** True when stop() was called before the process exited. */
  stopped: boolean
}

export type TaskEvent =
  | { type: 'output'; stream: 'stdout' | 'stderr'; data: string }
  | (TaskExitInfo & { type: 'exit' })
  | { type: 'error'; message: string }

export interface TaskRunOptions {
  command: string
  cwd: string
  timeoutMs?: number
  onEvent: (event: TaskEvent) => void
}

export interface TaskRunHandle {
  getProcessId: () => string | null
  stop: () => Promise<void>
  dispose: () => void
  /** Resolves with the exit info, or null when executeCommand never spawned. */
  finished: Promise<TaskExitInfo | null>
}

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : typeof err === 'string' ? err : 'Failed to run command'

/** Start one renderer-originated shell command and stream its output. */
export function startTaskCommand(bridge: TaskBridge, opts: TaskRunOptions): TaskRunHandle {
  let pid: string | null = null
  let disposed = false
  let settled = false
  let stopRequested = false
  let killSent = false
  const parked: Array<{ processId: string; play: () => void }> = []
  let resolveFinished: (info: TaskExitInfo | null) => void = () => {}
  const finished = new Promise<TaskExitInfo | null>((resolve) => {
    resolveFinished = resolve
  })

  const emit = (event: TaskEvent): void => {
    if (disposed) return
    opts.onEvent(event)
  }

  const finish = (info: TaskExitInfo): void => {
    if (settled) return
    settled = true
    emit({ type: 'exit', ...info })
    resolveFinished(info)
  }

  const admit = (eventPid: string | undefined, play: () => void): void => {
    if (disposed) return
    const id = eventPid ?? ''
    if (pid === null) {
      parked.push({ processId: id, play })
      return
    }
    if (id !== pid) return
    play()
  }

  const unsubs: Array<() => void> = [
    bridge.onTerminalOutput((data) =>
      admit(data.processId, () => emit({ type: 'output', stream: data.type, data: data.data })),
    ),
    bridge.onTerminalExit((data) =>
      admit(data.processId, () => finish({ code: data.code, signal: data.signal, stopped: stopRequested })),
    ),
    bridge.onTerminalError((data) => admit(data.processId, () => emit({ type: 'error', message: data.message }))),
  ]

  const kill = (): void => {
    if (killSent || !pid) return
    killSent = true
    void bridge.killCommand(pid).catch(() => {})
  }

  let execPromise: Promise<string>
  try {
    execPromise = Promise.resolve(
      opts.timeoutMs === undefined
        ? bridge.executeCommand(opts.command, opts.cwd)
        : bridge.executeCommand(opts.command, opts.cwd, opts.timeoutMs),
    )
  } catch (err) {
    execPromise = Promise.reject(err)
  }
  execPromise.then(
    (resolvedPid) => {
      if (disposed) {
        // Panel unmounted before the spawn resolved: never leave an orphan.
        if (resolvedPid) void bridge.killCommand(resolvedPid).catch(() => {})
        return
      }
      pid = resolvedPid
      const mine = parked.filter((entry) => entry.processId === pid)
      parked.length = 0
      for (const entry of mine) entry.play()
      if (stopRequested) kill()
    },
    (err) => {
      if (disposed) return
      emit({ type: 'error', message: errorMessage(err) })
      if (!settled) {
        settled = true
        resolveFinished(null)
      }
    },
  )

  return {
    getProcessId: () => pid,
    stop: () => {
      stopRequested = true
      kill()
      return Promise.resolve()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      parked.length = 0
      for (const unsub of unsubs) {
        try {
          unsub()
        } catch {
          /* already gone */
        }
      }
      unsubs.length = 0
    },
    finished,
  }
}

/** Join a workspace directory and a relative file name for the host OS shape
 *  the path already carries (no node:path in the sandboxed renderer). */
export function joinWorkspacePath(dir: string, name: string): string {
  if (!dir) return name
  const last = dir[dir.length - 1]
  if (last === '/' || last === '\\') return dir + name
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return dir + sep + name
}

export interface PackageScript {
  name: string
  /** Full shell command ready for the task runner. */
  command: string
}

const SAFE_SCRIPT_NAME = /^[A-Za-z0-9:@._-]+$/

function scriptCommand(packageManager: unknown, name: string): string {
  const pm = typeof packageManager === 'string' ? packageManager.split('@')[0].trim() : ''
  if (pm === 'pnpm') return `pnpm run ${name}`
  if (pm === 'yarn') return `yarn run ${name}`
  if (pm === 'bun') return `bun run ${name}`
  return `npm run ${name}`
}

/** Parse package.json text into quick-run script entries. Returns [] on any
 *  malformed input or when no scripts exist (silent, panel just shows none). */
export function parsePackageScripts(raw: string | null | undefined): PackageScript[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const record = parsed as Record<string, unknown>
  const scripts = record.scripts
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return []
  const out: PackageScript[] = []
  for (const [name, value] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof value !== 'string' || !value.trim()) continue
    if (!SAFE_SCRIPT_NAME.test(name)) continue
    out.push({ name, command: scriptCommand(record.packageManager, name) })
  }
  return out
}

export const TASK_PANEL_OPEN_STORAGE_KEY = 'pulsemind-task-panel-open'
export const TASK_HISTORY_STORAGE_KEY = 'pulsemind-task-history'
export const TASK_COMMAND_HISTORY_LIMIT = 20

/** Pure history update: trim, dedupe (most recent first), cap at limit. */
export function pushTaskHistory(history: readonly string[], command: string, limit = TASK_COMMAND_HISTORY_LIMIT): string[] {
  const trimmed = command.trim()
  if (!trimmed) return [...history]
  return [trimmed, ...history.filter((entry) => entry !== trimmed)].slice(0, limit)
}

export function parseTaskHistory(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .slice(0, TASK_COMMAND_HISTORY_LIMIT)
  } catch {
    return []
  }
}

export const TASK_OUTPUT_MAX_LINES = 400
export const TASK_OUTPUT_MAX_CHARS = 200_000

/** Append one output chunk while capping memory: same-stream chunks merge into
 *  the last line, then oldest lines drop until both caps hold. */
export function appendTaskOutput(
  lines: readonly TaskOutputLine[],
  stream: TaskOutputStream,
  data: string,
  maxLines = TASK_OUTPUT_MAX_LINES,
  maxChars = TASK_OUTPUT_MAX_CHARS,
): TaskOutputLine[] {
  if (!data) return [...lines]
  const next = [...lines]
  const last = next[next.length - 1]
  if (last && last.stream === stream) next[next.length - 1] = { stream, text: last.text + data }
  else next.push({ stream, text: data })
  while (next.length > maxLines) next.shift()
  let total = 0
  for (const line of next) total += line.text.length
  while (total > maxChars && next.length > 1) {
    const dropped = next.shift() as TaskOutputLine
    total -= dropped.text.length
  }
  if (total > maxChars && next.length === 1) {
    const only = next[0]
    next[0] = { stream: only.stream, text: only.text.slice(only.text.length - maxChars) }
  }
  return next
}
