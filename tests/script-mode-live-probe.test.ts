/**
 * probe-script-mode-live 的接线钉子（PLAN-code-mode M4 真模型验收）。
 *
 * 探针唯一的价值是「它复刻了生产形态」——一旦它手里的触发词/技能描述跟内置
 * `script` 技能漂了，跑出来的「模型没选 script」就是探针在测一个虚构的漏斗，
 * 而不是模型行为。这一组把两处必须同源的字节与三臂契约钉住（真实模型跑在
 * probe 里，这里只做源码契约，同 probe-* + workflow 的既有分工）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')

const PROBE = read('scripts', 'probe-script-mode-live.mjs')
const BUILT_INS = read('src', 'renderer', 'src', 'skills', 'built-in-skills.ts')

/** The `script` definition block in built-in-skills.ts (name → next top-level `}`). */
function scriptSkillBlock(): string {
  const at = BUILT_INS.indexOf("name: 'script',")
  expect(at).toBeGreaterThan(-1)
  return BUILT_INS.slice(at, BUILT_INS.indexOf('\n  },', at))
}

/** Quoted strings of a `triggers: [...]` literal. */
function triggersOf(src: string): string[] {
  const m = /triggers:\s*\[([^\]]*)\]/.exec(src)
  expect(m).not.toBeNull()
  return [...(m as RegExpExecArray)[1].matchAll(/'([^']*)'/g)].map((x) => x[1])
}

describe('probe-script-mode-live: the funnel it fakes is the production funnel', () => {
  it('stubs the same trigger keywords as the built-in script skill', () => {
    const block = scriptSkillBlock()
    const builtIn = triggersOf(block)
    // The probe keeps its own literal (the stub host is the only injection point —
    // mcp-cache has no setter); drift here would make a "model declined" run a
    // statement about fiction.
    const probeLiteral = /const SCRIPT_TRIGGERS = \[([^\]]*)\]/.exec(PROBE)
    expect(probeLiteral).not.toBeNull()
    const probe = [...(probeLiteral as RegExpExecArray)[1].matchAll(/'([^']*)'/g)].map((x) => x[1])
    expect(probe).toEqual(builtIn)
  })

  it('stubs the built-in description verbatim (the pick_skill envelope and the hint share it)', () => {
    const desc = /description:\s*\n?\s*'((?:[^'\\]|\\.)*)'/.exec(scriptSkillBlock())
    expect(desc).not.toBeNull()
    // Whitespace-insensitive: prettier wraps the probe's `const` at a different
    // column than the definition's property.
    const needle = (desc as RegExpExecArray)[1].replace(/\s+/g, ' ')
    expect(PROBE.replace(/\s+/g, ' ')).toContain(needle)
  })

  it('feeds BOTH script arms the skill manager and starves only the control', () => {
    // matchSkills reads getEnabledSkills(); control has no script tool, so a hint
    // there would be a lie. The two script arms must take the SAME object — a
    // second literal is how the arms silently diverge.
    expect(PROBE).toContain("skillManager: arm === 'control' ? { getEnabledSkills: () => [] } : scriptSkillManager")
    expect(PROBE).toContain("getSkillPreferences: async () => ({ enabledSkills: ['script'], skillKeywords: { script: SCRIPT_TRIGGERS } })")
    // mcp-cache exposes no setter: setHost + ensureCache is the only wiring, and
    // dropping either silently kills the hint.
    expect(PROBE).toContain('setHost({')
    expect(PROBE).toContain('await ensureCache()')
  })

  it('records whether the hint actually landed before grading a spontaneous miss', () => {
    // A "NOT chosen" reading is only about the model when `[Possible skills: …]`
    // was in the state block; without this readout the probe cannot tell a
    // wiring bug from model behavior (the bug that cost this probe one round).
    expect(PROBE).toContain("const skillsHint = /\\[Possible skills:[\\s\\S]*?\\]/.exec(stateBlock ?? '')?.[0] ?? null")
    expect(PROBE).toContain('skillsHint=')
    const m = /const m = \{[^}]*skillsHint[^}]*\}/.exec(PROBE)
    expect(m, 'skillsHint must be folded into the per-run metrics/transcript').not.toBeNull()
  })

  it('keeps the three arms distinct: spontaneous is trend-only, instructed is the hard gate', () => {
    expect(PROBE).toContain("const ARMS = (ARM_FILTER ?? ['script', 'script-instructed', 'control'])")
    // control = script AND pick_skill removed (pick_skill could only fetch a manual
    // for a tool that is not there).
    expect(PROBE).toMatch(/control: ALL_NAMES\.filter\(\(n\) => n !== 'script' && n !== 'pick_skill'\)/)
    // The instructed gate: chosen is hard only there; spontaneous logs info.
    const gate = PROBE.indexOf('if (instructed) {')
    expect(gate).toBeGreaterThan(-1)
    expect(PROBE.slice(gate, gate + 400)).toContain('/chosen`')
    expect(PROBE).toContain('(spontaneous — trend only)')
    // Acceptance instruction must name the tool and forbid per-file tools.
    expect(PROBE).toContain('本次必须使用 script 工具完成')
  })

  it('grades the writes ledger only when the script itself wrote', () => {
    // Spontaneous runs may use `script` for read/compute and hand the artifact to
    // the outer write tool — an empty ledger is then a legal shape, not a defect.
    expect(PROBE).toContain('if (ledgerWrites.length > 0) {')
    expect(PROBE).toContain('ledger N/A')
  })
})
