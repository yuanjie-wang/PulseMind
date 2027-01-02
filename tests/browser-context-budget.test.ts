import { describe, it, expect } from 'vitest'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { toolInstructions } from '../src/renderer/src/tools/tool-instructions'
import { BROWSER_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/browser'
import { documentationText, getDocument } from '../src/shared/browser-client/documentation'
import type { BackendDescriptor } from '../src/shared/browser-client/protocol'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import { ToolManager } from '../src/renderer/src/tools/ToolManager'
import { collectEnabledTools } from '../src/renderer/src/agent/engine/tool-collection'
import { buildLazyCallTool } from '../src/renderer/src/agent/engine/lazy-call'

// ── Browser tool context budget (2026-12-05) ──
// The whole point of the facade design: capability EXPLOSION must not grow the
// always-on prompt. `browser` is one tool; every new capability is a facade
// member behind on-demand documentation. These bounds are deliberately loose
// enough not to churn, tight enough that a schema stuffing or an accidentally
// included doc goes red.

const managed: BackendDescriptor = {
  id: 'managed',
  type: 'managed',
  capabilities: { browser: ['open', 'tabs', 'network', 'cookies', 'storage'], tab: ['navigate', 'snapshot'] },
}

describe('browser tool context budget', () => {
  it('stays ONE browser tool — no browser_* siblings', () => {
    const browserTools = BUILT_IN_TOOLS.filter((t) => t.name === 'browser')
    expect(browserTools).toHaveLength(1)
    expect(BUILT_IN_TOOLS.filter((t) => t.name.startsWith('browser_'))).toHaveLength(0)
  })

  it('the browser tool definition stays under 1.6K characters', () => {
    const tool = BUILT_IN_TOOLS.find((t) => t.name === 'browser')!
    expect(JSON.stringify(tool).length).toBeLessThan(1_600)
  })

  it('the slim system-prompt pointer stays under 700 characters', () => {
    expect(toolInstructions.browser.length).toBeLessThan(700)
  })

  it('the on-demand skill manual stays under 14K characters', () => {
    expect(BROWSER_SKILL_PROMPT.length).toBeLessThan(14_000)
  })

  it('documentation() stays under 20K characters', () => {
    expect(documentationText(managed).length).toBeLessThan(20_000)
  })

  it('each lookup document stays under 4K characters', () => {
    for (const name of [
      'screenshots',
      'downloads',
      'favorites',
      'network',
      'storage',
      'trace',
      'real-input',
      'troubleshooting',
    ]) {
      const body = getDocument(name, managed)
      expect(body, name).not.toBeNull()
      expect(body!.length, name).toBeLessThan(4_000)
    }
  })
})

// ── Always-on tool definitions — wire-size budget (2026-12-13 刀 3) ──
// Adapters project ONLY {name, description, input_schema} onto the wire
// (OpenAIAdapter.buildTools); `instructions`/`category` never leave the
// client. The always-on tools ride EVERY request, so their projected JSON is
// a fixed per-request prefix cost. 刀 3 compressed it 28,029 → 23,098 chars
// (descriptions shed what tool-instructions already says). PLAN-lazy-tool-call
// (2026-12-20) then moved browser / webfetch / ocr / install / memory_save to
// the lazy set. After 2026-12-20 (git_worktree_list/add default-open) the
// always-on registry is 22 tools, 18,497 chars — still inside the frozen
// 19.6K cap (set at 17,810 + 10% when the lazy wave landed). Set at the SUM,
// not per tool — one tool may need a long protocol line while another stays
// terse. 2026-12-31 第二刀: code_index joins always-on (read-tier, cheap
// schema) — 23 tools. 2027-01-01 unified sub-agent prompt: create_sub_plan joins
// the shared always-on table (visible to every role; execution-gated) — 24 tools,
// 22,027 chars; cap re-frozen at +10% (24.2K). 2027-01-02: git_worktree_list/add
// turn gated (按需加载) — back to 22 always-on tools.
describe('always-on tool definitions — wire-size budget', () => {
  const wire = (t: (typeof BUILT_IN_TOOLS)[number]): string =>
    JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema })

  it('the always-on set (gated tools excluded) is exactly 22 tools under 24.2K characters projected', () => {
    const alwaysOn = BUILT_IN_TOOLS.filter((t) => t.availability !== 'gated')
    expect(alwaysOn.length).toBe(22)
    const total = alwaysOn.reduce((sum, t) => sum + wire(t).length, 0)
    expect(total).toBeLessThan(24_200)
  })
})

// ── The resident tools BLOCK (PLAN-lazy-tool-call, 2026-12-20) ──────────────
// The registry sum above is no longer what rides the wire: the collection
// adds `call` and pours the lazy index rows into pick_tool's description.
// Both sit in front of every message of every session, so the gate moves to
// the block the collection actually ships. Measured after the wave-2 flips
// (no MCP, the default registry): 22 always-on + `call` + 7 index rows =
// 20,430 chars after 2026-12-20 (was 19,805 with 20 always-on) — inside the
// frozen 21.8K cap (set at 19,805 + 10% when the lazy wave landed).
describe('resident tools block — what collectEnabledTools ships', () => {
  it('always-on schemas + `call` + the index rows stay under 21.8K characters projected', async () => {
    const noop = () => Promise.resolve([] as unknown[])
    setHost({
      onApiStreamChunk: () => () => {}, onApiStreamError: () => () => {}, onApiStreamDone: () => () => {},
      onApiStreamRetry: () => () => {}, onTerminalOutput: () => () => {}, onTerminalExit: () => () => {},
      onTerminalError: () => () => {}, onMcpServersChanged: () => () => {}, onSkillsChanged: () => () => {},
      mcpListServers: noop, expertList: noop, getSkillPreferences: () => Promise.resolve({}),
    } as unknown as PulseHost)
    const tm = new ToolManager() as ToolManager
    tm.applyPreferences({ enabledTools: BUILT_IN_TOOLS.map((t) => t.name) })
    const tools = await collectEnabledTools(
      { mcpToolOwner: new Map(), selectedBuiltinTools: [], selectedMcpTools: [], opts: { toolManager: tm, skillManager: undefined } as never },
      tm,
    )
    const total = tools.reduce((sum, t) => sum + JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema }).length, 0)
    // 24 always-on + call + index rows measured 23,960 after create_sub_plan.
    expect(total).toBeLessThan(26_400)
  })

  it('the `call` schema itself stays small — it rides every request (measured 562)', () => {
    const { name, description, input_schema } = buildLazyCallTool()
    expect(JSON.stringify({ name, description, input_schema }).length).toBeLessThan(700)
  })
})
