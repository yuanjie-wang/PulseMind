// ── WYSIWYG 视图态缓存（2026-12-31 快赢包）──
// 页签切换时 MarkdownWysiwyg 随 PreviewContent 卸载/重建（Milkdown 实例
// 不跨挂载）。CodeMirror 侧有 editorStateCache；这里保存「选区 + 滚动位」
// 按 path 记账，重挂载时恢复，让切回来的文件落在离开时的位置。
//
// 零导入小模块：可用纯 vitest 钉 LRU 语义（Milkdown 本体不可在 node 里导入）。

export interface WysiwygViewState {
  /** ProseMirror selection.toJSON() 的序列化形态（不透明）。 */
  selection: unknown
  scrollTop: number
}

const MAX_ENTRIES = 8
const cache = new Map<string, WysiwygViewState>()

export function rememberWysiwygViewState(path: string, state: WysiwygViewState): void {
  if (!path) return
  // 覆盖即最近使用：先删后插保证 Map 迭代序 = LRU 序。
  cache.delete(path)
  cache.set(path, state)
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function getWysiwygViewState(path: string): WysiwygViewState | undefined {
  return cache.get(path)
}

/** Test-only reset. */
export function resetWysiwygViewStateCache(): void {
  cache.clear()
}
