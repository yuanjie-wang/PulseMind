// 经验 hint 匹配与渲染（2026-12-20，WS6 记忆链路；2026-12-21 收紧精度）。
//
// 旧实现（system-prompt-builder.matchExperiences）只按 alias 命中、命中后把
// 整篇 body 内联进 system prompt——而 buildTurnHints 在工具循环的每一轮迭代
// 都会重跑，等于每轮重复付一次全文 token。v3 改成：
//   1. 匹配面覆盖 title / alias / summary / 正文标题（不全靠 alias）；
//   2. hint 只给 title + maturity + summary + pick_skill 指针，全文留给
//      pick_skill 按需拉取。
//
// 2026-12-21 精度收紧（真实 522 条用户消息回放：旧版触发 85.8%，大量是「应用」
// 「项目」「使用」这类跨页高频词碰瓷）：
//   - 模板结构标题（适用场景/步骤/注意事项/重现记录…）不进匹配面；
//   - 语料内文档频率 ≥ max(3, 20%·N) 的泛词不参与重叠计分（只针对当前经验池，
//     单页/两页的单元测试不受影响）；
//   - 重叠改为加权证据门：CJK 词 1 分、拉丁词 2 分，至少 3 分才提示（显式
//     alias/title/summary 命中仍直接通过）。
//   - 摘要缺失时的兜底改走 deriveExperienceSummary（不再把 Markdown 标题/历史
//     重现记录当摘要）。

import { deriveExperienceSummary } from '../experience/summary'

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
const LATIN_TERM_RE = /^[a-z0-9]+$/
const CJK_STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '这个', '那个', '一个', '一下', '可以', '如果', '因为', '所以',
  '但是', '然后', '以及', '或者', '没有', '不是', '就是', '还是', '已经', '需要', '应该',
  '什么', '怎么', '如何', '为什', '么做', '帮我', '请你', '我的', '你的', '他的', '它的',
])
const LATIN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'use', 'using', 'how',
  'what', 'when', 'where', 'which', 'you', 'your', 'are', 'can', 'please', 'help',
])

/** 模板结构标题：所有经验页都以此为骨架，不能作为区分性词面。 */
const TEMPLATE_HEADINGS = new Set([
  '适用场景', '步骤', '注意事项', '重现记录', '固化记录', '背景', '过程', '问题',
  '优化', '验证', '目标', '备注', '概述', '示例', '工具', '方法', '原因', '结论',
  '影响', '前提条件', '适用条件',
])

const HEADING_LINE_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/

/** 泛词阈值：池内至少三页 AND ≥20% 页面都含有的词不参与重叠计分。 */
export const EXPERIENCE_HINT_GENERIC_MIN_DF = 3
export const EXPERIENCE_HINT_GENERIC_RATIO = 0.2
/** 命中权重与门槛：CJK 1 分、拉丁 2 分、至少 3 分。 */
export const EXPERIENCE_HINT_LATIN_WEIGHT = 2
export const EXPERIENCE_HINT_MIN_OVERLAP_WEIGHT = 3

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
  const headings: string[] = []
  for (const line of page.body.split('\n')) {
    const m = line.match(HEADING_LINE_RE)
    if (!m) continue
    const heading = m[1].trim()
    if (!heading || TEMPLATE_HEADINGS.has(heading)) continue
    headings.push(heading)
  }
  return extractExperienceTerms([
    page.title,
    page.summary ?? '',
    ...(page.aliases ?? []),
    headings.join('\n'),
  ].join('\n'))
}

interface HintCorpus {
  termsByPage: Map<ExperienceHintRecord, string[]>
  documentFrequency: Map<string, number>
  genericCutoff: number
}

function buildCorpus(pages: readonly ExperienceHintRecord[]): HintCorpus {
  const termsByPage = new Map<ExperienceHintRecord, string[]>()
  const documentFrequency = new Map<string, number>()
  for (const page of pages) {
    const terms = pageHeadTerms(page)
    termsByPage.set(page, terms)
    for (const term of new Set(terms)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
  }
  const genericCutoff = Math.max(
    EXPERIENCE_HINT_GENERIC_MIN_DF,
    Math.ceil(pages.length * EXPERIENCE_HINT_GENERIC_RATIO),
  )
  return { termsByPage, documentFrequency, genericCutoff }
}

function scoreWithCorpus(userText: string, page: ExperienceHintRecord, corpus: HintCorpus): number {
  const lowered = userText.toLowerCase()
  if (!lowered.trim()) return 0
  let explicit = 0
  for (const alias of page.aliases ?? []) {
    const a = String(alias ?? '').trim().toLowerCase()
    if (a.length >= 2 && lowered.includes(a)) explicit += 6
  }
  const title = (page.title ?? '').trim().toLowerCase()
  if (title.length >= 2 && lowered.includes(title)) explicit += 4
  const summary = (page.summary ?? '').trim().toLowerCase()
  if (summary.length >= 2 && summary.length <= 80 && lowered.includes(summary)) explicit += 3

  const userTerms = new Set(extractExperienceTerms(userText))
  let overlapWeight = 0
  for (const term of corpus.termsByPage.get(page) ?? []) {
    if (!userTerms.has(term)) continue
    if ((corpus.documentFrequency.get(term) ?? 0) >= corpus.genericCutoff) continue
    overlapWeight += LATIN_TERM_RE.test(term) ? EXPERIENCE_HINT_LATIN_WEIGHT : 1
  }
  if (explicit === 0 && overlapWeight < EXPERIENCE_HINT_MIN_OVERLAP_WEIGHT) return 0
  return explicit + Math.min(overlapWeight, 12)
}

/** Score one page against the user's message. >0 means "hint it".
 *  `corpus` 缺省时按单页语料计（无泛词淘汰）——调用方批量匹配时应传全集。 */
export function scoreExperienceHint(
  userText: string,
  page: ExperienceHintRecord,
  corpus: readonly ExperienceHintRecord[] = [page],
): number {
  const built = buildCorpus(corpus.includes(page) ? corpus : [page, ...corpus])
  return scoreWithCorpus(userText, page, built)
}

/** Top matches (deterministic: score desc, original order tie-break). */
export function matchExperienceHints(
  userText: string,
  pages: readonly ExperienceHintRecord[],
  max = 3
): ExperienceHintRecord[] {
  const corpus = buildCorpus(pages)
  return pages
    .map((page, index) => ({ page, index, score: scoreWithCorpus(userText, page, corpus) }))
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
    const explicit = (p.summary ?? '').trim()
    const derived = explicit || deriveExperienceSummary(p.body, HINT_SUMMARY_MAX) || p.body.replace(/\s+/g, ' ').trim()
    const summary = derived.length > HINT_SUMMARY_MAX ? `${derived.slice(0, HINT_SUMMARY_MAX)}…` : derived
    const maturity = p.maturity ? `<maturity>${p.maturity}</maturity>` : ''
    const aliases = (p.aliases ?? []).filter(Boolean).slice(0, HINT_ALIAS_MAX)
    const aliasNote = aliases.length > 0 ? ` (aliases: ${aliases.join(', ')})` : ''
    return `<experience><title>${p.title}</title>${maturity}<summary>${summary}</summary>` +
      `<next>Call pick_skill with "${p.title}"${aliasNote} to load the full playbook.</next></experience>`
  })
  return '[Possible experiences: <experiences>' + items.join('') + '</experiences>]'
}
