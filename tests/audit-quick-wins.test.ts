/**
 * 审查速赢（2026-12-12 Nielsen 审查 批次④）：五处低成本一致性/术语修正。
 *   - ⌘K 把「常规」分区标成「环境变量」——标签改读分区标题同源，键退役；
 *   - memoryPages.retired 缺键（退役经验页渲染字面键路径）——补双语（同时钉进
 *     tests/memory-pages-i18n.test.ts 的 KEYS）；
 *   - workflow.runStarted 的「见下方」方向错（记录在右侧「近期运行」）；
 *   - 项目删除确认整段硬编码中文——走 i18n，按钮用语对齐其余删除面；
 *   - LlmSettings 的 aria-label / 占位符硬编码英文——走 i18n。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const appLayout = read('src/renderer/src/components/layout/AppLayout.tsx')
const projectSidebar = read('src/renderer/src/components/layout/ProjectSidebarList.tsx')
const llmSource = read('src/renderer/src/components/settings/LlmSettings.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

const get = (o: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((a, c) => (a == null ? a : (a as Record<string, unknown>)[c]), o)

describe('⌘K 分区标签与分区标题同源', () => {
  it('环境分区的标签读 environmentDrawer.title，palette 旧键退役', () => {
    expect(appLayout).toContain("{ key: 'environment', label: t('environmentDrawer.title') }")
    expect(appLayout).not.toContain('palette.sectionEnvironment')
    expect(zhSource).not.toContain('sectionEnvironment')
    expect(enSource).not.toContain('sectionEnvironment')
  })

  it('「环境变量」不再作为分区名出现在任一 locale', () => {
    expect(get(zhDict, 'environmentDrawer.title')).toBe('常规')
    expect(get(enDict, 'environmentDrawer.title')).toBe('General')
  })
})

describe('缺键与方向错误文案', () => {
  it('memoryPages.retired 双语可解析', () => {
    expect(get(zhDict, 'memoryPages.retired')).toBeTruthy()
    expect(get(enDict, 'memoryPages.retired')).toBeTruthy()
  })

  it('workflow.runStarted 指向右侧「近期运行」', () => {
    expect(zhSource).toContain("runStarted: '已入队，运行记录见右侧「近期运行」'")
    expect(enSource).toContain("runStarted: 'Queued — see Recent runs on the right'")
  })
})

describe('项目删除确认走 i18n', () => {
  it('文案与按钮全部取键，硬编码中文退场', () => {
    expect(projectSidebar).toContain("t('appLayout.projectDeleteTitle', { name: project.name })")
    expect(projectSidebar).toContain("t('appLayout.projectDeleteWithConversations', { count: convs.length })")
    expect(projectSidebar).toContain("t('appLayout.projectDeleteEmpty')")
    expect(projectSidebar).toContain("okText: t('common.delete')")
    expect(projectSidebar).toContain("cancelText: t('common.cancel')")
    expect(projectSidebar).not.toContain('再想想')
    expect(projectSidebar).not.toContain('确认删除')
  })

  it('新键双语齐全', () => {
    for (const key of ['projectDeleteTitle', 'projectDeleteWithConversations', 'projectDeleteEmpty']) {
      expect(get(zhDict, `appLayout.${key}`), `zh:${key}`).toBeTruthy()
      expect(get(enDict, `appLayout.${key}`), `en:${key}`).toBeTruthy()
    }
  })
})

describe('LlmSettings 硬编码英文退场', () => {
  it('aria-label / 占位符全部取键', () => {
    expect(llmSource).not.toContain('aria-label="Delete provider"')
    expect(llmSource).not.toContain('aria-label="Delete model"')
    expect(llmSource).not.toContain('placeholder="e.g.')
    expect(llmSource).toContain("t('settingsDrawer.deleteProviderAria')")
    expect(llmSource).toContain("t('settingsDrawer.deleteModelAria')")
    expect(llmSource).toContain("t('settingsDrawer.providerNamePlaceholder')")
    expect(llmSource).toContain("t('settingsDrawer.newProviderNamePlaceholder')")
  })

  it('新键双语齐全', () => {
    const keys = [
      'deleteProviderAria',
      'deleteModelAria',
      'providerNamePlaceholder',
      'modelPlaceholderAnthropic',
      'modelPlaceholderOpenai',
      'newProviderNamePlaceholder',
    ]
    for (const key of keys) {
      expect(get(zhDict, `settingsDrawer.${key}`), `zh:${key}`).toBeTruthy()
      expect(get(enDict, `settingsDrawer.${key}`), `en:${key}`).toBeTruthy()
    }
  })
})
