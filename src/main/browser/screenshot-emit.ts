// ── Inline screenshot token cost (2026-12-09 刀3) ──
// One screenshot feeds TWO channels with different needs: the INLINE copy goes
// into the model (and from there into the transcript/db/dumps), the SAVED file
// is the user's artifact. Only the inline copy is recompressed — fit inside a
// 1024-long-edge box (4096 tall for fullPage captures, which are tall by
// intent) and re-encode JPEG q75. At Claude-style vision pricing that moves a
// default viewport shot from ~1.4K tokens to ~0.9K and shrinks the base64
// that rides every downstream log; the file the user asked for stays the
// untouched PNG (the docs say so, and re-encoding a user artifact is a loss
// nobody asked for). sharp failing to load degrades to the original PNG — a
// bigger honest image beats a broken tool.
import type { FacadeImage } from '../../shared/browser-client/facade'

export const INLINE_IMAGE_MAX_EDGE = 1024
export const INLINE_IMAGE_FULLPAGE_MAX_HEIGHT = 4096

/** The fit-in box for the inline copy. `fullPage` gets a taller box: a
 *  1280×20000 capture squeezed into a 1024-tall box would be unreadable. */
export function inlineImageBounds(fullPage: boolean): { width: number; height: number } {
  return { width: INLINE_IMAGE_MAX_EDGE, height: fullPage ? INLINE_IMAGE_FULLPAGE_MAX_HEIGHT : INLINE_IMAGE_MAX_EDGE }
}

async function getSharp(): Promise<typeof import('sharp').default> {
  const mod = await import('sharp')
  return (mod.default || mod) as typeof import('sharp').default
}

/** PNG bytes → the inline {mime, base64}: fit inside the bounds (never
 *  upscaled) and re-encode JPEG q75. */
export async function prepareInlineScreenshot(png: Buffer, fullPage: boolean): Promise<FacadeImage> {
  try {
    const sharp = await getSharp()
    const jpeg = await sharp(png)
      .resize({ ...inlineImageBounds(fullPage), fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer()
    return { mime: 'image/jpeg', base64: jpeg.toString('base64') }
  } catch (err) {
    console.warn(
      '[browser] inline screenshot recompress failed, emitting the original PNG:',
      err instanceof Error ? err.message : err,
    )
    return { mime: 'image/png', base64: png.toString('base64') }
  }
}
