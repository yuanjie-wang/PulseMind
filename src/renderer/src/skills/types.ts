import type { SkillDefinition, SkillPreferences } from '../../../shared/types/skill-types'

export type { SkillDefinition, SkillPreferences }

/** Runtime state: definition + user toggle */
export interface SkillState {
  definition: SkillDefinition
  enabled: boolean
}

/**
 * 旧版自动毕业落盘的 SOP 技能（skills/sop-* 目录，metadata.experiencePageId
 * 溯源；驱动落盘经 formatSkillMd→parseSkillMarkdown 往返后仍在）。2027-01-01
 * 起 SOP 不再复制到 skills/（经验与脚本只留 experience/<id>/），此谓词仅用于
 * 把旧装机器上已毕业的 sop-* 从技能中心【已安装】列表隐藏——其它逻辑不动。
 */
export function isSopGraduatedSkill(skill: { definition: Pick<SkillDefinition, 'metadata'> }): boolean {
  const id = skill.definition.metadata?.experiencePageId
  return typeof id === 'string' && id.length > 0
}
