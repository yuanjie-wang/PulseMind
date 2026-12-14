// ── HTML artifact card → JPEG export (main-process offscreen render) ──
// The chat card's iframe is a sandboxed opaque-origin frame: neither the
// renderer nor an in-frame canvas can reach its DOM (the foreignObject
// snapshot trick would also re-interpret every CSS rule the serializer
// round-trips). The main process has no such restriction — the same lever
// frame-measure uses — so the export re-renders the card's tmp html copy in
// a HIDDEN BrowserWindow, sizes the window to the document's own scroll
// size, and captures the composited page with webContents.capturePage.
// Real Chromium rendering: fonts, canvas and CSS come out exactly as the
// preview showed them.
//
// PNG → JPEG rides sharp (the same dependency file-ops/ocr use): JPEG has no
// alpha channel, so the capture is flattened onto white — the card frame's
// background is #fff by contract (HtmlArtifactCard's iframe style) — and the
// chroma subsampling is disabled (4:4:4): colored text edges survive a JPEG
// pass instead of smearing under the default 4:2:0.
//
// The window surface is dependency-injected (the FrameHost pattern) so the
// orchestration — viewport sizing loop, empty-capture retries, guards — runs
// under vitest with a scripted fake; only the factory at the bottom touches
// Electron. `backgroundThrottling: false` is load-bearing: a hidden window's
// renderer otherwise throttles painting, and capturePage would race an empty
// frame; with it off the hidden window keeps painting and the retries below
// are pure belt-and-suspenders.

import { BrowserWindow } from 'electron'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { checkFsTarget, guardFsTarget } from '../sandbox/guard'
import { resolveWritablePath } from '../services/file-ops'

export interface HtmlCardExportInput {
  /** The card's content-addressed tmp copy (persistHtmlCopy's return). */
  htmlPath: string
  /** The user-chosen save destination (the save dialog's answer). */
  destination: string
  /** Preferred viewport width (the card's rendered width) so a fragment's
   *  full-bleed layout exports at the width the user actually saw. Absent =
   *  the toolbar was in the code tab (the frame unmounted) → the default. */
  width?: number
}

export interface HtmlCardExportResult {
  success: boolean
  path?: string
  width?: number
  height?: number
  error?: string
}

/** The composited-page surface the capture needs — `NativeImage` minus
 *  everything that keeps the orchestration out of a unit test. */
export interface CaptureImage {
  isEmpty(): boolean
  toPNG(): Buffer
}

/** The minimal BrowserWindow surface the pipeline drives. */
export interface CaptureWindow {
  loadFile(path: string): Promise<void>
  executeJavaScript(code: string): Promise<unknown>
  setContentSize(width: number, height: number): void
  capturePage(): Promise<CaptureImage>
  /** The last-resort paint un-throttle: park offscreen and show without
   *  focus, forcing the compositor even where hidden-window painting fails. */
  showOffscreen(): void
  isDestroyed(): boolean
  destroy(): void
}

export interface CaptureWindowFactory {
  open(): CaptureWindow
}

/** Hardware/texture sanity cap (Chromium's raster limit sits near 16384px);
 *  a card taller than this cannot be captured honestly, so the export
 *  refuses instead of shipping a silently truncated image. */
export const CAPTURE_MAX_EDGE = 16000
export const CAPTURE_DEFAULT_WIDTH = 900
export const CAPTURE_MIN_WIDTH = 320
export const CAPTURE_MAX_WIDTH = 1600
const SETTLE_DELAYS_MS = [150, 400, 900]
const OVERALL_TIMEOUT_MS = 30_000
/** Measured scrollWidth/scrollHeight may reflow once after the viewport
 *  moves; the loop converges when a measurement reproduces the applied size.
 *  Four rounds covers every real page (two is the norm); past that the last
 *  measurement ships — a page that oscillates forever has no honest answer. */
const SIZE_ITERATION_ROUNDS = 4

export interface Viewport {
  width: number
  height: number
}

export interface MeasuredSize {
  w: number
  h: number
}

/** The card width the user saw, clamped into the sane viewport band. */
export function clampExportWidth(width: number | undefined): number {
  const w = Math.round(Number(width))
  if (!Number.isFinite(w) || w <= 0) return CAPTURE_DEFAULT_WIDTH
  return Math.min(CAPTURE_MAX_WIDTH, Math.max(CAPTURE_MIN_WIDTH, w))
}

/** The viewport loop's one step: widen when the content overflows the
 *  current width (never shrink — a fragment fills whatever it is given, so
 *  shrink "reads" as noise and would jitter the layout), take the content
 *  height once the width settled. Null = the applied viewport reproduced the
 *  measurement: capture can proceed. Heights ride the hard cap. */
export function nextViewportAfterMeasure(
  applied: Viewport,
  measured: MeasuredSize,
): Viewport | null {
  if (measured.h > CAPTURE_MAX_EDGE) {
    throw new Error(`页面高度 ${measured.h}px 超过导出上限 ${CAPTURE_MAX_EDGE}px`)
  }
  const width = Math.min(CAPTURE_MAX_EDGE, Math.max(applied.width, measured.w))
  if (width === applied.width && measured.h === applied.height) return null
  return { width, height: measured.h }
}

/** JPEG has no alpha; the destination must at least be spelled like one. */
export function ensureJpgDestination(destination: string): string {
  return /\.jpe?g$/i.test(destination) ? destination : `${destination}.jpg`
}

/** Runs inside the captured page: the document's scroll size, in CSS px. */
export function cardMeasureScript(): string {
  return `(() => {
  const el = document.documentElement
  return JSON.stringify({ w: Math.ceil(el.scrollWidth), h: Math.ceil(el.scrollHeight) })
})()`
}

async function getSharp(): Promise<typeof import('sharp').default> {
  const mod = await import('sharp')
  return (mod.default || mod) as typeof import('sharp').default
}

function parseMeasured(raw: unknown): MeasuredSize | null {
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw) as { w?: unknown; h?: unknown }
    const w = Number(parsed.w)
    const h = Number(parsed.h)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
    return { w, h }
  } catch {
    return null
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A page can hang its own load (a while-true script), and executeJavaScript
 *  has no built-in deadline — race the whole pipeline against one overall
 *  timeout so the finally below always gets to destroy the window. */
async function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}超时（${OVERALL_TIMEOUT_MS / 1000}s）`)), OVERALL_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function measureViewport(win: CaptureWindow): Promise<MeasuredSize> {
  const raw = await win.executeJavaScript(cardMeasureScript())
  const parsed = parseMeasured(raw)
  if (!parsed) throw new Error('页面尺寸测量失败')
  return parsed
}

/** Grow-then-confirm loop over the window's content size; see
 *  SIZE_ITERATION_ROUNDS for why "not converged" still ships. */
async function stabilizeViewport(win: CaptureWindow, preferredWidth: number): Promise<Viewport> {
  let applied: Viewport = { width: preferredWidth, height: 600 }
  let measured: MeasuredSize | null = null
  for (let round = 0; round < SIZE_ITERATION_ROUNDS; round++) {
    win.setContentSize(applied.width, applied.height)
    measured = await measureViewport(win)
    const next = nextViewportAfterMeasure(applied, measured)
    if (!next) return { width: applied.width, height: measured.h }
    applied = next
  }
  return { width: applied.width, height: measured?.h ?? applied.height }
}

/** capturePage on a hidden window can still come back empty (compositor
 *  races at the platform's whim); the delays give font/image decode room to
 *  finish, and the offscreen show is the guaranteed-paint fallback. */
async function captureCompositedPage(win: CaptureWindow): Promise<Buffer> {
  for (const delay of SETTLE_DELAYS_MS) {
    await sleep(delay)
    const image = await win.capturePage()
    if (image && !image.isEmpty()) return Buffer.from(image.toPNG())
  }
  win.showOffscreen()
  await sleep(300)
  const image = await win.capturePage()
  if (image && !image.isEmpty()) return Buffer.from(image.toPNG())
  throw new Error('页面渲染失败（未能捕获画面）')
}

export async function exportHtmlCardImage(
  input: HtmlCardExportInput,
  factory: CaptureWindowFactory = { open: openElectronCaptureWindow },
): Promise<HtmlCardExportResult> {
  try {
    // Both ends are guarded, like every sibling read/write IPC (svcCopyFile
    // 中2): the SOURCE is an arbitrary read, the DESTINATION an arbitrary
    // write — deny roots apply to both no matter who asked.
    const srcGuard = await checkFsTarget(input.htmlPath, 'read')
    if (!srcGuard.ok) return { success: false, error: srcGuard.reason }
    const destGuard = await guardFsTarget(input.destination, 'write')
    if (!destGuard.ok) return { success: false, error: destGuard.reason }
    const sourceInfo = await stat(srcGuard.resolved)
    if (!sourceInfo.isFile()) return { success: false, error: 'not a file' }
    const destination = ensureJpgDestination(await resolveWritablePath(input.destination))
    const preferredWidth = clampExportWidth(input.width)

    const win = factory.open()
    try {
      const png = await withTimeout(
        (async () => {
          await win.loadFile(srcGuard.resolved)
          const size = await stabilizeViewport(win, preferredWidth)
          const buffer = await captureCompositedPage(win)
          return { size, buffer }
        })(),
        '导出',
      )
      const sharp = await getSharp()
      const jpg = await sharp(png.buffer)
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
        .toBuffer()
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, jpg)
      return { success: true, path: destination, width: png.size.width, height: png.size.height }
    } finally {
      if (!win.isDestroyed()) win.destroy()
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown' }
  }
}

/** The real factory — the only line of this module that touches a live
 *  BrowserWindow. No preload by design (the page needs no bridge; the data
 *  crossing both ways rides executeJavaScript and capturePage). */
export function openElectronCaptureWindow(): CaptureWindow {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: undefined,
      // Hidden-window painting: without this the renderer throttles frames
      // and capturePage races an empty surface (module header).
      backgroundThrottling: false,
    },
  })
  return {
    loadFile: (path) => win.loadFile(path),
    executeJavaScript: (code) => win.webContents.executeJavaScript(code, false),
    setContentSize: (width, height) => win.setContentSize(width, height),
    capturePage: () => win.webContents.capturePage(),
    showOffscreen: () => {
      win.setPosition(-32000, -32000)
      win.showInactive()
    },
    isDestroyed: () => win.isDestroyed(),
    destroy: () => win.destroy(),
  }
}
