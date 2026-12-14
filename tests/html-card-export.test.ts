/**
 * HTML artifact card → JPEG export (2026-12-12): the capture pipeline lives in
 * main/preview/html-card-capture.ts behind an injected window surface, so the
 * orchestration — viewport sizing loop, empty-capture retries, the fs guards —
 * runs here for real (real temp files, real sharp encode), with only the
 * Chromium window scripted. The renderer-side button and the three-layer IPC
 * wiring are pinned as source scans (the card cannot mount under node-env).
 */
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { afterAll, describe, expect, it } from 'vitest'
import {
  CAPTURE_DEFAULT_WIDTH,
  CAPTURE_MAX_EDGE,
  clampExportWidth,
  ensureJpgDestination,
  exportHtmlCardImage,
  nextViewportAfterMeasure,
  type CaptureImage,
  type CaptureWindow,
} from '../src/main/preview/html-card-capture'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

/** A scripted CaptureWindow: measurements replay in order, captures come from
 *  the given PNG (optionally failing `failCaptures` times first with empty
 *  images — the hidden-window compositor race the retries exist for). */
function fakeWindow(options: {
  measurements: Array<{ w: number; h: number }>
  png?: Buffer
  failCaptures?: number
}): CaptureWindow & {
  appliedSizes: Array<[number, number]>
  captures: Array<'empty' | 'ok'>
  offscreenShown: boolean
  loadedPaths: string[]
  destroyed: boolean
} {
  let measureIdx = 0
  let captureIdx = 0
  const state = {
    appliedSizes: [] as Array<[number, number]>,
    captures: [] as Array<'empty' | 'ok'>,
    offscreenShown: false,
    loadedPaths: [] as string[],
    destroyed: false,
  }
  const png = options.png
  const win: CaptureWindow = {
    loadFile: async (path) => {
      state.loadedPaths.push(path)
    },
    executeJavaScript: async () => {
      const m = options.measurements[Math.min(measureIdx, options.measurements.length - 1)]
      measureIdx += 1
      return JSON.stringify(m)
    },
    setContentSize: (width, height) => {
      state.appliedSizes.push([width, height])
    },
    capturePage: async (): Promise<CaptureImage> => {
      const fails = options.failCaptures ?? 0
      if (captureIdx < fails) {
        captureIdx += 1
        state.captures.push('empty')
        return { isEmpty: () => true, toPNG: () => Buffer.alloc(0) }
      }
      captureIdx += 1
      state.captures.push('ok')
      return { isEmpty: () => false, toPNG: () => png ?? Buffer.alloc(0) }
    },
    showOffscreen: () => {
      state.offscreenShown = true
    },
    isDestroyed: () => state.destroyed,
    destroy: () => {
      state.destroyed = true
    },
  }
  // Live getters, not Object.assign copies — a copied `destroyed`/`offscreenShown`
  // would freeze the test's view at construction time and read stale forever.
  return Object.defineProperties(win, {
    appliedSizes: { get: () => state.appliedSizes },
    captures: { get: () => state.captures },
    offscreenShown: { get: () => state.offscreenShown },
    loadedPaths: { get: () => state.loadedPaths },
    destroyed: { get: () => state.destroyed },
  }) as CaptureWindow & typeof state
}

/** A real 1×1 PNG via sharp — the pipeline's JPEG encode is the thing under
 *  test, so the fixture must be a real decodable image. */
async function realPng(pixel: [number, number, number, number]): Promise<Buffer> {
  const mod = await import('sharp')
  const sharp = (mod.default || mod) as typeof import('sharp').default
  return sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: pixel[0], g: pixel[1], b: pixel[2], alpha: pixel[3] } },
  })
    .png()
    .toBuffer()
}

describe('capture pure helpers', () => {
  it('clampExportWidth bands the card width into the sane viewport range', () => {
    expect(clampExportWidth(undefined)).toBe(CAPTURE_DEFAULT_WIDTH)
    expect(clampExportWidth(0)).toBe(CAPTURE_DEFAULT_WIDTH)
    expect(clampExportWidth(Number.NaN)).toBe(CAPTURE_DEFAULT_WIDTH)
    expect(clampExportWidth(72.4)).toBe(320) // min band
    expect(clampExportWidth(5000)).toBe(1600) // max band
    expect(clampExportWidth(800)).toBe(800)
  })

  it('nextViewportAfterMeasure widens on overflow, takes the content height, and settles', () => {
    // Widen first (content overflowed), then the same measurement with the new
    // width applied reads as settled.
    expect(nextViewportAfterMeasure({ width: 800, height: 600 }, { w: 1200, h: 300 })).toEqual({ width: 1200, height: 300 })
    expect(nextViewportAfterMeasure({ width: 1200, height: 300 }, { w: 1200, h: 300 })).toBeNull()
    // Short content: height snaps to the measured value (scrollHeight floor is
    // the viewport height, so the second round reproduces it).
    expect(nextViewportAfterMeasure({ width: 800, height: 600 }, { w: 800, h: 420 })).toEqual({ width: 800, height: 420 })
    expect(nextViewportAfterMeasure({ width: 800, height: 420 }, { w: 800, h: 420 })).toBeNull()
    // NEVER shrinks: a fragment fills whatever it is given.
    expect(nextViewportAfterMeasure({ width: 1200, height: 300 }, { w: 900, h: 200 })).toEqual({ width: 1200, height: 200 })
  })

  it('refuses a page taller than the capture cap instead of shipping a truncated image', () => {
    expect(() => nextViewportAfterMeasure({ width: 800, height: 600 }, { w: 800, h: CAPTURE_MAX_EDGE + 1 })).toThrow(/超过导出上限/)
    expect(nextViewportAfterMeasure({ width: 800, height: 600 }, { w: 800, h: CAPTURE_MAX_EDGE })).toEqual({ width: 800, height: CAPTURE_MAX_EDGE })
  })

  it('ensureJpgDestination spells the destination like a JPEG', () => {
    expect(ensureJpgDestination('/d/pic')).toBe('/d/pic.jpg')
    expect(ensureJpgDestination('/d/pic.JPG')).toBe('/d/pic.JPG')
    expect(ensureJpgDestination('/d/pic.jpeg')).toBe('/d/pic.jpeg')
  })
})

describe('exportHtmlCardImage orchestration (scripted window, real encode)', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'pm-html-card-export-'))
  const sourceHtml = join(scratch, 'card.html')
  writeFileSync(sourceHtml, '<!doctype html><body>hi</body>')

  it('loads the tmp copy, stabilizes the viewport, captures and encodes a JPEG to the destination', async () => {
    const png = await realPng([255, 255, 255, 1])
    const win = fakeWindow({ measurements: [{ w: 800, h: 420 }, { w: 800, h: 420 }], png })
    const destination = join(scratch, 'out.jpg')
    const res = await exportHtmlCardImage({ htmlPath: sourceHtml, destination, width: 800 }, { open: () => win })
    expect(res.success).toBe(true)
    expect(res.path).toBe(destination)
    expect(res.width).toBe(800)
    expect(res.height).toBe(420)
    // The viewport loop applied BOTH sizes (the initial viewport, then the
    // measured one) and confirmed the second.
    expect(win.appliedSizes).toEqual([
      [800, 600],
      [800, 420],
    ])
    expect(win.destroyed).toBe(true)
    expect(existsSync(destination)).toBe(true)
    // JPEG magic, then real metadata: the encode path is sharp's, not a
    // renamed PNG.
    const bytes = readFileSync(destination)
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xd8)
    const mod = await import('sharp')
    const sharp = (mod.default || mod) as typeof import('sharp').default
    const meta = await sharp(destination).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBe(2)
  })

  it('widens the viewport when the content overflows and exports at the content width', async () => {
    const png = await realPng([255, 255, 255, 1])
    const win = fakeWindow({ measurements: [{ w: 1200, h: 300 }, { w: 1200, h: 300 }], png })
    const destination = join(scratch, 'wide.jpg')
    const res = await exportHtmlCardImage({ htmlPath: sourceHtml, destination, width: 800 }, { open: () => win })
    expect(res.success).toBe(true)
    expect(res.width).toBe(1200)
    expect(win.appliedSizes).toEqual([
      [800, 600],
      [1200, 300],
    ])
  })

  it('flattens alpha onto white — JPEG has no alpha channel and the card frame is #fff', async () => {
    const png = await realPng([10, 200, 30, 0]) // fully transparent pixels
    const win = fakeWindow({ measurements: [{ w: 800, h: 100 }], png })
    const destination = join(scratch, 'flat.jpg')
    const res = await exportHtmlCardImage({ htmlPath: sourceHtml, destination }, { open: () => win })
    expect(res.success).toBe(true)
    const mod = await import('sharp')
    const sharp = (mod.default || mod) as typeof import('sharp').default
    const [r, g, b] = await sharp(destination).removeAlpha().raw().toBuffer()
    expect(r).toBe(255)
    expect(g).toBe(255)
    expect(b).toBe(255)
  })

  it('retries empty captures through the settle delays and the offscreen fallback before failing', async () => {
    const png = await realPng([255, 255, 255, 1])
    // First capture comes back empty (the hidden-window compositor race);
    // the 150ms settle retry picks the real frame.
    const win = fakeWindow({ measurements: [{ w: 800, h: 100 }], png, failCaptures: 1 })
    const destination = join(scratch, 'retry.jpg')
    const res = await exportHtmlCardImage({ htmlPath: sourceHtml, destination }, { open: () => win })
    expect(res.success).toBe(true)
    expect(win.captures).toEqual(['empty', 'ok'])
    expect(win.offscreenShown).toBe(false)

    // Everything empty → the offscreen show runs, then the export refuses
    // honestly instead of writing a broken file.
    const win2 = fakeWindow({ measurements: [{ w: 800, h: 100 }], failCaptures: 99 })
    const res2 = await exportHtmlCardImage(
      { htmlPath: sourceHtml, destination: join(scratch, 'never.jpg') },
      { open: () => win2 },
    )
    expect(res2.success).toBe(false)
    expect(res2.error).toContain('未能捕获画面')
    expect(win2.offscreenShown).toBe(true)
    expect(existsSync(join(scratch, 'never.jpg'))).toBe(false)
  })

  it('guards both ends: a deny-root destination is refused before any window opens', async () => {
    const png = await realPng([255, 255, 255, 1])
    const win = fakeWindow({ measurements: [{ w: 800, h: 100 }], png })
    const res = await exportHtmlCardImage(
      { htmlPath: sourceHtml, destination: join(homedir(), '.ssh', 'evil.jpg') },
      { open: () => win },
    )
    expect(res.success).toBe(false)
    expect(res.error).toBeTruthy()
    // The refusal happened at the gate — the scripted window never opened.
    expect(win.loadedPaths).toEqual([])
    expect(win.destroyed).toBe(false)
  })

  it('a missing source file fails before any window opens', async () => {
    const png = await realPng([255, 255, 255, 1])
    const win = fakeWindow({ measurements: [{ w: 800, h: 100 }], png })
    const res = await exportHtmlCardImage(
      { htmlPath: join(scratch, 'gone.html'), destination: join(scratch, 'x.jpg') },
      { open: () => win },
    )
    expect(res.success).toBe(false)
    // The stat gate runs ahead of factory.open() — no window existed to leak.
    expect(win.loadedPaths).toEqual([])
    expect(win.destroyed).toBe(false)
  })

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
  })
})

describe('export wiring (source scans)', () => {
  const channels = read('src/shared/ipc-channels.ts')
  const handler = read('src/main/ipc/file-ops.handler.ts')
  const preload = read('src/preload/index.ts')
  const bridge = read('src/shared/types/electron-bridge.ts')
  const card = read('src/renderer/src/components/chat/HtmlArtifactCard.tsx')
  const capture = read('src/main/preview/html-card-capture.ts')

  it('the channel is declared once and consumed in all three layers', () => {
    const NAME = 'util:export-html-card-image'
    expect(channels).toContain("UTIL_EXPORT_HTML_CARD_IMAGE: 'util:export-html-card-image'")
    expect(handler).toContain('IPC_CHANNELS.UTIL_EXPORT_HTML_CARD_IMAGE')
    expect(preload).toContain('IPC_CHANNELS.UTIL_EXPORT_HTML_CARD_IMAGE')
    expect(bridge).toContain('exportHtmlCardImage')
    for (const file of [channels, handler, preload, bridge, capture]) {
      expect((file.match(new RegExp(NAME, 'g')) ?? []).length, 'each layer names its own channel').toBeLessThanOrEqual(2)
    }
  })

  it('the handler wires the capture module and the capture window is sandboxed with no preload', () => {
    expect(handler).toContain('exportHtmlCardImage(input)')
    expect(capture).toContain('sandbox: true')
    expect(capture).toContain('nodeIntegration: false')
    expect(capture).toContain('backgroundThrottling: false')
    // No preload by design — the page needs no bridge.
    expect(capture).toContain('preload: undefined')
  })

  it('the card button rides the full flow: persist → save dialog → IPC → notify', () => {
    expect(card).toContain('FileImageOutlined')
    expect(card).toContain('aria-label={t(\'htmlCard.exportImage\')}')
    expect(card).toContain('loading={exporting}')
    expect(card).toContain('showSaveDialog')
    expect(card).toContain('filters: [{ name: \'JPEG\', extensions: [\'jpg\'] }]')
    expect(card).toContain('exportHtmlCardImage({')
    expect(card).toContain('htmlPath,')
    expect(card).toContain('width: iframeRef.current?.clientWidth ?? undefined')
    expect(card).toContain("notify.success(t('htmlCard.exported'))")
    expect(card).toContain("notify.error(`${t('htmlCard.exportFailed')}")
    expect(card).toContain('reportSilentFailure(\'html-card-export\'')
  })

  it('both locales carry the export keys', () => {
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of ['exportImage', 'exported', 'exportFailed']) {
      expect(zh).toMatch(new RegExp(`htmlCard: \\{[^}]*${key}:`))
      expect(en).toMatch(new RegExp(`htmlCard: \\{[^}]*${key}:`))
    }
  })

  it('the extension panel card never grew an export button (no electronAPI there)', () => {
    const panel = read('src/extension/ui/HtmlArtifactCard.tsx')
    expect(panel).not.toContain('exportHtmlCardImage')
    expect(panel).not.toContain('FileImageOutlined')
  })
})
