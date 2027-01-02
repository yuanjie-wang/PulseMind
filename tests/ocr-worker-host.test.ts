// OCR 推理子进程宿主（2027-01-02 应用卡死修复）：
// recognizeImage 的 ORT WASM 推理会同步占满调用线程（onnxruntime-web 的 Node
// 构建不支持 env.wasm.proxy——实测 proxy=true 仍阻塞），留在主进程就会让事件
// 循环整段停摆 20–77s（main.log 里 ocr: slow recognize 与 watchdog: main event
// loop stalled 成对出现）。这里钉的是 ocr-host 的宿主行为本身：
//  · 请求/响应往返、错误透传、并发请求按 id 归位；
//  · 子进程慢/阻塞时主进程事件循环不被拖住（这正是修复的承重断言）；
//  · 崩溃/超时只让本次识别失败并带诊断，下一次调用自动重启；
//  · 空闲回收杀掉子进程、dispose 拒绝在途请求；
//  · 模型/ORT 目录经 env 注入（fork 子进程的 resourcesPath 与主进程不同）。

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OcrWorkerHost } from '../src/main/services/ocr-host'
import { resolveModelsDir } from '../src/main/services/ocr'

const ROOT = join(__dirname, '..')
const hosts: OcrWorkerHost[] = []
const cleanup: Array<() => void> = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose().catch(() => undefined)
  for (const fn of cleanup.splice(0)) fn()
})

function makeWorkerDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pulsemind-ocr-host-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeWorker(dir: string, body: string): string {
  const p = join(dir, 'worker.js')
  writeFileSync(p, body, 'utf8')
  return p
}

function track(host: OcrWorkerHost): OcrWorkerHost {
  hosts.push(host)
  return host
}

const resultFor = (text: string) => `({ text: ${JSON.stringify(text)}, lines: [], dropped: [], width: 10, height: 10, originalWidth: 10, originalHeight: 10, detWidth: 10, detHeight: 10, ms: 1 })`

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('OcrWorkerHost', () => {
  it('round-trips a request through the worker and passes opts untouched', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => {
        process.send({
          id: m.id,
          ok: true,
          result: { text: [m.filePath, JSON.stringify(m.opts)].join('|'), lines: [], dropped: [], width: 1, height: 1, originalWidth: 1, originalHeight: 1, detWidth: 1, detHeight: 1, ms: 1 }
        })
      })`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0 }))
    const res = await host.recognize('/tmp/a.jpg', { detLimit: 1600, tile: true })
    expect(res.text).toBe('/tmp/a.jpg|{"detLimit":1600,"tile":true}')
    expect(host.pid).not.toBeNull()
    expect(host.pendingCount).toBe(0)
  })

  it('propagates the worker error message verbatim', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => process.send({ id: m.id, ok: false, error: 'ocr crop 需要四个有限数字' }))`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0 }))
    await expect(host.recognize('/tmp/a.jpg')).rejects.toThrow('ocr crop 需要四个有限数字')
  })

  it('keeps the main event loop responsive while the worker blocks synchronously', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => {
        const until = Date.now() + 300
        while (Date.now() < until) { /* simulate WASM inference blocking its own thread */ }
        process.send({ id: m.id, ok: true, result: ${resultFor('slow-but-off-main')} })
      })`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0 }))
    let last = Date.now()
    let maxDrift = 0
    const iv = setInterval(() => {
      const now = Date.now()
      const drift = now - last - 20
      if (drift > maxDrift) maxDrift = drift
      last = now
    }, 20)
    try {
      const started = Date.now()
      const res = await host.recognize('/tmp/slow.jpg')
      const took = Date.now() - started
      expect(res.text).toBe('slow-but-off-main')
      expect(took).toBeGreaterThanOrEqual(250)
      // 主线程被阻塞的话 drift 会 ≈300ms；这里应远小于该值
      expect(maxDrift).toBeLessThan(150)
    } finally {
      clearInterval(iv)
    }
  })

  it('routes concurrent responses back by request id (out-of-order replies)', async () => {
    const dir = makeWorkerDir()
    const echoWorker = writeWorker(
      dir,
      `process.on('message', (m) => {
        const delay = m.filePath.includes('slow') ? 140 : 5
        setTimeout(() => process.send({ id: m.id, ok: true, result: {
          text: m.filePath, lines: [], dropped: [], width: 1, height: 1, originalWidth: 1, originalHeight: 1, detWidth: 1, detHeight: 1, ms: 1
        } }), delay)
      })`
    )
    const host = track(new OcrWorkerHost({ workerPath: echoWorker, idleMs: 0 }))
    const slow = host.recognize('/tmp/slow.jpg')
    const fast = host.recognize('/tmp/fast.jpg')
    const [a, b] = await Promise.all([slow, fast])
    expect(a.text).toBe('/tmp/slow.jpg')
    expect(b.text).toBe('/tmp/fast.jpg')
  })

  it('worker crash rejects pending with exit code + stderr tail, and the next call respawns', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => {
        if (m.filePath === 'crash') {
          process.stderr.write('cannot load model: corrupt onnx\\n')
          process.exit(3)
        }
        process.send({ id: m.id, ok: true, result: ${resultFor('recovered')} })
      })`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0 }))
    await expect(host.recognize('crash')).rejects.toThrow(/exit code=3.*cannot load model: corrupt onnx/)
    expect(host.pid).toBeNull()
    const res = await host.recognize('ok')
    expect(res.text).toBe('recovered')
    expect(host.pid).not.toBeNull()
  })

  it('times out a hung worker, kills it, and restarts on the next request', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => {
        if (m.filePath === 'hang') return
        process.send({ id: m.id, ok: true, result: ${resultFor('after-timeout')} })
      })`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0, timeoutMs: 80 }))
    const hungPid = (await host.recognize('hang').catch((e) => e)) as Error
    expect(hungPid).toBeInstanceOf(Error)
    expect(hungPid.message).toContain('超过')
    expect(host.pid).toBeNull()
    const res = await host.recognize('ok')
    expect(res.text).toBe('after-timeout')
  })

  it('idle release kills the child process; a later call spawns a fresh one', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => process.send({ id: m.id, ok: true, result: ${resultFor('idle-ok')} }))`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 80 }))
    await host.recognize('/tmp/a.jpg')
    const firstPid = host.pid
    expect(firstPid).not.toBeNull()
    await waitFor(() => host.pid === null, 'idle release')
    await waitFor(() => !alive(firstPid as number), 'first child exit')
    await host.recognize('/tmp/b.jpg')
    expect(host.pid).not.toBeNull()
    expect(host.pid).not.toBe(firstPid)
  })

  it('dispose rejects in-flight requests and kills the child', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(dir, `process.on('message', () => { /* never reply */ })`)
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0, timeoutMs: 60_000 }))
    const pending = host.recognize('/tmp/a.jpg')
    await waitFor(() => host.pid !== null, 'child spawn')
    const pid = host.pid as number
    await host.dispose()
    await expect(pending).rejects.toThrow('OCR 子进程已关闭')
    expect(host.pid).toBeNull()
    await waitFor(() => !alive(pid), 'child kill')
  })

  it('missing worker entry rejects with a path-named error instead of hanging', async () => {
    const host = track(new OcrWorkerHost({ workerPath: join(makeWorkerDir(), 'no-such-worker.js'), idleMs: 0 }))
    await expect(host.recognize('/tmp/a.jpg')).rejects.toThrow(/OCR 子进程入口不存在/)
  })

  it('injects model/ORT directories via env (fork child resourcesPath differs from main)', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => process.send({
        id: m.id,
        ok: true,
        result: { text: [process.env.PULSEMIND_OCR_MODELS, process.env.PULSEMIND_ORT_WEB].join('||'), lines: [], dropped: [], width: 1, height: 1, originalWidth: 1, originalHeight: 1, detWidth: 1, detHeight: 1, ms: 1 }
      }))`
    )
    const host = track(new OcrWorkerHost({ workerPath, idleMs: 0 }))
    const res = await host.recognize('/tmp/a.jpg')
    const [models, ort] = res.text.split('||')
    expect(models).toBe(resolveModelsDir())
    expect(ort).toContain('onnxruntime-web')
  })

  it('explicit env overrides the resolved directories', async () => {
    const dir = makeWorkerDir()
    const workerPath = writeWorker(
      dir,
      `process.on('message', (m) => process.send({
        id: m.id,
        ok: true,
        result: { text: [process.env.PULSEMIND_OCR_MODELS, process.env.PULSEMIND_ORT_WEB].join('||'), lines: [], dropped: [], width: 1, height: 1, originalWidth: 1, originalHeight: 1, detWidth: 1, detHeight: 1, ms: 1 }
      }))`
    )
    const host = track(
      new OcrWorkerHost({
        workerPath,
        idleMs: 0,
        env: { PULSEMIND_OCR_MODELS: '/custom/models', PULSEMIND_ORT_WEB: '/custom/ort' }
      })
    )
    const res = await host.recognize('/tmp/a.jpg')
    expect(res.text).toBe('/custom/models||/custom/ort')
  })
})

describe('ocr off-main wiring', () => {
  const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

  it('build.js emits out/main/ocr-worker.js from src/main/services/ocr-worker.ts', () => {
    const build = read('scripts/build.js')
    expect(build).toContain("entryPoints: ['src/main/services/ocr-worker.ts']")
    expect(build).toContain('out/main/ocr-worker.js')
  })

  it('ocr.ts exports the ORT dir resolver for the host and keeps proxy disabled', () => {
    const ocr = read('src/main/services/ocr.ts')
    expect(ocr).toContain('export function resolveOrtWebDir')
    expect(ocr).toContain('ort.env.wasm.proxy = false')
  })

  it('ocr-host forks the worker, drains stdio, and sends both path env vars', () => {
    const host = read('src/main/services/ocr-host.ts')
    expect(host).toContain('fork(this.opts.workerPath')
    expect(host).toContain('silent: true')
    expect(host).toContain('PULSEMIND_OCR_MODELS')
    expect(host).toContain('PULSEMIND_ORT_WEB')
    expect(host).toContain('resolveModelsDir()')
    expect(host).toContain('resolveOrtWebDir()')
    expect(host).toContain('child.stdout?.resume()')
    expect(host).toContain("child.stderr.on('data'")
  })

  it('ocr-worker implements the id/ok protocol and exits when the parent IPC closes', () => {
    const worker = read('src/main/services/ocr-worker.ts')
    expect(worker).toContain('recognizeImage(')
    expect(worker).toContain('reply({ id: msg.id, ok: true, result })')
    expect(worker).toContain('ok: false, error:')
    expect(worker).toContain("process.on('disconnect', () => process.exit(0))")
  })

  it('main-process consumers route through ocr-host instead of calling recognizeImage inline', () => {
    const fileOps = read('src/main/services/file-ops.ts')
    expect(fileOps).toContain("await import('./ocr-host')")
    expect(fileOps).toContain('recognizeImageInWorker(guard.resolved, opts)')
    expect(fileOps).not.toContain('ocr.recognizeImage(')
    const snapshot = read('src/main/browser/ocr-snapshot.ts')
    expect(snapshot).toContain("await import('../services/ocr-host')")
    expect(snapshot).toContain('recognizeImageInWorker(file)')
    expect(snapshot).not.toContain('ocr.recognizeImage(')
  })
})
