// ── 视觉审计小项（2026-12-19）──
// 交付物徽标改真实扩展名、知识库空态给导入入口、宽屏 welcome 快捷卡压向
// 输入区、说明性文案 text-wrap: pretty。全部为源码钉（布局像素由探针覆盖）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('knowledge empty state offers the import entries', () => {
  const panel = read('src/renderer/src/components/knowledge/KnowledgePanel.tsx')

  it('renders a CTA instead of a bare empty string', () => {
    expect(panel).toContain('locale={{')
    expect(panel).not.toContain("locale={{ emptyText: t('knowledgePanel.empty') }}")
    for (const call of ['handleAddFile()', 'handleAddFolder()', 'setShowUrlInput(true)']) {
      expect(panel).toContain(call)
    }
    for (const key of ['knowledgePanel.addFile', 'knowledgePanel.addFolder', 'knowledgePanel.addUrl']) {
      expect(panel).toContain(key)
    }
    expect(panel).toContain('FolderOpenOutlined')
  })
})

describe('welcome quick band anchors above the composer on tall windows', () => {
  const welcome = read('src/renderer/src/components/chat/WelcomeContent.tsx')

  it('uses auto top margin inside the scrolling band (safe for overflow)', () => {
    expect(welcome).toContain("display: 'flex', flexDirection: 'column'")
    expect(welcome).toContain("margin: 'auto auto 0'")
    // Negative control: justify-content: flex-end would clip the scrollable top.
    expect(welcome).not.toContain("justifyContent: 'flex-end'")
  })
})

describe('explanatory copy wraps pretty', () => {
  it('EmptyState title and hint carry text-wrap pretty', () => {
    const src = read('src/renderer/src/components/common/EmptyState.tsx')
    expect(src.match(/textWrap: 'pretty'/g)?.length).toBe(2)
  })

  it('assistant markdown paragraphs/list items and welcome subtitle carry it', () => {
    const css = read('src/renderer/src/theme/markdown-tables.css')
    expect(css).toMatch(/\.pm-chat-prose \.x-markdown p,\s*\.pm-chat-prose \.x-markdown li \{\s*text-wrap: pretty;/)
    expect(read('src/renderer/src/components/chat/WelcomeContent.tsx')).toContain("textWrap: 'pretty'")
  })
})

describe('run view keeps one outer card and hairline-separated sections', () => {
  const page = read('src/renderer/src/components/routine/WorkflowRunViewPage.tsx')

  it('right panel sub-sections no longer nest filled rounded boxes', () => {
    const panelStart = page.indexOf('data-workflow-run-panel')
    expect(panelStart).toBeGreaterThan(0)
    const panel = page.slice(panelStart)
    // Section rhythm is a shared borderTop hairline, not per-block --pm-fill boxes.
    expect(page).toContain('const PANEL_SECTION: React.CSSProperties')
    expect(page).toContain("borderTop: '1px solid var(--pm-separator-faint)'")
    expect(page).toContain('style={PANEL_SECTION}')
    expect(page).toContain('data-workflow-run-nav style={{')
    expect(panel).toContain("borderBottom: '1px solid var(--pm-separator-faint)'")
    expect(panel).not.toContain("background: 'var(--pm-fill)', borderRadius: 8")
    expect(panel).not.toContain("background: 'var(--pm-fill)', borderRadius: 10")
  })

  it('defaults to a 60/40 canvas/detail split (canvas gets ~60%)', () => {
    expect(page).toContain('setPanelWidth(Math.round(w * 0.4))')
    expect(page).not.toContain('setPanelWidth(Math.round(w * 0.6))')
  })

  it('canvas fit padding tightens to 12% so node text stays readable', () => {
    const canvas = read('src/renderer/src/components/routine/WorkflowCanvas.tsx')
    expect(canvas).toMatch(/runFitOptions = useMemo\(\(\) => \(\{ padding: 0\.12, maxZoom: 1 \}\), \[\]\)/)
    expect(canvas).toContain('padding: 0.12, maxZoom: 1')
  })
})

describe('routine form uses hairline separators instead of nested rounded boxes', () => {
  const form = read('src/renderer/src/components/routine/RoutineForm.tsx')

  it('schedule body and batch preview sit flat inside the wizard step card', () => {
    const sched = form.slice(form.indexOf('const SCHED_PANEL'), form.indexOf('const SCHED_ROW'))
    expect(sched).toContain("borderTop: '1px solid var(--pm-separator-faint)'")
    expect(sched).not.toContain('borderRadius')
    expect(sched).not.toContain("border: '1px solid")
    const preview = form.slice(form.indexOf('data-routine-batch-preview') - 200, form.indexOf('data-routine-batch-preview') + 20)
    expect(preview).toContain("borderTop: '1px solid var(--pm-separator-faint)'")
    expect(preview).not.toContain('borderRadius')
  })
})

describe('short-value form controls are width-capped instead of column-stretched', () => {
  it('settings panes share exactly two control widths (short / long)', () => {
    const controls = read('src/renderer/src/components/settings/form-controls.ts')
    expect(controls).toContain('SETTINGS_CONTROL_SHORT_WIDTH = 200')
    expect(controls).toContain('SETTINGS_CONTROL_LONG_WIDTH = 480')

    const panes = [
      'EnvironmentSettings',
      'LlmSettings',
      'DataRuntimeSettings',
      'ExtensionSettings',
      'VoiceSettings',
      'MemorySettings',
    ]
    for (const name of panes) {
      const src = read(`src/renderer/src/components/settings/${name}.tsx`)
      expect(src, name).toContain("from './form-controls'")
      // No pane authors its own pixel width for a form control.
      expect(src, name).not.toMatch(/style=\{\{[^}]*\b(?:width|maxWidth):\s*\d+/)
    }

    const env = read('src/renderer/src/components/settings/EnvironmentSettings.tsx')
    expect(env.match(/style=\{SETTINGS_CONTROL_SHORT\}/g)?.length).toBe(8)
    expect(env).toContain('style={SETTINGS_CONTROL_LONG}')

    const llm = read('src/renderer/src/components/settings/LlmSettings.tsx')
    expect(llm.match(/style=\{SETTINGS_CONTROL_SHORT\}/g)?.length).toBe(3)
    expect(llm.match(/style=\{SETTINGS_CONTROL_LONG\}/g)?.length).toBe(7)
    expect(llm).toContain('...SETTINGS_CONTROL_LONG')

    const data = read('src/renderer/src/components/settings/DataRuntimeSettings.tsx')
    expect(data.match(/SETTINGS_CONTROL_LONG/g)?.length).toBeGreaterThanOrEqual(4)
    expect(data).toContain('style={SETTINGS_CONTROL_SHORT}')

    // Persona and manual-memory editors are full-width surfaces, not capped fields.
    const agent = read('src/renderer/src/components/settings/AgentSettings.tsx')
    // Space wrapper + the two name inputs + the soul textarea.
    expect(agent.match(/width: '100%'/g)?.length).toBe(4)
    const memory = read('src/renderer/src/components/settings/MemorySettings.tsx')
    expect(memory).toContain("width: '100%', fontFamily: 'monospace'")
  })

  it('settings inputs and adjacent row buttons use the default 32px control height', () => {
    // Browser Extension used to render its read-only inputs at size="small"
    // (24px) while every other settings pane used the default height.
    for (const name of ['EnvironmentSettings', 'DataRuntimeSettings', 'ExtensionSettings', 'VoiceSettings', 'AgentSettings']) {
      const src = read(`src/renderer/src/components/settings/${name}.tsx`)
      expect(src, name).not.toContain('size="small"')
    }
  })

  it('routine form and task wizard cap single-line fields, keep textareas full width', () => {
    const form = read('src/renderer/src/components/routine/RoutineForm.tsx')
    expect(form).toContain('style={{ marginTop: 10, maxWidth: 320 }}')
    expect(form).toContain('style={{ width: 240 }}')
    expect(form).toContain("maxWidth: 560")
    expect(form).toContain("maxWidth: 480")
    const wizard = read('src/renderer/src/components/routine/TaskWizardPage.tsx')
    expect(wizard.match(/style=\{\{ maxWidth: 480 \}\}/g)?.length).toBeGreaterThanOrEqual(2)
  })
})

describe('settings and form copy carries text-wrap pretty', () => {
  it('global antd typography/help selectors are covered', () => {
    const css = read('src/renderer/src/theme/markdown-tables.css')
    for (const sel of ['.ant-typography', '.ant-typography-secondary', '.ant-form-item-extra', '.ant-alert-description', '.pm-text-pretty']) {
      expect(css).toContain(sel)
    }
    const prettyBlock = css.slice(css.lastIndexOf('text-wrap: pretty'))
    expect(prettyBlock.length).toBeGreaterThan(0)
    expect(css).toMatch(/\.pm-text-pretty \{\s*text-wrap: pretty;\s*\}/)
    expect(read('src/renderer/src/components/routine/RoutineForm.tsx')).toContain("textWrap: 'pretty'")
  })
})
