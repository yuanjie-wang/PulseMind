// ── 质感第三档：局部毛刺（2026-12-07，user 点名的十项） ──
// 任务中心（已删除任务显示原始 id / 删除钮与运行同权 / 卡片 Tab 够不到 /
// 批量弹窗先矮后高 / 运行弹窗闪上一轮参数）+ 窄栏（markdown 表格一字一行 /
// 三条同款页签条 + 14px 关闭钮）+ 设置页（7 处复制的标题样式 / 「200」「5」
// 全宽输入框）+ <html lang="en"> 写死。本文件按面分 describe，全部源码钉。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const settings = (name: string): string => read(`src/renderer/src/components/settings/${name}.tsx`)

describe('<html lang>', () => {
  it('defaults to zh-CN (the UI\'s default locale), not en', () => {
    const html = read('src/renderer/index.html')
    expect(html).toContain('<html lang="zh-CN">')
    expect(html).not.toContain('<html lang="en">')
  })

  it('follows the live locale from the translation provider (zh → zh-CN)', () => {
    const provider = read('src/renderer/src/i18n/useTranslation.tsx')
    expect(provider).toContain('document.documentElement.lang = locale === \'en\' ? \'en\' : \'zh-CN\'')
    expect(provider).toMatch(/useEffect\(\(\) => \{[\s\S]*?documentElement\.lang/)
  })
})

describe('markdown tables in narrow panes', () => {
  it('scroll horizontally instead of crushing to one character per column', () => {
    const css = read('src/renderer/src/theme/markdown-tables.css')
    for (const selector of ['.x-markdown-light table', '.x-markdown-dark table']) expect(css).toContain(selector)
    expect(css).toContain('display: block')
    expect(css).toContain('width: max-content')
    expect(css).toContain('overflow-x: auto')
  })

  it('loads next to the x-markdown themes in App.tsx', () => {
    const app = read('src/renderer/src/App.tsx')
    const themes = app.indexOf("@ant-design/x-markdown/themes/dark.css'")
    const mine = app.indexOf("./theme/markdown-tables.css")
    expect(themes).toBeGreaterThan(0)
    expect(mine).toBeGreaterThan(themes)
  })

  it('gives tables, quotes and inline code visible surfaces from the app palette (audit #3)', () => {
    const css = read('src/renderer/src/theme/markdown-tables.css')
    // 三处可见性都改走应用色板，而不是 x-markdown 近乎隐形的 #f0f0f0/#303030
    // 与 2% 代码底；变量覆盖用双类名抬高优先序，主题表加载顺序不影响结果。
    expect(css).toContain('--light-bg: var(--pm-code-bg')
    expect(css).toContain('--dark-bg: var(--pm-code-bg')
    expect(css).toContain('--border-color: var(--pm-border-soft')
    expect(css).toContain('--table-head-bg: var(--pm-fill')
    expect(css).toContain('border-left-color: var(--pm-border-strong')
    expect(css).toMatch(/th,[\s\S]*?padding: 10px 16px/)
    // 表格网格线也用 strong 阶：soft 在白底上仍像没有线。
    expect(css.match(/border-color: var\(--pm-border-strong/g)?.length).toBe(2)
  })
})

describe('settings section titles', () => {
  const FILES = ['AgentSettings', 'EnvironmentSettings', 'DataRuntimeSettings', 'ExtensionSettings', 'MemorySettings', 'LlmSettings', 'ShortcutsSettings']

  it('one shared component carries the 16px + hairline treatment', () => {
    const title = settings('SectionTitle')
    expect(title).toContain('export function SectionTitle')
    expect(title).toContain("fontSize: 16, marginBottom: 16, paddingBottom: 8, borderBottom: '1px solid var(--pm-border-hairline)'")
  })

  it('all seven sections render it and no inline copy survives', () => {
    for (const name of FILES) {
      const src = settings(name)
      expect(src, name).toContain("from './SectionTitle'")
      expect(src, name).toContain('<SectionTitle')
      expect(src, name).not.toContain("fontSize: 16, marginBottom: 16")
    }
  })

  it('the short numeric inputs are not stretched to the pane width', () => {
    const src = settings('EnvironmentSettings')
    // 每个 InputNumber 块内不许再有 width:'100%'（「200」「5」「并行循环」此前被拉到 712px）。
    const blocks = Array.from(src.matchAll(/<InputNumber[\s\S]*?\/>/g)).map((m) => m[0])
    expect(blocks.length).toBeGreaterThanOrEqual(4)
    for (const block of blocks) expect(block, block.slice(0, 60)).not.toContain("width: '100%'")
    for (const block of blocks) expect(block, block.slice(0, 60)).toContain('style={SETTINGS_CONTROL_SHORT}')
    // 文本输入（工作区路径）走共享长尺寸——只收窄数值框。
    expect(src).toContain('SETTINGS_CONTROL_LONG')
  })
})

describe('task center: recent runs', () => {
  it('a deleted task reads 「已删除的任务」, muted, with the id on hover', () => {
    const sidebar = read('src/renderer/src/components/routine/UnifiedRunsSidebar.tsx')
    expect(sidebar).toContain("t('routine.deletedTask')")
    expect(sidebar).toContain('nameMissing')
    expect(sidebar).toContain('title={row.nameMissing ? row.entityId : undefined}')
    // 负扫：原始 id 兜底的旧写法退场。
    expect(sidebar).not.toContain('?? run.routineId')
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain("deletedTask: '已删除的任务'")
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain("deletedTask: 'Deleted task'")
  })
})

describe('task center: cards', () => {
  const center = read('src/renderer/src/components/routine/RoutineCenter.tsx')

  it('the card is reachable by Tab and activated by Enter/Space', () => {
    expect(center).toMatch(/className="routine-card"\s+role="button"\s+tabIndex=\{0\}/)
    expect(center).toMatch(/onKeyDown=\{\(e\) => \{[\s\S]*?e\.key === 'Enter' \|\| e\.key === ' '/)
    expect(center).toContain('.routine-card:focus-visible')
  })

  it('delete lives behind a ⋯ menu, not beside run/edit', () => {
    expect(center).toContain("data-action=\"task-more\"")
    expect(center).toContain("{ key: 'delete', label: t('common.delete'), danger: true")
    // 负扫：常驻的危险删除钮（与运行/编辑同权的那颗）不再回来。
    expect(center).not.toMatch(/<Button type="text" danger icon=\{<DeleteOutlined/)
    expect(center).not.toContain('DeleteOutlined')
  })
})

describe('run dialogs', () => {
  // 两只弹窗同一契约（2026-12-07）：宿主 hook 给组件按开窗序号发 key，open 那
  // 一帧整体重挂——默认值/覆盖值走 useState 惰性初始化器，首帧即正确，关闭即
  // 丢草稿；不走 effect（开窗动画后才重置，正是「闪上一轮参数」的来路）。
  it('the run dialog remounts per open — defaults from the first frame, no reset effect', () => {
    const src = read('src/renderer/src/components/routine/RoutineRunModal.tsx')
    expect(src).toMatch(/useState<Record<string, string>>\(\(\) => \{[\s\S]*?p\.default \?\? ''/)
    expect(src).not.toContain('useLayoutEffect')
    expect(src).not.toContain('afterOpenChange={')
    // 宿主：每次 runNow 递增序号并把序号发成 key。
    expect(src).toMatch(/setOpenSeq\(\(n\) => n \+ 1\)/)
    expect(src).toContain('<RoutineRunModal\n      key={openSeq}')
  })

  it('the batch dialog remounts per open, reads in the mount frame, holds its height', () => {
    const src = read('src/renderer/src/components/routine/BatchRunModal.tsx')
    expect(src).toMatch(/useState\(\(\) => routine\?\.batch\?\.concurrency/)
    expect(src).not.toContain('useLayoutEffect')
    expect(src).not.toContain('afterOpenChange={')
    expect(src).toContain('<BatchRunModal\n      key={openSeq}')
    // 挂载帧开读（open 已为 true），快关快开竞态守卫仍在。
    expect(src).toMatch(/useEffect\(\(\) => \{[\s\S]*?routineCsvPreview[\s\S]*?\}, \[open, routine\]\)/)
    expect(src).toContain('fetchNonceRef.current !== nonce')
    // 首帧起正文就有稳定高度，预览落地不再「先矮后高」。
    expect(src).toMatch(/gap: 12, paddingTop: 4, minHeight: \d+/)
    expect(src).toContain('data-batch-loading')
  })
})

describe('workspace tab strips', () => {
  it('the close button has a real hit area (was 14×14)', () => {
    const strip = read('src/renderer/src/components/workbench/WorkspaceTabStrip.tsx')
    expect(strip).toContain('.pm-ws-tab-close { width: 18px; height: 18px;')
    expect(strip).not.toContain('width: 14px; height: 14px;')
  })

  it('file tabs carry a doc glyph — the marker that separates 选文件 from 选工具', () => {
    const strip = read('src/renderer/src/components/workbench/WorkspaceTabStrip.tsx')
    expect(strip).toContain('<FileTextOutlined')
    // 工具 chips 仍是纯文字：同款 class 保留（悬停/激活皮肤共用），区分靠字形。
    const pane = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')
    expect(pane).toContain('pm-ws-tab')
    expect(pane).not.toContain('FileTextOutlined')
  })
})
