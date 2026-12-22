// ── notify sink plumbing (pure, no antd) ──
// The router behind utils/notify.tsx: one mutable sink slot that <NotifyBridge>
// fills with the App-scoped antd message instance and every caller drains from.
// The failure helpers live here too — they are console + sink only, so vitest
// can drive them without pulling antd into the test process.
//
// Deliberately free of React as well: the only renderer import is the non-React
// translator `tCurrent` (i18n/index.ts), which reads the provider's live locale.

import { tCurrent } from '../i18n'

export type NotifyKind = 'success' | 'error' | 'warning' | 'info'

export interface NotifySink {
  success(message: string): void
  error(message: string): void
  warning(message: string): void
  info(message: string): void
  /** Toast with an inline action button — the undo window (2026-12-12 Nielsen
   *  P0-2, conversation soft delete). Optional: fake sinks in tests omit it. */
  undo?(message: string, actionLabel: string, onAction: () => void): void
}

let sink: NotifySink | null = null

/** Bind the app-scoped sink. Passing null unbinds (component unmounted) and
 *  callers fall back to the static sink. */
export function setNotifySink(next: NotifySink | null): void {
  sink = next
}

/** The App-scoped sink when one is bound, else null (caller falls back). */
export function resolveNotifySink(): NotifySink | null {
  return sink
}

/** The raw text of a thrown value — what used to be the whole toast. A thrown
 *  `undefined` / `null` has no text to show: it reads as "no detail", not as
 *  the literal string "undefined". */
export function rawFailureText(err: unknown): string {
  if (err == null) return ''
  return err instanceof Error ? err.message : String(err)
}

/** The text a failure toast shows (2026-12-22): a human sentence FIRST, the raw
 *  error as a trailing detail — never the raw message alone.
 *
 *   - `userMessage` given and it does not already carry the raw text:
 *     `<userMessage><sep><raw>` — the detail used to be dropped, so a
 *     "保存失败" toast gave the user nothing to act on.
 *   - `userMessage` given and it already carries the raw text (callers that fold
 *     err.message into their own copy, or pass the server's error string as the
 *     message itself): shown as-is. Printing the detail twice helps nobody.
 *   - no `userMessage`: the generic `notify.operationFailed` sentence leads.
 *   - an empty raw message (a bare `new Error('')`): the sentence alone — a
 *     dangling separator is not a detail.
 *
 * The separator is a locale key, not string interpolation through t(): t() builds
 * the replacement with String.prototype.replace, which re-interprets `$&` / `$'`
 * inside the replacement — an error message quoting a shell or regex snippet
 * would come out garbled. */
export function failureToastText(err: unknown, userMessage?: string): string {
  const raw = rawFailureText(err)
  const sentence = userMessage?.trim() || tCurrent('notify.operationFailed')
  if (!raw || sentence.includes(raw)) return sentence
  return `${sentence}${tCurrent('notify.detailSeparator')}${raw}`
}

/** User-initiated action failed: toast AND a tagged console trace. The toast
 *  is the user's surface, the console line is the trail. */
export function notifyFailure(scope: string, err: unknown, userMessage?: string): void {
  resolveNotifySink()?.error(failureToastText(err, userMessage))
  console.error(`[notify][${scope}]`, err)
}

/** Background/best-effort work failed: NO toast (by design), but the failure
 *  leaves the same tagged trace instead of `catch(() => {})` erasing it. */
export function reportSilentFailure(scope: string, err: unknown): void {
  console.error(`[silent-failure][${scope}]`, err)
}
