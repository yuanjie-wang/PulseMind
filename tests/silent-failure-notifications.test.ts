/**
 * 静默失败收口（2026-12-12 Nielsen 审查 批次②）：失败路径从「只进 console /
 * .catch(() => {})」接回用户可见的通知出口。
 * 逐点钉 wiring（正扫新出口 + 负扫旧的静默形态）——这些行为都藏在 antd 弹窗
 * 与真 IPC 后面，组件级真行为在各文件自己的测试/探针里。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const messageGroup = read('src/renderer/src/components/chat/MessageGroup.tsx')
const selectionToolbar = read('src/renderer/src/components/chat/SelectionToolbar.tsx')
const inputArea = read('src/renderer/src/components/chat/InputArea.tsx')
const knowledgePanel = read('src/renderer/src/components/knowledge/KnowledgePanel.tsx')
const browserPaneHook = read('src/renderer/src/hooks/useBrowserPane.ts')
const routineCenter = read('src/renderer/src/components/routine/RoutineCenter.tsx')
const routineWorkspace = read('src/renderer/src/components/routine/RoutineWorkspace.tsx')
const projectSidebar = read('src/renderer/src/components/layout/ProjectSidebarList.tsx')
const environmentSettings = read('src/renderer/src/components/settings/EnvironmentSettings.tsx')
const memorySettings = read('src/renderer/src/components/settings/MemorySettings.tsx')
const extensionSettings = read('src/renderer/src/components/settings/ExtensionSettings.tsx')
const addressBar = read('src/renderer/src/components/workbench/WorkspaceAddressBar.tsx')
const memoryPages = read('src/renderer/src/components/knowledge/MemoryPagesPanel.tsx')
const runsSidebar = read('src/renderer/src/components/routine/UnifiedRunsSidebar.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

/** 抠出具名函数/箭头函数的完整文本（声明到配平花括号），供函数内负扫。 */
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

describe('聊天流：复制/下载/附件', () => {
  it('消息复制、下载失败走 notifyFailure（不再只 console.warn）', () => {
    expect(messageGroup).toContain("notifyFailure('message.copy', err, t('common.copyFailed'))")
    expect(messageGroup).toContain("notifyFailure('message.download', err, t('common.downloadFailed'))")
    expect(messageGroup).not.toContain("console.warn('[MessageGroup] Copy failed'")
    expect(messageGroup).not.toContain("console.warn('[MessageGroup] Download failed'")
  })

  it('选区复制失败走 notifyFailure', () => {
    expect(selectionToolbar).toContain("notifyFailure('selection.copy', err, t('common.copyFailed'))")
  })

  it('附件 stat 失败与无路径非图片 blob 不再静默丢弃', () => {
    expect(inputArea).toContain("notify.warning(t('chatInput.attachDropped'")
    expect(inputArea).toContain("notify.warning(t('chatInput.attachSkipped'")
    // 丢弃名单在 stat 循环里收集
    expect(inputArea).toMatch(/if \(!stat\) \{ dropped\.push\(getFileName\(p\)\); return \}/)
  })
})

describe('知识库：编译与打开', () => {
  it('编译失败把真实原因亮给用户（不再只进 console）', () => {
    expect(knowledgePanel).toMatch(/if \(lastError\) \{[\s\S]{0,400}notify\.warning\(t\('knowledgePanel\.compileFailedDetail', \{ message: detail \}\)\)/)
  })

  it('预览原始内容 / 打开来源失败走 notifyFailure', () => {
    expect(knowledgePanel).toContain("notifyFailure('knowledge.openRaw', err, t('notify.openFailed'))")
    expect(knowledgePanel).toContain("notifyFailure('knowledge.openSourceUrl', err, t('notify.openFailed'))")
    expect(knowledgePanel).toContain("notifyFailure('knowledge.openSourcePath', err, t('notify.openFailed'))")
  })
})

describe('浏览器面板：动作失败', () => {
  it('navigate/收藏/清历史失败可见（tab 不再只是「原地不动」）', () => {
    expect(browserPaneHook).toContain("notifyFailure('browser-pane.action', err)")
    expect(browserPaneHook).not.toContain("console.warn('[browser-pane] action failed'")
  })
})

describe('任务中心：删除/清理链路', () => {
  it('删除工作流不再吞错（失败提示 + 确认框保持开着）', () => {
    const body = functionBody(routineCenter, 'removeWorkflow')
    // 2026-12-22 起失败提示走 notifyFailure（人话句开头 + 原始原因附注），不再直出 err.message
    expect(body).toMatch(/catch \(err\) \{[\s\S]{0,200}notifyFailure\('workflow\.delete', err, t\('notify\.deleteFailed'\)\)[\s\S]{0,80}throw err/)
    expect(routineCenter).not.toContain("pipelineWorkflows('delete', wf.id).catch(() => {})")
  })

  it('删除运行记录 / 清空历史失败可见且不谎报成功', () => {
    expect(routineWorkspace).toContain("notifyFailure('routine.removeRun', err, t('notify.deleteFailed'))")
    expect(routineWorkspace).toContain("notifyFailure('routine.clearRuns', err, t('notify.clearFailed'))")
  })

  it('pruneNow 把失败与「无事可清」分开（.catch(() => 0) 已退役）', () => {
    const body = functionBody(routineWorkspace, 'pruneNow')
    expect(body).toContain("notifyFailure('routine.pruneNow', err, t('notify.clearFailed'))")
    expect(routineWorkspace).not.toContain('routineRunsPrune().catch(() => 0)')
  })

  it('时间线上停止工作流运行与 routine 行同一语义：先确认、失败可见', () => {
    const body = functionBody(runsSidebar, 'stopWorkflow')
    expect(body).toContain('modal.confirm({')
    expect(body).toContain("notifyFailure('runs.stopWorkflow', err, t('notify.stopFailed'))")
    expect(body).toContain('await reload()')
    expect(runsSidebar).not.toContain('pipelineStop(runId).catch(() => {})')
    // routine 行的停止失败同样可见
    expect(runsSidebar).toContain("notifyFailure('runs.stopRoutine', err, t('notify.stopFailed'))")
  })
})

describe('项目 / 设置：删除与即时保存', () => {
  it('删除项目失败可见（与同文件拖拽排序的提示对齐）', () => {
    const body = functionBody(projectSidebar, 'removeProject')
    expect(body).toContain("notifyFailure('project.delete', err, t('notify.deleteFailed'))")
    expect(body).toContain('throw err')
  })

  it('语言/主题即时保存失败可见（saveLive 统一接 catch）', () => {
    expect(environmentSettings).toContain('const saveLive = ')
    expect(functionBody(environmentSettings, 'handleLocaleChange')).toContain('saveLive(')
    expect(functionBody(environmentSettings, 'handleThemeChange')).toContain('saveLive(')
  })

  it('记忆设置：MEMORY.md 保存失败可见，开关/数值即时保存走 saveLive', () => {
    const saveBody = functionBody(memorySettings, 'handleSaveMd')
    expect(saveBody).toContain("notifyFailure('memory.saveMd', err, t('notify.saveFailed'))")
    expect(memorySettings).toContain('const saveLive = ')
    expect(memorySettings).not.toMatch(/onChange=\{\(checked\) => saveSettings\(/)
    expect(memorySettings).not.toMatch(/onChange=\{\(v\) => saveSettings\(/)
  })

  it('插件服务状态刷新失败可见（打包版 GUI 没有 devtools）', () => {
    expect(extensionSettings).toContain("notifyFailure('extension.serviceStatus', err, t('notify.loadFailed'))")
  })
})

describe('工作区 / 记忆页：打开与删除', () => {
  it('地址栏「打开」不再吞掉失败（与树行同一条 IPC 的提示对齐）', () => {
    expect(addressBar).toContain("notifyFailure('workspace.openFolder', err, t('notify.openFailed'))")
    expect(addressBar).not.toContain('openFolder(displayPath).catch(() => {})')
  })

  it('记忆页删除失败可见（与同文件开关失败形态对齐）', () => {
    const body = functionBody(memoryPages, 'handleDelete')
    expect(body).toContain("notifyFailure('memoryPages.delete', err, t('notify.deleteFailed'))")
  })
})

describe('i18n：新增失败文案两 locale 同步', () => {
  it('common.copyFailed / downloadFailed、chatInput.attachDropped / attachSkipped', () => {
    for (const key of ['copyFailed', 'downloadFailed']) {
      expect(zhSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
      expect(enSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
    }
    for (const key of ['attachDropped', 'attachSkipped']) {
      expect(zhSource).toContain(`${key}: `)
      expect(enSource).toContain(`${key}: `)
    }
  })
})
