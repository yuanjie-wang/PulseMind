/**
 * OCR 推理代理（主进程侧，2027-01-02 应用卡死修复）。
 *
 * 为什么要把 OCR 挪进独立子进程：
 *  recognizeImage 里的 ORT WASM 推理会同步占满调用线程——onnxruntime-web 的
 *  Node 构建不支持 env.wasm.proxy（实测 proxy=true 依然阻塞，定时器漂移≈整个
 *  推理时长）。在主进程直接调用时，一张 1440x2036 的试卷就足以让主进程事件
 *  循环停摆 20–77s：main.log 里 `ocr: slow recognize` 与 `watchdog: main event
 *  loop stalled` 成对出现，窗口、IPC、流式输出全部卡死。
 *
 * 形态对齐 extract-worker（fork 子进程 + IPC 协议）：主进程只转发请求，子进程
 *  （out/main/ocr-worker.js）加载 sharp / onnxruntime-web / 三套模型并推理。
 *  空闲 5 分钟后杀掉子进程把 ~200MB 内存还回去（与 ocr.ts 的会话空闲释放同周期）；
 *  子进程崩溃/超时只让本次识别失败，下次调用自动重启；主进程始终不被阻塞。
 *
 * 两条路径纪律：
 *  ① 子进程的 resourcesPath 可能是 Electron Helper 的 Resources（实测 dev 下是
 *    Electron.app/Contents/Resources），与主进程不同——所以模型/ORT 目录由主
 *    进程解析后经 env 注入（ocr.ts 的 resolve* 优先读这两个变量）；
 *  ② stdout/stderr 必须消费，否则子进程写满 64KB 管道会卡死；stderr 尾部留作
 *    崩溃现场的诊断信息。
 */

import { fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { logMain } from '../main-log'
import { resolveModelsDir, resolveOrtWebDir, type OcrCallOptions, type OcrResult } from './ocr'

/** 与 ocr.ts 的 IDLE_RELEASE_MS 对齐：会话释放的同时进程本身也退出 */
export const OCR_WORKER_IDLE_MS = 5 * 60_000
/** 单次识别上限：极端负载下实测 77s；10 分钟够用，超时按子进程挂死处理 */
export const OCR_WORKER_REQUEST_TIMEOUT_MS = 10 * 60_000
const STDERR_TAIL_MAX = 20
const STDERR_LINE_MAX = 600

export interface OcrWorkerHostOptions {
  workerPath: string
  /** 0 = 不自动回收（测试用）；缺省 OCR_WORKER_IDLE_MS */
  idleMs?: number
  timeoutMs?: number
  /** 显式覆盖子进程环境变量；缺省按主进程解析出的模型/ORT 目录注入 */
  env?: NodeJS.ProcessEnv
}

interface Pending {
  resolve: (result: OcrResult) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface WorkerReply {
  id?: unknown
  ok?: unknown
  result?: OcrResult
  error?: unknown
}

export class OcrWorkerHost {
  private child: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private stderrTail: string[] = []
  private stderrBuffer = ''
  private idleTimer: NodeJS.Timeout | null = null
  private readonly idleMs: number
  private readonly timeoutMs: number

  constructor (private readonly opts: OcrWorkerHostOptions) {
    this.idleMs = opts.idleMs ?? OCR_WORKER_IDLE_MS
    this.timeoutMs = opts.timeoutMs ?? OCR_WORKER_REQUEST_TIMEOUT_MS
  }

  get pid (): number | null {
    return this.child?.pid ?? null
  }

  get pendingCount (): number {
    return this.pending.size
  }

  recognize (filePath: string, opts: OcrCallOptions = {}): Promise<OcrResult> {
    let child: ChildProcess
    try {
      child = this.ensureChild()
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    const id = this.nextId++
    this.clearIdle()
    return new Promise<OcrResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        const err = new Error(
          `OCR 子进程超过 ${Math.round(this.timeoutMs / 1000)}s 未返回，已终止并将在下次识别时重启`
        )
        logMain('WARN', 'ocr', `worker timeout after ${this.timeoutMs}ms, killing pid=${this.child?.pid ?? '?'}`)
        this.rejectAll(err)
        this.dropChild()
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.send({ id, type: 'recognize', filePath, opts }, (sendErr) => {
          if (!sendErr) return
          const p = this.pending.get(id)
          if (!p) return
          this.pending.delete(id)
          clearTimeout(p.timer)
          p.reject(new Error(`OCR 子进程 IPC 发送失败：${sendErr.message}`))
          this.scheduleIdle()
        })
      } catch (err) {
        const p = this.pending.get(id)
        if (p) {
          this.pending.delete(id)
          clearTimeout(p.timer)
        }
        reject(err instanceof Error ? err : new Error(String(err)))
        this.scheduleIdle()
      }
    })
  }

  async dispose (): Promise<void> {
    this.clearIdle()
    if (this.pending.size > 0) this.rejectAll(new Error('OCR 子进程已关闭'))
    this.dropChild()
  }

  private ensureChild (): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child
    if (!existsSync(this.opts.workerPath)) {
      throw new Error(`OCR 子进程入口不存在：${this.opts.workerPath}（先运行构建）`)
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.opts.env ?? this.resolveChildPathEnv()) }
    const child = fork(this.opts.workerPath, [], { silent: true, env })
    this.child = child
    this.stderrTail = []
    this.stderrBuffer = ''
    // stdout/stderr 必须有人读，否则写满 64KB 管道会卡死子进程
    child.stdout?.resume()
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        this.stderrBuffer += chunk
        const lines = this.stderrBuffer.split(/\r?\n/)
        this.stderrBuffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (trimmed) this.pushStderr(trimmed)
        }
      })
    }
    child.on('message', (message) => this.onMessage(child, message))
    child.on('error', (err) => this.onChildGone(child, `error: ${err.message}`))
    child.on('exit', (code, signal) => {
      this.onChildGone(child, `exit code=${code ?? 'null'} signal=${signal ?? 'null'}`)
    })
    return child
  }

  /** fork 子进程的 resourcesPath 不可靠（见文件头），把主进程的解析结果传给它 */
  private resolveChildPathEnv (): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    try {
      env.PULSEMIND_OCR_MODELS = resolveModelsDir()
    } catch {
      /* 让子进程自己再找一次 */
    }
    try {
      env.PULSEMIND_ORT_WEB = resolveOrtWebDir()
    } catch {
      /* 让子进程自己再找一次 */
    }
    return env
  }

  private pushStderr (line: string): void {
    const clipped = line.length > STDERR_LINE_MAX ? `${line.slice(0, STDERR_LINE_MAX)}…` : line
    this.stderrTail.push(clipped)
    if (this.stderrTail.length > STDERR_TAIL_MAX) this.stderrTail.shift()
  }

  private onMessage (child: ChildProcess, raw: unknown): void {
    if (this.child !== child || !raw || typeof raw !== 'object') return
    const msg = raw as WorkerReply
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok === true && msg.result) {
      p.resolve(msg.result)
    } else {
      const reason = typeof msg.error === 'string' && msg.error ? msg.error : 'OCR 子进程返回失败但未给出原因'
      p.reject(new Error(reason))
    }
    this.scheduleIdle()
  }

  private onChildGone (child: ChildProcess, why: string): void {
    if (this.child !== child) return
    this.child = null
    this.clearIdle()
    const tail = this.stderrTail.slice(-5).join(' | ')
    if (this.pending.size > 0) {
      logMain(
        'WARN',
        'ocr',
        `worker gone while ${this.pending.size} request(s) pending: ${why}${tail ? ` stderr=${tail}` : ''}`
      )
      this.rejectAll(
        new Error(`OCR 子进程异常退出（${why}）${tail ? `：${tail}` : ''}`)
      )
    } else {
      logMain('WARN', 'ocr', `worker exited unexpectedly: ${why}${tail ? ` stderr=${tail}` : ''}`)
    }
    this.stderrTail = []
    this.stderrBuffer = ''
  }

  private rejectAll (err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  /** 主动丢弃子进程（空闲回收 / 超时）：先摘引用再 kill，exit 事件不再当崩溃处理 */
  private dropChild (): void {
    this.clearIdle()
    const child = this.child
    this.child = null
    this.stderrTail = []
    this.stderrBuffer = ''
    if (!child) return
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
  }

  private scheduleIdle (): void {
    this.clearIdle()
    if (!this.child || this.pending.size > 0 || this.idleMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.pending.size > 0) return
      this.dropChild()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdle (): void {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}

/** 打包/开发统一：worker 与主 bundle 同目录（out/main/ocr-worker.js） */
function defaultWorkerPath (): string {
  return join(__dirname, 'ocr-worker.js')
}

let defaultHost: OcrWorkerHost | null = null

export function recognizeImageInWorker (filePath: string, opts: OcrCallOptions = {}): Promise<OcrResult> {
  if (!defaultHost) defaultHost = new OcrWorkerHost({ workerPath: defaultWorkerPath() })
  return defaultHost.recognize(filePath, opts)
}

/** 应用退出/测试清理：终止默认子进程；下次调用重新拉起 */
export async function disposeOcrWorker (): Promise<void> {
  const host = defaultHost
  defaultHost = null
  if (host) await host.dispose()
}
