// ── Script vm kernel (PLAN-code-mode M1) ──
// Every script:run-code call gets a BRAND-NEW node:vm context — no variables
// survive across calls, and state lives on the host (files, tabs, processes),
// not in JS variables. The sandbox exposes exactly three things: the facade
// (agent), emitImage, and a console. No require/process/fs/net — the facade is
// the ONLY way the script touches the world, so the path jail, the audit trail
// and the URL whitelist all hold no matter what the script says.
//
// Brother of src/main/browser/kernel.ts (the browser({code}) tool's kernel);
// deliberately a sibling, not a shared base — the browser kernel stays
// untouched as the shipped reference (PLAN-code-mode 裁定：零回归面).

import vm from 'node:vm'
import { serializeResult } from '../../shared/browser-client/serialize'
import type { FacadeImage } from '../../shared/browser-client/facade'

export interface ScriptRunInput {
  code: string
  timeoutMs?: number
}

/** One file the script's facade wrote or edited — the engine folds these into
 *  the session file ledger (改动着色 / 只看本会话改动) after the run settles. */
export interface ScriptWriteRecord {
  path: string
  kind: 'created' | 'modified'
}

export interface ScriptRunOutput {
  /** Serialized return value of the code (JSON text; bare string stays bare). */
  result: string
  truncated: boolean
  images: FacadeImage[]
  console: string[]
  writes: ScriptWriteRecord[]
  error?: string
}

export const SCRIPT_DEFAULT_TIMEOUT_MS = 120_000
export const SCRIPT_MAX_TIMEOUT_MS = 600_000
/** The vm-level timeout bounds the SYNC portion only (tight loops); the
 *  awaited rest is bounded by the wall-clock race below. */
const SYNC_TIMEOUT_MS = 10_000

/** Per-call cap on `agent.sleep` — long waits belong in the wall-clock budget,
 *  not in one sleep swallowing it whole. */
export const SCRIPT_MAX_SLEEP_MS = 30_000

export interface ScriptKernelDeps {
  /** Facade factory: builds the `agent` object graph for THIS call. The ctx is
   *  the kernel-owned side channels — noteWrite feeds the writes[] manifest,
   *  emitImage feeds the images[] out-of-band channel. */
  create: (ctx: { noteWrite: (path: string, kind: ScriptWriteRecord['kind']) => void; emitImage: (image: FacadeImage) => void }) => { agent: object }
}

/** The live capability manifest — derived by walking an ACTUAL facade instance
 *  (the browser kernel's A4-r rule: read off the object, never hand-written),
 *  so a new facade member shows up automatically and the listing cannot drift.
 *  Three levels under `agent` reach `agent.workspace.read`; per-method
 *  signatures stay in `agent.documentation()`, which the tail points at. */
export function describeScriptCapabilities(agent: object): string {
  const walk = (target: object, prefix: string, depth: number): string[] => {
    const lines: string[] = []
    for (const [name, value] of Object.entries(target)) {
      const label = `${prefix}${name}`
      if (typeof value === 'function') lines.push(`- ${label}()`)
      else if (value !== null && typeof value === 'object' && depth > 0) {
        lines.push(`- ${label}（子对象）`)
        lines.push(...walk(value, `${label}.`, depth - 1))
      } else lines.push(`- ${label}（字段）`)
    }
    return lines
  }
  return [
    '## Script sandbox — live capability manifest',
    '',
    '沙盒全局只有三个：`agent`（门面，成员如下）、`emitImage(base64, mime?)`（出图）、`console`。没有 require/process/fs/net，也没有定时器——等待用 `await agent.sleep(ms)`（单次 ≤30s）。',
    '',
    ...walk(agent, 'agent.', 3),
    '',
    '各方法签名与使用模式：`await agent.documentation()`（或 `agent.documentation.list()` / `.get(name)`）。',
  ].join('\n')
}

export async function runScriptCode(input: ScriptRunInput, deps: ScriptKernelDeps): Promise<ScriptRunOutput> {
  // Empty code is the self-check: dump the manifest instead of erroring —
  // proactive discovery, not guess-then-read-the-error. The probe facade is
  // never invoked (the walk only reads the object graph).
  if (!input.code.trim()) {
    const probe = deps.create({ noteWrite: () => {}, emitImage: () => {} })
    return { result: describeScriptCapabilities(probe.agent), truncated: false, images: [], console: [], writes: [] }
  }

  const images: FacadeImage[] = []
  const consoleLines: string[] = []
  const writes: ScriptWriteRecord[] = []

  const facade = deps.create({
    noteWrite: (path, kind) => writes.push({ path, kind }),
    emitImage: (image) => images.push(image),
  })
  const line = (...args: unknown[]) => consoleLines.push(args.map(fmt).join(' '))
  const sandbox = {
    agent: facade.agent,
    emitImage: (image: FacadeImage) => images.push(image),
    console: { log: line, info: line, warn: line, error: line },
  }

  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })
  // Sync portion (tight loops) is bounded by the vm timeout; the awaited rest
  // by the wall-clock race below — together they make up the per-call budget.
  const script = new vm.Script(`(async () => {\n${input.code}\n})()`)
  const execution = script.runInContext(context, { timeout: SYNC_TIMEOUT_MS })
  const budgetMs = Math.min(Math.max(input.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS, 1_000), SCRIPT_MAX_TIMEOUT_MS)

  let value: unknown
  try {
    value = await Promise.race([
      Promise.resolve(execution),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`脚本执行超时（${Math.round(budgetMs / 1000)}s）——把工作拆成多次调用，或用 agent.shell.exec(command, { background: true }) + execLogs 轮询长任务`)),
          budgetMs,
        ),
      ),
    ])
  } catch (err) {
    return {
      result: 'null',
      truncated: false,
      images,
      console: consoleLines,
      writes,
      error: withSleepHint(err instanceof Error ? err.message : String(err)),
    }
  }

  const { text, truncated } = serializeResult(value)
  return { result: text, truncated, images, console: consoleLines, writes }
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

/** 沙盒刻意不注入定时器（kernel 只暴露 agent/emitImage/console）；模型按
 *  惯用写法摸 setTimeout 时，报错直接指到唯一合法的等待原语。 */
const TIMER_GLOBALS = new Set([
  'setTimeout', 'setInterval', 'setImmediate',
  'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask',
])

function withSleepHint(message: string): string {
  // vm 跨 realm 传回的 ReferenceError 自带 "ReferenceError: " 前缀，两态都接。
  const missing = /^(?:[A-Za-z]+Error: )?(\w+) is not defined$/.exec(message)?.[1]
  return missing && TIMER_GLOBALS.has(missing)
    ? `${message} —— 沙盒没有定时器，需要等待就用 await agent.sleep(ms)（单次 ≤30s）`
    : message
}
