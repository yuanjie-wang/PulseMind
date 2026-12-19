// ── shared placeholder hygiene scan (2026-12-19) ──
// A single detector for leftover template tokens in an edited Office file:
// `{{...}}` template variables and the common Chinese "待补充" markers. Used
// by the delivery checks of docx / pptx / xlsx — one regex, one report shape.

export const PLACEHOLDER_RE = /\{\{[^{}\n]{1,60}\}\}|【\s*待补充\s*】|\[\s*待补充\s*\]/g

/** Distinct placeholder hits across text pieces (cap 5 — a receipt line, not
 *  a dump). */
export function findPlaceholders(texts: string[]): string[] {
  const hits: string[] = []
  for (const text of texts) {
    for (const m of text.matchAll(PLACEHOLDER_RE)) {
      if (!hits.includes(m[0])) hits.push(m[0])
      if (hits.length >= 5) return hits
    }
  }
  return hits
}
