// ── OCR visual snapshot (canvas fallback) ──
// The ARIA snapshot is blind to pixels: a canvas app's working surface has no
// roles, no names, no refs. This turns ONE viewport screenshot into a
// structured element list — text + score + box + click-ready center — in
// VIEWPORT CSS PIXELS, so the model addresses elements through the same
// tab.mouse.click(x, y) channel instead of guessing coordinates from the
// image. Pure data shaping only (no Electron/sharp/OCR imports) so vitest can
// pin the coordinate mapping.

export interface OcrSnapshotLineInput {
  text: string
  score: number
  /** Detector box in ORIGINAL screenshot pixels (services/ocr's OcrBox). */
  box: { x0: number; y0: number; x1: number; y1: number }
}

export interface OcrSnapshotBox {
  x: number
  y: number
  width: number
  height: number
}

export interface OcrSnapshotItem {
  /** 1-based reading-order index — refer to items in prose as #1, #2 … */
  index: number
  text: string
  score: number
  /** Viewport CSS pixels — same coordinate space as tab.mouse.click. */
  box: OcrSnapshotBox
  /** Click point (box center), rounded to integer CSS pixels. */
  center: { x: number; y: number }
}

export interface OcrSnapshotResult {
  items: OcrSnapshotItem[]
  /** page viewport CSS size measured when the screenshot was taken */
  viewport: { width: number; height: number }
  /** screenshot pixel size (OCR box coordinate space) */
  image: { width: number; height: number }
  coordinateSpace: 'viewport-css'
  totalLines: number
  truncated: boolean
  note?: string
}

export const OCR_SNAPSHOT_MAX_ITEMS = 200

const pos = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))

/** Map OCR lines (screenshot pixels) onto viewport CSS coordinates.
 *
 *  The screenshot is the painted visible viewport at ANY zoom/DPR: image px
 *  and viewport CSS px are proportional (a 346px-wide pane on a 2× display
 *  paints a 692px PNG whose full width is the page's CSS innerWidth). Scaling
 *  each axis by viewport/image is therefore exact for every backend; no DPR or
 *  page-zoom factor has to be known here. */
export function buildOcrSnapshot(
  lines: readonly OcrSnapshotLineInput[],
  image: { width: number; height: number },
  viewport: { width: number; height: number },
  opts: { maxItems?: number } = {},
): OcrSnapshotResult {
  const imgW = pos(image.width)
  const imgH = pos(image.height)
  const vpW = pos(viewport.width)
  const vpH = pos(viewport.height)
  const sx = imgW > 0 && vpW > 0 ? vpW / imgW : 1
  const sy = imgH > 0 && vpH > 0 ? vpH / imgH : 1
  const maxItems = Math.max(1, Math.floor(opts.maxItems ?? OCR_SNAPSHOT_MAX_ITEMS))

  const clean = lines.filter((l) => typeof l?.text === 'string' && l.text.trim().length > 0)
  const totalLines = clean.length
  const truncated = totalLines > maxItems
  const items: OcrSnapshotItem[] = clean.slice(0, maxItems).map((line, i) => {
    const b = line.box
    const x0 = clamp(pos(b?.x0), 0, imgW > 0 ? imgW : pos(b?.x0))
    const y0 = clamp(pos(b?.y0), 0, imgH > 0 ? imgH : pos(b?.y0))
    const x1 = clamp(pos(b?.x1), x0, imgW > 0 ? imgW : pos(b?.x1))
    const y1 = clamp(pos(b?.y1), y0, imgH > 0 ? imgH : pos(b?.y1))
    const x = Math.round(x0 * sx)
    const y = Math.round(y0 * sy)
    const width = Math.max(0, Math.round(x1 * sx) - x)
    const height = Math.max(0, Math.round(y1 * sy) - y)
    return {
      index: i + 1,
      text: line.text.replace(/\s+/g, ' ').trim(),
      score: Math.round(pos(line.score) * 1000) / 1000,
      box: { x, y, width, height },
      center: { x: Math.round(x + width / 2), y: Math.round(y + height / 2) },
    }
  })

  const notes: string[] = []
  if (items.length === 0) {
    notes.push('未识别到文字：页面可能不是文字型 canvas，或文字过小/对比度不足——可以直接 screenshot() 看图，或先滚动/放大再试')
  }
  if (truncated) {
    notes.push(`共识别 ${totalLines} 行，仅返回阅读顺序前 ${maxItems} 行——可滚动/换区域后再识别`)
  }
  return {
    items,
    viewport: { width: Math.round(vpW), height: Math.round(vpH) },
    image: { width: Math.round(imgW), height: Math.round(imgH) },
    coordinateSpace: 'viewport-css',
    totalLines,
    truncated,
    ...(notes.length > 0 ? { note: notes.join('；') } : {}),
  }
}
