// ── OCR snapshot (canvas visual fallback, 2026-12-19) ──
// The ARIA tree is blind to canvas pixels. ocrSnapshot() turns one visible-
// viewport screenshot into structured items whose boxes/centers are in
// VIEWPORT CSS pixels — the same coordinate space as tab.mouse.click(x, y) —
// so the model clicks an item instead of guessing coordinates from an image.
// The pure mapping lives in shared/ (vitest can pin it); the runner lives in
// main/browser and is scanned at source level (needs real Electron + OCR
// models which plain vitest cannot load).

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { buildOcrSnapshot, OCR_SNAPSHOT_MAX_ITEMS, type OcrSnapshotLineInput } from '../src/shared/browser-client/ocr-snapshot'
import { createBrowserFacade } from '../src/shared/browser-client/facade'
import { BROWSER_API_MANIFEST } from '../src/shared/browser-client/manifest'
import type { BrowserCommand, BrowserCommandResult } from '../src/shared/browser-client/protocol'

const line = (text: string, x0: number, y0: number, x1: number, y1: number, score = 0.9): OcrSnapshotLineInput => ({
  text,
  score,
  box: { x0, y0, x1, y1 },
})

describe('buildOcrSnapshot — image pixels → viewport CSS coordinates', () => {
  it('scales each axis by viewport/image and emits click-ready centers + 1-based indexes', () => {
    // 2× DPR image of a 1000×500 CSS viewport
    const out = buildOcrSnapshot(
      [
        line('  单元格 A1  ', 100, 50, 500, 150, 0.98765),
        line('B2', 600, 200, 800, 300, 1),
      ],
      { width: 2000, height: 1000 },
      { width: 1000, height: 500 },
    )
    expect(out.coordinateSpace).toBe('viewport-css')
    expect(out.image).toEqual({ width: 2000, height: 1000 })
    expect(out.viewport).toEqual({ width: 1000, height: 500 })
    expect(out.totalLines).toBe(2)
    expect(out.truncated).toBe(false)
    expect(out.note).toBeUndefined()
    expect(out.items).toEqual([
      { index: 1, text: '单元格 A1', score: 0.988, box: { x: 50, y: 25, width: 200, height: 50 }, center: { x: 150, y: 50 } },
      { index: 2, text: 'B2', score: 1, box: { x: 300, y: 100, width: 100, height: 50 }, center: { x: 350, y: 125 } },
    ])
  })

  it('is exact for fractional app-view zoom+DPR scale (image ≠ integer multiple of viewport)', () => {
    // app-view: 1280 CSS design width painted into a 692px-wide PNG (346 DIP × 2 DPR × zoom)
    const out = buildOcrSnapshot([line('工具', 173, 86, 346, 173)], { width: 692, height: 432 }, { width: 1280, height: 800 })
    const [item] = out.items
    expect(item.box).toEqual({ x: 320, y: 159, width: 320, height: 161 })
    expect(item.center).toEqual({ x: 480, y: 240 })
  })

  it('clamps boxes to image bounds and survives malformed numbers', () => {
    const out = buildOcrSnapshot(
      [
        { text: 'edge', score: 0.5, box: { x0: -20, y0: -5, x1: 9999, y1: 9999 } },
        { text: 'inverted', score: Number.NaN, box: { x0: 400, y0: 300, x1: 200, y1: 100 } },
      ],
      { width: 400, height: 300 },
      { width: 400, height: 300 },
    )
    expect(out.items[0].box).toEqual({ x: 0, y: 0, width: 400, height: 300 })
    expect(out.items[0].center).toEqual({ x: 200, y: 150 })
    expect(out.items[1].box).toEqual({ x: 400, y: 300, width: 0, height: 0 })
    expect(out.items[1].score).toBe(0)
  })

  it('drops empty/whitespace lines before counting totalLines', () => {
    const out = buildOcrSnapshot(
      [line('', 0, 0, 10, 10), line('   ', 0, 0, 10, 10), line('ok', 0, 0, 10, 10)],
      { width: 100, height: 100 },
      { width: 100, height: 100 },
    )
    expect(out.items).toHaveLength(1)
    expect(out.totalLines).toBe(1)
    expect(out.items[0].text).toBe('ok')
  })

  it('truncates at maxItems with an honest note (and default cap is 200)', () => {
    const lines = Array.from({ length: 201 }, (_, i) => line(`row ${i + 1}`, 0, i, 10, i + 1))
    const out = buildOcrSnapshot(lines, { width: 10, height: 201 }, { width: 10, height: 201 })
    expect(OCR_SNAPSHOT_MAX_ITEMS).toBe(200)
    expect(out.items).toHaveLength(200)
    expect(out.totalLines).toBe(201)
    expect(out.truncated).toBe(true)
    expect(out.note).toContain('共识别 201 行')
    expect(out.note).toContain('前 200 行')

    const small = buildOcrSnapshot(lines.slice(0, 4), { width: 10, height: 4 }, { width: 10, height: 4 }, { maxItems: 2 })
    expect(small.items.map((i) => i.index)).toEqual([1, 2])
    expect(small.truncated).toBe(true)
  })

  it('empty recognition explains what to try next instead of returning a blank success', () => {
    const out = buildOcrSnapshot([], { width: 800, height: 600 }, { width: 800, height: 600 })
    expect(out.items).toEqual([])
    expect(out.totalLines).toBe(0)
    expect(out.truncated).toBe(false)
    expect(out.note).toContain('未识别到文字')
    expect(out.note).toContain('screenshot()')
  })

  it('falls back to 1:1 when dimensions are missing/zero (no NaN coordinates)', () => {
    const out = buildOcrSnapshot([line('x', 10, 20, 30, 40)], { width: 0, height: 0 }, { width: 0, height: 0 })
    expect(out.items[0].box).toEqual({ x: 10, y: 20, width: 20, height: 20 })
    expect(out.items[0].center).toEqual({ x: 20, y: 30 })
  })
})

describe('facade — tab.ocrSnapshot() forwards the protocol command', () => {
  it('invokes { method: ocrSnapshot, tabId } and returns the structured result verbatim', async () => {
    const commands: BrowserCommand[] = []
    const result = {
      items: [{ index: 1, text: 'A1', score: 0.9, box: { x: 1, y: 2, width: 3, height: 4 }, center: { x: 2, y: 4 } }],
      viewport: { width: 800, height: 600 },
      image: { width: 1600, height: 1200 },
      coordinateSpace: 'viewport-css' as const,
      totalLines: 1,
      truncated: false,
    }
    const facade = createBrowserFacade({
      execute: async (cmd: BrowserCommand): Promise<BrowserCommandResult> => {
        commands.push(cmd)
        if (cmd.method === 'listTabs' || cmd.method === 'newTab') return { ok: true, value: { id: 't1', url: 'https://a.com/' } }
        if (cmd.method === 'ocrSnapshot') return { ok: true, value: result }
        return { ok: true }
      },
      emitImage: () => {},
    })
    const tab = await facade.agent.browsers.tabs.new()
    const out = await tab.ocrSnapshot()
    expect(commands.at(-1)).toEqual({ method: 'ocrSnapshot', tabId: 't1' })
    expect(out).toEqual(result)
  })

  it('surfaces a failed command through unwrap', async () => {
    const facade = createBrowserFacade({
      execute: async (cmd: BrowserCommand): Promise<BrowserCommandResult> => {
        if (cmd.method === 'listTabs' || cmd.method === 'newTab') return { ok: true, value: { id: 't1', url: 'https://a.com/' } }
        if (cmd.method === 'ocrSnapshot') return { ok: false, error: { code: 'OCR_FAILED', message: 'OCR 模型未安装' } }
        return { ok: true }
      },
      emitImage: () => {},
    })
    const tab = await facade.agent.browsers.tabs.new()
    await expect(tab.ocrSnapshot()).rejects.toThrow(/OCR 模型未安装/)
  })
})

describe('wiring — protocol, manifest, service and runner', () => {
  const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

  it('protocol, facade and manifest all declare ocrSnapshot', () => {
    expect(read('src/shared/browser-client/protocol.ts')).toContain("method: 'ocrSnapshot'")
    expect(read('src/shared/browser-client/facade.ts')).toContain("ocrSnapshot: async () => (await invoke({ method: 'ocrSnapshot', tabId: id }))")
    expect(BROWSER_API_MANIFEST.objects.tab.members.ocrSnapshot).toBeDefined()
  })

  it('BrowserService runs the viewport capture + OCR and registers it as observation/geometric', () => {
    const service = read('src/main/browser/BrowserService.ts')
    expect(service).toContain("case 'ocrSnapshot'")
    expect(service).toContain('captureTabPng(entry, page, { fullPage: false })')
    expect(service).toContain('runOcrSnapshot(buffer, viewport)')
    expect(service).toContain('window.innerWidth')
    // app-view zoom/DPR goes through the shared capture helper
    expect(service).toContain('captureAppViewScreenshot(page, {')
    expect(service).toContain('view.webContents.getZoomFactor()')
    // zero viewport fails fast with the folded-pane explanation
    expect(service).toContain('视口为 0×0')
    // NOTE_VISIBLE + FRONT + VIEWPORT membership
    const noteBlock = service.slice(service.indexOf('NOTE_VISIBLE_COMMANDS'), service.indexOf('NOTE_VISIBLE_COMMANDS') + 400)
    expect(noteBlock).toContain("'ocrSnapshot'")
    const frontBlock = service.slice(service.indexOf('FRONT_COMMANDS'), service.indexOf('FRONT_COMMANDS') + 500)
    expect(frontBlock).toContain("'ocrSnapshot'")
    const viewportBlock = service.slice(service.indexOf('VIEWPORT_COMMANDS'), service.indexOf('VIEWPORT_COMMANDS') + 400)
    expect(viewportBlock).toContain("'ocrSnapshot'")
  })

  it('runner reuses the existing OCR engine lazily and cleans its temp file', () => {
    const runner = read('src/main/browser/ocr-snapshot.ts')
    expect(runner).toContain("import('../services/ocr')")
    expect(runner).toContain('isOcrSupported()')
    expect(runner).toContain('resolveModelsDir()')
    // 2027-01-02：推理改走独立子进程（ocr-host），不再在主进程里直接跑 ORT WASM
    expect(runner).toContain("import('../services/ocr-host')")
    expect(runner).toContain('recognizeImageInWorker(file)')
    expect(runner).not.toContain('ocr.recognizeImage(')
    expect(runner).toContain('buildOcrSnapshot(')
    expect(runner).toContain('rm(dir, { recursive: true, force: true })')
    expect(runner).toContain('finally')
  })
})
