// ── UI runtime: prebuilt Web Components for ```html cards ──
// (PLAN-ui-surface-webs) The ```ui JSON fence is retired from the model-facing
// prompt — the html card now ships a small runtime that upgrades a handful of
// `pm-*` custom elements, so the model can write either plain HTML (unchanged)
// or these declarative components (fewer tokens than hand-written CSS, native
// look). The runtime runs inside the card's opaque-origin sandboxed iframe:
// no network, no host DOM, no electronAPI — the only host channel is the
// namespaced postMessage bridge (height/width already live in html-inject;
// row clicks post `pm-open-file`, validated host-side).
//
// Styling is light-palette on purpose: the iframe card's background is white
// in both app themes (see HtmlArtifactCard), so the components match the light
// palette the old native ui card used in light mode and keep plain html cards
// untouched (no global body/tag rules — every rule is scoped to pm-* tags or
// classes the runtime itself creates; the single `:root` block only declares
// custom properties, so model-written HTML can opt into the same tokens).
//
// Design language distilled from the Apple DESIGN.md reference, then stripped
// of the AI-card clichés (2027-01-02 user ruling: no rounded rectangles, no
// thick left-border callout bars): quiet chrome, white/parchment surfaces +
// hairlines, ONE Action Blue accent, 400/600 weights only, SQUARE corners,
// generous whitespace, no decorative gradients/shadows on chrome. Values live
// in --pm-card-* so a future reskin is one block, not a rewrite.

export const UI_RUNTIME_STYLE_ID = 'pm-ui-runtime-styles'

/** Every rule is scoped to `pm-*` tags or runtime-owned classes, so a model's
 *  own HTML/CSS keeps its default rendering exactly as before. */
export const UI_RUNTIME_STYLE = `
:root {
  --pm-card-canvas: #ffffff;
  --pm-card-surface: #f5f5f7;
  --pm-card-surface-soft: #fafafc;
  --pm-card-border: #e0e0e0;
  --pm-card-hairline: #f0f0f0;
  --pm-card-ink: #1d1d1f;
  --pm-card-body: #333333;
  --pm-card-muted: #7a7a7a;
  --pm-card-accent: #0066cc;
  --pm-card-success: #248a3d;
  --pm-card-warn: #b25000;
  --pm-card-error: #d70015;
  --pm-card-gap: 14px;
}
pm-card, pm-section, pm-stack, pm-grid, pm-tabs, pm-tab, pm-table, pm-stats, pm-stat,
pm-callout, pm-text, pm-kv, pm-kv-item, pm-list, pm-progress, pm-image, pm-divider {
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', Roboto, 'Helvetica Neue', 'Microsoft YaHei', Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
pm-card { display: block; background: var(--pm-card-canvas); font-size: 13px; line-height: 1.6; color: var(--pm-card-ink); }
.pm-card-title { padding: 18px 20px 12px; border-bottom: 1px solid var(--pm-card-hairline); background: transparent; font-weight: 600; color: var(--pm-card-ink); font-size: 18px; line-height: 1.25; letter-spacing: -0.2px; }
.pm-card-body { padding: 16px 20px 20px; display: flex; flex-direction: column; gap: var(--pm-card-gap); }
.pm-children { display: flex; flex-direction: column; gap: var(--pm-card-gap); }
pm-section { display: block; }
.pm-section-title { font-size: 14px; font-weight: 600; color: var(--pm-card-ink); margin-bottom: 8px; line-height: 1.4; }
pm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--pm-card-gap); align-items: stretch; }
pm-grid[cols="3"], pm-grid[columns="3"] { grid-template-columns: repeat(3, minmax(0, 1fr)); }
pm-grid > * { min-width: 0; }
pm-stack { display: flex; flex-direction: column; gap: var(--pm-card-gap); }
pm-stack[direction="horizontal"] { flex-direction: row; align-items: flex-start; }
pm-stack[direction="horizontal"] > * { flex: 1; min-width: 0; }
pm-tabs { display: block; }
.pm-tabbar { display: flex; gap: 4px; border-bottom: 1px solid var(--pm-card-hairline); margin-bottom: 12px; }
.pm-tabbtn { border: none; background: transparent; cursor: pointer; font: inherit; font-size: 13px; padding: 7px 2px; margin-right: 18px; color: var(--pm-card-muted); font-weight: 400; border-bottom: 2px solid transparent; margin-bottom: -1px; user-select: none; }
.pm-tabbtn.pm-tabbtn-on { color: var(--pm-card-accent); font-weight: 600; border-bottom-color: var(--pm-card-accent); }
pm-tab { display: block; }
pm-tab[hidden] { display: none; }
pm-divider { display: block; height: 1px; background: var(--pm-card-hairline); margin: 2px 0; }
pm-stats { display: flex; flex-wrap: wrap; gap: 10px 36px; align-items: flex-end; }
pm-stat { display: block; }
.pm-stat-value { font-size: 28px; font-weight: 600; color: var(--pm-card-ink); line-height: 1.1; letter-spacing: -0.4px; font-variant-numeric: tabular-nums; }
.pm-stat-label { margin-top: 6px; font-size: 12px; color: var(--pm-card-muted); line-height: 1.3; }
pm-stats[size="sm"] .pm-stat-value { font-size: 18px; }
pm-stats[size="sm"] .pm-stat-label { font-size: 11px; }
pm-stats[size="lg"] .pm-stat-value { font-size: 36px; }
pm-stats[size="lg"] .pm-stat-label { font-size: 12px; }
pm-callout { display: block; position: relative; padding: 0 0 0 16px; font-size: 13px; line-height: 1.65; color: var(--pm-card-body); background: transparent; white-space: normal; word-break: break-word; }
pm-callout::before { content: ''; position: absolute; left: 0; top: 0.6em; width: 6px; height: 6px; background: var(--pm-card-accent); }
pm-callout > * + * { margin-top: 6px; }
pm-callout[tone="success"]::before { background: var(--pm-card-success); }
pm-callout[tone="warn"]::before { background: var(--pm-card-warn); }
pm-callout[tone="error"]::before { background: var(--pm-card-error); }
pm-text { display: block; font-size: 13px; color: var(--pm-card-body); line-height: 1.65; white-space: normal; word-break: break-word; }
pm-text[variant="caption"] { font-size: 11px; color: var(--pm-card-muted); }
pm-text[variant="strong"] { font-size: 14px; font-weight: 600; color: var(--pm-card-ink); }
pm-kv { display: block; }
pm-kv-item { display: flex; align-items: baseline; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--pm-card-hairline); }
pm-kv-item:last-child { border-bottom: none; }
.pm-kv-label { font-size: 12px; color: var(--pm-card-muted); flex-shrink: 0; min-width: 84px; }
.pm-kv-value { font-size: 13px; color: var(--pm-card-ink); word-break: break-word; }
pm-list { display: block; margin: 0; padding-left: 20px; font-size: 13px; line-height: 1.7; color: var(--pm-card-body); }
pm-list > li { display: list-item; list-style: disc; margin: 4px 0; word-break: break-word; }
pm-list[ordered]:not([ordered="false"]) > li { list-style: decimal; }
pm-progress { display: block; }
.pm-progress-label { font-size: 12px; color: var(--pm-card-muted); margin-bottom: 6px; }
.pm-progress-track { height: 4px; max-width: 320px; background: var(--pm-card-surface); overflow: hidden; }
.pm-progress-fill { height: 100%; background: var(--pm-card-accent); }
pm-image { display: block; }
pm-image img { display: block; max-width: 100%; }
pm-table { display: block; }
.pm-table-filter { width: 100%; max-width: 320px; height: 30px; box-sizing: border-box; padding: 0; font-size: 13px; color: var(--pm-card-ink); background: transparent; border: none; border-bottom: 1px solid var(--pm-card-border); margin-bottom: 8px; font-family: inherit; outline: none; }
.pm-table-filter:focus { border-bottom-color: var(--pm-card-accent); }
.pm-table-wrap { overflow-x: auto; }
pm-table table { display: table; width: 100%; margin: 0; border-collapse: collapse; font-size: 13px; }
pm-table th { padding: 8px 14px 8px 0; font-size: 11px; font-weight: 600; color: var(--pm-card-muted); border-bottom: 1px solid var(--pm-card-border); background: transparent; white-space: nowrap; user-select: none; text-align: left; }
pm-table th[data-kind="line"] { text-align: right; }
pm-table th.pm-sortable { cursor: pointer; }
pm-table th.pm-sort-asc::after { content: ' \\25B2'; font-size: 10px; }
pm-table th.pm-sort-desc::after { content: ' \\25BC'; font-size: 10px; }
pm-table td { padding: 9px 14px 9px 0; line-height: 1.5; border-bottom: 1px solid var(--pm-card-hairline); color: var(--pm-card-body); vertical-align: top; }
pm-table th:last-child, pm-table td:last-child { padding-right: 0; }
pm-table tbody tr:last-child td { border-bottom: none; }
pm-table[zebra] tbody tr:nth-child(even) { background: var(--pm-card-surface-soft); }
pm-table[density="compact"] th, pm-table[density="compact"] td { padding-top: 5px; padding-bottom: 5px; }
.pm-cell-mono, .pm-cell-path, .pm-cell-line { font-family: 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace; font-size: 12px; white-space: nowrap; }
.pm-cell-line { font-variant-numeric: tabular-nums; }
.pm-cell-path { color: var(--pm-card-ink); max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.pm-cell-mono { max-width: 360px; overflow: hidden; text-overflow: ellipsis; }
.pm-cell-line { text-align: right; }
pm-table tr[data-pm-clickable] { cursor: pointer; }
pm-table tr[data-pm-clickable]:hover { background: var(--pm-card-surface-soft); }
.pm-table-mark { background: rgba(255, 214, 102, 0.35); }
pm-table .pm-table-empty { padding: 18px 12px; text-align: center; color: var(--pm-card-muted); font-size: 13px; }
`

function attrOf(el: Element, name: string): string {
  return (el.getAttribute(name) ?? '').trim()
}

function make(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function moveChildren(from: Element, to: Element): void {
  while (from.firstChild) to.appendChild(from.firstChild)
}

function postToHost(message: Record<string, unknown>): void {
  try {
    const target = window.parent || window
    target.postMessage(message, '*')
  } catch {
    // A detached/opaque parent simply ignores the message.
  }
}

const TABLE_KINDS = new Set(['text', 'mono', 'path', 'line'])

function isZhLocale(): boolean {
  const lang = (document.documentElement.getAttribute('lang')
    || (typeof navigator !== 'undefined' ? navigator.language : '')
    || '').toLowerCase()
  return lang === '' || lang.startsWith('zh')
}

function strings(): { filter: string; empty: string } {
  return isZhLocale()
    ? { filter: '在结果中筛选…', empty: '没有匹配的行' }
    : { filter: 'Filter results…', empty: 'No matching rows' }
}

function ensureStyles(): void {
  if (document.getElementById(UI_RUNTIME_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = UI_RUNTIME_STYLE_ID
  style.textContent = UI_RUNTIME_STYLE
  ;(document.head ?? document.documentElement).appendChild(style)
}

function resolveImageSrc(raw: string): string {
  if (/^(data:|local-file:|https?:|blob:|\/\/)/i.test(raw)) return raw
  // Mirrors shared/preview/local-file-url.ts: encodeURI keeps / and :, while
  // # and ? must be escaped or they split the URL and the serve fetch 403s.
  const p = encodeURI(raw.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')
  return `local-file://${p}`
}

function highlightCell(cell: HTMLTableCellElement, query: string): void {
  if (cell.children.length > 0) return
  const text = cell.textContent ?? ''
  const needle = query.toLowerCase()
  if (!text || !needle || !text.toLowerCase().includes(needle)) return
  cell.textContent = ''
  const lower = text.toLowerCase()
  let cursor = 0
  for (;;) {
    const at = lower.indexOf(needle, cursor)
    if (at === -1) {
      if (cursor < text.length) cell.appendChild(document.createTextNode(text.slice(cursor)))
      break
    }
    if (at > cursor) cell.appendChild(document.createTextNode(text.slice(cursor, at)))
    const mark = document.createElement('mark')
    mark.className = 'pm-table-mark'
    mark.textContent = text.slice(at, at + needle.length)
    cell.appendChild(mark)
    cursor = at + needle.length
  }
}

/** Define the custom elements. Classes are created inside this function so
 *  importing the module in a non-DOM environment never touches HTMLElement. */
function defineElements(): void {
  class PmCardElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const title = attrOf(this, 'title')
      if (title) this.removeAttribute('title')
      const body = make('div', 'pm-card-body')
      moveChildren(this, body)
      if (title) this.appendChild(make('div', 'pm-card-title', title))
      this.appendChild(body)
    }
  }

  class PmSectionElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const title = attrOf(this, 'title')
      if (!title) return
      this.removeAttribute('title')
      const children = make('div', 'pm-children')
      moveChildren(this, children)
      this.appendChild(make('div', 'pm-section-title', title))
      this.appendChild(children)
    }
  }

  class PmTabsElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const tabs = Array.from(this.children).filter((c): c is HTMLElement => c.tagName === 'PM-TAB')
      if (tabs.length === 0) return
      const bar = make('div', 'pm-tabbar')
      const buttons: HTMLButtonElement[] = []
      const activate = (index: number): void => {
        tabs.forEach((tab, i) => {
          if (i === index) tab.removeAttribute('hidden')
          else tab.setAttribute('hidden', '')
        })
        buttons.forEach((btn, i) => btn.classList.toggle('pm-tabbtn-on', i === index))
      }
      tabs.forEach((tab, index) => {
        const title = attrOf(tab, 'title') || `Tab ${index + 1}`
        tab.removeAttribute('title')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'pm-tabbtn'
        btn.textContent = title
        btn.addEventListener('click', () => activate(index))
        buttons.push(btn)
        bar.appendChild(btn)
      })
      this.insertBefore(bar, this.firstChild)
      activate(0)
    }
  }

  class PmTableElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const table = this.querySelector('table')
      if (!table) return

      const allRows = Array.from(table.rows)
      let headerRow: HTMLTableRowElement | null = table.tHead?.rows[0] ?? null
      if (!headerRow && allRows.length > 0) {
        const first = allRows[0]
        if (first.cells.length > 0 && Array.from(first.cells).every((c) => c.tagName === 'TH')) {
          headerRow = first
        }
      }
      const headerCells = headerRow ? Array.from(headerRow.cells) : []
      const kinds = headerCells.map((th) => {
        const kind = attrOf(th, 'data-kind')
        return TABLE_KINDS.has(kind) ? kind : 'text'
      })
      const tbody = table.tBodies[0] ?? null
      const bodyRows = allRows.filter((row) => row !== headerRow && !row.closest('thead'))

      // Column kinds drive the cell font/nowrap/ellipsis styling.
      for (const row of bodyRows) {
        Array.from(row.cells).forEach((cell, ci) => {
          const kind = kinds[ci]
          if (kind === 'mono' || kind === 'path' || kind === 'line') cell.classList.add(`pm-cell-${kind}`)
        })
      }

      const highlight = (this.getAttribute('highlight') ?? '').trim()
      if (highlight) {
        for (const row of bodyRows) {
          Array.from(row.cells).forEach((cell, ci) => {
            if (kinds[ci] === 'mono') highlightCell(cell, highlight)
          })
        }
      }

      // Wrap the table in the horizontal-scroll shell and prepend the filter.
      const wrap = make('div', 'pm-table-wrap')
      const parent = table.parentNode
      if (parent) parent.insertBefore(wrap, table)
      wrap.appendChild(table)

      const filterableAttr = this.getAttribute('filterable')
      const filterable = filterableAttr !== null
        ? filterableAttr !== 'false' && filterableAttr !== '0'
        : bodyRows.length > 8
      let emptyRow: HTMLTableRowElement | null = null
      if (filterable) {
        const labels = strings()
        const input = document.createElement('input')
        input.className = 'pm-table-filter'
        input.type = 'text'
        input.placeholder = labels.filter
        input.setAttribute('aria-label', labels.filter)
        const showEmpty = (show: boolean): void => {
          if (!tbody) return
          if (!emptyRow) {
            emptyRow = document.createElement('tr')
            emptyRow.className = 'pm-table-empty-row'
            const td = document.createElement('td')
            td.className = 'pm-table-empty'
            td.colSpan = Math.max(1, headerCells.length || bodyRows[0]?.cells.length || 1)
            td.textContent = labels.empty
            emptyRow.appendChild(td)
          }
          if (show) {
            if (!emptyRow.parentElement) tbody.appendChild(emptyRow)
          } else {
            emptyRow.remove()
          }
        }
        input.addEventListener('input', () => {
          const q = input.value.trim().toLowerCase()
          let shown = 0
          for (const row of bodyRows) {
            const match = q === '' || (row.textContent ?? '').toLowerCase().includes(q)
            row.style.display = match ? '' : 'none'
            if (match) shown++
          }
          showEmpty(shown === 0 && bodyRows.length > 0)
        })
        this.insertBefore(input, wrap)
      }

      // Column sorting on header click (numeric-aware, stable order).
      const sortRows = (ci: number, dir: 'asc' | 'desc'): void => {
        const sorted = bodyRows.slice().sort((a, b) => {
          const av = (a.cells[ci]?.textContent ?? '').trim()
          const bv = (b.cells[ci]?.textContent ?? '').trim()
          const an = Number(av)
          const bn = Number(bv)
          const numeric = av !== '' && bv !== '' && Number.isFinite(an) && Number.isFinite(bn)
          const cmp = numeric ? an - bn : av.localeCompare(bv)
          return dir === 'asc' ? cmp : -cmp
        })
        if (!tbody) return
        for (const row of sorted) tbody.appendChild(row)
      }
      headerCells.forEach((th, ci) => {
        th.classList.add('pm-sortable')
        th.addEventListener('click', () => {
          const dir: 'asc' | 'desc' = th.dataset.pmSort === 'asc' ? 'desc' : 'asc'
          for (const other of headerCells) {
            delete other.dataset.pmSort
            other.classList.remove('pm-sort-asc', 'pm-sort-desc')
          }
          th.dataset.pmSort = dir
          th.classList.add(dir === 'asc' ? 'pm-sort-asc' : 'pm-sort-desc')
          sortRows(ci, dir)
        })
      })

      // Row click → host preview pane. A `path` + `line` column pair is the
      // descriptor's old contract; explicit data-path/data-line attrs win.
      const pathIdx = kinds.indexOf('path')
      const lineIdx = kinds.indexOf('line')
      const targetOf = (row: HTMLTableRowElement): { path: string; line?: number } | null => {
        let path = attrOf(row, 'data-path')
        let lineRaw = attrOf(row, 'data-line')
        if (!path && pathIdx >= 0) path = (row.cells[pathIdx]?.textContent ?? '').trim()
        if (!lineRaw && lineIdx >= 0) lineRaw = (row.cells[lineIdx]?.textContent ?? '').trim()
        if (!path) return null
        const line = /^\d+$/.test(lineRaw) ? Number(lineRaw) : 0
        return line > 0 ? { path, line } : { path }
      }
      for (const row of bodyRows) {
        const target = targetOf(row)
        if (!target) continue
        row.setAttribute('data-pm-clickable', '')
        row.addEventListener('click', (event) => {
          const t = event.target as Element | null
          if (t && t.closest('a, button, input, select, textarea')) return
          const fresh = targetOf(row)
          if (fresh) postToHost({ type: 'pm-open-file', path: fresh.path, ...(fresh.line !== undefined ? { line: fresh.line } : {}) })
        })
      }
    }
  }

  class PmStatElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      this.appendChild(make('div', 'pm-stat-value', attrOf(this, 'value')))
      this.appendChild(make('div', 'pm-stat-label', attrOf(this, 'label')))
    }
  }

  class PmKvItemElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const value = (this.textContent ?? '').trim()
      this.textContent = ''
      this.appendChild(make('span', 'pm-kv-label', attrOf(this, 'label')))
      this.appendChild(make('span', 'pm-kv-value', value))
    }
  }

  class PmProgressElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const raw = Number(attrOf(this, 'value'))
      const value = Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0
      const label = attrOf(this, 'label')
      if (label) this.appendChild(make('div', 'pm-progress-label', `${label} · ${Math.round(value)}%`))
      const track = make('div', 'pm-progress-track')
      track.setAttribute('role', 'progressbar')
      track.setAttribute('aria-valuenow', String(Math.round(value)))
      track.setAttribute('aria-valuemin', '0')
      track.setAttribute('aria-valuemax', '100')
      const fill = make('div', 'pm-progress-fill')
      fill.style.width = `${value}%`
      track.appendChild(fill)
      this.appendChild(track)
    }
  }

  class PmImageElement extends HTMLElement {
    connectedCallback(): void {
      if (this.dataset.pmReady) return
      this.dataset.pmReady = '1'
      const src = attrOf(this, 'src')
      if (!src) return
      const img = document.createElement('img')
      img.src = resolveImageSrc(src)
      const alt = attrOf(this, 'alt')
      if (alt) img.alt = alt
      this.appendChild(img)
    }
  }

  customElements.define('pm-card', PmCardElement)
  customElements.define('pm-section', PmSectionElement)
  customElements.define('pm-tabs', PmTabsElement)
  customElements.define('pm-table', PmTableElement)
  customElements.define('pm-stat', PmStatElement)
  customElements.define('pm-kv-item', PmKvItemElement)
  customElements.define('pm-progress', PmProgressElement)
  customElements.define('pm-image', PmImageElement)
}

/** Idempotently install the style sheet + custom elements on the current
 *  document. Safe to call more than once (the entry script may run in a doc
 *  that already has them from a prior snapshot? each reload is a fresh doc, but
 *  tests and hot paths reuse the same window). */
export function installUiRuntime(): void {
  if (typeof document === 'undefined' || typeof customElements === 'undefined') return
  if (customElements.get('pm-card')) return
  ensureStyles()
  defineElements()
}
