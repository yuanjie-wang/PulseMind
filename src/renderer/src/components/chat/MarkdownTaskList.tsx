// ── GFM 任务清单（- [ ] / - [x]）的增强渲染 ──────────────────────────────
// what: chat/preview markdown 里 GFM 任务清单的呈现增强（进度头 + 只读勾选
// 态）。认的只是 GFM 公共语法本身——不看来源、文件名、工具协议——所以它和
// 产出者完全隔离（第三方 spec 工作流的检查清单、用户手打清单、任何模型输出
// 一视同仁）。纯只读展示：不写盘、不发消息。
//
// why a tag-level component instead of a marked extension: x-markdown 管线是
// marked → HTML → DOMPurify → html-react-parser，`components` 按 HTML 标签名
// 替换渲染。marked 18 原生就把 GFM 任务清单解析成
// `<li><input type="checkbox" disabled> text</li>`（松散列表把内容包进 `<p>`），
// DOMPurify 默认保留 input。所以只替换 ul/ol/li 三个标签就能接管呈现，解析
// 侧零改动——非任务列表原样落回与之前完全相同的普通 <ul>/<ol>，没有回归面。
//
// shapes handled (marked's actual output):
//  - tight:  <li><input ...> text</li>
//  - loose:  <li><p><input ...> text</p></li>
//  - nested: <li><input ...> parent<ul><li><input ...> child</li></ul></li>
// 原生 checkbox 从 children 里摘掉，任务项渲染自己的只读勾选 span；含 ≥2 个
// 任务项的列表加进度头（done/total + 进度条），单项不显示进度头。

import React from 'react'

/** Just the htmlparser2 fields this module reads — the real nodes are
 *  html-react-parser DOMNode objects handed through x-markdown's `domNode`. */
export interface MarkdownDomNode {
  type?: string
  name?: string
  attribs?: Record<string, string | undefined>
  children?: MarkdownDomNode[]
}

interface TaskListComponentProps {
  domNode?: unknown
  children?: React.ReactNode
  [key: string]: unknown
}

function asDomNode(value: unknown): MarkdownDomNode | null {
  if (!value || typeof value !== 'object') return null
  const node = value as MarkdownDomNode
  return typeof node.name === 'string' ? node : null
}

function firstTagChild(node: MarkdownDomNode | null | undefined): MarkdownDomNode | null {
  for (const child of node?.children ?? []) {
    if (typeof child.name === 'string') return child
  }
  return null
}

function isCheckboxInput(node: MarkdownDomNode | null): boolean {
  return !!node && node.name === 'input' && (node.attribs?.type ?? '').toLowerCase() === 'checkbox'
}

export interface TaskItemState {
  task: boolean
  checked: boolean
}

/** A list item is a task item when its first element child is a checkbox
 *  `<input>` — or, in a loose list, the first element child of its leading
 *  `<p>` is. Checked = the input carries `checked` (marked writes `checked=""`). */
export function taskItemStateOf(item: MarkdownDomNode | null | undefined): TaskItemState {
  if (!item || item.name !== 'li') return { task: false, checked: false }
  let head = firstTagChild(item)
  if (head && head.name === 'p') head = firstTagChild(head)
  if (!isCheckboxInput(head)) return { task: false, checked: false }
  return { task: true, checked: head?.attribs?.checked !== undefined }
}

export interface TaskListSummary {
  total: number
  done: number
}

/** Direct task items of one list (nested lists count inside their own list). */
export function taskListSummaryOf(list: MarkdownDomNode | null | undefined): TaskListSummary {
  let total = 0
  let done = 0
  for (const child of list?.children ?? []) {
    if (child.name !== 'li') continue
    const state = taskItemStateOf(child)
    if (!state.task) continue
    total += 1
    if (state.checked) done += 1
  }
  return { total, done }
}

/** Remove the native checkbox `<input>` from rendered children (recursing into
 *  the leading `<p>` of a loose list). The walk stops after the first input so
 *  content that happens to embed an input later is left alone. */
function stripFirstCheckbox(children: React.ReactNode): { nodes: React.ReactNode[]; removed: boolean } {
  let removed = false
  const nodes: React.ReactNode[] = []
  for (const node of React.Children.toArray(children)) {
    if (!removed && React.isValidElement(node)) {
      if (node.type === 'input') {
        removed = true
        continue
      }
      if (node.type === 'p') {
        const inner = stripFirstCheckbox((node.props as { children?: React.ReactNode }).children)
        if (inner.removed) {
          removed = true
          const cloneProps: Record<string, unknown> = { ...(node.props as Record<string, unknown>) }
          cloneProps.children = inner.nodes.length === 1 ? inner.nodes[0] : inner.nodes
          nodes.push(React.cloneElement(node, cloneProps as React.Attributes))
          continue
        }
      }
    }
    nodes.push(node)
  }
  return { nodes, removed }
}

/** `ul`/`ol` replacement: a list containing task items becomes a checklist
 *  card (with a progress head when it has ≥2 task items); any other list
 *  renders the same plain `<ul>/<ol>` it rendered before. */
export function MarkdownTaskList(props: TaskListComponentProps): React.ReactElement {
  const { domNode, children } = props
  const node = asDomNode(domNode)
  const tag = node?.name === 'ol' ? 'ol' : 'ul'
  const summary = taskListSummaryOf(node)

  if (!node || summary.total === 0) {
    // Plain list — identical to html-react-parser's default output, except we
    // keep `<ol start>` (marked emits it for non-1 start numbers).
    const start = tag === 'ol' && node?.attribs?.start !== undefined ? Number(node.attribs.start) : NaN
    return React.createElement(tag, Number.isFinite(start) ? { start } : null, children)
  }

  const showProgress = summary.total >= 2
  const percent = Math.round((summary.done / summary.total) * 100)
  return (
    <div className="pm-tasklist" data-pm-tasklist="" data-tasks-total={summary.total} data-tasks-done={summary.done}>
      {showProgress && (
        <div className="pm-tasklist-head" data-pm-tasklist-progress="">
          <span className="pm-tasklist-count">
            {summary.done}/{summary.total}
          </span>
          <span className="pm-tasklist-bar" aria-hidden="true">
            <span className="pm-tasklist-bar-fill" style={{ width: `${percent}%` }} />
          </span>
        </div>
      )}
      {React.createElement(tag, { className: 'pm-tasklist-items' }, children)}
    </div>
  )
}

const TASK_CHECK_ICON = (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
    <path
      d="M3.2 8.6l3.1 3.1 6.5-7.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

/** `li` replacement: task items get a read-only checkbox span + `data-checked`
 *  on the li (the native input is stripped); other items render plain `<li>`. */
export function MarkdownTaskItem(props: TaskListComponentProps): React.ReactElement {
  const { domNode, children } = props
  const state = taskItemStateOf(asDomNode(domNode))

  if (!state.task) return <li>{children}</li>

  const stripped = stripFirstCheckbox(children)
  return (
    <li className="pm-taskitem" data-pm-task="" data-checked={state.checked ? 'true' : 'false'}>
      <span className="pm-task-check" role="checkbox" aria-checked={state.checked} aria-disabled="true">
        {state.checked ? TASK_CHECK_ICON : null}
      </span>
      {stripped.nodes.length === 1 ? stripped.nodes[0] : stripped.nodes}
    </li>
  )
}

/** Spread into any XMarkdown `components` map to enable the checklist
 *  rendering: `components={{ ...MARKDOWN_TASK_LIST_COMPONENTS, code: CodeBlock }}`. */
export const MARKDOWN_TASK_LIST_COMPONENTS = {
  ul: MarkdownTaskList,
  ol: MarkdownTaskList,
  li: MarkdownTaskItem,
}
