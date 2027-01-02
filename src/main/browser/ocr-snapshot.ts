// ── OCR visual snapshot runner (canvas fallback) ──
// Captures the viewport PNG → runs the existing local OCR engine on it →
// returns structured text items in viewport CSS pixels (shared/ocr-snapshot).
// The OCR models are loaded lazily through a dynamic import so the browser
// service never pays their startup cost unless the canvas fallback is used,
// and a missing model install fails with the path named (same contract as the
// ocr tool in file-ops.ts).

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildOcrSnapshot, OCR_SNAPSHOT_MAX_ITEMS, type OcrSnapshotResult } from '../../shared/browser-client/ocr-snapshot'

export async function runOcrSnapshot(
  png: Buffer,
  viewport: { width: number; height: number },
): Promise<OcrSnapshotResult> {
  const ocr = await import('../services/ocr')
  if (!ocr.isOcrSupported()) {
    throw new Error(
      `OCR 模型未安装：${ocr.resolveModelsDir()} 下缺少 det.onnx / rec.onnx / cls.onnx / keys.txt——无法识别页面截图中的文字`,
    )
  }
  // 走独立子进程（ocr-host.ts）：推理在主线程同步跑会卡死整个应用
  const { recognizeImageInWorker } = await import('../services/ocr-host')
  // recognizeImage takes a path (sharp decodes from disk); the screenshot is
  // already in memory, so hand it a private temp file and always clean up.
  const dir = await mkdtemp(join(tmpdir(), 'pulsemind-browser-ocr-'))
  try {
    const file = join(dir, 'viewport.png')
    await writeFile(file, png)
    const result = await recognizeImageInWorker(file)
    return buildOcrSnapshot(
      result.lines,
      { width: result.originalWidth, height: result.originalHeight },
      viewport,
      { maxItems: OCR_SNAPSHOT_MAX_ITEMS },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
