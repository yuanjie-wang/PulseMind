/** Pure stale check shared by the store mapper and tests. A knowledge source
 *  is stale when its original local file was modified after the mtime recorded
 *  when the raw copy was extracted. Missing mtimes (legacy rows, URL/experience
 *  sources) are never stale — we do not guess. */
export function isKnowledgeSourceStale(
  currentMtimeMs: number | null | undefined,
  recordedMtimeMs: number | null | undefined,
): boolean {
  return typeof currentMtimeMs === 'number'
    && Number.isFinite(currentMtimeMs)
    && typeof recordedMtimeMs === 'number'
    && Number.isFinite(recordedMtimeMs)
    && currentMtimeMs > recordedMtimeMs
}
