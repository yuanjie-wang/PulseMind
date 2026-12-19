// 刀3 (2026-12-09): the inline screenshot is the token-cost channel — it gets
// fit inside a 1024-long-edge box (4096 tall for fullPage) and re-encoded
// JPEG q75; the `save` file stays the untouched PNG. The conversion is real
// sharp here (napi — loads under plain Node, same as in the app).

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import sharp from 'sharp'
import { prepareInlineScreenshot, inlineImageBounds, INLINE_IMAGE_MAX_EDGE, INLINE_IMAGE_FULLPAGE_MAX_HEIGHT } from '../src/main/browser/screenshot-emit'

const pngOf = (width: number, height: number): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 100, b: 50 } } })
    .png()
    .toBuffer()

const dimsOf = (bytes: Buffer) => sharp(bytes).metadata()

describe('inlineImageBounds — the fit-in box', () => {
  it('viewport shots fit 1024×1024; fullPage gets the taller box', () => {
    expect(inlineImageBounds(false)).toEqual({ width: INLINE_IMAGE_MAX_EDGE, height: INLINE_IMAGE_MAX_EDGE })
    expect(inlineImageBounds(true)).toEqual({ width: INLINE_IMAGE_MAX_EDGE, height: INLINE_IMAGE_FULLPAGE_MAX_HEIGHT })
  })
})

describe('prepareInlineScreenshot — real conversion', () => {
  it('a 2000×1200 viewport PNG comes back as JPEG within the 1024 box (aspect kept)', async () => {
    const png = await pngOf(2000, 1200)
    const out = await prepareInlineScreenshot(png, false)
    expect(out.mime).toBe('image/jpeg')
    const meta = await dimsOf(Buffer.from(out.base64, 'base64'))
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBeLessThanOrEqual(INLINE_IMAGE_MAX_EDGE)
    expect(meta.height).toBeLessThanOrEqual(INLINE_IMAGE_MAX_EDGE)
    expect(meta.width! / meta.height!).toBeCloseTo(2000 / 1200, 1) // aspect preserved
  })

  it('a small PNG is never upscaled — 300×200 stays 300×200', async () => {
    const png = await pngOf(300, 200)
    const out = await prepareInlineScreenshot(png, false)
    const meta = await dimsOf(Buffer.from(out.base64, 'base64'))
    expect(meta.width).toBe(300)
    expect(meta.height).toBe(200)
  })

  it('a tall fullPage capture is capped by the 4096 height, not squeezed into 1024', async () => {
    const png = await pngOf(1000, 9000)
    const out = await prepareInlineScreenshot(png, true)
    const meta = await dimsOf(Buffer.from(out.base64, 'base64'))
    expect(meta.height).toBeLessThanOrEqual(INLINE_IMAGE_FULLPAGE_MAX_HEIGHT)
    expect(meta.height).toBeGreaterThan(1024) // the taller box actually helped
  })

  it('a fullPage flag on a viewport-size image changes nothing but the box', async () => {
    const png = await pngOf(1280, 800)
    const out = await prepareInlineScreenshot(png, true)
    expect(out.mime).toBe('image/jpeg')
    const meta = await dimsOf(Buffer.from(out.base64, 'base64'))
    expect(meta.width).toBe(1024) // downscaled by width within the taller box
  })

  it('sharp failing degrades to the original PNG (a big honest image beats a broken tool)', async () => {
    const junk = Buffer.from('not an image at all')
    const out = await prepareInlineScreenshot(junk, false)
    expect(out.mime).toBe('image/png')
    expect(out.base64).toBe(junk.toString('base64')) // byte-identical fallback
  })
})

describe('wiring — BrowserService splits the two channels', () => {
  const service = readFileSync(new URL('../src/main/browser/BrowserService.ts', import.meta.url), 'utf8')

  it('the inline copy goes through prepareInlineScreenshot; the save file keeps the original PNG bytes', () => {
    expect(service).toContain('prepareInlineScreenshot(buffer, cmd.fullPage === true)')
    expect(service).toContain('writeScreenshotFile(dest, buffer)') // `buffer` = the untouched capture
    expect(service).toContain("from './screenshot-emit'")
  })

  it('the snapshot command passes the scoped ref through to takeDomSnapshot', () => {
    expect(service).toContain('ref: (cmd as { ref?: string }).ref')
    expect(service).toContain('takeDomSnapshot(page, prev, { full:') // the scoped arm rides the same call
  })

  // ── 折叠通知（2026-12-16 回检：7 个折叠失败会话仅 1 个恢复——错误文案说
  // 「请用户切回面板」，但用户往往不在场；桌面通知把人叫回来）──
  it('the folded-pane fast-fail fires a throttled desktop notification before throwing', () => {
    // 抛错前先通知（顺序钉：通知在 throw 之前）
    expect(service).toMatch(/if \(!viewable\) \{\s*\n\s*this\.notifyPaneFolded\(\)\s*\n\s*throw new Error\(\s*\n\s*'该标签页的视口为 0×0/)
    // 节流是模块级的（BrowserService 可能每窗口一份，实例字段压不住跨实例连发）
    expect(service).toMatch(/const FOLD_NOTIFY_COOLDOWN_MS = 60_000/)
    expect(service).toMatch(/let lastFoldNotifyAt = 0/)
    expect(service).toMatch(/if \(now - lastFoldNotifyAt < FOLD_NOTIFY_COOLDOWN_MS\) return/)
    expect(service).toContain("import { notify } from '../system/notify'")
  })
})
