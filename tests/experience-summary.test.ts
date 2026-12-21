import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  deriveExperienceSummary,
  experienceSummaryOf,
  stripRecurrenceSection,
} from '../src/shared/experience/summary'

/** 经验摘要与「重现记录」剥离（2026-12-21）：保证每条经验都有一句话摘要，
 *  并把旧版追加在正文里的重现叙述挡在模型上下文之外。 */

const body = [
  '## 适用场景',
  '发布前需要验证数据库迁移时。',
  '',
  '## 步骤',
  '1. 先备份数据库文件。',
  '2. 运行迁移脚本并检查输出。',
  '',
  '## 注意事项',
  '- 不要跳过备份。',
  '',
  '```js',
  'const hidden = 1',
  '```',
].join('\n')

describe('stripRecurrenceSection', () => {
  it('剥掉旧版 reinforce 追加的「## 重现记录」节（它永远在文末）', () => {
    const legacy = `${body}\n\n## 重现记录\n- 2026-12-20 又手动走了一遍\n- 2026-12-19 第一次`
    const stripped = stripRecurrenceSection(legacy)
    expect(stripped).toBe(body)
    expect(stripped).not.toContain('## 重现记录')
    expect(stripped).not.toContain('又手动走了一遍')
  })

  it('没有该节时原样返回', () => {
    expect(stripRecurrenceSection(body)).toBe(body)
  })
})

describe('deriveExperienceSummary', () => {
  it('跳过 Markdown 标题行、列表标记与代码围栏，压成一行', () => {
    const summary = deriveExperienceSummary(body, 200)
    expect(summary).toContain('发布前需要验证数据库迁移时。')
    expect(summary).toContain('先备份数据库文件。')
    expect(summary).not.toContain('##')
    expect(summary).not.toContain('const hidden')
    expect(summary).not.toContain('\n')
  })

  it('默认上限 50 字（超出加省略号）', () => {
    const long = '很'.repeat(80)
    const summary = deriveExperienceSummary(long)
    expect([...summary].length).toBe(50)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('空正文或只有标题/围栏时返回空串', () => {
    expect(deriveExperienceSummary('')).toBe('')
    expect(deriveExperienceSummary('## 步骤\n```\ncode\n```')).toBe('')
  })
})

describe('experienceSummaryOf', () => {
  it('显式 summary 优先；缺失时从正文派生', () => {
    expect(experienceSummaryOf({ summary: '显式摘要', body })).toBe('显式摘要')
    expect(experienceSummaryOf({ summary: null, body })).toContain('发布前需要验证数据库迁移时。')
    expect(experienceSummaryOf({ summary: '   ', body })).toContain('发布前需要验证数据库迁移时。')
  })
})

describe('接线', () => {
  const read = (p: string) => readFileSync(p, 'utf-8')
  it('pick_skill 信封：摘要走 experienceSummaryOf，正文剥掉重现记录', () => {
    const src = read('src/renderer/src/agent/tool-executors.ts')
    expect(src).toContain('experienceSummaryOf(p, 120)')
    expect(src).toContain('const summaryText = experienceSummaryOf(p)')
    expect(src).toContain('const body = stripRecurrenceSection(p.body)')
  })
  it('存储写路径：description/摘要缺失时从正文派生', () => {
    const src = read('src/main/storage/memory-pages-store.ts')
    expect(src).toContain('deriveExperienceSummary(file.body)')
    expect(src).toContain('deriveExperienceSummary(op.content ?? \'\')')
    expect(src).toContain('deriveExperienceSummary(newBody)')
  })
  it('SessionReviewAgent：经验页超时/漏写 summary 时派生', () => {
    const src = read('src/renderer/src/agent/one-shot-agent/SessionReviewAgent.ts')
    expect(src).toContain("const effectiveSummary = summary ?? (type === 'experience' ? deriveExperienceSummary(body) || undefined : undefined)")
    expect(src).toContain('if (effectiveSummary) op.summary = effectiveSummary')
  })
  it('反馈信号五站点全链在位（IPC / preload / bridge / handler / UI）', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("MEMORY_PAGE_EXPERIENCE_FEEDBACK: 'memory-page:experience-feedback'")
    expect(read('src/preload/index.ts')).toContain('recordExperienceFeedback:')
    expect(read('src/shared/types/electron-bridge.ts')).toContain('recordExperienceFeedback: (pageId: string, useful: boolean) => Promise<void>')
    expect(read('src/main/ipc/memory.handler.ts')).toContain('MEMORY_PAGE_EXPERIENCE_FEEDBACK')
    const ui = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(ui).toContain('data-experience-feedback="useful"')
    expect(ui).toContain('data-experience-feedback="useless"')
    expect(ui).toContain("block.output.includes('## Experience:')")
    expect(ui).toContain('recordExperienceFeedback')
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain('experienceUseful:')
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain('experienceUseless:')
  })
})
