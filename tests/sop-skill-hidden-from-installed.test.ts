// SOP 经验不再毕业为技能（2027-01-01 用户裁定「不要复制，experience 就放
// experience 目录下，脚本就放 experience/<id>/scripts 下」）：经验 + 脚本只留在
// 经验池，不再复制进 ~/.pulsemind/skills/。旧装机器上残留的 sop-* 毕业技能仍由
// 展示层过滤隐藏——isSopGraduatedSkill 按 metadata.experiencePageId 溯源判定，
// 过滤点单源在 SkillsPanel 的 visibleSkills（栅格与浏览器左列表同源）。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSopGraduatedSkill } from '../src/renderer/src/skills/types'
import { parseSkillMarkdown } from '../src/main/utils/skill-parser'

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')

describe('SOP 毕业技能不进【已安装】过滤', () => {
  it('isSopGraduatedSkill：只认 metadata.experiencePageId（非空字符串）', () => {
    expect(isSopGraduatedSkill({ definition: { metadata: { experiencePageId: 'page_1799_ab12' } } })).toBe(true)
    expect(isSopGraduatedSkill({ definition: { metadata: { maturity: 'sop' } } })).toBe(false)
    expect(isSopGraduatedSkill({ definition: { metadata: { experiencePageId: '' } } })).toBe(false)
    expect(isSopGraduatedSkill({ definition: { metadata: { experiencePageId: 123 } } })).toBe(false)
    expect(isSopGraduatedSkill({ definition: {} })).toBe(false)
  })

  it('旧版毕业落盘的 SKILL.md 经 parseSkillMarkdown 往返后仍被判定为 SOP（面板读的就是解析产物）', () => {
    const md = [
      '---',
      'name: sop-page-1799-ab12',
      'description: 发布回滚 SOP',
      'category: experience',
      'metadata:',
      '  experiencePageId: page_1799_ab12',
      '  maturity: sop',
      '---',
      '',
      '# 发布回滚',
      '1. 运行脚本',
      '2. 校验健康',
    ].join('\n')
    const parsed = parseSkillMarkdown(md, 'SKILL.md')
    expect(parsed.metadata?.experiencePageId).toBe('page_1799_ab12')
    expect(isSopGraduatedSkill({ definition: { metadata: parsed.metadata } })).toBe(true)
    // 对照：普通导入技能（无 experiencePageId）仍算已安装
    const plain = parseSkillMarkdown('---\nname: my-skill\ndescription: 自建\n---\n正文', 'SKILL.md')
    expect(isSopGraduatedSkill({ definition: { metadata: plain.metadata } })).toBe(false)
  })

  it('接线：过滤在 SkillsPanel 的 visibleSkills 单源生效（已安装栅格 + 浏览器左列表同源）', () => {
    const panel = read('src/renderer/src/components/settings/SkillsPanel.tsx')
    expect(panel).toContain("import { isSopGraduatedSkill } from '../../skills/types'")
    expect(panel).toContain('!isSopGraduatedSkill(s)')
    expect(panel).toContain('skills={visibleSkills}')
    // 浏览器左列表的已安装组读的是传入的 skills（即已过滤的 visibleSkills），不回落全量
    const browser = read('src/renderer/src/components/settings/SkillBrowser.tsx')
    expect(browser).toContain('const importedSkills = skills.filter((s) => !s.definition.builtIn)')
  })

  it('输入框 $ 技能弹层也不列 SOP（2027-01-01「输入 $ 不期望看见 SOP」）', () => {
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain("import { isSopGraduatedSkill } from '../../skills/types'")
    expect(input).toContain('!isSopGraduatedSkill({ definition: d })')
    // 过滤紧贴 listImportedSkills 的候选装配（disabled 过滤同一处）
    expect(input).toMatch(/!disabled\.has\(d\.name\) && !isSopGraduatedSkill\(\{ definition: d \}\)/)
  })
})

describe('SOP 不再复制到 skills/（2027-01-01 退役）', () => {
  it('毕业模块文件已删除', () => {
    expect(existsSync(join(ROOT, 'src/main/agent/sop-skill.ts'))).toBe(false)
    expect(existsSync(join(ROOT, 'src/main/services/skill-graduation.ts'))).toBe(false)
  })

  it('src/ 无任何毕业引用残留（graduateSop* / skill-graduation / sop-skill）', () => {
    const hits: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = readFileSync(p, 'utf-8')
          if (/graduateSop|skill-graduation|from ['"][^'"]*sop-skill['"]/.test(text)) hits.push(p)
        }
      }
    }
    walk(join(ROOT, 'src'))
    expect(hits).toEqual([])
  })

  it('sop-runner：升格只留经验池，SettlementNote 无 skillName、无活体技能注册', () => {
    const runner = read('src/main/agent/sop-runner.ts')
    expect(runner).not.toContain('skillName')
    expect(runner).not.toContain('graduateSop')
    expect(runner).toContain("kind: 'promoted'")
    expect(runner).toContain('scriptCount: deliverables.files.length')
    // 升格正文仍写 ## 验证证据（SOP 页自身），脚本只落 experience/<id>/scripts/
    expect(runner).toContain('## 验证证据')
  })

  it('session-manager 的 SOP 补课臂不再毕业进 skills/', () => {
    const mgr = read('src/main/agent/session-manager.ts')
    expect(mgr).not.toContain('graduateSop')
    expect(mgr).not.toContain("from './sop-skill'")
    // 补课臂只跑 distill（验证会话），没有遍历 sops 逐个毕业的循环
    expect(mgr).toMatch(/runSopDistillSweep\(experienceOn: boolean\)/)
  })
})
