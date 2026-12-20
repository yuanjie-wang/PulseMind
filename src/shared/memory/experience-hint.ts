// 经验 hint 匹配与渲染（2026-12-20，WS6 记忆链路）：纯函数，无 Electron/DB 依赖。
//
// 旧实现（system-prompt-builder.matchExperiences）只按 alias 命中、命中后把
// 整篇 body 内联进 system prompt——而 buildTurnHints 在工具循环的每一轮迭代
// 都会重跑，等于每轮重复付一次全文 token。现在：
//   1. 匹配面覆盖 title / alias / summary / 正文标题（不全靠 alias）；
//   2. hint 只给 title + maturity + summary + pick_skill 指针，全文留给
//      pick_skill 按需拉取。

export interface ExperienceHintRecord {
  id?: string
  title: string
  summary?: string | null
  body: string
  aliases: string[]
  maturity?: string
}

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g
const LATIN_WORD_RE = /[a-z0-9]{3,}/g
const CJK_STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '这个', '那个', '一个', '一下', '可以', '如果', '因为', '所以',
  '但是', '然后', '以及', '或者', '没有', '不是', '就是', '还是', '已经', '需要', '应该',
  '什么', '怎么', '如何', '为什', '么做', '帮我', '请你', '我的', '你的', '他的', '它的',
])
const LATIN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'use', 'using', 'how',
  'what', 'when', 'where', 'which', 'you', 'your', 'are', 'can', 'please', 'help',
])

/** Deterministic terms from a short text: Latin words >=3 + CJK phrases/bigrams.
 *  Used for both the user query and the page head fields (title/summary/aliases/
 *  headings) so a Chinese request like "帮我部署一下" hits a "部署脚本" page even
 *  without an alias. */
export function extractExperienceTerms(text: string): string[] {
  const lowered = text.toLowerCase()
  const terms = new Set<string>()
  for (const m of lowered.matchAll(LATIN_WORD_RE)) {
    if (!LATIN_STOP_WORDS.has(m[0])) terms.add(m[0])
  }
  for (const m of lowered.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    if (run.length < 2) continue
    if (run.length <= 4) terms.add(run)
    // 长串滑窗二元组（帽 24 个防止病态输入膨胀）——覆盖 "帮我部署脚本吧" 这类无空格中文。
    let added = 0
    for (let i = 0; i + 2 <= run.length && added < 24; i++) {
      const bi = run.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(bi)) {
        terms.add(bi)
        added++
      }
    }
  }
  return [...terms]
}

function pageHeadTerms(page: ExperienceHintRecord): string[] {
  const headings = page.body
    .split('\n')
    .filter((line) => /^\s{0,3}#{1,6}\s+/.test(line))
    .join('\n')
  return extractExperienceTerms([
    page.title,
    page.summary ?? '',
    ...(page.aliases ?? []),
    headings,
  ].join('\n'))
}

/** Score one page against the user's message. >0 means "hint it". */
export function scoreExperienceHint(userText: string, page: ExperienceHintRecord): number {
  const lowered = userText.toLowerCase()
  if (!lowered.trim()) return 0
  let score = 0
  for (const alias of page.aliases ?? []) {
    const a = String(alias ?? '').trim().toLowerCase()
    if (a.length >= 2 && lowered.includes(a)) score += 6
  }
  const title = (page.title ?? '').trim().toLowerCase()
  if (title.length >= 2 && lowered.includes(title)) score += 4
  const summary = (page.summary ?? '').trim().toLowerCase()
  if (summary.length >= 2 && summary.length <= 80 && lowered.includes(summary)) score += 3
  const userTerms = new Set(extractExperienceTerms(userText))
  let overlap = 0
  for (const term of pageHeadTerms(page)) {
    if (userTerms.has(term)) overlap++
  }
  score += Math.min(overlap, 4)
  return score
}

/** Top matches (deterministic: score desc, original order tie-break). */
export function matchExperienceHints(
  userText: string,
  pages: readonly ExperienceHintRecord[],
  max = 3
): ExperienceHintRecord[] {
  return pages
    .map((page, index) => ({ page, index, score: scoreExperienceHint(userText, page) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, Math.max(0, max))
    .map((entry) => entry.page)
}

const HINT_SUMMARY_MAX = 160
const HINT_ALIAS_MAX = 3

/** Compact hint envelope: never inlines the playbook body — points at pick_skill. */
export function formatExperienceHints(pages: readonly ExperienceHintRecord[]): string {
  if (pages.length === 0) return ''
  const items = pages.map((p) => {
    const rawSummary = (p.summary ?? '').trim() || p.body.replace(/\s+/g, ' ').trim().slice(0, HINT_SUMMARY_MAX)
    const summary = rawSummary.length > HINT_SUMMARY_MAX ? `${rawSummary.slice(0, HINT_SUMMARY_MAX)}…` : rawSummary
    const maturity = p.maturity ? `<maturity>${p.maturity}</maturity>` : ''
    const aliases = (p.aliases ?? []).filter(Boolean).slice(0, HINT_ALIAS_MAX)
    const aliasNote = aliases.length > 0 ? ` (aliases: ${aliases.join(', ')})` : ''
    return `<experience><title>${p.title}</title>${maturity}<summary>${summary}</summary>` +
      `<next>Call pick_skill with "${p.title}"${aliasNote} to load the full playbook.</next></experience>`
  })
  return '[Possible experiences: <experiences>' + items.join('') + '</experiences>]'
}
