// ── 编辑器设置缓存（2027-01-02 刀三）──
//
// useAppSettings 在每次读到/写入设置时同步到这里；CodeMirrorEditor 用
// useSyncExternalStore 订阅（不依赖 SettingsProvider 上下文——探针里裸挂
// WorkspacePane 时不抛错，回落缺省值），preview-save 的保存时格式化直接
// 读 getEditorSettings()。

import { useSyncExternalStore } from 'react'
import type { EditorSettings } from '../../../shared/types/settings'

let current: EditorSettings | undefined
let cached: EditorSettings = {}
const listeners = new Set<() => void>()

export function setEditorSettings(next: EditorSettings | undefined): void {
  if (next === current) return
  current = next
  cached = next ?? {}
  for (const listener of listeners) listener()
}

export function getEditorSettings(): EditorSettings | undefined {
  return current
}

/** useSyncExternalStore 需要稳定快照：缺席时给同一个空对象。 */
export function getEditorSettingsSnapshot(): EditorSettings {
  return cached
}

export function subscribeEditorSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useEditorSettingsSnapshot(): EditorSettings {
  return useSyncExternalStore(subscribeEditorSettings, getEditorSettingsSnapshot, getEditorSettingsSnapshot)
}

/** 测试口：清空缓存。 */
export function resetEditorSettingsCacheForTests(): void {
  setEditorSettings(undefined)
}
