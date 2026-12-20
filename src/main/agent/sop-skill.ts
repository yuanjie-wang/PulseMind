// Wiring bridge: SOP experience page → installed skill (skills/ dir + live registry).

import type { MemoryPageRecord } from '../../shared/memory-pages'
import { graduateSopPageToSkill, type GraduationResult } from '../services/skill-graduation'
import { SKILLS_DIR } from '../storage'
import { registerLiveSkills } from './live-skill-registry'

/** Graduate one live SOP experience page into `~/.pulsemind/skills/<name>/`.
 *  Idempotent (existing graduated copy is left untouched). Newly written skills
 *  are registered + enabled in the live shared SkillManager immediately. */
export async function graduateSopExperiencePage(page: MemoryPageRecord | null): Promise<GraduationResult> {
  if (!page || page.type !== 'experience' || page.maturity !== 'sop') {
    return { ok: false, error: 'only SOP experience pages graduate to skills' }
  }
  const result = await graduateSopPageToSkill(page, { skillsDir: SKILLS_DIR })
  if (result.ok && result.status === 'graduated' && result.definition) {
    registerLiveSkills([result.definition])
  }
  return result
}
