// ── WYSIWYG 的 LaTeX 公式插件（2026-12-31 增强包）──
// @milkdown/plugin-math 停在 7.5.9（与 7.28 内核的 @milkdown/utils 不同代），
// 这里按它的形态用 7.28 自己的 utils + remark-math + katex 重写了一套最小
// 实现（remark 解析/序列化 + inline/block 两个原子节点 + 行内输入规则）。
//
// 惰性：本模块（连同 katex ~270KB 与 katex CSS/字体）由 MarkdownWysiwyg 在
// 文档命中 `$`/`\(`/`\[` 提示时才 dynamic import（lazy-latex.ts 同款）——
// 无公式的文档一分钱不付。
//
// 诚实边界：节点是原子渲染（KaTeX 输出），公式文本的修改走源码态（⋯菜单
// 「源码」）；行内 `$x$` 键入即转换（输入规则），块公式 `$$…$$` 在已有文档
// 中解析/渲染/序列化往返保真，但不做键入时转块。

import { $inputRule, $nodeSchema, $remark } from '@milkdown/kit/utils'
import { nodeRule } from '@milkdown/kit/prose'
import type { MilkdownPlugin } from '@milkdown/kit/ctx'
import katex from 'katex'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css'

const remarkMathPlugin = $remark('remarkMath', () => remarkMath)

const mathInlineSchema = $nodeSchema('math_inline', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  attrs: { value: { default: '' } },
  parseDOM: [
    {
      tag: 'span[data-type="math_inline"]',
      getAttrs: (dom) => ({ value: dom instanceof HTMLElement ? dom.dataset.value ?? '' : '' }),
    },
  ],
  toDOM: (node) => {
    const value = String(node.attrs.value ?? '')
    const dom = document.createElement('span')
    dom.dataset.type = 'math_inline'
    dom.dataset.value = value
    dom.className = 'pm-math-inline'
    katex.render(value, dom, { throwOnError: false, displayMode: false })
    return dom
  },
  parseMarkdown: {
    match: ({ type }) => type === 'inlineMath',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as { value?: unknown }).value ?? '') })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_inline',
    runner: (state, node) => {
      state.addNode('inlineMath', undefined, String(node.attrs.value ?? ''))
    },
  },
}))

const mathBlockSchema = $nodeSchema('math_block', () => ({
  group: 'block',
  atom: true,
  defining: true,
  isolating: true,
  attrs: { value: { default: '' } },
  parseDOM: [
    {
      tag: 'div[data-type="math_block"]',
      getAttrs: (dom) => ({ value: dom instanceof HTMLElement ? dom.dataset.value ?? '' : '' }),
    },
  ],
  toDOM: (node) => {
    const value = String(node.attrs.value ?? '')
    const dom = document.createElement('div')
    dom.dataset.type = 'math_block'
    dom.dataset.value = value
    dom.className = 'pm-math-block'
    katex.render(value, dom, { throwOnError: false, displayMode: true })
    return dom
  },
  parseMarkdown: {
    match: ({ type }) => type === 'math',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as { value?: unknown }).value ?? '') })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_block',
    runner: (state, node) => {
      state.addNode('math', undefined, String(node.attrs.value ?? ''))
    },
  },
}))

const mathInlineInputRule = $inputRule((ctx) =>
  nodeRule(/(?:\$)([^$\n]+)(?:\$)$/, mathInlineSchema.type(ctx), {
    getAttr: (match) => ({ value: match[1] ?? '' }),
  }),
)

export const wysiwygMath: MilkdownPlugin[] = [
  remarkMathPlugin,
  mathInlineSchema,
  mathBlockSchema,
  mathInlineInputRule,
].flat() as MilkdownPlugin[]
