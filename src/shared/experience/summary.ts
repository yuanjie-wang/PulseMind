/**
 * 经验摘要与历史「重现记录」节的纯逻辑（2026-12-21）。
 *
 * 旧数据里大量 EXPERIENCE.md 的 frontmatter `description` 为空，消费面各自用
 * `body.replace(/\s+/g,' ').slice(...)` 兜底——把 `## 背景` 这类 Markdown 标题和
 * 历史追加的 `## 重现记录` 叙述一起端给模型/候选表。这里统一收口：
 *   - 摘要优先用显式 summary/description；
 *   - 缺失时从正文派生（剥掉标题行、代码围栏与重现记录节，压成一行 ≤ N 字）；
 *   - 拉取信封展示正文前剥掉旧版追加的「## 重现记录」节（重现记账已改走流水表，
 *     正文不再增长；旧页的残留节只留在磁盘真源里，不进模型上下文）。
 *
 * 纯函数、无 Electron/DB 依赖。`RECURRENCE_SECTION` 复用 shared/memory-pages 的单源常量。
 */
import { RECURRENCE_SECTION } from '../memory-pages'

/** 与提取协议 / SKILL DESCRIPTION 对齐的一句话摘要上限。 */
export const EXPERIENCE_SUMMARY_MAX = 50

/** 剥掉正文末尾旧版 reinforce 追加的「## 重现记录」节（它永远在文末，见 appendRecurrenceNote）。 */
export function stripRecurrenceSection(body: string): string {
  const lines = body.split('\n')
  const idx = lines.findIndex((line) => line.trim() === RECURRENCE_SECTION)
  if (idx === -1) return body
  return lines.slice(0, idx).join('\n').trimEnd()
}

/** 从正文派生一句话摘要：跳过标题行、代码围栏与重复记录节，合并为单行并截断。 */
export function deriveExperienceSummary(body: string, maxLen: number = EXPERIENCE_SUMMARY_MAX): string {
  const cleaned = stripRecurrenceSection(body)
  const parts: string[] = []
  let inFence = false
  for (const raw of cleaned.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || !line) continue
    if (/^#{1,6}\s+/.test(line)) continue
    const text = line
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*|__/g, '')
      .trim()
    if (text) parts.push(text)
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (!joined) return ''
  if (!Number.isFinite(maxLen) || maxLen <= 0) return joined
  return joined.length > maxLen ? `${joined.slice(0, Math.max(1, maxLen - 1))}…` : joined
}

/** 显式 summary 优先，缺失时从正文派生（消费面兜底统一走这里）。 */
export function experienceSummaryOf(
  page: { summary?: string | null; body: string },
  maxLen: number = EXPERIENCE_SUMMARY_MAX,
): string {
  const explicit = (page.summary ?? '').trim()
  if (explicit) return explicit
  return deriveExperienceSummary(page.body, maxLen)
}
