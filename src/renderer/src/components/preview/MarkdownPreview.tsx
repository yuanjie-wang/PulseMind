// ── Markdown renderer for the preview pane (PLAN-preview-pane §设计3) ──
// Same XMarkdown stack as the chat (CodeBlock highlighting, LocalImage with
// the lightbox, latex), plus the FileRefChip pipeline so [file:...] refs
// inside previewed documents render as chips like they do in messages.

import React from 'react'
import { XMarkdown } from '@ant-design/x-markdown'
import { CodeBlock } from '../chat/CodeBlock'
import { LocalImage } from '../chat/LocalImage'
import { MARKDOWN_TASK_LIST_COMPONENTS } from '../chat/MarkdownTaskList'
import { FileChipComponent, preprocessText } from '../chat/FileRefChip'
import { useLatexConfig } from '../chat/lazy-latex'
import { useMarkdownThemeClass } from '../../theme/mode'

const COMPONENTS: Record<string, React.ComponentType<any>> = {
  code: CodeBlock,
  img: LocalImage,
  'file-chip': FileChipComponent,
  'local-image': LocalImage,
  ...MARKDOWN_TASK_LIST_COMPONENTS,
}

// `text` is a stable string across the pane-width drag's re-renders; without
// the memo every 40ms tick re-runs preprocessText and re-parses the whole
// document (same jank class as the python highlighter — probe-preview-drag.mjs).
export const MarkdownPreview = React.memo(function MarkdownPreview({ text }: { text: string }): React.ReactElement {
  const mdClass = useMarkdownThemeClass()
  const config = useLatexConfig(text)
  return (
    <div className={mdClass} style={{ padding: '12px 16px', fontSize: 13, lineHeight: 1.7 }}>
      <XMarkdown content={preprocessText(text)} components={COMPONENTS} config={config} />
    </div>
  )
})
