// ── UI surface wiring scans (PLAN-ui-surfaces 第一刀) ──────────────────
// House-style source scans (see tests/staged-queue-wiring.test.ts): the
// descriptor's five transport invariants are only provable at the WIRING
// level — every hop that could leak `ui` onto the LLM wire, drop it from
// persistence, or strand it on the way to a mirror is pinned here, plus the
// render/drill chain and the lazy render_ui tool registration. Behavior lives
// in tests/ui-surface.test.ts (pure) and tests/ui-surface-render.test.ts
// (jsdom).

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { anthropicAdapter } from '../src/renderer/src/llm/AnthropicAdapter'
import { openaiAdapter } from '../src/renderer/src/llm/OpenAIAdapter'
import { SURFACE_SCHEMA_VERSION } from '../src/shared/ui-surface/types'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const ROOT = resolve(import.meta.dirname, '..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf-8')

const ENGINE = 'src/renderer/src/agent/AgentEngine.ts'
const SESSION_MANAGER = 'src/main/agent/session-manager.ts'
const PAYLOADS = 'src/shared/agent-protocol/payloads.ts'
const MIRROR = 'src/shared/agent-session/mirror.ts'
const EXECUTORS = 'src/renderer/src/agent/tool-executors.ts'
const BUILT_INS = 'src/renderer/src/tools/built-in-tools.ts'
const GATE = 'src/renderer/src/tools/builtin-gate.ts'
const TIERS = 'src/renderer/src/agent/engine/tool-tiers.ts'
const INSTRUCTIONS = 'src/renderer/src/tools/tool-instructions.ts'
const MESSAGE_GROUP = 'src/renderer/src/components/chat/MessageGroup.tsx'
const SEGMENT_VIEW = 'src/renderer/src/components/chat/SegmentView.tsx'
const EXECUTION_SEGMENT = 'src/renderer/src/components/chat/ExecutionSegment.tsx'
const CHAT_VIEW = 'src/renderer/src/components/layout/ChatView.tsx'
const APP = 'src/renderer/src/App.tsx'

const uiBlock: ContentBlock = {
  type: 'tool_use',
  id: 'u1',
  name: 'search',
  input: { query: 'x' },
  status: 'completed',
  output: 'src/a.ts:1:x',
  ui: {
    version: SURFACE_SCHEMA_VERSION,
    surfaceId: 'search-u1',
    blocks: [{ type: 'callout', tone: 'info', text: 'hi' }],
  },
} as ContentBlock

describe('transport: ui never reaches the LLM wire', () => {
  const msg = (role: 'user' | 'assistant', blocks: ContentBlock[]): AgentMessage =>
    ({ id: 'm1', role, contentBlocks: blocks, createdAt: '2026-12-29T00:00:00.000Z' })

  it('Anthropic: tool_use mapping is field-explicit — no ui key survives', () => {
    const { apiMessages } = anthropicAdapter.buildMessages([msg('assistant', [uiBlock])], '')
    expect(JSON.stringify(apiMessages)).not.toContain('"ui"')
  })

  it('OpenAI: same field-explicit guarantee', () => {
    const { apiMessages } = openaiAdapter.buildMessages([msg('assistant', [uiBlock])], '')
    expect(JSON.stringify(apiMessages)).not.toContain('"ui"')
  })

  it('pricing: the estimator module never reads ui (source scan of priceBlock)', () => {
    const src = read('src/renderer/src/agent/engine/context-estimate.ts')
    const priceBlock = src.slice(src.indexOf('function priceBlock'), src.indexOf('function estimateBlocksTokens'))
    expect(priceBlock).toContain("block.type === 'tool_use'")
    expect(priceBlock).not.toContain('.ui')
  })
})

describe('engine ↔ mirror: the ui mirror rides the output channel', () => {
  it('AgentEngine.addToolResult takes the 6th ui param', () => {
    const src = read(ENGINE)
    expect(src).toContain('maxTokens?: number, ui?: SurfaceDescriptor): void')
    // The wiring lambda forwards ALL SIX — the 2026-10-24 incident was a
    // narrower lambda silently dropping the 5th param; the 6th repeats it.
    expect(src).toContain('(id, content, isError, imageData, maxTokens, ui) => this.addToolResult(id, content, isError, imageData, maxTokens, ui)')
    // The in-place mirror sits beside the output slice, same loop family.
    expect(src).toMatch(/output = text\.slice\(0, UI_PREVIEW_MAX\)[\s\S]{0,400}if \(ui !== undefined\) \(b as ToolUseBlock\)\.ui = ui/)
  })

  it('session-manager ships ui on the tool_status diff (presence in signature)', () => {
    const src = read(SESSION_MANAGER)
    expect(src).toContain('|${tu.ui ? 1 : 0}')
    expect(src).toContain('...(tu.ui !== undefined ? { ui: tu.ui } : {})')
  })

  it('payloads + mirror fold carry the field', () => {
    expect(read(PAYLOADS)).toContain('ui?: SurfaceDescriptor')
    expect(read(MIRROR)).toContain('...(u.ui !== undefined ? { ui: u.ui } : {})')
  })
})

describe('executors: search surface + render_ui tool', () => {
  it('the search branch builds and attaches the descriptor', () => {
    const src = read(EXECUTORS)
    expect(src).toContain('buildSearchSurface({')
    expect(src).toContain('this.addToolResult(t.id, text, false, undefined, undefined, surface?.descriptor)')
    expect(src).toMatch(/mode === 'content' && rows\.length > 0/)
  })

  it('the render_ui tool and the legacy ```ui fence are retired; the html card with pm-* Web Components is the model channel', () => {
    // 2026-12-29 user「我期望是教模型直接输出在正文中，类似html块」——模型从
    // 工具侧组卡整条退役。PLAN-ui-surface-webs（2026-01-02）：模型侧语法并入
    // ```html 围栏（预置 pm-* Web Components 可选、纯 HTML 照旧）。
    // 2027-01-02 user「旧的UI块废弃吧，没关系，反正没发版本」：没有发布过
    // 旧 ```ui JSON 围栏，历史兼容通道直接删除（MarkdownSurfaceCard 已删），
    // ```ui 现在回落到普通代码块；宿主工具 ui mirror 的原生 SurfaceCard 不动。
    expect(read(BUILT_INS)).not.toContain("name: 'render_ui'")
    expect(read(GATE)).not.toContain('declarative-card catalog')
    expect(read(TIERS)).not.toContain("'render_ui'")
    expect(read(INSTRUCTIONS)).not.toContain('render_ui: `## render_ui')
    expect(read(EXECUTORS)).not.toContain("t.name === 'render_ui'")
    // …and the fence channel is wired instead.
    const codeBlock = read('src/renderer/src/components/chat/CodeBlock.tsx')
    // 导入行不钉整行（会随共享常量的引入漂移）；分派照常钉。两侧边距的钉在
    // 2026-12-31「ask user、ui卡片、html卡片，三者要等宽，都要居中」翻转为
    // 负扫：围栏卡的内收唯一落在正文容器（pm-chat-prose 的水平 padding，
    // MESSAGE_CARD_INSET_X 单源）——围栏通道任何一层再叠 marginInline 都会把
    // 宽度推到 24 ≠ ask 卡的 12，等宽即破。
    expect(codeBlock).not.toContain('MarkdownSurfaceCard')
    expect(codeBlock).not.toContain('isUiFenceLang')
    expect(codeBlock).not.toContain('FENCE_CARD_MARGIN_X')
    expect(codeBlock).not.toContain('marginInline')
    expect(codeBlock).toContain("<HtmlArtifactCard code={code} streaming={streamStatus === 'loading'} />")
    const prompt = read('src/renderer/src/agent/system-prompt-builder.ts')
    expect(prompt).toContain('parts.push(HTML_VISUAL_AIDS)')
    expect(prompt).not.toContain('UI_RESULT_CARDS')
    expect(prompt).not.toContain('Structured Result Cards (ui fence)')
    expect(prompt).toContain('<pm-card')
    expect(prompt).toContain('<pm-table')
    expect(prompt).toContain('Web Components')
  })
})

describe('render chain: CollapsibleToolBlock branch + send drilling', () => {
  it('MessageGroup swaps the body for SurfaceCard when a valid ui lands', () => {
    const src = read(MESSAGE_GROUP)
    expect(src).toContain("import { SurfaceCard, type SurfaceActionPayload } from './surfaces/SurfaceCard'")
    expect(src).toContain("import { isSurfaceDescriptor } from '../../../../shared/ui-surface/validate'")
    expect(src).toMatch(/const surface = block\.ui && isSurfaceDescriptor\(block\.ui\) \? block\.ui : null/)
    expect(src).toContain('{surface && !needsAction ? (')
    expect(src).toContain('<SurfaceCard descriptor={surface} onSurfaceAction={onSurfaceAction} />')
    expect(src).toContain('onSurfaceAction={onSurfaceAction}')
  })

  it('the send channel drills MessageGroup → SegmentView/ExecutionSegment → ChatView → App', () => {
    expect(read(SEGMENT_VIEW)).toContain('onSurfaceAction?: (payload: SurfaceActionPayload) => void')
    expect(read(EXECUTION_SEGMENT)).toContain('onSurfaceAction?: (payload: import(\'./surfaces/SurfaceCard\').SurfaceActionPayload) => void')
    const chat = read(CHAT_VIEW)
    expect(chat).toContain('onSurfaceAction?: (payload: SurfaceActionPayload) => void')
    expect(chat).toContain('onSurfaceAction={onSurfaceAction}')
    const app = read(APP)
    expect(app).toContain('onSurfaceAction={(payload) => { void handleRequest(payload.text) }}')
  })

  it('both locales carry the uiSurface group (i18n hard-contract)', () => {
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain('uiSurface: {')
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain('uiSurface: {')
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain('askSelectionText:')
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain('askSelectionText:')
  })
})
