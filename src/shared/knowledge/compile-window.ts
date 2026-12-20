/** Maximum source characters sent to one compile pass. The planner prompt
 *  slices at 20K and the compiler at 30K, so a 18K window guarantees neither
 *  truncates a chunk. Large documents are compiled sequentially, one window at
 *  a time, with the previous chunk's pages fed forward as merge targets. */
export const KNOWLEDGE_COMPILE_WINDOW = 18_000
export const KNOWLEDGE_COMPILE_OVERLAP = 800

/** Split source text into bounded windows with overlap, preferring a newline
 *  boundary near the end of each window so paragraphs are less likely to be
 *  cut in half. Pure — exported for tests. */
export function splitForCompileWindows(
  content: string,
  windowChars: number = KNOWLEDGE_COMPILE_WINDOW,
  overlapChars: number = KNOWLEDGE_COMPILE_OVERLAP,
): string[] {
  if (windowChars <= 0) throw new Error('windowChars must be positive')
  if (content.length <= windowChars) return [content]
  const overlap = Math.max(0, Math.min(overlapChars, windowChars - 1))
  const chunks: string[] = []
  let start = 0
  while (start < content.length) {
    let end = Math.min(content.length, start + windowChars)
    if (end < content.length) {
      const searchFrom = start + Math.floor(windowChars * 0.75)
      const nl = content.lastIndexOf('\n', end - 1)
      if (nl >= searchFrom) end = nl + 1
    }
    chunks.push(content.slice(start, end))
    if (end >= content.length) break
    const next = end - overlap
    start = next > start ? next : end
  }
  return chunks
}
