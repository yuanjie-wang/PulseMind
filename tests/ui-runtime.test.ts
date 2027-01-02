// @vitest-environment jsdom
// ── ```html card Web Components runtime (PLAN-ui-surface-webs) ─────────
// The runtime is DOM-only: mount its tag tree into jsdom after install and
// assert the upgraded structure + behavior (table filter/sort/highlight/path
// click, tabs, progress clamping, image local-file URL conversion, and the
// host bridge message shape). Styling is pinned by source scans in
// html-card-wiring; here we pin behavior.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installUiRuntime, UI_RUNTIME_STYLE, UI_RUNTIME_STYLE_ID } from '../src/ui-runtime/runtime'

beforeAll(() => {
  installUiRuntime()
})

beforeEach(() => {
  document.documentElement.lang = 'zh-CN'
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.restoreAllMocks()
})

const q = <T extends Element>(selector: string): T => {
  const node = document.querySelector(selector)
  if (!node) throw new Error(`missing ${selector}`)
  return node as T
}

const mount = (html: string): void => {
  document.body.innerHTML = html
}

describe('installUiRuntime', () => {
  it('injects the scoped stylesheet once and is idempotent', () => {
    installUiRuntime()
    installUiRuntime()
    const styles = document.querySelectorAll(`#${UI_RUNTIME_STYLE_ID}`)
    expect(styles).toHaveLength(1)
    expect(styles[0].textContent).toContain('pm-card')
    expect(styles[0].textContent).toContain('pm-table th')
    expect(customElements.get('pm-card')).toBeTruthy()
    expect(customElements.get('pm-table')).toBeTruthy()
  })
})

describe('card design tokens (Apple-inspired distilled style)', () => {
  it('declares the --pm-card-* tokens on :root and uses the single accent + 400/600 weight ladder', () => {
    for (const token of [
      '--pm-card-canvas: #ffffff',
      '--pm-card-surface: #f5f5f7',
      '--pm-card-ink: #1d1d1f',
      '--pm-card-muted: #7a7a7a',
      '--pm-card-accent: #0066cc',
      '--pm-card-gap: 14px',
    ]) {
      expect(UI_RUNTIME_STYLE).toContain(token)
    }
    // One accent only: the old app blue / ad-hoc hexes are gone from the runtime.
    expect(UI_RUNTIME_STYLE).not.toContain('#1677ff')
    expect(UI_RUNTIME_STYLE).toContain('var(--pm-card-accent)')
    // 2027-01-02 user ruling: no rounded rectangles, no thick left-border
    // callouts (both read as AI-generated card clichés) — square document style.
    expect(UI_RUNTIME_STYLE).not.toMatch(/border-radius/)
    expect(UI_RUNTIME_STYLE).not.toMatch(/border-left/)
    expect(UI_RUNTIME_STYLE).toContain('pm-callout::before')
    expect(UI_RUNTIME_STYLE).toContain("width: 6px; height: 6px")
    // 2027-01-02: pre-wrap on callout/text turned the newlines between
    // component children into huge blank rows (user screenshot). Markers sit
    // in an absolute gutter instead of leading an inline box before blocks.
    expect(UI_RUNTIME_STYLE).not.toContain('pre-wrap')
    expect(UI_RUNTIME_STYLE).toMatch(/pm-callout\s*\{[^}]*position:\s*relative;[^}]*padding:\s*0 0 0 16px/)
    expect(UI_RUNTIME_STYLE).toMatch(/pm-callout::before\s*\{[^}]*position:\s*absolute/)
    expect(UI_RUNTIME_STYLE).toContain('pm-callout > * + * { margin-top: 6px; }')
    // Apple's weight ladder has no 500 — body 400, emphasis 600.
    expect(UI_RUNTIME_STYLE).not.toMatch(/font-weight:\s*500/)
    expect(UI_RUNTIME_STYLE).toContain("'SF Pro Text'")
    expect(UI_RUNTIME_STYLE).toContain('font-variant-numeric: tabular-nums')
    // No decorative shadows or gradients on chrome.
    expect(UI_RUNTIME_STYLE).not.toMatch(/linear-gradient|box-shadow/)
  })
})

describe('pm-card / pm-section / containers', () => {
  it('builds the card header + body and section title wrapper, removing title attrs', () => {
    mount(`
      <pm-card title="工作区体检">
        <pm-section title="小结">
          <pm-grid cols="3">
            <pm-callout tone="warn">注意</pm-callout>
            <pm-text variant="caption">说明</pm-text>
            <pm-divider></pm-divider>
          </pm-grid>
        </pm-section>
      </pm-card>
    `)
    const card = q<HTMLElement>('pm-card')
    expect(card.getAttribute('title')).toBeNull()
    expect(card.firstElementChild?.className).toBe('pm-card-title')
    expect(card.firstElementChild?.textContent).toBe('工作区体检')
    const body = q<HTMLElement>('pm-card > .pm-card-body')
    expect(body.querySelector('pm-section')).not.toBeNull()
    const section = q<HTMLElement>('pm-section')
    expect(section.getAttribute('title')).toBeNull()
    expect(section.firstElementChild?.className).toBe('pm-section-title')
    expect(section.querySelector('pm-grid pm-callout')?.textContent).toBe('注意')
    expect(section.querySelector('pm-grid pm-text')?.textContent).toBe('说明')
  })

  it('pm-section without a title keeps children untouched (no crash)', () => {
    mount('<pm-section><span>x</span></pm-section>')
    const section = q<HTMLElement>('pm-section')
    expect(section.querySelector('.pm-section-title')).toBeNull()
    expect(section.textContent).toBe('x')
  })

  it('pm-card without a title still wraps children in the body', () => {
    mount('<pm-card><p>plain</p></pm-card>')
    expect(q<HTMLElement>('pm-card > .pm-card-body').textContent).toBe('plain')
    expect(document.querySelector('.pm-card-title')).toBeNull()
  })
})

describe('pm-tabs', () => {
  it('builds tab buttons from pm-tab children and switches panels locally', () => {
    mount(`
      <pm-tabs>
        <pm-tab title="明细"><p>one</p></pm-tab>
        <pm-tab title="概览"><p>two</p></pm-tab>
      </pm-tabs>
    `)
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('pm-tab'))
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.pm-tabbtn'))
    expect(buttons.map((b) => b.textContent)).toEqual(['明细', '概览'])
    expect(buttons[0].classList.contains('pm-tabbtn-on')).toBe(true)
    expect(tabs[0].hasAttribute('hidden')).toBe(false)
    expect(tabs[1].hasAttribute('hidden')).toBe(true)
    expect(tabs[0].getAttribute('title')).toBeNull()
    buttons[1].click()
    expect(tabs[0].hasAttribute('hidden')).toBe(true)
    expect(tabs[1].hasAttribute('hidden')).toBe(false)
    expect(buttons[1].classList.contains('pm-tabbtn-on')).toBe(true)
    expect(buttons[0].classList.contains('pm-tabbtn-on')).toBe(false)
  })

  it('falls back to a numbered label and ignores a tab-less container', () => {
    mount('<pm-tabs><pm-tab><p>x</p></pm-tab></pm-tabs>')
    expect(document.querySelector('.pm-tabbtn')?.textContent).toBe('Tab 1')
    mount('<pm-tabs><p>not tabs</p></pm-tabs>')
    expect(document.querySelector('.pm-tabbtn')).toBeNull()
  })
})

const TABLE_HTML = `
  <pm-table filterable highlight="budget" density="compact" zebra>
    <table>
      <thead><tr>
        <th data-kind="path">文件</th>
        <th data-kind="line">行</th>
        <th data-kind="mono">片段</th>
      </tr></thead>
      <tbody>
        <tr><td>src/beta.ts</td><td>3</td><td>import { budget } from "./a"</td></tr>
        <tr><td>src/alpha.ts</td><td>12</td><td>const budget = applyToolResultBudget(</td></tr>
        <tr><td>docs/gamma.md</td><td>8</td><td>budget 段落说明</td></tr>
      </tbody>
    </table>
  </pm-table>
`

describe('pm-table', () => {
  it('wraps the table, styles kind columns, highlights mono cells, and sorts numerically', () => {
    mount(TABLE_HTML)
    const table = q<HTMLTableElement>('pm-table table')
    expect(q<HTMLElement>('pm-table > .pm-table-wrap')?.contains(table)).toBe(true)
    const rows = Array.from(table.tBodies[0].rows)
    expect(rows[0].cells[0].classList.contains('pm-cell-path')).toBe(true)
    expect(rows[0].cells[1].classList.contains('pm-cell-line')).toBe(true)
    expect(rows[0].cells[2].classList.contains('pm-cell-mono')).toBe(true)
    // highlight wraps the query occurrence in the mono column only.
    expect(rows[0].cells[2].querySelector('mark.pm-table-mark')?.textContent).toBe('budget')
    expect(rows[0].cells[0].querySelector('mark')).toBeNull()

    const lineHeader = table.tHead!.rows[0].cells[1] as HTMLTableCellElement
    expect(lineHeader.classList.contains('pm-sortable')).toBe(true)
    lineHeader.click()
    expect(Array.from(table.tBodies[0].rows).map((r) => r.cells[1].textContent)).toEqual(['3', '8', '12'])
    expect(lineHeader.classList.contains('pm-sort-asc')).toBe(true)
    lineHeader.click()
    expect(Array.from(table.tBodies[0].rows).map((r) => r.cells[1].textContent)).toEqual(['12', '8', '3'])
    expect(lineHeader.classList.contains('pm-sort-desc')).toBe(true)
  })

  it('filter input hides non-matching rows and shows the localized empty row', () => {
    mount(TABLE_HTML)
    const input = q<HTMLInputElement>('.pm-table-filter')
    expect(input.placeholder).toBe('在结果中筛选…')
    input.value = 'alpha'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const rows = Array.from(q<HTMLTableElement>('pm-table table').tBodies[0].rows)
    expect(rows.filter((r) => r.style.display !== 'none')).toHaveLength(1)
    expect(rows.find((r) => r.style.display !== 'none')?.textContent).toContain('src/alpha.ts')
    input.value = 'zzz'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    expect(document.querySelector('.pm-table-empty')?.textContent).toBe('没有匹配的行')
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    expect(document.querySelector('.pm-table-empty')).toBeNull()
  })

  it('filter box defaults on past 8 rows and honours filterable="false"/attr presence', () => {
    const rows = Array.from({ length: 10 }, (_, i) => `<tr><td>row ${i}</td></tr>`).join('')
    mount(`<pm-table><table><tbody>${rows}</tbody></table></pm-table>`)
    expect(document.querySelector('.pm-table-filter')).not.toBeNull()
    mount(`<pm-table filterable="false"><table><tbody>${rows}</tbody></table></pm-table>`)
    expect(document.querySelector('.pm-table-filter')).toBeNull()
    mount('<pm-table><table><tbody><tr><td>a</td></tr></tbody></table></pm-table>')
    expect(document.querySelector('.pm-table-filter')).toBeNull()
    mount('<pm-table filterable><table><tbody><tr><td>a</td></tr></tbody></table></pm-table>')
    expect(document.querySelector('.pm-table-filter')).not.toBeNull()
  })

  it('a path+line column pair makes rows clickable and posts pm-open-file to the host', () => {
    const spy = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
    mount(TABLE_HTML)
    const row = q<HTMLTableRowElement>('pm-table tbody tr')
    expect(row.hasAttribute('data-pm-clickable')).toBe(true)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toEqual({ type: 'pm-open-file', path: 'src/beta.ts', line: 3 })
    // A click on an interactive child never triggers the row bridge.
    mount('<pm-table><table><tbody><tr data-path="a.ts"><td><a href="#">link</a></td></tr></tbody></table></pm-table>')
    const link = q<HTMLAnchorElement>('pm-table a')
    link.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('explicit data-path/data-line attrs override column-derived targets', () => {
    const spy = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
    mount('<pm-table><table><tbody><tr data-path="override.ts" data-line="42"><td>x</td></tr></tbody></table></pm-table>')
    const row = q<HTMLTableRowElement>('pm-table tbody tr')
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(spy.mock.calls[0][0]).toEqual({ type: 'pm-open-file', path: 'override.ts', line: 42 })
  })

  it('uses English strings when the document is English', () => {
    document.documentElement.lang = 'en'
    mount(TABLE_HTML)
    expect(q<HTMLInputElement>('.pm-table-filter').placeholder).toBe('Filter results…')
  })

  it('a table without <table> is left alone (no crash)', () => {
    mount('<pm-table><p>not a table</p></pm-table>')
    expect(document.querySelector('.pm-table-filter')).toBeNull()
    expect(q<HTMLElement>('pm-table').textContent).toBe('not a table')
  })
})

describe('leaves', () => {
  it('pm-stats / pm-stat build value + label blocks', () => {
    mount('<pm-stats size="sm"><pm-stat label="文件" value="3"></pm-stat><pm-stat label="命中" value="12"></pm-stat></pm-stats>')
    expect(Array.from(document.querySelectorAll('.pm-stat-value')).map((n) => n.textContent)).toEqual(['3', '12'])
    expect(Array.from(document.querySelectorAll('.pm-stat-label')).map((n) => n.textContent)).toEqual(['文件', '命中'])
  })

  it('pm-kv-item turns its text into a value span next to the label', () => {
    mount('<pm-kv><pm-kv-item label="目录">  src/renderer  </pm-kv-item></pm-kv>')
    expect(q('.pm-kv-label').textContent).toBe('目录')
    expect(q('.pm-kv-value').textContent).toBe('src/renderer')
  })

  it('pm-progress clamps the value and renders label + fill width', () => {
    mount('<pm-progress value="72" label="进度"></pm-progress>')
    expect(q('.pm-progress-label').textContent).toBe('进度 · 72%')
    expect(q<HTMLElement>('.pm-progress-fill').style.width).toBe('72%')
    mount('<pm-progress value="120"></pm-progress>')
    expect(q<HTMLElement>('.pm-progress-fill').style.width).toBe('100%')
    mount('<pm-progress value="oops"></pm-progress>')
    expect(q<HTMLElement>('.pm-progress-fill').style.width).toBe('0%')
    expect(document.querySelector('.pm-progress-label')).toBeNull()
  })

  it('pm-image keeps data URLs and converts workspace paths to local-file URLs', () => {
    mount('<pm-image src="data:image/png;base64,AAA" alt="a"></pm-image>')
    const img = q<HTMLImageElement>('pm-image img')
    expect(img.getAttribute('src')).toBe('data:image/png;base64,AAA')
    expect(img.alt).toBe('a')
    mount('<pm-image src="/ws/shot #1.png"></pm-image>')
    const local = q<HTMLImageElement>('pm-image img')
    expect(local.getAttribute('src')).toBe('local-file:///ws/shot%20%231.png')
    mount('<pm-image></pm-image>')
    expect(document.querySelector('pm-image img')).toBeNull()
  })
})
