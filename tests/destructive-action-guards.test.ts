/**
 * 破坏性动作护栏三刀（2026-12-12 Nielsen 审查 批次①）：
 *   - 技能删除：确认弹窗收口到卡内 + 磁盘删除先行（旧顺序先 unregister 再
 *     fire-and-forget 删盘，IPC 失败被吞后目录还在、卡片被磁盘扫描复活）；
 *   - LlmSettings「假放弃」：分区内切换供应商/模型不再弹「放弃未保存的更改？」
 *     ——草稿是整个 providers 数组，切换不丢编辑；旧确认后不回滚草稿、保存
 *     照常落盘「已放弃」的改动，等于说谎；
 *   - 工作区新建：同名预检在 writeFile/createDir 之前（writeFile 无
 *     expectContent 即无条件覆盖，P0-1）。
 * svcCreateDirectory 的真树行为断言在 tests/workspace-ops.test.ts（同刀翻钉）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const skillsPanelSource = read('src/renderer/src/components/settings/SkillsPanel.tsx')
const managersSource = read('src/renderer/src/hooks/useChatManagers.ts')
const llmSource = read('src/renderer/src/components/settings/LlmSettings.tsx')
const treeSource = read('src/renderer/src/components/workbench/WorkspaceTree.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

/** 抠出具名函数/箭头函数的完整文本（从声明到配平的花括号），供函数内负扫——
 *  整文件扫会把别的调用点误伤进来。箭头函数常量与 `export function` 两种声明
 *  都认。 */
function functionBody(source: string, name: string): string {
  const arrow = source.indexOf(`const ${name} = `)
  const decl = source.indexOf(`function ${name}(`)
  const start = arrow >= 0 ? arrow : decl
  expect(start, `function ${name} not found`).toBeGreaterThan(-1)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced braces in ${name}`)
}

/** 抠出词典顶层 `  <name>: { … }` 子对象的完整文本。i18n 钉子必须限定命名空间：
 *  整份词典扫 `^\s{4}key:` 会被其它分区的同名键放行（review_20261215 中5——
 *  skills.deleteConfirm* 缺席时因元素/专家删除的键而假绿）。值内插值占位 {{x}}
 *  括号配平，深度计数安全；不平衡直接红。 */
function namespaceBody(source: string, name: string): string {
  const anchor = source.match(new RegExp(`^  ${name}: \\{$`, 'm'))
  expect(anchor, `namespace ${name} not found`).toBeTruthy()
  const open = source.indexOf('{', anchor!.index!)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(open, i + 1)
    }
  }
  throw new Error(`unbalanced braces in namespace ${name}`)
}

describe('技能删除护栏', () => {
  it('删除钮走 useApp().modal.confirm + danger + 技能名点名', () => {
    expect(skillsPanelSource).toMatch(/const \{ modal \} = AntdApp\.useApp\(\)/)
    expect(skillsPanelSource).toMatch(/modal\.confirm\(\{[\s\S]{0,400}skills\.deleteConfirmTitle[\s\S]{0,400}okButtonProps: \{ danger: true \}/)
  })

  it('磁盘删除先行，失败 toast 并保留卡片（不再先 unregister）', () => {
    const body = functionBody(managersSource, 'deleteImportedSkill')
    const diskIdx = body.indexOf('await window.electronAPI.deleteImportedSkill(name)')
    const unregisterIdx = body.indexOf('skillManagerRef.current.unregister(name)')
    expect(diskIdx).toBeGreaterThan(-1)
    expect(unregisterIdx).toBeGreaterThan(diskIdx)
    expect(body).toMatch(/notifyFailure\('deleteImportedSkill', e, t\('skills\.deleteFailed'\)\)/)
    // IPC 删除必须 await，不允许 fire-and-forget 吞错
    expect(body).not.toMatch(/deleteImportedSkill\(name\)\.catch\(\(\) => \{\}\)/)
  })

  it('偏好清扫降级为留痕不阻断（目录已删，这条是尾巴）', () => {
    const body = functionBody(managersSource, 'deleteImportedSkill')
    expect(body).toMatch(/reportSilentFailure\('deleteImportedSkill\.prefs', e\)/)
  })

  it('技能删除文案两 locale 同步（限定 skills 命名空间——全词典扫会被其它分区的同名键放行）', () => {
    for (const [locale, src] of [['zh', zhSource], ['en', enSource]] as const) {
      const skills = namespaceBody(src, 'skills')
      for (const key of ['deleteConfirmTitle', 'deleteConfirmContent', 'deleteFailed']) {
        expect(skills, `${locale}.skills.${key} missing`).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
      }
    }
  })
})

describe('LlmSettings 假放弃修正', () => {
  it('分区内切换供应商/模型不再弹放弃确认', () => {
    expect(functionBody(llmSource, 'switchEditingProvider')).not.toContain('confirmDiscard')
    expect(functionBody(llmSource, 'switchEditingModel')).not.toContain('confirmDiscard')
  })

  it('抽屉关闭与 leave guard 仍走 confirmDiscard（真丢弃路径保留）', () => {
    expect(functionBody(llmSource, 'handleCloseAttempt')).toContain('confirmDiscard')
    expect(llmSource).toMatch(/registerSettingsLeaveGuard\(confirmDiscard\)/)
  })
})

describe('工作区新建同名预检（P0-1）', () => {
  it('confirmCreate 在 writeFile/createDir 之前先 stat 同名', () => {
    const body = functionBody(treeSource, 'confirmCreate')
    const statIdx = body.indexOf('getFileStat(target)')
    const createIdx = body.indexOf('createDir(target)')
    const writeIdx = body.indexOf('writeFile({ filePath: target')
    expect(statIdx).toBeGreaterThan(-1)
    expect(createIdx).toBeGreaterThan(statIdx)
    expect(writeIdx).toBeGreaterThan(statIdx)
    expect(body).toContain("t('workspaceTree.existsFolder'")
    expect(body).toContain("t('workspaceTree.existsFile'")
  })

  it('主进程 svcCreateDirectory 对已存在目录拒绝（mkdir recursive 谎报成功）', () => {
    const opsSource = read('src/main/services/file-ops.ts')
    const body = functionBody(opsSource, 'svcCreateDirectory')
    expect(body).toMatch(/const existing = await stat\(safePath\)/)
    expect(body).toMatch(/同名文件夹已存在/)
  })
})
