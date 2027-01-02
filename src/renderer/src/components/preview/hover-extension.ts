// ── 悬浮签名：CodeMirror 扩展（2026-12-31 第三刀）──
//
// 悬停标识符 → 主进程 code-index:hover（TS 语义签名优先、Lezer 大纲签名回落）。
// CM6 的 hoverTooltip 异步 source 自带 400ms 悬停计时与移出收起；tooltip DOM
// 全 inline style + `--pm-*` token（popout 独立文档各管各的），外层 CM 的
// 默认 tooltip 皮用 baseTheme 归零，只留我们的卡片。

import { EditorView, hoverTooltip } from '@codemirror/view'
import type { Extension } from '@codemirror/state'
import { usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import { CODE_FONT } from '../../theme/tokens'
import type { HoverResult } from '../../../../shared/types/code-index'

const HOVER_EXTS = /\.(tsx?|jsx?|mjs|cjs|java|py|go|rs|cpp|cc|cxx|h|hpp)$/i

/** 只对代码文件起 hover（md/txt 等保持静默——不白跑 IPC）。 */
function isCodePath(path: string | null | undefined): path is string {
  return !!path && HOVER_EXTS.test(path)
}

const CARD_STYLE =
  'box-sizing:border-box;padding:6px 10px;background:var(--pm-bg);border:1px solid var(--pm-tile-border);' +
  'border-radius:8px;box-shadow:var(--pm-shadow-pop,0 8px 24px rgba(0,0,0,.18));color:var(--pm-text);' +
  'font-size:11px;line-height:1.5;max-width:460px;overflow-wrap:anywhere;'

const BADGE_STYLE = 'flex:none;font-size:11px;padding:0 5px;border-radius:4px;background:var(--pm-tile-soft);color:var(--pm-text-faint);'

function buildTooltipDom(res: HoverResult): HTMLElement {
  const dom = document.createElement('div')
  dom.className = 'pm-hover-tip'
  dom.style.cssText = CARD_STYLE

  const head = document.createElement('div')
  head.style.cssText = 'display:flex;align-items:baseline;gap:6px;margin-bottom:2px;'
  if (res.kind) {
    const kind = document.createElement('span')
    kind.textContent = res.kind
    kind.style.cssText = BADGE_STYLE
    head.appendChild(kind)
  }
  const name = document.createElement('span')
  name.textContent = res.containerName ? `${res.containerName}.${res.word}` : res.word
  name.style.cssText = 'font-weight:600;color:var(--pm-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  head.appendChild(name)
  if (res.source === 'semantic') {
    const tag = document.createElement('span')
    tag.textContent = 'TS'
    tag.style.cssText = BADGE_STYLE
    head.appendChild(tag)
  }
  dom.appendChild(head)

  const body = document.createElement('div')
  body.textContent = res.content ?? ''
  body.style.cssText = `font-family:${CODE_FONT};font-size:11px;color:var(--pm-text);white-space:pre-wrap;word-break:break-word;`
  dom.appendChild(body)
  return dom
}

export interface HoverExtensionOptions {
  /** 编辑器固定路径（PreviewContent 按 path key 子树，挂载期不变）。 */
  path: string | null | undefined
}

export function hoverExtension(opts: HoverExtensionOptions): Extension {
  const path = opts.path
  return [
    hoverTooltip(
      async (view, pos) => {
        const workspaceDir = (path ? workspaceRootForPath(path) : null) ?? usePreviewPaneStore.getState().workspaceDir
        if (!workspaceDir || !isCodePath(path)) return null
        const range = view.state.wordAt(pos)
        if (!range) return null
        const line = view.state.doc.lineAt(range.from)
        const col = range.from - line.from
        let res: HoverResult
        try {
          res = await window.electronAPI.codeIndexHover(workspaceDir, path, line.number, col)
        } catch {
          return null
        }
        if (!view.dom.isConnected || !res.content) return null
        return {
          pos: range.from,
          end: range.to,
          above: true,
          create() {
            return { dom: buildTooltipDom(res) }
          },
        }
      },
      { hoverTime: 450 },
    ),
    // 外层 CM 默认 tooltip 皮归零，只留我们的卡片
    EditorView.baseTheme({
      '.cm-tooltip.cm-tooltip-hover': {
        background: 'transparent',
        border: 'none',
        boxShadow: 'none',
        padding: '0',
      },
    }),
  ]
}
