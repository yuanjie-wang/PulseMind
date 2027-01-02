/**
 * Source scans for the mermaid theme wiring (vitest here is node-env; the
 * renderer cannot mount — the measured colors live in
 * `node scripts/probe-mermaid-dark.mjs`). Non-vacuity: every asserted literal
 * is one whose removal is exactly the silent breakage it guards — dropping the
 * config prop reverts to the package's own `theme: 'default'` initialize (the
 * white-on-light report), dropping the 'dark' entry keeps the prop but never
 * switches, and dropping useThemeMode freezes whichever mode mounted first.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('mermaid dark-theme wiring', () => {
  const codeBlock = read('src/renderer/src/components/chat/CodeBlock.tsx')
  const mermaidTheme = read('src/renderer/src/theme/mermaid-theme.ts')
  const mermaidCss = read('src/renderer/src/theme/mermaid.css')
  const app = read('src/renderer/src/App.tsx')

  it('CodeBlock picks the mermaid theme from the live mode, like Prism above it', () => {
    expect(codeBlock).toContain('useThemeMode()')
    expect(codeBlock).toContain('config={MERMAID_CONFIG[mode]}')
  })

  it('both modes build on the base theme with explicit app-palette variables', () => {
    expect(mermaidTheme).toContain("theme: 'base'")
    expect(mermaidTheme).toContain('themeVariables: LIGHT_VARIABLES')
    expect(mermaidTheme).toContain('themeVariables: DARK_VARIABLES')
    expect(mermaidTheme).toContain("primaryColor: '#f7f8fa'")
    expect(mermaidTheme).toContain("primaryColor: '#262729'")
    expect(mermaidTheme).toContain('fontFamily: FONT_FAMILY')
    expect(mermaidTheme).toContain('themeCSS: THEME_CSS')
  })

  it('the wrapper drops @ant-design/x\'s fixed 400px well and its grey header', () => {
    expect(app).toContain("import './theme/mermaid.css'")
    expect(mermaidCss).toContain('height: auto !important')
    expect(mermaidCss).toContain('background: transparent !important')
  })
})
