import { describe, expect, it } from 'vitest'
import {
  composeExpertInstructions,
} from '../src/shared/expert-context'
// ── composeExpertInstructions ──

describe('composeExpertInstructions', () => {
  it('renders the identity header with precedence statement', () => {
    const out = composeExpertInstructions({ name: '写作专家', basePrompt: 'x' })
    expect(out).toContain('# Expert Mode: 写作专家')
    expect(out).toContain('**写作专家**')
    expect(out).toContain('take precedence')
  })

  it('includes every non-empty section under its own heading', () => {
    const out = composeExpertInstructions({
      name: 'E',
      basePrompt: 'persona body',
      methodology: 'step 1',
      outputSpec: 'markdown only',
      constraints: 'never fabricate',
    })
    expect(out).toContain('## Role & Persona\npersona body')
    expect(out).toContain('## Methodology\nstep 1')
    expect(out).toContain('## Output Specification\nmarkdown only')
    expect(out).toContain('## Constraints\nnever fabricate')
  })

  it('skips empty and whitespace-only sections', () => {
    const out = composeExpertInstructions({
      name: 'E',
      basePrompt: 'persona',
      methodology: '   ',
      outputSpec: undefined,
      constraints: '',
    })
    expect(out).not.toContain('## Methodology')
    expect(out).not.toContain('## Output Specification')
    expect(out).not.toContain('## Constraints')
  })
})

// ── 可用能力（技能 / 连接器）：白名单，会话侧同步收敛工具集合 ──

describe('composeExpertInstructions allowed capability', () => {
  const catalogs = {
    skills: [
      { id: 'code-review', name: 'code-review', summary: '按严重度分级审查代码' },
      { id: 'writing', name: 'writing', summary: '长文写作' },
    ],
    connectors: [{ id: 'mcp-github', name: 'GitHub', summary: '仓库与 PR' }],
  }

  it('lists the allowed skills and connectors with their catalog description', () => {
    const out = composeExpertInstructions(
      { name: 'E', basePrompt: 'p', skillNames: ['code-review'], mcpServerIds: ['mcp-github'] },
      catalogs
    )
    expect(out).toContain('## Allowed Skills')
    expect(out).toContain('- code-review — 按严重度分级审查代码')
    expect(out).toContain('## Allowed Connectors')
    expect(out).toContain('- GitHub — 仓库与 PR')
    // 措辞必须点明「只有这些」——写成倾向提示会与运行时收敛矛盾。
    expect(out).toContain('the ONLY skills available')
    expect(out).toContain('the ONLY connectors')
  })

  it('omits a referenced skill that is no longer in the catalog', () => {
    const out = composeExpertInstructions(
      { name: 'E', basePrompt: 'p', skillNames: ['code-review', 'uninstalled'] },
      catalogs
    )
    expect(out).toContain('code-review')
    expect(out).not.toContain('uninstalled')
  })

  it('falls back to the raw names when the catalog could not be read', () => {
    const out = composeExpertInstructions({ name: 'E', basePrompt: 'p', skillNames: ['code-review'] })
    expect(out).toContain('- code-review')
  })

  it('states outright that nothing is available for empty whitelists', () => {
    // 空白名单 = 一个都不许用（不是「不限制」），必须说清楚，否则模型会
    // 以为只是没列出来而去调用 pick_skill / pick_tool。
    const out = composeExpertInstructions({ name: 'E', basePrompt: 'p', skillNames: [], mcpServerIds: [] }, catalogs)
    expect(out).toContain('## Allowed Skills')
    expect(out).toContain('No skills are available')
    expect(out).toContain('## Allowed Connectors')
    expect(out).toContain('No connectors (MCP servers) are available')
  })

  it('renders no capability section for an expert whose whitelists are absent', () => {
    const out = composeExpertInstructions({ name: 'E', basePrompt: 'p' }, catalogs)
    expect(out).not.toContain('## Allowed Skills')
    expect(out).not.toContain('## Allowed Connectors')
  })
})
