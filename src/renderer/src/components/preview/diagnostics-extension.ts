// ── 诊断：CodeMirror 扩展（2027-01-02 刀一）──
//
// 波浪线 + gutter 标记 + 悬停消息：@codemirror/lint 的 linter() 异步源调
// 主进程 code-index:diagnostics（TS 语法/语义诊断，带编辑器未落盘文本
// overlay）。同时把结果汇报给 preview-cm-seam，状态栏据此画「问题条」。
//
// 诚实边界：非 TS/TSX/JS 文件以及 TS 引擎缺席（source=null）时返回空数组、
// 不画波浪线、不报计数（不冒充检查）。诊断算完若文档已变（编辑期间回包）
// 丢弃本次结果——lint 自己的回写门也做同样判定，这里只为不把陈旧的计数
// 写进问题条。

import { EditorView } from '@codemirror/view'
import { linter, lintGutter, type Diagnostic as CmDiagnostic } from '@codemirror/lint'
import type { EditorState, Extension } from '@codemirror/state'
import { usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import type { DiagnosticItem, DiagnosticsResult } from '../../../../shared/types/code-index'
import { reportPreviewCmDiagnostics } from './preview-cm-seam'

const DIAGNOSTIC_EXTS = /\.(tsx?|jsx?|mjs|cjs)$/i
const LINT_DELAY_MS = 600

function isTsPath(path: string | null | undefined): path is string {
  return !!path && DIAGNOSTIC_EXTS.test(path)
}

/** 1-based line / 0-based col 的契约坐标 → 当前文档偏移（越界钳制到行尾/文末）。 */
function toCmDiagnostic(state: EditorState, item: DiagnosticItem): CmDiagnostic | null {
  const doc = state.doc
  if (item.line < 1 || item.line > doc.lines) return null
  const line = doc.line(item.line)
  const from = Math.min(line.from + Math.max(0, item.col), line.to)
  const endLineNo = Math.min(Math.max(item.endLine, item.line), doc.lines)
  const endLine = doc.line(endLineNo)
  let to = Math.min(endLine.from + Math.max(0, item.endCol), endLine.to)
  if (to < from) to = from
  // 空跨度扩展一个字符（有内容可画；到文末则保持空跨度，lint 会画点标记）
  if (to === from && from < doc.length) to = Math.min(from + 1, doc.length)
  return {
    from,
    to,
    severity: item.severity,
    message: item.code ? `${item.message} (ts${item.code})` : item.message,
  }
}

/** 语言包默认的 SVG 下划线是写死的浅色系——这里改用应用 token 的波浪线，
 *  深浅主题都跟手。 */
const diagnosticsTheme = EditorView.baseTheme({
  '.cm-lintRange-error': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy var(--pm-error)',
    textUnderlineOffset: '2px',
  },
  '.cm-lintRange-warning': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy var(--pm-warn)',
    textUnderlineOffset: '2px',
  },
  '.cm-lintRange-info': {
    backgroundImage: 'none',
    textDecoration: 'underline dotted var(--pm-text-muted)',
    textUnderlineOffset: '2px',
  },
})

export interface DiagnosticsExtensionOptions {
  /** 编辑器固定路径（PreviewContent 按 path key 子树，挂载期不变）。 */
  path: string | null | undefined
  /** 只读回落（超大/截断）不跑诊断——文本不完整，诊断会是假话。 */
  enabled: boolean
}

export function diagnosticsExtension(opts: DiagnosticsExtensionOptions): Extension {
  const path = opts.path
  if (!opts.enabled || !isTsPath(path)) return []
  const source = async (view: EditorView): Promise<CmDiagnostic[]> => {
    const workspaceDir = (path ? workspaceRootForPath(path) : null) ?? usePreviewPaneStore.getState().workspaceDir
    if (!workspaceDir) return []
    const doc = view.state.doc
    let res: DiagnosticsResult
    try {
      res = await window.electronAPI.codeIndexDiagnostics(workspaceDir, path, doc.toString())
    } catch {
      return []
    }
    if (!view.dom.isConnected || view.state.doc !== doc) return []
    if (!res || res.source !== 'semantic') {
      reportPreviewCmDiagnostics(path, [])
      return []
    }
    reportPreviewCmDiagnostics(path, res.items)
    const out: CmDiagnostic[] = []
    for (const item of res.items) {
      const diag = toCmDiagnostic(view.state, item)
      if (diag) out.push(diag)
    }
    return out
  }
  return [linter(source, { delay: LINT_DELAY_MS }), lintGutter(), diagnosticsTheme]
}
