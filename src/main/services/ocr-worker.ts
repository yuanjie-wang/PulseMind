/**
 * OCR 推理子进程入口（fork IPC，与 ocr-host.ts 配对，2027-01-02 卡死修复）。
 *
 * 主进程里调 recognizeImage 会让 ORT WASM 同步占满主线程（onnxruntime-web 的
 * Node 构建不支持 env.wasm.proxy，实测 proxy=true 照样阻塞），整段推理期间
 * Electron 主进程事件循环停摆——窗口/ IPC /流式全卡死。这里把识别整块搬到
 * forked 子进程：主进程只发请求收结果，子进程里加载 sharp / onnxruntime-web /
 * 三套模型并跑推理。协议只有两种消息：
 *   { id, type: 'recognize', filePath, opts } → { id, ok, result | error }
 *   { type: 'shutdown' }                      → 释放会话后退出
 * 模型/ORT 路径由宿主经 PULSEMIND_OCR_MODELS / PULSEMIND_ORT_WEB 注入（fork 子
 * 进程的 resourcesPath 可能是 Electron Helper 的 Resources，不能假定与主进程相同）。
 */

import { disposeOcr, recognizeImage, type OcrCallOptions } from './ocr'

interface RecognizeRequest {
  id: number
  type: 'recognize'
  filePath: string
  opts?: OcrCallOptions
}

interface ShutdownRequest {
  type: 'shutdown'
}

type WorkerRequest = RecognizeRequest | ShutdownRequest

/** 子进程可能在退出路径上（IPC 已断）——发送失败不再抛到外面 */
function reply (message: unknown): void {
  try {
    process.send?.(message)
  } catch {
    /* 父进程已走，消息丢了也无所谓 */
  }
}

async function handleRecognize (msg: RecognizeRequest): Promise<void> {
  try {
    const result = await recognizeImage(msg.filePath, msg.opts ?? {})
    reply({ id: msg.id, ok: true, result })
  } catch (err) {
    reply({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return
  const msg = raw as WorkerRequest
  if (msg.type === 'shutdown') {
    void disposeOcr().catch(() => undefined).finally(() => process.exit(0))
    return
  }
  if (msg.type !== 'recognize' || typeof msg.id !== 'number' || typeof msg.filePath !== 'string') return
  // 并发请求由 recognizeImage 内部的 enqueueInference 串行化，这里按到达序投递即可
  void handleRecognize(msg)
})

// 父进程消失（IPC 通道断开）时不要留成孤儿进程
process.on('disconnect', () => process.exit(0))
