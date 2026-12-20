/** 内置 browser skill 的内容钉（2026-11-13 四轮测试后的手册更新）。
 *
 *  skill 是模型第一次调 browser 工具前唯一会读的完整手册——四轮实测新增的
 *  接口面（readText / waitFor / 真实输入原语 / 后台激活）必须出现在这里，
 *  否则模型继续按旧规则工作（实测案例：上轮模型把「先探测 innerWidth」
 *  记成了新规则）。同时钉住 round-trip 无损：prompt 不得以换行结尾，否则
 *  formatSkillMd ↔ parseSkillMarkdown 签名永不互认、升级臂搁浅。 */

import { describe, expect, it } from 'vitest'
import { BROWSER_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/browser'
import { toolInstructions } from '../src/renderer/src/tools/tool-instructions'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { documentationText, getDocument } from '../src/shared/browser-client/documentation'
import type { BackendDescriptor } from '../src/shared/browser-client/protocol'

const managed: BackendDescriptor = {
  id: 'managed',
  type: 'managed',
  capabilities: { browser: ['open', 'tabs', 'network', 'cookies', 'storage'], tab: ['navigate', 'snapshot'] },
}

describe('browser skill manual content', () => {
  it('teaches the readText reading channel with the read-vs-act split', () => {
    expect(BROWSER_SKILL_PROMPT).toContain('tab.readText()')
    expect(BROWSER_SKILL_PROMPT).toContain('Read with readText, act with domSnapshot')
    expect(BROWSER_SKILL_PROMPT).toContain('`strategy`')
  })

  it('teaches conditional waits with the exact/glob URL semantics and the trailing-slash pattern', () => {
    expect(BROWSER_SKILL_PROMPT).toContain('await tab.waitFor({ ... })')
    // The only pattern that actually matches `https://www.baidu.com/` — the
    // first cut recommended `**/*baidu.com*` (no trailing slash), which the
    // test model measured false and waited out.
    expect(BROWSER_SKILL_PROMPT).toContain("'**/*baidu.com/*'")
    expect(BROWSER_SKILL_PROMPT).toContain('NOT a substring')
    expect(BROWSER_SKILL_PROMPT).toContain('met: false')
  })

  it('retires the innerWidth probe: background tabs activate automatically', () => {
    expect(BROWSER_SKILL_PROMPT).toContain('bring the tab to the pane\'s front automatically')
    expect(BROWSER_SKILL_PROMPT).toContain('obsolete, do not do it')
    expect(BROWSER_SKILL_PROMPT).toContain('视口为 0×0')
  })

  it('teaches the real-input hold primitives and the drag signature', () => {
    expect(BROWSER_SKILL_PROMPT).toContain('tab.mouse.down()/up()')
    expect(BROWSER_SKILL_PROMPT).toContain('tab.mouse.drag({x,y}, {x,y}, { steps? })')
    expect(BROWSER_SKILL_PROMPT).toContain('TWO point objects')
    expect(BROWSER_SKILL_PROMPT).toContain('`down(key)`/`up(key)`')
    expect(BROWSER_SKILL_PROMPT).toContain('clickCount: 2')
    expect(BROWSER_SKILL_PROMPT).toContain('NO success signal')
  })

  it('favorites positional args and per-conversation login state', () => {
    expect(BROWSER_SKILL_PROMPT).toContain('POSITIONAL arguments')
    expect(BROWSER_SKILL_PROMPT).toContain('Login state is shared across ONE conversation')
  })

  it('teaches browser-last routing across skill, pointer, tool description and docs', () => {
    // P1 (2026-12-19): cheapest channel first — webfetch → readText → browser.
    expect(BROWSER_SKILL_PROMPT).toContain('Cheapest channel first (browser last)')
    expect(BROWSER_SKILL_PROMPT).toContain('static read-only content → `webfetch`')
    expect(BROWSER_SKILL_PROMPT).toContain("a rendered page's prose → `tab.readText()`")
    expect(BROWSER_SKILL_PROMPT).toContain("login state, multi-step interaction, or pixel-level judgment")
    expect(toolInstructions.browser).toContain('Browser last:')
    expect(toolInstructions.browser).toContain('webfetch')
    expect(toolInstructions.browser).toContain('tab.readText()')
    const tool = BUILT_IN_TOOLS.find((t) => t.name === 'browser')!
    expect(tool.description).toContain('Browser last:')
    expect(tool.description).toContain('webfetch')
    expect(tool.description).toContain('tab.readText()')
    const workflow = getDocument('workflow', managed)!
    expect(workflow).toContain('Cheapest channel first')
    expect(workflow).toContain('webfetch')
    expect(documentationText(managed)).toContain('Cheapest channel first')
  })

  it('teaches canvas OCR fallback and long-task progress/reuse memory', () => {
    // P2a: structured visual fallback — OCR viewport → clickable centers.
    expect(BROWSER_SKILL_PROMPT).toContain('tab.ocrSnapshot()')
    expect(BROWSER_SKILL_PROMPT).toContain('item.center')
    expect(BROWSER_SKILL_PROMPT).toContain('viewport CSS px')
    const realInput = getDocument('real-input', managed)!
    expect(realInput).toContain('tab.ocrSnapshot()')
    expect(realInput).toContain('item.center.x, item.center.y')
    expect(realInput).toContain('truncated')
    // P2b: long-task progress note + re-verify live state + reusable playbook.
    expect(BROWSER_SKILL_PROMPT).toContain('progress note')
    expect(BROWSER_SKILL_PROMPT).toContain('re-verify live state')
    expect(BROWSER_SKILL_PROMPT).toContain('memory_save')
    expect(getDocument('workflow', managed)!).toContain('progress note')
    expect(getDocument('workflow', managed)!).toContain('re-verify live state')
  })

  it('is gated and its wording matches the lazy pick_tool + pick_skill entry path', () => {
    const tool = BUILT_IN_TOOLS.find((t) => t.name === 'browser')!
    expect(tool.availability).toBe('gated')
    expect(tool.description).toContain('schema via pick_tool')
    expect(tool.description).toContain("pick_skill(name='browser')")
    expect(BROWSER_SKILL_PROMPT).not.toContain('always in the tool list')
    expect(BROWSER_SKILL_PROMPT).toContain('lazy (gated)')
    expect(BROWSER_SKILL_PROMPT).toContain('pick_tool')
  })

  it('the prompt never ends with a trailing newline (seed round-trip stays lossless)', () => {
    // parseSkillMarkdown .trim()s the body: a trailing newline here means the
    // definition signature and the seeded SKILL.md signature never agree, and
    // the provenance upgrade arm strands (2026-11-04 lesson).
    expect(BROWSER_SKILL_PROMPT.endsWith('\n')).toBe(false)
    // No trailing whitespace at all, and the template-literal delimiter never
    // leaks into the body. (The old tail-text assertion pinned a sentence that
    // legitimately moves when the manual grows — 2026-12-05.)
    expect(BROWSER_SKILL_PROMPT).toBe(BROWSER_SKILL_PROMPT.trimEnd())
    expect(BROWSER_SKILL_PROMPT.endsWith('`')).toBe(false)
  })
})
