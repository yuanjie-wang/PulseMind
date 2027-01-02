// ── Assistant instruction pack composition ──
// Pure logic shared by the internal hidden assistant packs (routine/workflow/
// tool-studio assistants) and sub-agent hosting defaults. No I/O here —
// composition in, markdown out.

import type { ExpertProfile } from './types/expert'

/** A resolved capability entry: 技能名（id 与 name 同值）或连接器（id 为 MCP 服务 id）。 */
export interface ExpertReference {
  id: string
  name: string
  /** 一句话用途，目录里带就写上。 */
  summary?: string
}

/** 可用能力的解析目录。**缺省整个字段** 表示这侧拿不到目录，此时按 profile 里
 *  写的名字原样注入；给了数组就只注入目录里存在的条目（已卸载的技能不再出现在
 *  指令里）。目录读取是各 runtime 的事，这里只做纯解析。 */
export interface ExpertRefCatalogs {
  skills?: ExpertReference[]
  connectors?: ExpertReference[]
}

/** Compose the expert's full instruction block: identity header + the four
 *  structured sections (persona / methodology / output spec / constraints),
 *  skipping empty ones, plus the capabilities this expert is allowed to use.
 *  可用技能 / 连接器是白名单 —— 会话侧会同步把工具集合收敛到这几项
 *  （会话侧按 allowedSkills / allowedMcpServers 收敛工具集合）。 */
export function composeExpertInstructions(
  profile: Pick<
    ExpertProfile,
    'name' | 'basePrompt' | 'methodology' | 'outputSpec' | 'constraints' | 'skillNames' | 'mcpServerIds'
  >,
  catalogs: ExpertRefCatalogs = {}
): string {
  const lines: string[] = [
    `# Expert Mode: ${profile.name}`,
    '',
    `You are now operating as **${profile.name}**, a domain expert config pack. The instructions below take precedence over the default assistant persona — behave as this expert, not as a general assistant.`
  ]

  const section = (title: string, body?: string): void => {
    const trimmed = body?.trim()
    if (!trimmed) return
    lines.push('', `## ${title}`, trimmed)
  }
  section('Role & Persona', profile.basePrompt)
  section('Methodology', profile.methodology)
  section('Output Specification', profile.outputSpec)
  section('Constraints', profile.constraints)

  const listRefs = (refs: ExpertReference[]): string[] =>
    refs.map((r) => (r.summary ? `- ${r.name} — ${r.summary}` : `- ${r.name}`))

  const skills = resolveReferences(profile.skillNames, catalogs.skills)
  if (skills.length > 0) {
    lines.push(
      '',
      '## Allowed Skills',
      'These are the ONLY skills available to you in this session — everything else is unavailable, so do not plan around it or claim to have used it. If a task needs something outside this list, say so instead of improvising.',
      '',
      ...listRefs(skills)
    )
  } else if (profile.skillNames) {
    // 白名单存在但是空的：明确说「没有」，否则模型会以为只是没列出来。
    lines.push(
      '',
      '## Allowed Skills',
      'No skills are available to you in this session — the user allowed none. Do not call pick_skill, and do not claim to have applied any skill.'
    )
  }

  const connectors = resolveReferences(profile.mcpServerIds, catalogs.connectors)
  if (connectors.length > 0) {
    lines.push(
      '',
      '## Allowed Connectors',
      'These are the ONLY connectors (MCP servers) available to you in this session — every other server is unavailable. Same rule as the skills above: work within this list, and say so when a task needs something outside it.',
      '',
      ...listRefs(connectors)
    )
  } else if (profile.mcpServerIds) {
    lines.push(
      '',
      '## Allowed Connectors',
      // PLAN-lazy-tool-call：pick_tool 不再只服务连接器——它也是内置懒加载工具
      // （git / office / browser / webfetch …）的门。这里只封「找连接器」这一用途，
      // 不能整句禁掉 pick_tool，否则零连接器的专家连内置工具都取不到。
      'No connectors (MCP servers) are available to you in this session — the user allowed none, so do not go looking for one through pick_tool; say so when a task needs an outside service. Built-in lazy tools are unaffected: pick_tool still loads those.'
    )
  }

  return lines.join('\n')
}

/** 两个 runtime 取目录的来源不同（main 侧 manager / host 桥），映射规则相同：
 *  技能用 name 当标识、description 当用途；连接器 id + name + summary。 */
export function toExpertRefCatalogs(input: {
  skills?: ReadonlyArray<{ name: string; description?: string }>
  connectors?: ReadonlyArray<{ id: string; name: string; summary?: string }>
}): ExpertRefCatalogs {
  const catalogs: ExpertRefCatalogs = {}
  if (input.skills) catalogs.skills = input.skills.map((s) => ({ id: s.name, name: s.name, summary: s.description }))
  if (input.connectors) catalogs.connectors = input.connectors.map((c) => ({ id: c.id, name: c.name, summary: c.summary }))
  return catalogs
}

/** profile 里记的 id：目录缺省就原样列出，给了目录就只保留目录里存在的条目。 */
function resolveReferences(ids: string[] | undefined, catalog: ExpertReference[] | undefined): ExpertReference[] {
  if (!ids || ids.length === 0) return []
  if (!catalog) return ids.map((id) => ({ id, name: id }))
  const byId = new Map(catalog.map((c) => [c.id, c]))
  return ids.map((id) => byId.get(id)).filter((c): c is ExpertReference => !!c)
}

/** A consumed `@<name>` token, as offsets into the text it was found in. */
export interface MentionSpan {
  start: number
  end: number
}

/** A `$<name>` skill mention, resolved. `skills` is the de-duplicated list in
 *  mention order; `task` is the text with the tokens cut (seams collapsed);
 *  `spans` marks each consumed token in the ORIGINAL text. */
export interface SkillMentionParse {
  skills: string[]
  text: string
  task: string
  spans: MentionSpan[]
}

/** Resolve the $-mentions in a message to skill names. A mention is a literal
 *  `$<name>` (CJK-robust), the LONGEST name wins at each `$`, every occurrence
 *  is consumed (several skills can be pinned at once) with duplicates dropped,
 *  and the tokens STAY in `text` — what the user typed is message content
 *  too. `claimed` carries spans already claimed by another parser: a `$`
 *  inside one is never a skill candidate. A `$` that matches nothing ($100,
 *  shell snippets) is untouched prose. */
export function parseSkillMentions(
  text: string,
  skillNames: ReadonlyArray<string>,
  claimed: ReadonlyArray<MentionSpan> = []
): SkillMentionParse {
  const candidates = Array.from(new Set(skillNames.filter((n) => n && n.trim()))).sort(
    (a, b) => b.length - a.length,
  )
  const isClaimed = (pos: number): boolean => claimed.some((s) => pos >= s.start && pos < s.end)
  const found: string[] = []
  const spans: MentionSpan[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] === '$' && !isClaimed(i)) {
      const hit = candidates.find((n) => text.startsWith(`$${n}`, i))
      if (hit) {
        if (!found.includes(hit)) found.push(hit)
        const end = i + 1 + hit.length
        spans.push({ start: i, end })
        i = end
        continue
      }
    }
    i += 1
  }
  if (found.length === 0) return { skills: [], text, task: text, spans: [] }
  let rest = ''
  let cursor = 0
  for (const span of spans) {
    rest += text.slice(cursor, span.start)
    cursor = span.end
  }
  rest += text.slice(cursor)
  return { skills: found, text, task: rest.replace(/[ \t]{2,}/g, ' ').trim(), spans }
}

/** A knowledge base the user @-mentioned. */
export type MentionedKnowledgeBase = { id: string; name: string }

/** Scope ONE @-mention against the base list: the first matching base name
 *  wins (v1 = single-base scope), and that one token is cut from the text.
 *  `claimed` carries spans already claimed by another parser (e.g. skills) —
 *  the token stays in the outgoing text, so the skip is positional. Pure; a
 *  malformed list yields null, never a throw. */
export function parseKnowledgeBaseMention(
  text: string,
  bases: ReadonlyArray<{ id: string; name: string }>,
  claimed: ReadonlyArray<MentionSpan> = []
): { base: MentionedKnowledgeBase | null; text: string } {
  const candidates = bases
    .filter((b) => b.id && b.name)
    .sort((a, b) => b.name.length - a.name.length)
  const isClaimed = (pos: number): boolean => claimed.some((s) => pos >= s.start && pos < s.end)
  let i = 0
  while (i < text.length) {
    if (text[i] === '@' && !isClaimed(i)) {
      const hit = candidates.find((b) => text.startsWith(`@${b.name}`, i))
      if (hit) {
        const rest = (text.slice(0, i) + text.slice(i + 1 + hit.name.length))
          .replace(/[ \t]{2,}/g, ' ')
          .trim()
        return { base: { id: hit.id, name: hit.name }, text: rest }
      }
    }
    i += 1
  }
  return { base: null, text }
}

/** The `## Forced Skills` state-block section for `$`-pinned skills. Null when
 *  none is pinned. Rides the per-turn state block (never the invariant core)
 *  for the same reason every other volatile line does: the core is a cache
 *  prefix. The instruction is deliberate about APPLYING the skill — a bare
 *  "read these" invites a pick_skill call followed by ignored contents. */
export function formatForcedSkillsForPrompt(names: ReadonlyArray<string> | null | undefined): string | null {
  const list = (names ?? []).map((n) => n.trim()).filter(Boolean)
  if (list.length === 0) return null
  const rendered = list.map((n) => `\`${n}\``).join(', ')
  return [
    '## Forced Skills (user-pinned for this turn)',
    '',
    `The user explicitly pinned these skills with $-mentions for THIS turn: ${rendered}.`,
    'Call `pick_skill` for EACH of them now, and actually apply the returned instructions to this turn\'s task — the mention is a directive, not a suggestion. Do not substitute other skills, and if a pinned skill cannot be picked (unknown name), say so instead of improvising.',
  ].join('\n')
}

// ── Sub-agent hosting defaults ──

/** Persona of a delegated sub-agent (spawn_agent's general sub-agent). */
export const GENERAL_SUBAGENT_PROMPT = `You are a sub-agent executing a delegated task.

Guidelines:
- Focus exclusively on the task above. Ignore anything not relevant to it.
- You CANNOT install skills or modify tool preferences.
- When you complete the task, provide a concise summary of your findings.
- Do NOT ask the user for input — work autonomously.`
