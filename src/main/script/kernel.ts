// ── Script vm kernel (PLAN-code-mode M1) ──
// Every script:run-code call gets a BRAND-NEW node:vm context — no variables
// survive across calls, and state lives on the host (files, tabs, processes),
// not in JS variables. The sandbox injects three HOST objects — the facade
// (agent), emitImage, and a console — plus a handful of PURE-DATA builtins
// (TextEncoder/TextDecoder/atob/btoa/structuredClone, see ../sandbox/vm-globals)
// that touch nothing. No require/process/fs/net and no timers — the facade is
// the ONLY way the script touches the world, so the path jail, the audit trail
// and the URL whitelist all hold no matter what the script says.
//
// Brother of src/main/browser/kernel.ts (the browser({code}) tool's kernel);
// deliberately a sibling, not a shared base — the browser kernel stays
// untouched as the shipped reference (PLAN-code-mode 裁定：零回归面).

import vm from 'node:vm'
import { hintForAwaitOutsideAsync, hintForMissingGlobal, pureDataGlobals } from '../sandbox/vm-globals'
import { serializeResult } from '../../shared/browser-client/serialize'
import { BROWSER_MAX_RETURN_BYTES } from '../../shared/browser-client/protocol'
import { estimateTextTokens } from '../../renderer/src/agent/engine/context-estimate'
import type { FacadeImage } from '../../shared/browser-client/facade'

export interface ScriptRunInput {
  code: string
  timeoutMs?: number
}

/** Line delta of one script write/edit, when the facade can know it: a new
 *  file or append is all-adds; an edit's delta is the replaced text's line
 *  count (mirroring the direct edit tool). A non-append overwrite of an
 *  existing file stays absent — the old lines were never read. */
export interface ScriptLineDelta {
  added: number
  removed: number
}

/** One file the script's facade wrote or edited — the engine folds these into
 *  the session file ledger (改动着色 / 只看本会话改动) after the run settles. */
export interface ScriptWriteRecord {
  path: string
  kind: 'created' | 'modified'
  /** Present when this op's ± is knowable; absent = uncountable (sticky in
   *  the ledger and the turn deliverables card). */
  delta?: ScriptLineDelta
}

export interface ScriptRunOutput {
  /** Serialized return value of the code (JSON text; bare string stays bare). */
  result: string
  truncated: boolean
  images: FacadeImage[]
  console: string[]
  writes: ScriptWriteRecord[]
  /** Paths successfully read through agent.workspace.read during the run —
   *  execScript feeds them into the renderer's read-before-write ledger. */
  reads: string[]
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
   *  emitImage feeds the images[] out-of-band channel. opCount (2026-12-08 首
   *  用成功率刀) 供 ROI 脚注；缺席按 0（不落脚注）。 */
  create: (ctx: {
    noteWrite: (path: string, kind: ScriptWriteRecord['kind'], delta?: ScriptLineDelta) => void
    noteRead: (path: string) => void
    emitImage: (image: FacadeImage) => void
  }) => { agent: object; opCount?: () => number }
  /** 返回值超限（BROWSER_MAX_RETURN_BYTES）时的 scratch 落盘（2026-12-27）：
   *  收全量序列化文本，返回可 read 回读的绝对路径；失败返 null（marker 如实
   *  降级为「落盘失败」）。缺席 = 只裁头不留恢复路径（测试桩的旧形态）。 */
  offload?: (content: string) => Promise<string | null>
}

/** Drop writes whose files no longer exist when the script settles (2027-01-02
 *  user report「本轮改动面板列出已删除的 __verify_all__.spec.js」). A script
 *  that writes a temp spec, runs it, and `rm -f`s it in the same call produced
 *  a Writes manifest the deliverables card and the session file ledger both
 *  trusted forever — the path was gone, yet the row stayed clickable and led
 *  to 「文件不存在或已被移动」. The manifest should describe the script's net
 *  file writes, so a path already deleted by the time the script returns is
 *  not a write at all. `stillExists` is injected (the kernel stays fs-free);
 *  a throwing probe fails OPEN — never hide a real deliverable on a stat
 *  hiccup. */
export async function dropVanishedScriptWrites(
  writes: ScriptWriteRecord[],
  stillExists: (path: string) => Promise<boolean>,
): Promise<ScriptWriteRecord[]> {
  if (writes.length === 0) return writes
  const alive = await Promise.all(
    writes.map(async (write) => {
      try {
        return (await stillExists(write.path)) ? write : null
      } catch {
        return write
      }
    }),
  )
  return alive.filter((write): write is ScriptWriteRecord => write !== null)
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
    '沙盒的宿主对象只有三个：`agent`（门面，成员如下）、`emitImage(base64, mime?)`（出图）、`console`。另有一组纯数据内置：`TextEncoder` / `TextDecoder` / `atob` / `btoa` / `structuredClone`（算 UTF-8 字节数、编解码 base64 用它们；没有 Buffer）。没有 require/process/fs/net，也没有定时器——等待用 `await agent.sleep(ms)`（单次 ≤30s）。',
    '',
    ...walk(agent, 'agent.', 3),
    '',
    '各方法签名+示例：`await agent.help(\'workspace.write\')`（一域：help(\'workspace\')，全部：help()）；分域手册：`await agent.documentation()`。',
  ].join('\n')
}

/** ROI 脚注（2026-12-08 首用成功率刀）：让「打包省了多少往返」可见——模型
 *  对自己结果里的数字有反应；反过来 ops=1 的脚本如实告知「单步任务用原子工
 *  具更省」，避免 script 变成默认包装。ops=0（纯 sleep/documentation、空 code
 *  自检）不注；错误路径不注（报错本身已是教学时刻）。 */
export function roiFooter(ops: number): string {
  if (ops >= 2) return `\n\n[script] 1 次调用完成 ${ops} 个操作（省 ${ops - 1} 次独立工具往返）——同类批量/编排任务继续用 script。`
  if (ops === 1) return '\n\n[script] 本次只执行了 1 个操作——单步任务直接用原子工具（read/write/exec 等）更省。'
  return ''
}

// ── 返回值超限自动落盘（2026-12-27）──
// 旧形态：serializeResult 在 256KB 处砍尾，marker 只劝「把大输出写到文件」——
// return 之后已不可执行，且 renderer 护栏的 tmp/trunc offload 装的是被砍过的
// 文本，真尾部永久丢。现在超限时全量序列化文本交给 deps.offload 落 scratch，
// 在窗部分只留 token 预算内的头部 + 带路径的诚实 marker（renderer 护栏 4K 线
// 因此对 script 超限返回通常不再二段触发）。
/** 在窗头部的 token 预算：给同一条工具结果里的 Console（≤20 行）/ Writes 清单
 *  / ROI 脚注留 renderer 护栏（MAX_TOOL_RESULT_TOKENS 4000）的余量。 */
export const SCRIPT_RESULT_HEAD_TOKENS = 2_800

/** CJK-aware 的头部裁剪——applyToolResultBudget 的 perChar 数学
 *  （renderer/src/agent/engine/result-ingestion.ts）：估出每字符 token 密度后
 *  按预算换算字符数，中文头部因此自动比英文短。est ≤ 预算时原样返回。 */
export function clipToTokenBudget(text: string, maxTokens: number): string {
  const est = estimateTextTokens(text)
  if (est <= maxTokens) return text
  const perChar = est / text.length
  return text.slice(0, Math.max(1, Math.floor(maxTokens / perChar)))
}

export async function runScriptCode(input: ScriptRunInput, deps: ScriptKernelDeps): Promise<ScriptRunOutput> {
  // Empty code is the self-check: dump the manifest instead of erroring —
  // proactive discovery, not guess-then-read-the-error. The probe facade is
  // never invoked (the walk only reads the object graph).
  if (!input.code.trim()) {
    const probe = deps.create({ noteWrite: () => {}, noteRead: () => {}, emitImage: () => {} })
    return { result: describeScriptCapabilities(probe.agent), truncated: false, images: [], console: [], writes: [], reads: [] }
  }

  const images: FacadeImage[] = []
  const consoleLines: string[] = []
  const writes: ScriptWriteRecord[] = []
  const reads: string[] = []

  const facade = deps.create({
    noteWrite: (path, kind, delta) => writes.push(delta ? { path, kind, delta } : { path, kind }),
    noteRead: (path) => { if (!reads.includes(path)) reads.push(path) },
    emitImage: (image) => images.push(image),
  })
  const line = (...args: unknown[]) => consoleLines.push(args.map(fmt).join(' '))
  const sandbox = {
    ...pureDataGlobals(),
    agent: facade.agent,
    emitImage: (image: FacadeImage) => images.push(image),
    console: { log: line, info: line, warn: line, error: line },
  }

  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })
  const budgetMs = Math.min(Math.max(input.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS, 1_000), SCRIPT_MAX_TIMEOUT_MS)

  let value: unknown
  try {
    // Sync portion (tight loops) is bounded by the vm timeout; the awaited rest
    // by the wall-clock race below — together they make up the per-call budget.
    // Compile + sync run stay INSIDE the try: a SyntaxError in the model's code
    // (await in a non-async callback) must reach the model through the same
    // teaching-hint path as runtime errors — raw, it escapes the kernel as a
    // bare "Error: await is only valid …" with zero sandbox context
    // (2026-12-08 实报，vm.Script 在 try 外编译时编译期报错直接裸抛到 IPC).
    const script = new vm.Script(`(async () => {\n${input.code}\n})()`)
    const execution = script.runInContext(context, { timeout: SYNC_TIMEOUT_MS })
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
      reads,
      error: hintForAwaitOutsideAsync(hintForMissingGlobal(err instanceof Error ? err.message : String(err), NO_TIMER_HINT)),
    }
  }

  // 先全量序列化（不设字节帽），超限才裁——offload 文件因此装的是完整值，
  // 而不是旧形态里被 256KB 砍过的残本。
  const full = serializeResult(value, Number.MAX_SAFE_INTEGER)
  let text = full.text
  let truncated = false
  if (text.length > BROWSER_MAX_RETURN_BYTES) {
    truncated = true
    const scratchPath = deps.offload ? await deps.offload(text) : null
    const shown = clipToTokenBudget(text, SCRIPT_RESULT_HEAD_TOKENS)
    text = `${shown}\n\n…[script 返回值超限截断：显示前 ${shown.length.toLocaleString()} / ${text.length.toLocaleString()} 字符${scratchPath ? ` — 完整内容已存 ${scratchPath}（用 read 分页读回）` : ' — scratch 落盘失败（仅此摘要）'}]`
  }
  return { result: text + roiFooter(facade.opCount?.() ?? 0), truncated, images, console: consoleLines, writes, reads }
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

/** 本内核唯一的等待原语是 agent.sleep —— 定时器族报错时的教学落点。 */
const NO_TIMER_HINT = '沙盒没有定时器，需要等待就用 await agent.sleep(ms)（单次 ≤30s）'
