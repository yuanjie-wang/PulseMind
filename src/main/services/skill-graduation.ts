// SOP 经验页 → 已安装技能（自动 skill 毕业，2026-12-20 WS6）。
//
// 经验页走到 maturity='sop' 表示它的脚本已在固化会话里真跑过两次验证；
// 以前它只停在 experience 池里等 pick_skill 命中，永远不会变成技能面板里
// 可管理、可启用/停用的已安装技能。这里把 SOP 页落成 skills/<name>/SKILL.md
// （正文 + metadata 里的 experiencePageId 溯源）并把页里的脚本按 skill-relative
// 路径写进同一技能目录。纯 fs + 纯解析器，不碰 DB/Electron，测试传临时目录即可。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { MemoryPageRecord } from '../../shared/memory-pages'
import type { SkillDefinition } from '../../shared/types/skill-types'
import { formatSkillMd, parseSkillMarkdown } from '../utils/skill-parser'
import { resolveSkillResourcePath } from '../utils/skill-resources'

export interface GraduationResult {
  ok: boolean
  status?: 'graduated' | 'already-graduated'
  skillName?: string
  definition?: SkillDefinition
  error?: string
}

/** Deterministic valid Agent Skills name from an experience page id:
 *  `page_1799_ab12` → `sop-1799-ab12` (lowercase/digits/single hyphens, ≤64). */
export function skillNameForExperiencePage(pageId: string): string {
  let slug = String(pageId ?? '')
    .toLowerCase()
    .replace(/^page[-_]+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!slug) slug = 'experience'
  const trimmed = `sop-${slug}`.slice(0, 64).replace(/-+$/g, '')
  return trimmed || 'sop-experience'
}

function skillContentMatchesPage(mdContent: string, pageId: string): boolean {
  try {
    const parsed = parseSkillMarkdown(mdContent, 'SKILL.md')
    return String(parsed.metadata?.experiencePageId ?? '') === pageId
  } catch {
    return false
  }
}

/** Write one SOP experience page as an installed skill. Idempotent: an existing
 *  SKILL.md whose metadata.experiencePageId matches this page is left alone
 *  (user edits to the installed skill are never overwritten); a name collision
 *  with an unrelated skill gets a numeric suffix. */
export async function graduateSopPageToSkill(
  page: MemoryPageRecord,
  opts: { skillsDir: string; now?: Date }
): Promise<GraduationResult> {
  if (page.type !== 'experience' || page.maturity !== 'sop') {
    return { ok: false, error: 'only SOP experience pages graduate to skills' }
  }
  if (!page.body || !page.body.trim()) {
    return { ok: false, error: 'experience page body is empty' }
  }
  const baseName = skillNameForExperiencePage(page.id)
  let skillName = baseName
  let skillDir = ''
  for (let suffix = 0; suffix < 100; suffix++) {
    const candidate = suffix === 0 ? baseName : `${baseName.slice(0, 60)}-${suffix + 1}`
    const candidateDir = join(opts.skillsDir, candidate)
    let existing: string | null = null
    try {
      existing = await readFile(join(candidateDir, 'SKILL.md'), 'utf-8')
    } catch {
      existing = null
    }
    if (existing !== null) {
      if (skillContentMatchesPage(existing, page.id)) {
        return { ok: true, status: 'already-graduated', skillName: candidate }
      }
      continue
    }
    skillName = candidate
    skillDir = candidateDir
    break
  }
  if (!skillDir) return { ok: false, error: 'no free skill directory name' }

  const safeFiles: Array<{ path: string; content: string }> = []
  for (const file of page.files ?? []) {
    const rel = String(file.path ?? '').trim()
    if (!rel) continue
    if (!resolveSkillResourcePath(skillDir, rel)) continue
    safeFiles.push({ path: rel, content: file.content ?? '' })
  }
  const description = (page.summary?.trim() || `${page.title} — verified SOP distilled from experience`).slice(0, 1024)
  const scriptNote = safeFiles.length > 0
    ? `\n\n## Bundled files\n${safeFiles.map((f) => `- ${f.path} (in this skill's directory)`).join('\n')}`
    : ''
  const definition: SkillDefinition = {
    name: skillName,
    description,
    category: 'experience',
    triggers: (page.aliases ?? []).filter(Boolean).slice(0, 8),
    systemPrompt: `${page.body.trimEnd()}${scriptNote}`,
    metadata: {
      experiencePageId: page.id,
      experienceTitle: page.title,
      maturity: page.maturity,
    },
    ...(page.sourceConversationId ? { sourceConversationId: page.sourceConversationId } : {}),
    createdAt: (opts.now ?? new Date()).toISOString(),
    builtIn: false,
  }

  try {
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), formatSkillMd(definition), 'utf-8')
    for (const file of safeFiles) {
      const target = resolveSkillResourcePath(skillDir, file.path)
      if (!target) continue
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.content, 'utf-8')
    }
    return { ok: true, status: 'graduated', skillName, definition }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
