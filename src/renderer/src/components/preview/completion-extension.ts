// ── 语义补全：CodeMirror 扩展（2026-12-31 第六刀；2027-01-02 刀二加自动导入）──
//
// 代码补全源：光标前缀/成员触发 → 主进程 codeIndexComplete（TS/TSX/JS 走
// LanguageService 语义档带未落盘文本 overlay；其余语言走 Lezer 本地符号 +
// 项目索引名字级回落）。
// 挂进 languageData 的 autocomplete 槽而不是 override：语言包自带的
// 关键字/片段源继续生效，本源只在 semantic=true 且有条目时出结果。
// validFor 让同一前缀词内的后续键入走 CM 本地过滤，不逐字刷 IPC。
//
// 自动导入（刀二）：TS 补全条目带 autoImport/source/data，接受时先把标识符
// 写进当前文档，再按 codeIndexCompletionInfo 返回的 imports 编辑补齐 import
// （当前文件走编辑器 dispatch，其它文件走 codeIndexApplyEdits 主进程落盘）。

import { EditorState, type Extension } from '@codemirror/state'
import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete'
import type { EditorView } from '@codemirror/view'
import { usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import { CODE_FONT } from '../../theme/tokens'
import type { CompletionInfoResult, CompletionItem, CompletionsResult } from '../../../../shared/types/code-index'
import { shiftChangesForInsertion, splitTextEditFiles, textEditsToChanges } from './text-edit-actions'

const COMPLETION_EXTS = /\.(tsx?|jsx?|mjs|cjs|java|py|go|rs|cpp|cc|cxx|h|hpp)$/i
const WORD_PREFIX_RE = /[\w$\u00C0-\uFFFF]+$/
const VALID_FOR_RE = /^[\w$\u00C0-\uFFFF]*$/

function isTsPath(path: string | null | undefined): path is string {
  return !!path && COMPLETION_EXTS.test(path)
}

function buildInfoDom(content: string): HTMLElement {
  const dom = document.createElement('div')
  dom.className = 'pm-completion-info'
  dom.style.cssText =
    `font-family:${CODE_FONT};font-size:11px;line-height:1.5;color:var(--pm-text);` + 'max-width:420px;white-space:pre-wrap;word-break:break-word;'
  dom.textContent = content
  return dom
}

export interface CompletionExtensionOptions {
  /** 编辑器固定路径（PreviewContent 按 path key 子树，挂载期不变）。 */
  path: string | null | undefined
}

export function completionExtension(opts: CompletionExtensionOptions): Extension {
  const path = opts.path
  const source: CompletionSource = async (context: CompletionContext): Promise<CompletionResult | null> => {
    if (!isTsPath(path)) return null
    const workspaceDir = workspaceRootForPath(path) ?? usePreviewPaneStore.getState().workspaceDir
    if (!workspaceDir) return null

    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)
    const prefixMatch = WORD_PREFIX_RE.exec(before)
    const prevChar = before.slice(-1)
    // 自动触发只在「正在写标识符」或「刚敲完点」；显式 Ctrl-Space 不限
    if (!context.explicit && !prefixMatch && prevChar !== '.') return null
    const from = prefixMatch ? context.pos - prefixMatch[0].length : context.pos
    const col = context.pos - line.from
    const text = context.state.doc.toString()

    let res: CompletionsResult
    try {
      res = await window.electronAPI.codeIndexComplete(workspaceDir, path, line.number, col, text)
    } catch {
      return null
    }
    if (!res.source || res.items.length === 0) return null
    const total = res.items.length
    // 同一轮补全里详情只取一次（选中预览的 info 与接受时的自动导入共用）。
    const detailsCache = new Map<string, Promise<CompletionInfoResult | null>>()
    const detailsFor = (item: CompletionItem): Promise<CompletionInfoResult | null> => {
      const key = `${item.kind}\u0000${item.label}`
      let pending = detailsCache.get(key)
      if (!pending) {
        pending = window.electronAPI
          .codeIndexCompletionInfo(workspaceDir, path, line.number, col, item.label, text, item.source, item.data)
          .catch(() => null)
        detailsCache.set(key, pending)
      }
      return pending
    }
    const applyAutoImport = (item: CompletionItem) => {
      return (view: EditorView, _completion: Completion, fromPos: number, toPos: number): void => {
        const insert = item.insertText ?? item.label
        const originalDoc = view.state.doc
        view.dispatch({
          changes: { from: fromPos, to: toPos, insert },
          selection: { anchor: fromPos + insert.length },
        })
        const afterInsertDoc = view.state.doc
        void detailsFor(item).then(async (info) => {
          if (!view.dom.isConnected || !info?.imports?.length) return
          if (view.state.doc !== afterInsertDoc) return
          const { current, others } = splitTextEditFiles(path, workspaceDir, info.imports)
          const changes = shiftChangesForInsertion(textEditsToChanges(originalDoc, current), fromPos, toPos, insert.length)
          if (changes.length > 0) view.dispatch({ changes })
          if (others.length > 0) {
            try {
              await window.electronAPI.codeIndexApplyEdits(workspaceDir, others)
            } catch {
              // 附加 import 落盘失败不打断补全本身——标识符已经写进文档
            }
          }
        })
      }
    }
    const options: Completion[] = res.items.map((item, index) => {
      const option: Completion = {
        label: item.label,
        type: item.kind,
        ...(!item.autoImport && item.insertText ? { apply: item.insertText } : {}),
        // 主进程已按相关性排好序（TS 本地/成员优先；回落层同文件优先）——
        // 用 boost 把该顺序带过 CM 的模糊评分，别被字母序打乱。
        boost: total > 1 ? Math.round((99 * (total - 1 - index)) / (total - 1)) : 0,
      }
      if (item.autoImport) option.apply = applyAutoImport(item)
      if (res.source === 'semantic') {
        option.info = async (): Promise<HTMLElement | null> => {
          const info = await detailsFor(item)
          return info?.content ? buildInfoDom(info.content) : null
        }
      }
      return option
    })
    return { from, options, validFor: VALID_FOR_RE }
  }
  return EditorState.languageData.of(() => [{ autocomplete: source }])
}
