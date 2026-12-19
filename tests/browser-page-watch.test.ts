/** Page-runtime signal for the browser tool: dialogs + the fault ring.
 *
 *  The two blind spots this file pins (measured on dogfood):
 *  (1) an unlistened `confirm`/`alert`/`prompt`/`beforeunload` is auto-DISMISSED
 *      by Playwright — the click resolves, the page does nothing, and the model
 *      sees the same bytes a successful click returns, so it retries the old ref;
 *  (2) a page throwing on every render (console.error / uncaught pageerror /
 *      failed XHR) snapshots identically to a page that rendered fine.
 *
 *  Coverage split: the listener half drives a fake page emitter (the contract is
 *  "which text reaches the model", not browser behaviour); the formatter half
 *  asserts the exact receipt block; the wiring half scans BrowserService.ts's
 *  source (it imports `electron`, so it cannot be imported here — repo
 *  convention, cf. browser-cdp-idle.test.ts). The last group is a NEGATIVE
 *  surface scan: this feature must not have grown a `tab.logs` verb anywhere.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { Page } from 'playwright-core'
import {
  MAX_DIALOG_NOTES,
  MAX_FAULT_NOTES,
  MAX_NOTE_TEXT,
  NEWEST_NOTES_SHOWN_PER_BLOCK,
  PageNotes,
  composeNotes,
  formatDialogNotes,
  formatFaultNotes,
  watchPage,
  withPageNotes,
} from '../src/main/browser/page-watch'
import { browserError, browserOk } from '../src/shared/browser-client/protocol'
import { BROWSER_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/browser'

/** Minimal Page stand-in: `on` is the only surface watchPage depends on. Each
 *  test builds its own — the module-level WeakSet is keyed by Page handle. */
function fakePage() {
  const listeners = new Map<string, Array<(arg: unknown) => void>>()
  const page = {
    on(event: string, listener: (arg: never) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener as unknown as (arg: unknown) => void)
      listeners.set(event, list)
    },
  }
  return {
    page: page as unknown as Page,
    emit(event: string, arg?: unknown) {
      for (const fn of listeners.get(event) ?? []) fn(arg)
    },
    count(event: string) {
      return (listeners.get(event) ?? []).length
    },
  }
}

function fakeDialog(
  over: {
    type?: string
    message?: string
    defaultValue?: string
    acceptFails?: boolean
    typeThrows?: boolean
  } = {},
) {
  const state = { accepted: 0 }
  return {
    state,
    dialog: {
      type: () => {
        if (over.typeThrows) throw new Error('dialog already gone')
        return over.type ?? 'confirm'
      },
      message: () => over.message ?? '确定删除吗？',
      // Real Playwright returns '' for non-prompt dialogs; watchPage records it
      // as-is and the formatter only prints a non-empty default.
      defaultValue: () => over.defaultValue ?? '',
      accept: async () => {
        state.accepted += 1
        if (over.acceptFails) throw new Error('navigation raced the accept')
      },
    },
  }
}

describe('watchPage: dialogs', () => {
  it('records the dialog, accepts it once, and marks the tab watched', async () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    expect(notes.watching).toBe(false)
    watchPage(page, notes)
    expect(notes.watching).toBe(true)

    const { dialog, state } = fakeDialog({ type: 'confirm', message: '确定删除吗？' })
    emit('dialog', dialog)
    await Promise.resolve()
    expect(state.accepted).toBe(1)
    expect(notes.drainDialogs()).toEqual([{ type: 'confirm', message: '确定删除吗？', defaultValue: '' }])
  })

  it('carries a prompt default value through to the note', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('dialog', fakeDialog({ type: 'prompt', message: '名称', defaultValue: '新文件夹' }).dialog)
    expect(notes.drainDialogs()).toEqual([{ type: 'prompt', message: '名称', defaultValue: '新文件夹' }])
  })

  it('drains once — a dialog is news exactly once', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('dialog', fakeDialog().dialog)
    expect(notes.drainDialogs()).toHaveLength(1)
    expect(notes.drainDialogs()).toEqual([])
  })

  it('is idempotent per Page handle: a second watchPage on the same page does not double-listen', () => {
    const notes = new PageNotes()
    const { page, emit, count } = fakePage()
    watchPage(page, notes)
    watchPage(page, notes)
    expect(count('dialog')).toBe(1)
    emit('dialog', fakeDialog().dialog)
    expect(notes.drainDialogs()).toHaveLength(1)
  })

  it('still marks the tab watched when the page handle was already wired', () => {
    const { page } = fakePage()
    watchPage(page, new PageNotes())
    const second = new PageNotes()
    watchPage(page, second)
    expect(second.watching).toBe(true)
  })

  it('swallows a lost accept race (a navigation may kill the dialog first)', async () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('dialog', fakeDialog({ acceptFails: true }).dialog)
    await Promise.resolve()
    await Promise.resolve()
    // the record survives; the rejected accept must not surface as an unhandled throw
    expect(notes.drainDialogs()).toHaveLength(1)
  })

  it('records what it has when the dialog is already gone (type() throws)', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('dialog', fakeDialog({ typeThrows: true }).dialog)
    const [note] = notes.drainDialogs()
    expect(note.type).toBe('dialog') // the fallback type, not a crash
    expect(note.message).toBe('')
    expect('defaultValue' in note).toBe(false)
  })

  it('compacts whitespace and caps one note at MAX_NOTE_TEXT', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('dialog', fakeDialog({ message: `第一行\n\t  第二行   ${'x'.repeat(500)}` }).dialog)
    const [note] = notes.drainDialogs()
    expect(note.message).not.toContain('\n')
    expect(note.message.startsWith('第一行 第二行')).toBe(true)
    expect(note.message.length).toBe(MAX_NOTE_TEXT)
  })

  it('caps the dialog ring at MAX_DIALOG_NOTES, dropping the oldest', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    for (let i = 0; i < MAX_DIALOG_NOTES + 2; i++) emit('dialog', fakeDialog({ message: `m${i}` }).dialog)
    const drained = notes.drainDialogs()
    expect(drained).toHaveLength(MAX_DIALOG_NOTES)
    expect(drained[0].message).toBe('m2')
    expect(drained[drained.length - 1].message).toBe(`m${MAX_DIALOG_NOTES + 1}`)
  })
})

describe('watchPage: runtime faults', () => {
  it('records console error and warning, ignoring log/info/debug', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('console', { type: () => 'log', text: () => 'plain log' })
    emit('console', { type: () => 'info', text: () => 'info' })
    emit('console', { type: () => 'debug', text: () => 'debug' })
    expect(notes.faultsSince(0)).toEqual([])
    expect(notes.faultSeq).toBe(0)

    emit('console', { type: () => 'error', text: () => 'Uncaught TypeError: boom' })
    emit('console', { type: () => 'warning', text: () => 'deprecated api' })
    expect(notes.faultsSince(0)).toEqual([
      { seq: 1, kind: 'console', level: 'error', text: 'Uncaught TypeError: boom', count: 1 },
      { seq: 2, kind: 'console', level: 'warning', text: 'deprecated api', count: 1 },
    ])
  })

  it('ignores a console message whose accessors throw', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('console', {
      type: () => {
        throw new Error('gone')
      },
      text: () => 'x',
    })
    expect(notes.faultsSince(0)).toEqual([])
  })

  it('formats a pageerror as Name: message, with an Error fallback', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('pageerror', Object.assign(new Error('x is not a function'), { name: 'TypeError' }))
    emit('pageerror', 'bare string throw')
    expect(notes.faultsSince(0).map((f) => f.text)).toEqual(['TypeError: x is not a function', 'Error: bare string throw'])
  })

  it('keeps https request failures and drops data:/blob:, ERR_ABORTED and ERR_CANCELED', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    const req = (url: string, errorText: string) => ({ url: () => url, method: () => 'GET', failure: () => ({ errorText }) })

    emit('requestfailed', req('https://api.example.com/a', 'net::ERR_CONNECTION_REFUSED'))
    emit('requestfailed', req('data:text/plain,hi', 'net::ERR_FAILED'))
    emit('requestfailed', req('blob:https://x/y', 'net::ERR_FAILED'))
    emit('requestfailed', req('https://api.example.com/nav', 'net::ERR_ABORTED'))
    emit('requestfailed', req('https://api.example.com/nav2', 'net::ERR_CANCELED'))
    expect(notes.faultsSince(0)).toEqual([
      { seq: 1, kind: 'requestfailed', text: 'GET https://api.example.com/a — net::ERR_CONNECTION_REFUSED', count: 1 },
    ])
  })

  it('names the failure even when the request reports none', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('requestfailed', { url: () => 'https://x.example/a', method: () => 'POST', failure: () => null })
    expect(notes.faultsSince(0)[0].text).toBe('POST https://x.example/a — request failed')
  })

  it('ignores a request whose accessors throw', () => {
    const notes = new PageNotes()
    const { page, emit } = fakePage()
    watchPage(page, notes)
    emit('requestfailed', {
      url: () => {
        throw new Error('gone')
      },
      method: () => 'GET',
      failure: () => null,
    })
    expect(notes.faultsSince(0)).toEqual([])
  })
})

describe('PageNotes: dedupe, ring caps and the cursor protocol', () => {
  it('merges identical consecutive faults and bumps the seq so a stale cursor still sees them', () => {
    const notes = new PageNotes()
    notes.recordFault('console', 'boom', 'error')
    const cursor = notes.faultSeq // a reader that already saw the first 'boom'
    expect(cursor).toBe(1)

    notes.recordFault('console', 'boom', 'error')
    notes.recordFault('console', 'boom', 'error')

    const all = notes.faultsSince(0)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ seq: 3, text: 'boom', count: 3 })
    // The merged entry is news again: its seq moved past the stale cursor.
    expect(notes.faultsSince(cursor)).toHaveLength(1)
    expect(notes.faultsSince(notes.faultSeq)).toEqual([])
  })

  it('does not merge across a changed level or a changed text', () => {
    const notes = new PageNotes()
    notes.recordFault('console', 'boom', 'error')
    notes.recordFault('console', 'boom', 'warning')
    notes.recordFault('console', 'other', 'warning')
    expect(notes.faultsSince(0).map((f) => [f.level, f.text, f.count])).toEqual([
      ['error', 'boom', 1],
      ['warning', 'boom', 1],
      ['warning', 'other', 1],
    ])
  })

  it('ignores a fault whose text compacts to nothing', () => {
    const notes = new PageNotes()
    notes.recordFault('console', '  \n\t ')
    expect(notes.faultSeq).toBe(0)
    expect(notes.faultsSince(0)).toEqual([])
  })

  it('caps the fault ring at MAX_FAULT_NOTES, keeping the newest', () => {
    const notes = new PageNotes()
    for (let i = 0; i < MAX_FAULT_NOTES + 5; i++) notes.recordFault('pageerror', `err ${i}`)
    const all = notes.faultsSince(0)
    expect(all).toHaveLength(MAX_FAULT_NOTES)
    expect(all[0].text).toBe('err 5')
    expect(all[all.length - 1].text).toBe(`err ${MAX_FAULT_NOTES + 4}`)
  })
})

describe('formatters: the exact receipt block', () => {
  it('renders one dialog line per action, with the action named', () => {
    const block = formatDialogNotes([
      { type: 'confirm', message: '确定删除吗？' },
      { type: 'prompt', message: '名称', defaultValue: '新文件夹' },
      { type: 'alert', message: '' },
      { type: 'beforeunload', message: '' },
      { type: 'weird', message: 'x' },
    ])
    expect(block).toBe(
      [
        '〔页面弹窗（已自动处理 5 个）〕',
        '- confirm 「确定删除吗？」 → 已点「确定」',
        '- prompt 「名称」，默认「新文件夹」 → 已提交默认值',
        '- alert → 已关闭',
        '- beforeunload → 已确认离开',
        '- weird 「x」 → 已自动处理',
      ].join('\n'),
    )
  })

  it('renders at most the newest 5 dialogs and names the remainder', () => {
    const dialogs = Array.from({ length: NEWEST_NOTES_SHOWN_PER_BLOCK + 2 }, (_, i) => ({
      type: 'alert',
      message: `m${i}`,
    }))
    const lines = formatDialogNotes(dialogs).split('\n')
    expect(lines[0]).toBe(`〔页面弹窗（已自动处理 ${NEWEST_NOTES_SHOWN_PER_BLOCK + 2} 个）〕`)
    expect(lines[1]).toBe('…还有 2 个较早的弹窗未列出')
    expect(lines[2]).toBe('- alert 「m2」 → 已关闭')
    expect(lines[lines.length - 1]).toBe(`- alert 「m${NEWEST_NOTES_SHOWN_PER_BLOCK + 1}」 → 已关闭`)
  })

  it('renders nothing for an empty dialog list', () => {
    expect(formatDialogNotes([])).toBe('')
  })

  it('sums ×N counts into the fault headline and tags every kind', () => {
    const faults = [
      { seq: 1, kind: 'console' as const, level: 'error' as const, text: 'boom', count: 3 },
      { seq: 2, kind: 'console' as const, level: 'warning' as const, text: 'warn', count: 1 },
      { seq: 3, kind: 'pageerror' as const, text: 'TypeError: x', count: 1 },
      { seq: 4, kind: 'requestfailed' as const, text: 'GET https://a — failed', count: 1 },
    ]
    expect(formatFaultNotes(faults, 'snapshot').split('\n')).toEqual([
      '〔自上次快照以来页面报错 6 条〕',
      '- [console.error] boom ×3',
      '- [console.warning] warn',
      '- [pageerror] TypeError: x',
      '- [requestfailed] GET https://a — failed',
    ])
    // Same entries, action scope: only the headline changes.
    expect(formatFaultNotes(faults, 'action').split('\n')[0]).toBe('〔本次操作期间页面报错 6 条〕')
  })

  it('renders at most the newest 5 faults and names the remainder', () => {
    const faults = Array.from({ length: NEWEST_NOTES_SHOWN_PER_BLOCK + 2 }, (_, i) => ({
      seq: i + 1,
      kind: 'pageerror' as const,
      text: `err ${i}`,
      count: 1,
    }))
    const lines = formatFaultNotes(faults, 'action').split('\n')
    expect(lines[0]).toBe(`〔本次操作期间页面报错 ${NEWEST_NOTES_SHOWN_PER_BLOCK + 2} 条〕`)
    expect(lines[1]).toBe('…还有 2 条较早的错误未列出')
    expect(lines[2]).toBe('- [pageerror] err 2')
  })

  it('renders nothing for an empty fault list', () => {
    expect(formatFaultNotes([], 'snapshot')).toBe('')
  })

  it('composes both blocks with a blank line between them', () => {
    const dialogs = [{ type: 'alert', message: 'hi' }]
    const faults = [{ seq: 1, kind: 'console' as const, level: 'error' as const, text: 'boom', count: 1 }]
    expect(composeNotes([], [], 'action')).toBe('')
    expect(composeNotes(dialogs, [], 'action')).toBe(formatDialogNotes(dialogs))
    expect(composeNotes([], faults, 'snapshot')).toBe(formatFaultNotes(faults, 'snapshot'))
    expect(composeNotes(dialogs, faults, 'snapshot')).toBe(
      `${formatDialogNotes(dialogs)}\n${formatFaultNotes(faults, 'snapshot')}`,
    )
  })
})

describe('withPageNotes: shape-preserving decoration', () => {
  const block = '〔本次操作期间页面报错 1 条〕\n- [console.error] boom'

  it('an empty block leaves the result untouched (identity)', () => {
    const result = browserOk('x')
    expect(withPageNotes(result, '')).toBe(result)
  })

  it('keeps string results strings, appending after a blank line', () => {
    expect(withPageNotes(browserOk('snapshot text'), block)).toEqual({ ok: true, value: `snapshot text\n\n${block}` })
  })

  it('turns an undefined value into the block itself', () => {
    expect(withPageNotes(browserOk(), block)).toEqual({ ok: true, value: block })
  })

  it('errors carry the block inside message — the field unwrap throws', () => {
    expect(withPageNotes(browserError('BROWSER_CMD_FAILED', 'net::ERR_FAILED'), block)).toEqual({
      ok: false,
      error: { code: 'BROWSER_CMD_FAILED', message: `net::ERR_FAILED\n\n${block}` },
    })
  })

  it('object results keep every field and gain `note`', () => {
    expect(withPageNotes(browserOk({ text: 'hi', totalChars: 2, strategy: 'semantic' }), block)).toEqual({
      ok: true,
      value: { text: 'hi', totalChars: 2, strategy: 'semantic', note: block },
    })
  })

  it("appends to an object's own string note and replaces a non-string one", () => {
    expect(withPageNotes(browserOk({ met: false, note: 'timed out' }), block)).toEqual({
      ok: true,
      value: { met: false, note: `timed out\n${block}` },
    })
    expect(withPageNotes(browserOk({ note: 42 }), block)).toEqual({ ok: true, value: { note: block } })
    expect(withPageNotes(browserOk({ note: '' }), block)).toEqual({ ok: true, value: { note: block } })
  })

  it('arrays and scalars wrap as { value, note } — they cannot carry a property', () => {
    expect(withPageNotes(browserOk([1, 2]), block)).toEqual({ ok: true, value: { value: [1, 2], note: block } })
    expect(withPageNotes(browserOk(7), block)).toEqual({ ok: true, value: { value: 7, note: block } })
    expect(withPageNotes(browserOk(null), block)).toEqual({ ok: true, value: { value: null, note: block } })
  })
})

describe('BrowserService wiring (source scan — the service imports electron)', () => {
  const serviceSrc = readFileSync(new URL('../src/main/browser/BrowserService.ts', import.meta.url), 'utf8')

  it('every ServiceTab is born with its own notes buffer and snapshot cursor', () => {
    const birthdays = serviceSrc.match(/notes: new PageNotes\(\),/g) ?? []
    const cursors = serviceSrc.match(/faultCursor: 0,/g) ?? []
    expect(birthdays).toHaveLength(2) // newTab + doCreatePaneTab
    expect(cursors).toHaveLength(2)
  })

  it('an agent-created tab is watched from birth; a user pane tab waits for the agent', () => {
    const newTabRegion = serviceSrc.slice(serviceSrc.indexOf("case 'newTab':"), serviceSrc.indexOf("case 'clipboardRead':"))
    expect(newTabRegion).toMatch(/this\.watchEntry\(entry\)/)
    expect(serviceSrc).toContain("if (origin === 'agent') this.watchEntry(entry)")
  })

  it('the agent touching a tab arms its watch, immediately before the command runs', () => {
    expect(serviceSrc).toMatch(/this\.watchEntry\(entry\)\s*\n\s*return this\.executeTabCommand\(entry, cmd, scopeId\)/)
  })

  it('the fault mark is taken before the command so the receipt covers its own window', () => {
    const markIdx = serviceSrc.indexOf('const mark = entry.notes.faultSeq')
    const liveIdx = serviceSrc.indexOf("if (cmd.method !== 'close') await this.ensureLivePage(entry)")
    expect(markIdx).toBeGreaterThan(-1)
    expect(markIdx).toBeLessThan(liveIdx)
    // the failure path shares the same mark — a throw still gets decorated
    expect(serviceSrc).toContain(
      'return this.decorateTabResult(entry, cmd.method, browserError(\'BROWSER_CMD_FAILED\', message), mark)',
    )
  })

  it('decoration targets exactly the commands whose value the facade hands the model', () => {
    const setSrc = serviceSrc.match(/NOTE_VISIBLE_COMMANDS = new Set\(\[([\s\S]*?)\]\)/)
    expect(setSrc).not.toBeNull()
    const members = (setSrc![1].match(/'([^']+)'/g) ?? []).map((s) => s.slice(1, -1)).sort()
    expect(members).toEqual(['evaluate', 'getState', 'ocrSnapshot', 'playwright', 'readText', 'snapshot', 'waitFor'])
    // watching first (a user tab says nothing), then the facade-discard gate,
    // then the two cursors, then the append.
    const body = serviceSrc.slice(serviceSrc.indexOf('private decorateTabResult'))
    const order = [
      'if (!entry.notes.watching) return result',
      '!BrowserService.NOTE_VISIBLE_COMMANDS.has(method)',
      'entry.notes.drainDialogs()',
      "entry.notes.faultsSince(method === 'snapshot' ? entry.faultCursor : mark)",
      'if (method === \'snapshot\' && faults.length > 0) entry.faultCursor = entry.notes.faultSeq',
      'return block ? withPageNotes(result, block) : result',
    ].map((s) => {
      const at = body.indexOf(s)
      expect(at, s).toBeGreaterThan(-1)
      return at
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('a refreshed Page handle is re-watched only for tabs the agent already watches', () => {
    expect(serviceSrc).toMatch(
      /entry\.tab = await backend\.refreshTab\(entry\.id\)[\s\S]{0,400}?if \(entry\.notes\.watching\) this\.watchEntry\(entry\)/,
    )
  })

  it('the watcher itself is a one-liner over the shared module', () => {
    expect(serviceSrc).toContain('watchPage(entry.tab.page, entry.notes)')
    expect(serviceSrc).toMatch(
      /import \{ composeNotes, PageNotes, watchPage, withPageNotes, type NoteScope \} from '\.\/page-watch'/,
    )
  })
})

describe('no new tool surface (negative scan)', () => {
  const read = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')

  it('the command protocol grew no logs verb', () => {
    const proto = read('shared/browser-client/protocol.ts')
    expect(proto).not.toMatch(/method:\s*'logs'/)
    expect(proto).not.toContain('tabLogs')
    expect(proto).not.toContain('pageLogs')
  })

  it('the facade grew no logs member', () => {
    const facade = read('shared/browser-client/facade.ts')
    expect(facade).not.toMatch(/\blogs\b/)
    expect(facade).not.toMatch(/\bconsole\b/)
  })

  it('the manifest declares no logs/console member', () => {
    const manifest = read('shared/browser-client/manifest.ts')
    expect(manifest).not.toMatch(/\blogs\b/)
    expect(manifest).not.toMatch(/^\s+(?:console|logs)\s*:/m)
  })

  it('the three model-facing docs name the signal on the EXISTING receipts', () => {
    const docs = read('shared/browser-client/documentation.ts')
    for (const src of [docs, BROWSER_SKILL_PROMPT]) {
      expect(src).toContain('页面弹窗（已自动处理')
      expect(src).toContain('页面报错')
    }
    const manifest = read('shared/browser-client/manifest.ts')
    expect(manifest).toMatch(/auto-accepted/)
    expect(manifest).toMatch(/snapshot tail/)
  })
})