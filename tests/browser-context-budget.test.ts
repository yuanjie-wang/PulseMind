import { describe, it, expect } from 'vitest'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { toolInstructions } from '../src/renderer/src/tools/tool-instructions'
import { BROWSER_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/browser'
import { documentationText, getDocument } from '../src/shared/browser-client/documentation'
import type { BackendDescriptor } from '../src/shared/browser-client/protocol'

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
  it('stays ONE always-on tool — no browser_* siblings', () => {
    const browserTools = BUILT_IN_TOOLS.filter((t) => t.name === 'browser')
    expect(browserTools).toHaveLength(1)
    expect(BUILT_IN_TOOLS.filter((t) => t.name.startsWith('browser_'))).toHaveLength(0)
  })

  it('the always-on tool definition stays under 1.6K characters', () => {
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
// (OpenAIAdapter.buildTools); `instructions`/`triggers`/`category` never leave
// the client. The always-on 25 ride EVERY request, so their projected JSON is
// a fixed per-request prefix cost. 刀 3 compressed it 28,029 → 23,098 chars
// (descriptions shed what tool-instructions already says); this bound is the
// measured value +10%. Set at the SUM, not per tool — one tool may need a long
// protocol line while another stays terse.
describe('always-on tool definitions — wire-size budget', () => {
  const wire = (t: (typeof BUILT_IN_TOOLS)[number]): string =>
    JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema })

  it('the always-on set (gated tools excluded) stays under 25.5K characters projected', () => {
    const alwaysOn = BUILT_IN_TOOLS.filter((t) => t.availability !== 'gated')
    expect(alwaysOn.length).toBeGreaterThanOrEqual(20)
    const total = alwaysOn.reduce((sum, t) => sum + wire(t).length, 0)
    expect(total).toBeLessThan(25_500)
  })
})
