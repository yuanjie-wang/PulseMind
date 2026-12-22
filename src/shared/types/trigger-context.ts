// ── Event context attached to a task run (2026-12-22) ──
// A run started by an event (webhook POST, watched page change) or by the
// built-in daily brief needs the event's CONTENT, not just its occurrence —
// 「发票放进文件夹就整理」 is useless when the task cannot see what arrived.
// One shape carries that content from the trigger to the prompt: the runner
// appends `renderTriggerContext()` to the rendered prompt, so every run still
// goes through the single `routineRunner.start` door and the block lives in
// the transcript like any other prompt text.

/** Where the context came from. `file` is reserved (the fs watcher reports the
 *  event, not the file contents — the task reads them itself). */
export type TriggerContextSource = 'file' | 'webhook' | 'url' | 'brief'

export interface TriggerRunContext {
  source: TriggerContextSource
  /** One line naming the event; lands in the block's header attribute. */
  title: string
  /** The event's content: webhook payload text, page-change summary, the
   *  brief digest. Capped by renderTriggerContext. */
  body: string
  /** Absolute path of the full payload the runner saved in the run's
   *  workspace (set by the runner when `attachment` is present). */
  file?: string
  /** Raw bytes the runner writes to `<workspace>/webhook/<name>` before the
   *  first ask — the complete request body, which the text `body` may have
   *  truncated or summarized. */
  attachment?: { name: string; content: Buffer }
}

/** Body cap for the block. The model reads the digest here and `read`s the
 *  saved file when it needs the rest — a 200 KB payload pasted into the prompt
 *  would be paid for on every later iteration of the run. */
export const TRIGGER_CONTEXT_BODY_MAX_CHARS = 6000

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** The block appended to the run's prompt. Pure — the runner and the tests
 *  share this one definition. */
export function renderTriggerContext(ctx: TriggerRunContext): string {
  let body = ctx.body
  let truncated = false
  if (body.length > TRIGGER_CONTEXT_BODY_MAX_CHARS) {
    body = body.slice(0, TRIGGER_CONTEXT_BODY_MAX_CHARS)
    truncated = true
  }
  const lines = [`<event-context source="${ctx.source}" title="${escapeAttr(ctx.title)}">`]
  if (ctx.file) lines.push(`完整内容文件：${ctx.file}`)
  lines.push(body)
  if (truncated) {
    lines.push(`…（内容过长，此处只保留前 ${TRIGGER_CONTEXT_BODY_MAX_CHARS} 字符${ctx.file ? `，完整内容请读取 ${ctx.file}` : ''}）`)
  }
  lines.push('</event-context>')
  return lines.join('\n')
}
