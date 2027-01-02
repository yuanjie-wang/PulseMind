// ── 编辑器代码操作：格式化 / 重命名 / 快速修复（2027-01-02 刀二）──
//
// 三条键盘命令 + 自动导入的公共应用层：
//   Shift-Alt-F  格式化当前文档（TS getFormattingEditsForDocument）
//   F2           重命名光标处符号（TS findRenameLocations，跨文件）
//   Mod-.        光标处诊断的快速修复（TS getCodeFixesAtPosition）
//
// 编辑应用分两半：当前文件的 TextEdit（行/列契约）直接换算成 CM 变更在
// 编辑器文档上 dispatch（未落盘草稿所有权归编辑器，不碰盘）；其它文件的
// 编辑经 codeIndexApplyEdits 交主进程落盘（走 svcWriteFile 的路径守卫 /
// 锁 / 索引钩子）。覆盖层与 definition-jump 同纪律：inline style 挂在
// .cm-editor 下，不注入 <style>（popout 各自独立）。

import { EditorView, keymap } from '@codemirror/view'
import type { Extension, Text } from '@codemirror/state'
import { usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import { getEditorSettings } from '../../stores/editorSettingsStore'
import { resolvePreviewPath } from '../../../../shared/preview/file-kind'
import { resolveCodeLang } from '../../../../shared/preview/code-lang'
import { resolveEditorSettings } from '../../../../shared/preview/editor-settings'
import { tCurrent } from '../../i18n'
import type { ApplyEditsResult, CodeActionItem, TextEdit, TextEditFile } from '../../../../shared/types/code-index'

const TS_EXTS = /\.(tsx?|jsx?|mjs|cjs)$/i

function isTsPath(path: string | null | undefined): path is string {
  return !!path && TS_EXTS.test(path)
}

// ── 纯换算（渲染端当前文档的变更）──

export interface CmChange {
  from: number
  to: number
  insert: string
}

/** 行/列契约 → 当前文档的 CM 变更（越界/重叠项跳过，按偏移升序）。 */
export function textEditsToChanges(doc: Text, edits: TextEdit[]): CmChange[] {
  if (!Array.isArray(edits) || edits.length === 0) return []
  const spans: CmChange[] = []
  for (const e of edits) {
    if (!e || typeof e.newText !== 'string') continue
    if (!Number.isFinite(e.line) || e.line < 1 || e.line > doc.lines) continue
    const startLineNo = Math.min(Math.max(Math.floor(e.line), 1), doc.lines)
    const endLineNo = Number.isFinite(e.endLine) ? Math.min(Math.max(Math.floor(e.endLine), startLineNo), doc.lines) : startLineNo
    const sl = doc.line(startLineNo)
    const el = doc.line(endLineNo)
    const from = Math.min(sl.from + Math.max(0, Math.floor(Number.isFinite(e.col) ? e.col : 0)), sl.to)
    const rawEndCol = Number.isFinite(e.endCol) ? Math.max(0, Math.floor(e.endCol)) : Number.MAX_SAFE_INTEGER
    const to = Math.min(el.from + Math.min(rawEndCol, el.length), el.to)
    if (to < from) continue
    spans.push({ from, to, insert: e.newText })
  }
  spans.sort((a, b) => a.from - b.from || a.to - b.to)
  const out: CmChange[] = []
  let lastTo = -1
  for (const s of spans) {
    if (s.from < lastTo) continue
    out.push(s)
    lastTo = s.to
  }
  return out
}

/** 路径归一（相对 → 绝对，统一斜杠、去尾斜杠）用于「当前文件 vs 其它文件」分组。 */
export function normalizeEditPath(rawPath: string, workspaceDir: string | null | undefined): string {
  const abs = resolvePreviewPath(rawPath, workspaceDir)
  let s = abs.replace(/\\/g, '/')
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

export function splitTextEditFiles(
  currentPath: string,
  workspaceDir: string | null | undefined,
  files: TextEditFile[],
): { current: TextEdit[]; others: TextEditFile[] } {
  const currentKey = normalizeEditPath(currentPath, workspaceDir)
  const current: TextEdit[] = []
  const others: TextEditFile[] = []
  for (const f of files) {
    if (!f || !Array.isArray(f.edits) || f.edits.length === 0) continue
    if (normalizeEditPath(f.path, workspaceDir) === currentKey) current.push(...f.edits)
    else others.push(f)
  }
  return { current, others }
}

/** 当前文件变更 + 其它文件落盘。当前文件走 view.dispatch（草稿留在编辑器）。 */
export async function applyFilesToView(
  view: EditorView,
  currentPath: string,
  workspaceDir: string,
  files: TextEditFile[],
): Promise<{ ok: boolean; error?: string; currentEdits: number; otherFiles: number }> {
  const { current, others } = splitTextEditFiles(currentPath, workspaceDir, files)
  const changes = textEditsToChanges(view.state.doc, current)
  if (changes.length > 0) view.dispatch({ changes })
  let error: string | undefined
  let otherFiles = 0
  if (others.length > 0) {
    try {
      const res: ApplyEditsResult = await window.electronAPI.codeIndexApplyEdits(workspaceDir, others)
      if (res && res.ok === false) error = res.error ?? 'apply failed'
      else otherFiles = others.length
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
  }
  return {
    ok: !error,
    ...(error ? { error } : {}),
    currentEdits: current.length,
    otherFiles,
  }
}

/** 已插入补全文本后，把「按插入前原文算的」导入编辑偏移映射到新文档。 */
export function shiftChangesForInsertion(changes: CmChange[], from: number, to: number, insertLen: number): CmChange[] {
  const delta = insertLen - (to - from)
  const map = (off: number): number => (off <= from ? off : off >= to ? off + delta : from)
  return changes.map((c) => ({ from: map(c.from), to: map(c.to), insert: c.insert }))
}

// ── 覆盖层（inline style，与 definition-jump 同纪律）──

const OVERLAY_BASE =
  'position:absolute;z-index:60;background:var(--pm-bg);border:1px solid var(--pm-border-strong);' +
  'border-radius:6px;box-shadow:var(--pm-shadow-pop,0 6px 24px rgba(0,0,0,.18));font-size:11px;' +
  'line-height:1.4;color:var(--pm-text);padding:4px;box-sizing:border-box;overflow:auto;' +
  'min-width:240px;width:max-content;max-width:460px;'

const ROW_BASE =
  'display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:none;background:transparent;' +
  'cursor:pointer;padding:4px 7px;border-radius:4px;font-size:11px;color:var(--pm-text);box-sizing:border-box;'

function positionOverlay(view: EditorView, pos: number, overlay: HTMLDivElement): void {
  const coords = view.coordsAtPos(pos)
  const editorRect = view.dom.getBoundingClientRect()
  if (!coords) {
    overlay.style.left = '12px'
    overlay.style.top = '12px'
    return
  }
  const margin = 8
  const visLeft = Math.max(margin, editorRect.left)
  const visRight = Math.min(window.innerWidth - margin, editorRect.right)
  const visTop = Math.max(margin, editorRect.top)
  const visBottom = Math.min(window.innerHeight - margin, editorRect.bottom)
  const visW = Math.max(120, visRight - visLeft)
  const visH = Math.max(80, visBottom - visTop)
  let rect = overlay.getBoundingClientRect()
  if (rect.width > visW) {
    const curMax = Number.parseFloat(overlay.style.maxWidth) || 460
    overlay.style.maxWidth = `${Math.max(120, Math.min(curMax, visW))}px`
    rect = overlay.getBoundingClientRect()
  }
  if (rect.height > visH) {
    overlay.style.maxHeight = `${Math.max(80, visH)}px`
    rect = overlay.getBoundingClientRect()
  }
  const ow = rect.width || overlay.offsetWidth
  const oh = rect.height || overlay.offsetHeight
  let vx = coords.left
  let vy = coords.bottom + 4
  if (vx + ow > visRight) vx = Math.max(visLeft, visRight - ow)
  if (vy + oh > visBottom) {
    const above = coords.top - 4 - oh
    vy = above >= visTop ? above : Math.max(visTop, Math.min(vy, visBottom - oh))
  }
  vx = Math.max(visLeft, Math.min(vx, Math.max(visLeft, visRight - ow)))
  vy = Math.max(visTop, Math.min(vy, Math.max(visTop, visBottom - oh)))
  overlay.style.left = `${vx - editorRect.left}px`
  overlay.style.top = `${vy - editorRect.top}px`
}

const activeHints = new WeakMap<EditorView, HTMLDivElement>()

/** 光标处瞬时提示（成/败文案），1.6s 自灭；同名视图只留最近一条。 */
function showHint(view: EditorView, pos: number, message: string): void {
  const prev = activeHints.get(view)
  if (prev?.isConnected) prev.remove()
  const overlay = document.createElement('div')
  overlay.className = 'pm-text-edit-hint'
  overlay.style.cssText =
    OVERLAY_BASE + 'min-width:0;width:auto;max-width:440px;padding:5px 9px;color:var(--pm-text-muted);white-space:nowrap;'
  overlay.textContent = message
  view.dom.appendChild(overlay)
  positionOverlay(view, pos, overlay)
  activeHints.set(view, overlay)
  setTimeout(() => {
    if (overlay.isConnected) overlay.remove()
    if (activeHints.get(view) === overlay) activeHints.delete(view)
  }, 1600)
}

/** 编辑区外点按 / 滚动即收起的公共解绑。 */
function dismissGuard(view: EditorView, overlay: HTMLElement, close: () => void): () => void {
  const onDocMouseDown = (ev: MouseEvent): void => {
    if (!overlay.isConnected) {
      document.removeEventListener('mousedown', onDocMouseDown, true)
      return
    }
    const target = ev.target as Node | null
    if (target && overlay.contains(target)) return
    close()
  }
  const onScroll = (): void => {
    if (!overlay.isConnected) {
      view.scrollDOM.removeEventListener('scroll', onScroll)
      return
    }
    close()
  }
  document.addEventListener('mousedown', onDocMouseDown, true)
  view.scrollDOM.addEventListener('scroll', onScroll)
  return () => {
    document.removeEventListener('mousedown', onDocMouseDown, true)
    view.scrollDOM.removeEventListener('scroll', onScroll)
  }
}

/** F2 重命名输入浮层：Enter 提交 / Esc 取消。 */
function showRenamePrompt(view: EditorView, pos: number, initial: string, onOk: (newName: string) => void): void {
  const overlay = document.createElement('div')
  overlay.className = 'pm-rename-prompt'
  overlay.style.cssText = OVERLAY_BASE + 'padding:7px 8px;display:flex;flex-direction:column;gap:5px;'
  const label = document.createElement('div')
  label.textContent = tCurrent('previewPane.renamePromptTitle')
  label.style.cssText = 'font-size:11px;color:var(--pm-text-muted);'
  const input = document.createElement('input')
  input.type = 'text'
  input.value = initial
  input.spellcheck = false
  input.setAttribute('aria-label', tCurrent('previewPane.renamePromptTitle'))
  input.placeholder = tCurrent('previewPane.renamePromptPlaceholder')
  input.style.cssText =
    'font-family:Menlo,Consolas,monospace;font-size:12px;padding:3px 6px;min-width:200px;' +
    'color:var(--pm-text-strong);background:var(--pm-card);border:1px solid var(--pm-border-strong);border-radius:4px;outline:none;'
  overlay.append(label, input)
  view.dom.appendChild(overlay)
  positionOverlay(view, pos, overlay)

  let cleanup = (): void => undefined
  const close = (): void => {
    cleanup()
    if (overlay.isConnected) overlay.remove()
  }
  cleanup = dismissGuard(view, overlay, close)
  input.addEventListener('mousedown', (ev) => ev.stopPropagation())
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      close()
      view.focus()
      return
    }
    if (ev.key === 'Enter') {
      ev.preventDefault()
      ev.stopPropagation()
      const value = input.value.trim()
      close()
      view.focus()
      if (value) onOk(value)
    }
  })
  input.focus()
  input.select()
}

/** Mod-. 快速修复候选列表：↑↓ 选择 / Enter 应用 / Esc 取消 / 点击应用。 */
function showActionList(view: EditorView, pos: number, actions: CodeActionItem[], onPick: (action: CodeActionItem) => void): void {
  const overlay = document.createElement('div')
  overlay.className = 'pm-code-actions'
  overlay.setAttribute('role', 'menu')
  overlay.setAttribute('aria-label', tCurrent('previewPane.codeActionsTitle'))
  overlay.style.cssText = OVERLAY_BASE
  const rows: HTMLButtonElement[] = []
  let active = 0
  const paint = (): void => {
    rows.forEach((row, i) => {
      row.style.background = i === active ? 'var(--pm-hover)' : 'transparent'
    })
  }
  let cleanup = (): void => undefined
  const close = (): void => {
    cleanup()
    if (overlay.isConnected) overlay.remove()
  }
  const pick = (action: CodeActionItem): void => {
    close()
    view.focus()
    onPick(action)
  }
  for (const action of actions) {
    const row = document.createElement('button')
    row.type = 'button'
    row.setAttribute('role', 'menuitem')
    row.style.cssText = ROW_BASE
    row.textContent = action.description
    const idx = rows.length
    row.addEventListener('mouseenter', () => {
      active = idx
      paint()
    })
    row.addEventListener('mousedown', (ev) => {
      ev.stopPropagation()
      ev.preventDefault()
      pick(action)
    })
    row.addEventListener('click', (ev) => {
      ev.stopPropagation()
      pick(action)
    })
    rows.push(row)
    overlay.appendChild(row)
  }
  view.dom.appendChild(overlay)
  positionOverlay(view, pos, overlay)
  paint()
  cleanup = dismissGuard(view, overlay, close)
  const onKey = (ev: KeyboardEvent): void => {
    if (!overlay.isConnected) {
      document.removeEventListener('keydown', onKey, true)
      return
    }
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      close()
      view.focus()
      return
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      ev.stopPropagation()
      active = (active + 1) % actions.length
      paint()
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      ev.stopPropagation()
      active = (active - 1 + actions.length) % actions.length
      paint()
      return
    }
    if (ev.key === 'Enter') {
      ev.preventDefault()
      ev.stopPropagation()
      pick(actions[active])
    }
  }
  document.addEventListener('keydown', onKey, true)
  const prevCleanup = cleanup
  cleanup = () => {
    prevCleanup()
    document.removeEventListener('keydown', onKey, true)
  }
}

export interface TextEditActionsOptions {
  /** 编辑器固定路径（PreviewContent 按 path key 子树，挂载期不变）。 */
  path: string | null | undefined
  /** 只读回落不挂（文本不完整/不可写）。 */
  enabled: boolean
}

export function textEditActionsExtension(opts: TextEditActionsOptions): Extension {
  const path = opts.path
  if (!opts.enabled || !isTsPath(path)) return []
  let busy = false

  const resolveWorkspace = (): string | null => (path ? workspaceRootForPath(path) : null) ?? usePreviewPaneStore.getState().workspaceDir

  const runFormat = (view: EditorView): boolean => {
    const workspaceDir = resolveWorkspace()
    if (!workspaceDir || !path || busy) return true
    const doc = view.state.doc
    const text = doc.toString()
    const resolved = resolveEditorSettings(getEditorSettings(), resolveCodeLang(path))
    busy = true
    void window.electronAPI
      .codeIndexFormat(workspaceDir, path, text, { tabSize: resolved.tabSize, insertSpaces: resolved.insertSpaces })
      .then(async (res) => {
        if (!view.dom.isConnected) return
        if (res.source !== 'semantic') {
          showHint(view, view.state.selection.main.head, tCurrent('previewPane.formatNoEngine'))
          return
        }
        if (view.state.doc !== doc) return
        const outcome = await applyFilesToView(view, path, workspaceDir, res.files)
        if (!view.dom.isConnected) return
        if (!outcome.ok) {
          showHint(view, view.state.selection.main.head, tCurrent('previewPane.editApplyFailed', { reason: outcome.error ?? '' }))
        } else {
          showHint(view, view.state.selection.main.head, tCurrent('previewPane.formatDone'))
        }
      })
      .catch((err: unknown) => {
        if (view.dom.isConnected) {
          showHint(view, view.state.selection.main.head, tCurrent('previewPane.editApplyFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      })
      .finally(() => {
        busy = false
      })
    return true
  }

  const runRename = (view: EditorView): boolean => {
    const workspaceDir = resolveWorkspace()
    if (!workspaceDir || !path || busy) return true
    const doc = view.state.doc
    const sel = view.state.selection.main
    const range = view.state.wordAt(sel.head) ?? (sel.head > 0 ? view.state.wordAt(sel.head - 1) : null)
    if (!range) {
      showHint(view, sel.head, tCurrent('previewPane.renameNoWord'))
      return true
    }
    const word = doc.sliceString(range.from, range.to)
    const line = doc.lineAt(range.from)
    const col = range.from - line.from
    const text = doc.toString()
    showRenamePrompt(view, range.from, word, (newName) => {
      if (!newName || newName === word) return
      busy = true
      void window.electronAPI
        .codeIndexRename(workspaceDir, path, line.number, col, newName, text)
        .then(async (res) => {
          if (!view.dom.isConnected) return
          if (!res.canRename) {
            showHint(view, range.from, tCurrent('previewPane.renameFailed', { reason: res.reason ?? 'cannot' }))
            return
          }
          if (res.files.length === 0) {
            showHint(view, range.from, tCurrent('previewPane.renameNoEdits'))
            return
          }
          if (view.state.doc !== doc) return
          const count = res.files.reduce((n, f) => n + f.edits.length, 0)
          const outcome = await applyFilesToView(view, path, workspaceDir, res.files)
          if (!view.dom.isConnected) return
          if (!outcome.ok) {
            showHint(view, range.from, tCurrent('previewPane.editApplyFailed', { reason: outcome.error ?? '' }))
          } else {
            showHint(view, range.from, tCurrent('previewPane.renameDone', { count }))
          }
        })
        .catch((err: unknown) => {
          if (view.dom.isConnected) {
            showHint(view, range.from, tCurrent('previewPane.editApplyFailed', { reason: err instanceof Error ? err.message : String(err) }))
          }
        })
        .finally(() => {
          busy = false
        })
    })
    return true
  }

  const runCodeActions = (view: EditorView): boolean => {
    const workspaceDir = resolveWorkspace()
    if (!workspaceDir || !path || busy) return true
    const doc = view.state.doc
    const sel = view.state.selection.main
    const pos = sel.head
    const line = doc.lineAt(pos)
    const col = pos - line.from
    const text = doc.toString()
    busy = true
    void window.electronAPI
      .codeIndexCodeActions(workspaceDir, path, line.number, col, text)
      .then((res) => {
        if (!view.dom.isConnected) return
        if (res.source !== 'semantic' || res.actions.length === 0) {
          showHint(view, pos, tCurrent('previewPane.codeActionsEmpty'))
          return
        }
        showActionList(view, pos, res.actions, (action) => {
          if (view.state.doc !== doc) return
          busy = true
          void applyFilesToView(view, path, workspaceDir, action.files)
            .then((outcome) => {
              if (!view.dom.isConnected) return
              if (!outcome.ok) {
                showHint(view, pos, tCurrent('previewPane.editApplyFailed', { reason: outcome.error ?? '' }))
              } else {
                showHint(view, pos, tCurrent('previewPane.quickFixApplied'))
              }
            })
            .catch((err: unknown) => {
              if (view.dom.isConnected) {
                showHint(view, pos, tCurrent('previewPane.editApplyFailed', { reason: err instanceof Error ? err.message : String(err) }))
              }
            })
            .finally(() => {
              busy = false
            })
        })
      })
      .catch(() => {
        if (view.dom.isConnected) {
          showHint(view, pos, tCurrent('previewPane.codeActionsFailed'))
        }
      })
      .finally(() => {
        busy = false
      })
    return true
  }

  return keymap.of([
    { key: 'Shift-Alt-f', run: runFormat },
    { key: 'F2', run: runRename },
    { key: 'Mod-.', run: runCodeActions },
  ])
}
