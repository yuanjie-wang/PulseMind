/**
 * 沉浸模式（项目窗口）里工作区打开的文件不跟会话绑定（user 2027-01-02：
 * 「我在查看或者编辑某个文件，然后新建一个会话，那个文件依然应该保持打开状态」）。
 *
 * 设计：previewPaneStore 新增项目级「页签作用域」（tabsScopeKey）——
 *  - 页签面映射（tabsByConversation / activeByConversation /
 *    closedTabsByConversation）在沉浸窗口里统一落到
 *    projectTabsScopeKey(projectId)，新建/切换会话（含未物化草稿的 null 键）
 *    都读同一份，打开与编辑中的文件保持打开；
 *  - 审阅态映射（agentDiffBases / agentDiffCaptures / diffVisible /
 *    loadedTexts / agentDiffEpochs）仍按会话隔离，不同任务的 diff 基线不串；
 *  - 作用域未绑定时（主窗、会话弹窗）保持历史按会话分桶与遗忘语义。
 *
 * 钉住三层：纯键规则 / 真 store 语义 / 接线扫描（main.tsx 启动绑定 +
 * 读侧 previewTabKey + 审阅侧仍会话键）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DRAFT_CONVERSATION_KEY,
  previewTabKey,
  projectTabsScopeKey,
  setTabsScopeKey,
  usePreviewPaneStore,
} from '../src/renderer/src/stores/previewPaneStore'
import { makeDraftFromDisk } from '../src/renderer/src/stores/preview-edit'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')
const SHARED = projectTabsScopeKey('proj-1')

function resetStore(): void {
  usePreviewPaneStore.setState({
    tabsByConversation: {},
    activeByConversation: {},
    closedTabsByConversation: {},
    drafts: {},
    previewModes: {},
    saveStates: {},
    externalChanges: {},
    oversized: {},
    diffVisible: {},
    reviewModes: {},
    loadedTexts: {},
    agentDiffCaptures: {},
    agentDiffBases: {},
    agentDiffEpochs: {},
    revealTargets: {},
    activeConversationId: null,
  })
}

describe('previewTabKey：页签作用域纯规则', () => {
  afterEach(() => setTabsScopeKey(null))

  it('默认按会话（草稿回落 draft 键）；绑定项目作用域后所有会话都映射到共享键', () => {
    expect(previewTabKey('conv-a')).toBe('conv-a')
    expect(previewTabKey(null)).toBe(DRAFT_CONVERSATION_KEY)
    expect(previewTabKey(undefined)).toBe(DRAFT_CONVERSATION_KEY)

    setTabsScopeKey(SHARED)
    expect(previewTabKey('conv-a')).toBe(SHARED)
    expect(previewTabKey('conv-b')).toBe(SHARED)
    expect(previewTabKey(null)).toBe(SHARED)
    expect(previewTabKey(undefined)).toBe(SHARED)
    expect(previewTabKey(SHARED)).toBe(SHARED)
  })

  it('项目级键带 projectId：不同项目的持久化页签不串台', () => {
    expect(projectTabsScopeKey('a')).not.toBe(projectTabsScopeKey('b'))
    expect(projectTabsScopeKey('a').startsWith('__workspace__:')).toBe(true)
  })
})

describe('沉浸项目窗口：新建/切换会话保留打开的文件（真 store）', () => {
  beforeEach(() => {
    setTabsScopeKey(null)
    resetStore()
  })
  afterEach(() => setTabsScopeKey(null))

  it('查看/编辑中的文件在切会话与新建会话（草稿）后保持打开，草稿不丢', () => {
    setTabsScopeKey(SHARED)
    const s = () => usePreviewPaneStore.getState()
    const edited = { ...makeDraftFromDisk('orig\n'), content: 'edited\n' }

    // 会话 A：打开两个文件、激活其一、留一份脏草稿
    s().openFile('conv-a', '/w/report.md')
    s().openFile('conv-a', '/w/utils.ts')
    s().setActive('conv-a', '/w/report.md')
    s().setDraft('/w/report.md', edited)

    // 切到会话 B：同一个文件面
    s().switchConversation('conv-b')
    expect(s().activeConversationId).toBe(SHARED)
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/report.md', '/w/utils.ts'])
    expect(s().activeByConversation[SHARED]).toBe('/w/report.md')

    // 新建会话（未物化的草稿：conversationId = null）：仍然打开着
    s().switchConversation(null)
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/report.md', '/w/utils.ts'])
    expect(s().activeByConversation[SHARED]).toBe('/w/report.md')
    expect(s().drafts['/w/report.md']?.content).toBe('edited\n')

    // 草稿期间新开的文件也落在共享作用域
    s().openFile(null, '/w/new.ts')
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toContain('/w/new.ts')
  })

  it('页签只存一份共享键：会话键与草稿键下不再堆积私有副本', () => {
    setTabsScopeKey(SHARED)
    const s = () => usePreviewPaneStore.getState()
    s().openFile('conv-a', '/w/a.ts')
    expect(s().tabsByConversation['conv-a']).toBeUndefined()
    expect(s().tabsByConversation[DRAFT_CONVERSATION_KEY]).toBeUndefined()
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/a.ts'])

    s().switchConversation('conv-b')
    s().openFile('conv-b', '/w/b.ts')
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/a.ts', '/w/b.ts'])
  })

  it('激活/排序/关闭/重开都走共享作用域', () => {
    setTabsScopeKey(SHARED)
    const s = () => usePreviewPaneStore.getState()
    s().openFile('conv-a', '/w/a.ts')
    s().openFile('conv-b', '/w/b.ts')

    s().setActive('conv-b', '/w/a.ts')
    expect(s().activeByConversation[SHARED]).toBe('/w/a.ts')

    s().reorderTab('conv-a', '/w/b.ts', 0)
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/b.ts', '/w/a.ts'])

    s().closeTab('conv-b', '/w/a.ts')
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/b.ts'])

    s().reopenClosedTab('conv-a')
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/b.ts', '/w/a.ts'])
    expect(s().activeByConversation[SHARED]).toBe('/w/a.ts')
  })

  it('审阅态仍按会话隔离：共享页签下不同会话的基线/盘文快照互不串', () => {
    setTabsScopeKey(SHARED)
    const s = () => usePreviewPaneStore.getState()
    s().openFile('conv-a', '/w/shared.ts')

    s().noteLoadedText('conv-a', '/w/shared.ts', 'A 旧文')
    s().noteLoadedText('conv-b', '/w/shared.ts', 'B 旧文')
    s().setAgentDiffBase('conv-a', '/w/shared.ts', { kind: 'text', content: 'A base' })
    s().setAgentDiffBase('conv-b', '/w/shared.ts', { kind: 'text', content: 'B base' })

    expect(s().loadedTexts['conv-a']?.['/w/shared.ts']).toBe('A 旧文')
    expect(s().loadedTexts['conv-b']?.['/w/shared.ts']).toBe('B 旧文')
    expect(s().agentDiffBases['conv-b']?.['/w/shared.ts']).toEqual({ kind: 'text', content: 'B base' })
    // 审阅三张图里不存在共享键的条目
    expect(s().loadedTexts[SHARED]).toBeUndefined()
    expect(s().agentDiffBases[SHARED]).toBeUndefined()
    expect(s().agentDiffCaptures[SHARED]).toBeUndefined()

    // 一个会话的新回合清基线只动它自己
    s().resetAgentDiffBases('conv-a')
    expect(s().agentDiffBases['conv-a']).toBeUndefined()
    expect(s().agentDiffBases['conv-b']?.['/w/shared.ts']).toEqual({ kind: 'text', content: 'B base' })
    // 共享页签仍在
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/shared.ts'])
  })

  it('forgetConversation 不清共享页签/草稿，只带走该会话自己的审阅态', () => {
    setTabsScopeKey(SHARED)
    const s = () => usePreviewPaneStore.getState()
    const edited = { ...makeDraftFromDisk('orig\n'), content: 'edited\n' }
    s().openFile('conv-a', '/w/a.ts')
    s().setDraft('/w/a.ts', edited)
    s().noteLoadedText('conv-a', '/w/a.ts', 'A 文')
    s().setAgentDiffBase('conv-a', '/w/a.ts', { kind: 'text', content: 'A' })
    s().setAgentDiffBase('conv-b', '/w/a.ts', { kind: 'text', content: 'B' })

    s().forgetConversation('conv-a')
    expect(s().tabsByConversation[SHARED]?.map((t) => t.path)).toEqual(['/w/a.ts'])
    expect(s().activeByConversation[SHARED]).toBe('/w/a.ts')
    expect(s().drafts['/w/a.ts']?.content).toBe('edited\n')
    expect(s().agentDiffBases['conv-a']).toBeUndefined()
    expect(s().loadedTexts['conv-a']).toBeUndefined()
    expect(s().agentDiffBases['conv-b']?.['/w/a.ts']).toEqual({ kind: 'text', content: 'B' })
  })

  it('未绑定作用域（主窗 / 会话弹窗）保持原有按会话分桶与遗忘语义', () => {
    setTabsScopeKey(null)
    const s = () => usePreviewPaneStore.getState()
    s().openFile('conv-a', '/w/a.ts')
    s().openFile('conv-b', '/w/b.ts')
    expect(s().tabsByConversation['conv-a']?.map((t) => t.path)).toEqual(['/w/a.ts'])
    expect(s().tabsByConversation['conv-b']?.map((t) => t.path)).toEqual(['/w/b.ts'])
    expect(s().tabsByConversation[SHARED]).toBeUndefined()

    s().forgetConversation('conv-a')
    expect(s().tabsByConversation['conv-a']).toBeUndefined()
    expect(s().tabsByConversation['conv-b']?.map((t) => t.path)).toEqual(['/w/b.ts'])
  })
})

describe('wiring：沉浸窗口启动绑定作用域 + 读侧统一走 previewTabKey', () => {
  it('main.tsx 在 ?project=<id> 时于挂载前钉住项目级页签作用域', () => {
    const main = src('src/renderer/src/main.tsx')
    expect(main).toContain("import { projectTabsScopeKey, setTabsScopeKey } from './stores/previewPaneStore'")
    expect(main).toContain('if (project) {')
    expect(main).toContain('setTabsScopeKey(projectTabsScopeKey(project.projectId))')
    // 必须在 renderRoot 定义与调用之前（首帧读取即已生效）。
    expect(main.indexOf('setTabsScopeKey(projectTabsScopeKey(project.projectId))')).toBeLessThan(main.indexOf('function renderRoot'))
    // 会话弹窗 / 主窗不绑定共享作用域。
    expect(main).not.toContain("setTabsScopeKey(projectTabsScopeKey(popout")
  })

  it('读侧组件统一用 previewTabKey 选页签/活动文件；审阅态仍用会话键', () => {
    const pane = src('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(pane).toContain('const key = previewTabKey(conversationId)')
    expect(pane).toContain('s.activeByConversation[key] ?? null')

    const strip = src('src/renderer/src/components/workbench/WorkspaceTabStrip.tsx')
    expect(strip).toContain('const key = previewTabKey(conversationId)')
    expect(strip).toContain('s.tabsByConversation[key]')
    // 变更台账仍按会话（页签墨水是本轮会话的改动）。
    expect(strip).toContain('s.byConversation[conversationId]')
    expect(strip).toContain('s.turnStartByConversation[conversationId]')

    const preview = src('src/renderer/src/components/preview/PreviewPane.tsx')
    expect(preview).toContain('const key = previewTabKey(conversationId)')
    expect(preview).toContain('s.activeByConversation[key] ?? null')
    expect(preview).toContain('s.loadedTexts[conversationId ?? DRAFT_CONVERSATION_KEY]')
    // PreviewContent / EditorStatusBar 拿到的是真实会话 id（审阅态按会话隔离）
    expect(preview).toContain('conversationId={conversationId ?? null}')
    expect(preview).toContain('<EditorStatusBar conversationId={conversationId} />')

    const bar = src('src/renderer/src/components/preview/EditorStatusBar.tsx')
    expect(bar).toContain('const key = previewTabKey(conversationId)')
    expect(bar).toContain('s.activeByConversation[key] ?? null')
    expect(bar).toContain('s.loadedTexts[conversationId ?? DRAFT_CONVERSATION_KEY]')

    const actions = src('src/renderer/src/components/workbench/preview-file-actions.tsx')
    expect(actions).toContain('const key = previewTabKey(conversationId)')
    expect(actions).toContain('const convKey = conversationId ?? DRAFT_CONVERSATION_KEY')
    expect(actions).toContain('s.activeByConversation[key] ?? null')
    expect(actions).toContain('s.diffVisible[convKey]')
    expect(actions).toContain('s.agentDiffBases[convKey]')
    expect(actions).toContain('s.loadedTexts[convKey]')

    const tree = src('src/renderer/src/components/workbench/WorkspaceTree.tsx')
    expect(tree).toContain('pv.tabsByConversation[previewTabKey(conversationId)]')
    expect(tree).toContain('const key = previewTabKey(conversationId)')
    expect(tree).not.toContain('DRAFT_CONVERSATION_KEY')

    const shortcuts = src('src/renderer/src/popout/useImmersiveShortcuts.ts')
    expect(shortcuts).toContain('const key = previewTabKey(conv)')

    const outline = src('src/renderer/src/components/workbench/OutlinePanel.tsx')
    expect(outline).toContain('const convKey = previewTabKey(activeConversationId)')

    const save = src('src/renderer/src/components/preview/preview-save.ts')
    expect(save).toContain('const key = previewTabKey(conversationId)')
    expect(save).toContain('store.tabsByConversation[key]')
  })

  it('store 的页签动作全部走 previewTabKey；resetAgentDiffBases 仍按会话键', () => {
    const store = src('src/renderer/src/stores/previewPaneStore.ts')
    expect(store).toContain('export function previewTabKey')
    expect(store).toContain('export function setTabsScopeKey')
    expect(store).toContain('export function projectTabsScopeKey')
    for (const fn of ['openFile', 'closeTab', 'closeTabs', 'reopenClosedTab', 'reorderTab', 'setActive', 'switchConversation']) {
      // 接口声明同名（`=> void`）在实现之前 —— lastIndexOf 拿实现体。
      const start = store.lastIndexOf(`  ${fn}: (`)
      expect(start, `missing ${fn}`).toBeGreaterThan(-1)
      const body = store.slice(start, store.indexOf('\n  },', start))
      expect(body, `${fn} 未走 previewTabKey`).toContain('previewTabKey(conversationId)')
    }
    // 共享作用域下遗忘会话的分支：只清审阅态，不碰共享页签
    const forget = store.slice(store.indexOf('  forgetConversation: (conversationId) =>'), store.indexOf('\n  },', store.indexOf('  forgetConversation: (conversationId) =>')))
    const sharedBranch = forget.slice(0, forget.indexOf('    const key = reviewKey'))
    expect(sharedBranch).toContain('if (tabsScopeKey !== null)')
    expect(sharedBranch).toContain('diffVisible: dropScope(s.diffVisible)')
    expect(sharedBranch).toContain('reviewModes: dropScope(s.reviewModes)')
    expect(sharedBranch).not.toContain('tabsByConversation')
    expect(sharedBranch).not.toContain('drafts:')
    // 审阅三张图仍按会话：resetAgentDiffBases 用 convKey
    const reset = store.slice(store.indexOf('  resetAgentDiffBases: (conversationId) =>'), store.indexOf('  openFile: (conversationId, path) => {'))
    expect(reset).toContain('const key = convKey(conversationId)')
  })
})
