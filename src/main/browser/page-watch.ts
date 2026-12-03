// ── Page-runtime signal for the browser tool: dialogs + fault buffer ──
// Two blind spots cost the model real rounds, both measured on this repo's dogfood:
// (1) A modal (`confirm` / `alert` / `prompt` / `beforeunload`) with NO listener
//     is auto-DISMISSED by Playwright: the click resolves, the page does nothing,
//     the model sees the same bytes a successful click returns and retries the
//     old ref. (2) A page that throws on every render (console.error, uncaught
//     pageerror, failed XHR) looks identical to a page that rendered fine — the
//     snapshot shows the same skeleton, the model re-clicks, the 400 keeps firing.
//
// Three deliberate shapes (same vocabulary as change-watch.ts):
// (1) NO NEW TOOL SURFACE. Both signals ride EXISTING receipts: the dialog text
//     and the "N errors since the last snapshot" tail are appended to whatever
//     the command already returned. A `tab.logs` verb would need a facade,
//     protocol, kernel and documentation change on three clients — and the model
//     would still have to remember to call it.
// (2) Dialogs are AUTO-ACCEPTED, never left to the user. An unhandled dialog is
//     auto-dismissed by Playwright — that is the broken state we are replacing,
//     and a dialog that blocks the page forever is worse. Accept-and-record is
//     the default policy; the receipt says which dialog was accepted and with
//     what text, so nothing happens silently.
// (3) Faults are DEDUPED and CAPPED. A render loop can throw the same error 500
//     times; the buffer keeps one entry with a `×N` count, and the block renders
//     at most NEWEST_NOTES_SHOWN_PER_BLOCK lines with an honest "…还有 N 条".
//
// Attachment is per-tab (`PageNotes` lives on the ServiceTab) and idempotent per
// Page (`WeakSet`), because the app-view backend hands out a NEW Page after a
// CDP idle reconnect — the watchers must be re-attached to that handle without
// double-listening on the old one.

import type { Page } from 'playwright-core'
import { browserError, browserOk, type BrowserCommandResult } from '../../shared/browser-client/protocol'

/** Fault-ring capacity. ~tens of entries is the whole point: enough to see the
 *  shape of a breaking page, small enough that one receipt never balloons. */
export const MAX_FAULT_NOTES = 40
/** Dialog-ring capacity — dialogs are rare; anything past this is a hostile loop. */
export const MAX_DIALOG_NOTES = 10
/** One note's text, collapsed to a single line. A stack trace pasted verbatim
 *  is a hundred lines of receipt; the first line is the actionable part. */
export const MAX_NOTE_TEXT = 300
/** Lines rendered per block. The tail names the remainder instead of pasting it. */
export const NEWEST_NOTES_SHOWN_PER_BLOCK = 5

export type NoteScope = 'snapshot' | 'action'

export interface DialogNote {
  /** alert / confirm / prompt / beforeunload */
  type: string
  message: string
  /** prompt's default input, when the dialog carries one. */
  defaultValue?: string
}

export type FaultKind = 'console' | 'pageerror' | 'requestfailed'

export interface FaultNote {
  /** Monotonic per-tab sequence — the cursor protocol (faultsSince). */
  seq: number
  kind: FaultKind
  /** console only: error or warning. */
  level?: 'error' | 'warning'
  text: string
  /** Merged repeats of the identical fault since the last different one. */
  count: number
}

const DIALOG_ACTIONS: Record<string, string> = {
  alert: '已关闭',
  confirm: '已点「确定」',
  prompt: '已提交默认值',
  beforeunload: '已确认离开',
}

function compact(text: string): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_TEXT)
}

/** Per-tab buffers. One instance per ServiceTab; no global state — a tab's
 *  noise can never leak into another tab's receipt. */
export class PageNotes {
  private dialogs: DialogNote[] = []
  private faults: FaultNote[] = []
  private seq = 0
  /** True once watchers are attached. The service uses this to decide whether a
   *  refreshed Page handle must be re-watched (and never to decide whether to
   *  attach in the first place — that would flip the dialog policy for tabs the
   *  user is merely browsing). */
  watching = false

  get faultSeq(): number {
    return this.seq
  }

  recordDialog(note: DialogNote): void {
    const entry: DialogNote = { type: compact(note.type) || 'dialog', message: compact(note.message) }
    if (note.defaultValue !== undefined) entry.defaultValue = compact(note.defaultValue)
    this.dialogs.push(entry)
    if (this.dialogs.length > MAX_DIALOG_NOTES) this.dialogs.shift()
  }

  /** Hand the accumulated dialogs to one receipt and clear them — a dialog is
   *  news exactly once. */
  drainDialogs(): DialogNote[] {
    const out = this.dialogs
    this.dialogs = []
    return out
  }

  recordFault(kind: FaultKind, text: string, level?: FaultNote['level']): void {
    const clean = compact(text)
    if (!clean) return
    this.seq += 1
    const last = this.faults[this.faults.length - 1]
    if (last && last.kind === kind && last.text === clean && last.level === level) {
      last.count += 1
      // The merged entry counts as fresh news again: its seq moves to now, so a
      // cursor taken before the repeat still surfaces it (with the new count).
      last.seq = this.seq
      return
    }
    this.faults.push({ seq: this.seq, kind, level, text: clean, count: 1 })
    if (this.faults.length > MAX_FAULT_NOTES) this.faults.shift()
  }

  /** Entries that are news to a reader holding `cursor`. */
  faultsSince(cursor: number): FaultNote[] {
    return this.faults.filter((f) => f.seq > cursor)
  }
}

interface DialogLike {
  type(): string
  message(): string
  defaultValue(): string
  accept(): Promise<void>
}

interface ConsoleMessageLike {
  type(): string
  text(): string
}

interface RequestLike {
  url(): string
  method(): string
  failure(): { errorText?: string } | null
}

/** The only surface of Page we depend on: event subscription. Kept structural so
 *  tests can drive a fake emitter without a browser. */
interface PageListeners {
  on(event: string, listener: (arg: never) => void): void
}

/** Pages already wired — `refreshTab` yields a new handle, and a re-attach on
 *  the SAME handle must not double-count every fault. Weak: a closed tab's
 *  handle is collectable. */
const WATCHED = new WeakSet<object>()

const FAILED_REQUEST_NOISE = /ERR_ABORTED|ERR_CANCELED/

/** Attach the four listeners. Idempotent per Page handle. */
export function watchPage(page: Page, notes: PageNotes): void {
  notes.watching = true
  if (WATCHED.has(page as unknown as object)) return
  WATCHED.add(page as unknown as object)
  const listeners = page as unknown as PageListeners

  listeners.on('dialog', (dialog: DialogLike) => {
    let type = 'dialog'
    let message = ''
    let defaultValue: string | undefined
    try {
      type = dialog.type()
      message = dialog.message()
      defaultValue = dialog.defaultValue()
    } catch {
      /* the dialog may already be gone; record what we have */
    }
    notes.recordDialog({ type, message, defaultValue })
    // Accept by default (see module doc, shape 2). An accept that loses the
    // race with a navigation is expected and carries no information.
    void dialog.accept().catch(() => {})
  })

  listeners.on('console', (msg: ConsoleMessageLike) => {
    let level: string
    let text: string
    try {
      level = msg.type()
      text = msg.text()
    } catch {
      return
    }
    if (level !== 'error' && level !== 'warning') return
    notes.recordFault('console', text, level)
  })

  listeners.on('pageerror', (err: Error) => {
    const name = err && err.name ? err.name : 'Error'
    const message = err && err.message ? err.message : String(err)
    notes.recordFault('pageerror', `${name}: ${message}`)
  })

  listeners.on('requestfailed', (req: RequestLike) => {
    let url: string
    let method: string
    let failure: string
    try {
      url = req.url()
      method = req.method()
      failure = req.failure()?.errorText ?? ''
    } catch {
      return
    }
    // Only network-shaped failures on real pages: a data:/blob: URL can never
    // succeed as an XHR and a cancelled request is a navigation, not a fault.
    if (!/^https?:/i.test(url)) return
    if (FAILED_REQUEST_NOISE.test(failure)) return
    notes.recordFault('requestfailed', `${method} ${url} — ${failure || 'request failed'}`)
  })
}

function dialogLine(note: DialogNote): string {
  const action = DIALOG_ACTIONS[note.type] ?? '已自动处理'
  const quoted = note.message ? `「${note.message}」` : ''
  const head = quoted ? `${note.type} ${quoted}` : note.type
  const def = note.defaultValue ? `，默认「${note.defaultValue}」` : ''
  return `- ${head}${def} → ${action}`
}

export function formatDialogNotes(notes: DialogNote[]): string {
  if (notes.length === 0) return ''
  const shown = notes.slice(-NEWEST_NOTES_SHOWN_PER_BLOCK)
  const hidden = notes.length - shown.length
  const lines = [`〔页面弹窗（已自动处理 ${notes.length} 个）〕`]
  if (hidden > 0) lines.push(`…还有 ${hidden} 个较早的弹窗未列出`)
  for (const note of shown) lines.push(dialogLine(note))
  return lines.join('\n')
}

function faultTag(note: FaultNote): string {
  if (note.kind === 'console') return note.level === 'warning' ? '[console.warning]' : '[console.error]'
  return note.kind === 'pageerror' ? '[pageerror]' : '[requestfailed]'
}

export function formatFaultNotes(notes: FaultNote[], scope: NoteScope): string {
  if (notes.length === 0) return ''
  const total = notes.reduce((sum, note) => sum + note.count, 0)
  const head =
    scope === 'snapshot' ? `〔自上次快照以来页面报错 ${total} 条〕` : `〔本次操作期间页面报错 ${total} 条〕`
  const shown = notes.slice(-NEWEST_NOTES_SHOWN_PER_BLOCK)
  const hidden = notes.length - shown.length
  const lines = [head]
  if (hidden > 0) lines.push(`…还有 ${hidden} 条较早的错误未列出`)
  for (const note of shown) {
    const count = note.count > 1 ? ` ×${note.count}` : ''
    lines.push(`- ${faultTag(note)} ${note.text}${count}`)
  }
  return lines.join('\n')
}

export function composeNotes(dialogs: DialogNote[], faults: FaultNote[], scope: NoteScope): string {
  return [formatDialogNotes(dialogs), formatFaultNotes(faults, scope)].filter(Boolean).join('\n')
}

/** Attach the note block to a command result WITHOUT changing the shape the
 *  facade hands the model:
 *  - string results stay strings (snapshot / playwright / error-free text) —
 *    the block is appended after a blank line;
 *  - `undefined` (browserOk()) becomes the block itself;
 *  - object results keep every existing field and gain/append `note` (readText,
 *    waitFor's own optional note, getState) — a screenshot-style payload with
 *    fixed consumers is never restructured here;
 *  - arrays and scalars cannot carry a property through serialization, so they
 *    are wrapped as `{ value, note }` (only reachable through `evaluate`).
 *  Errors carry the block inside `message` — that is the field `unwrap` throws. */
export function withPageNotes(result: BrowserCommandResult, block: string): BrowserCommandResult {
  if (!block) return result
  if (!result.ok) return browserError(result.error.code, `${result.error.message}\n\n${block}`)
  const value = result.value
  if (value === undefined) return browserOk(block)
  if (typeof value === 'string') return browserOk(`${value}\n\n${block}`)
  if (Array.isArray(value)) return browserOk({ value, note: block })
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>
    const existing = typeof obj.note === 'string' && obj.note ? obj.note : ''
    return browserOk({ ...obj, note: existing ? `${existing}\n${block}` : block })
  }
  return browserOk({ value, note: block })
}