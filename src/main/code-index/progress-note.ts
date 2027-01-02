// ── 代码符号索引：scanning 进度提示（2027-01-02 查询进度披露刀）──
//
// 纯函数：把扫描状态机快照翻成一句模型可读的进度（phase + done/total + %），
// 让 `index still building` 不再只是一个永久的布尔提示（模型能判断值不值得等）。

export type ScanPhase = 'walking' | 'scanning' | 'resolving'

export interface ScanProgressSnapshot {
  scanPhase?: ScanPhase
  filesDone: number
  filesTotal: number
}

/** 索引重建期的重试提示（测试与 service/executor 共用同一句承诺）。 */
export const INDEX_REBUILD_RETRY_HINT = 'retry in ~5s'

/** e.g. `walking workspace files` / `scanning 123/1783 files (7%)` / `resolving cross-file edges for 1783 files`。 */
export function formatScanProgress(s: ScanProgressSnapshot): string {
  const phase = s.scanPhase ?? 'walking'
  if (phase === 'scanning' && s.filesTotal > 0) {
    const done = Math.max(0, Math.min(s.filesTotal, s.filesDone))
    const pct = Math.round((done / s.filesTotal) * 100)
    return `scanning ${done}/${s.filesTotal} files (${pct}%)`
  }
  if (phase === 'scanning') return 'scanning workspace files'
  if (phase === 'resolving') {
    return s.filesTotal > 0 ? `resolving cross-file edges for ${s.filesTotal} files` : 'resolving cross-file edges'
  }
  return 'walking workspace files'
}

/** 图查询在索引仍在构建时附带的 note；rootLabel 区分多工作区。
 *  2027-01-02 Netty 反馈：重建期零行不是「不存在」——正文禁止终局措辞，这里明确
 *  说明零行不代表缺席并给出重试提示。 */
export function indexBuildingNote(rootLabel: string, s: ScanProgressSnapshot): string {
  const where = rootLabel ? ` in \`${rootLabel}\`` : ''
  return `⏳ index rebuilding${where} — workspace index still building (${formatScanProgress(s)}); results may be partial and zero rows now are NOT evidence of absence — ${INDEX_REBUILD_RETRY_HINT} or fall back to search`
}
