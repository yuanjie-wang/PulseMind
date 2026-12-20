// 记忆提取输入窗口（2026-12-19）——把「锚点（上下文，不提取） + 本轮 delta」
// 装配进固定字符预算，并明确返回本轮**实际覆盖到**的游标位置。
//
// 旧实现在拼完整段后 `.slice(0, 12000)` 从头部硬切：delta 一大，最新的消息被
// 切掉，调用方却仍把游标推到 textMessages.length——那批消息永久丢失。这里改成
// 顺序分块：每块只吃连续前缀、装不下就停；游标 = 本块真正送进模型的消息数；
// 剩余消息留给下一块/下一轮，新消息不会再被静默吞掉（也不靠“保尾部丢头部”
// 破坏顺序游标的语义）。纯函数，无 DB/Electron 依赖，vitest 直测。

export interface ExtractionTextMessage {
  role: string
  content: string
  /** 随消息附带的紧凑工具证据（tool_use 名称+参数、tool_result 成败+摘要）。
   *  资格门按工具调用计数，提取输入若剥光工具证据，模型只能凭猜测判断经验是否
   *  够格——附在文本后面，仍吃同一份字符预算。 */
  toolNotes?: string[]
}

export interface ExtractionSummaryOptions {
  /** 会话统计行（主提取路径的工具计数，放最前面）。 */
  statsLine: string
  /** 整份输入字符预算（默认 12000，与旧实现同值）。 */
  budgetChars?: number
  /** 单条 delta 正文截断帽（默认 2000，与旧实现同值）。 */
  messageCharCap?: number
  /** 已提取锚点最多保留几条（默认 3）。 */
  anchorMaxMessages?: number
  /** 锚点单条正文截断帽：锚点只是上下文，不应挤占新消息预算（默认 800）。 */
  anchorMessageCharCap?: number
  /** 单条消息附带的工具证据截断帽（默认 600）。 */
  toolNoteCharCap?: number
}

export interface ExtractionSummaryPlan {
  /** 送进 SessionReviewAgent 的 sessionSummary；长度 ≤ budgetChars（除非预算小到装不下统计行）。 */
  summary: string
  /** 本块 delta 之后的新游标（= cursor + included）。 */
  nextCursor: number
  /** 本块实际包含的 delta 消息数。 */
  included: number
  /** nextCursor 之后仍未处理的文本消息数（0 = 会话已追平）。 */
  remaining: number
}

export const EXTRACTION_SUMMARY_BUDGET = 12_000
export const EXTRACTION_MESSAGE_CHAR_CAP = 2_000
export const EXTRACTION_ANCHOR_MAX_MESSAGES = 3
export const EXTRACTION_ANCHOR_MESSAGE_CHAR_CAP = 800
export const EXTRACTION_TOOL_NOTE_CHAR_CAP = 600

const ANCHOR_HEADER = '(PREVIOUSLY EXTRACTED MESSAGES — context only, do not extract from these)'
const DELTA_HEADER = '(NEW MESSAGES — extract memories and experiences from these)'

/** Render one message line: `[role]: content` plus optional compact tool evidence,
 *  each bounded by its own cap so one noisy tool output cannot eat the chunk. */
function formatMessageLine(
  role: string,
  content: string,
  toolNotes: readonly string[] | undefined,
  contentCap: number,
  toolNoteCap: number
): string {
  const base = `[${role}]: ${content.slice(0, contentCap)}`
  if (!toolNotes || toolNotes.length === 0) return base
  return `${base}\n${toolNotes.join('\n').slice(0, toolNoteCap)}`
}

export function buildExtractionSummary(
  textMessages: readonly ExtractionTextMessage[],
  cursor: number,
  options: ExtractionSummaryOptions
): ExtractionSummaryPlan {
  const budget = options.budgetChars ?? EXTRACTION_SUMMARY_BUDGET
  const messageCharCap = options.messageCharCap ?? EXTRACTION_MESSAGE_CHAR_CAP
  const anchorMax = options.anchorMaxMessages ?? EXTRACTION_ANCHOR_MAX_MESSAGES
  const anchorCap = options.anchorMessageCharCap ?? EXTRACTION_ANCHOR_MESSAGE_CHAR_CAP
  const noteCap = options.toolNoteCharCap ?? EXTRACTION_TOOL_NOTE_CHAR_CAP

  const safeCursor = Math.max(0, Math.min(cursor, textMessages.length))
  const anchorStart = Math.max(0, safeCursor - anchorMax)
  const anchorLines = textMessages
    .slice(anchorStart, safeCursor)
    .map((m) => formatMessageLine(m.role, m.content, m.toolNotes, anchorCap, noteCap))

  const assemble = (deltaLines: string[]): string => {
    const parts: string[] = [options.statsLine]
    if (anchorLines.length > 0) parts.push(ANCHOR_HEADER, ...anchorLines)
    if (deltaLines.length > 0) parts.push(DELTA_HEADER, ...deltaLines)
    return parts.join('\n\n')
  }

  // 锚点只是上下文：为至少一条新消息留出空间，必要时丢掉最旧的锚点行。
  const reserveForOneDelta = Math.min(messageCharCap, 1_000) + DELTA_HEADER.length + 32
  while (anchorLines.length > 0 && assemble([]).length > Math.max(0, budget - reserveForOneDelta)) {
    anchorLines.shift()
  }

  const deltaLines: string[] = []
  for (let i = safeCursor; i < textMessages.length; i++) {
    const msg = textMessages[i]
    const content = msg.content.slice(0, messageCharCap)
    const line = formatMessageLine(msg.role, content, msg.toolNotes, messageCharCap, noteCap)
    if (assemble([...deltaLines, line]).length <= budget) {
      deltaLines.push(line)
      continue
    }
    // 第一条就装不下：截短这条正文保证本块至少有 1 条进展（否则游标停死）。
    // 先带着工具证据缩正文；证据本身就装不下时再退到不带证据的裸正文。
    if (deltaLines.length === 0) {
      let pushed = false
      for (const notes of [msg.toolNotes, undefined]) {
        let lo = 0
        let hi = content.length
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2)
          if (assemble([formatMessageLine(msg.role, content.slice(0, mid), notes, messageCharCap, noteCap)]).length <= budget) lo = mid
          else hi = mid - 1
        }
        const tiny = formatMessageLine(msg.role, content.slice(0, lo), notes, messageCharCap, noteCap)
        if (assemble([tiny]).length <= budget) {
          deltaLines.push(tiny)
          pushed = true
          break
        }
      }
      void pushed
    }
    break
  }

  const included = deltaLines.length
  const nextCursor = safeCursor + included
  return {
    summary: assemble(deltaLines),
    nextCursor,
    included,
    remaining: textMessages.length - nextCursor,
  }
}
