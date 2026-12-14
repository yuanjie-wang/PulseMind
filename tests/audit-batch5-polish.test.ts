/**
 * 审查打磨（2026-12-12 Nielsen 审查 批次⑤）：四处「最后一段路」的修正。
 *   ① 生成中的提交钮补 Tooltip + aria-label（纯图标按钮的既有规矩）。
 *      字形两连裁定（user 2026-12-13）：先「改回去」（任务侧回暂停圆圈），
 *      再「旋转时把方块也加进去」——生成中最终形态是合成图标：旋转环 + 中心
 *      方块，antd 的 Spinner/方块字形都退场；
 *   ② Esc 停止生成：只在生成中挂 document 监听，弹层（modal/popover/dropdown/
 *      选择工具条）开着的这一拍让位——关弹窗不该顺手杀掉正在跑的回合；
 *   ③ 工作流 CSV 批次在「近期运行」逐行铺开且无进度——主进程按全表 GROUP BY
 *      batch_id 算好 batchProgress，时间线每个批次只留一行，停止走整批；
 *   ④ 错误卡只有「重试 / 关闭」——补「复制详情」（原始全文）与「打开日志」。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const composer = read('src/renderer/src/components/chat/Composer.tsx')
const errorDisplay = read('src/renderer/src/components/chat/ErrorDisplay.tsx')
const sidebar = read('src/renderer/src/components/routine/UnifiedRunsSidebar.tsx')
const workspace = read('src/renderer/src/components/routine/RoutineWorkspace.tsx')
const pipelineStore = read('src/main/storage/pipeline-run-store.ts')
const pipelineTypes = read('src/shared/workflow/types.ts')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

const get = (o: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((a, c) => (a == null ? a : (a as Record<string, unknown>)[c]), o)

describe('停止按钮：字形（2026-12-13 user 三连裁定的终版：方块居中 + 环骑按钮 rim）', () => {
  it('生成中 = 中心方块 + rim 细环（合成形态，不是任一 antd 字形；14px 盒内三层嵌套已被否）', () => {
    expect(composer).toContain("icon={isRequesting ? <span className=\"pm-send-stop-square\" aria-hidden=\"true\" />")
    // 环在按钮 rim 上（::after inset 1px 紧贴按钮缘），不在图标盒里；1px 线宽
    // + 60% 不透明度（环与方块同值）+ 可见弧 90°（top/right/bottom 三段透明）
    expect(composer).toContain('.pm-send-stopping::after')
    expect(composer).toContain('inset: 1px')
    expect(composer).toContain('border: 1px solid currentColor')
    expect(composer.match(/opacity: 0\.6/g)?.length).toBe(2)
    expect(composer).toContain('border-top-color: transparent')
    expect(composer).toContain('border-right-color: transparent')
    expect(composer).toContain('border-bottom-color: transparent')
    expect(composer).toContain('animation: pm-send-stop-spin 1s linear infinite')
    // 方块同墨 60% 不透明度（user：环和方块同值）
    expect(composer).toMatch(/\.pm-send-stop-square \{[^}]*opacity: 0\.6/)
    // antd 方块/Spinner 字形都不再出现
    expect(composer).not.toContain('StopOutlined')
    expect(composer).not.toContain('LoadingOutlined')
    // reduced-motion 环停转（静止环 + 方块 = 停止钮的形）
    expect(composer).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]{0,200}\.pm-send-stopping::after \{ animation: none; \}/)
  })

  it('纯图标按钮带 Tooltip + aria-label，文案双语可解析（该半刀保留）', () => {
    expect(composer).toContain("t('chatView.sender.stopGenerating')")
    expect(composer).toContain("t('chatView.sender.send')")
    expect(composer).toMatch(/<Tooltip title=\{[^}]*chatView\.sender\.stopGenerating/)
    expect(composer).toMatch(/aria-label=\{[^}]*chatView\.sender\.stopGenerating/)
    for (const dict of [zhDict, enDict]) {
      expect(get(dict, 'chatView.sender.stopGenerating')).toBeTruthy()
      expect(get(dict, 'chatView.sender.send')).toBeTruthy()
    }
  })

  it('任务侧停止按钮回到暂停圆圈（方块退场）', () => {
    expect(sidebar).not.toContain('StopOutlined')
    expect(workspace).not.toContain('StopOutlined')
    expect(sidebar).toContain("import { PauseCircleOutlined } from '@ant-design/icons'")
    expect(workspace).toContain('PauseCircleOutlined,')
    // 运行转写行的行内小号停止也在内
    expect(workspace.match(/<PauseCircleOutlined/g)?.length).toBe(3)
    expect(sidebar.match(/<PauseCircleOutlined/g)?.length).toBe(1)
  })
})

describe('Esc 停止生成', () => {
  it('只在生成中挂监听，bubble 阶段（不抢弹层）', () => {
    expect(composer).toContain("document.addEventListener('keydown', onKeyDown)")
    // capture 参数缺席 = bubble：InputArea 的 capture 处理器（语音引导）与
    // antd 弹窗都先拿到这一拍。
    expect(composer).not.toContain("document.addEventListener('keydown', onKeyDown, true)")
    expect(composer).toMatch(/if \(!isRequesting\) return/)
    expect(composer).toContain('const onKeyDown = (e: KeyboardEvent): void => {')
    expect(composer).toContain('e.isComposing')
  })

  it('弹层开着时让位（modal / popover / dropdown / select / picker / 选择工具条）', () => {
    for (const sel of [
      '.ant-modal-wrap',
      '.ant-popover:not(.ant-popover-hidden)',
      '.ant-dropdown:not(.ant-dropdown-hidden)',
      '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
      '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)',
      '[data-pm-selection-toolbar]',
    ]) {
      expect(composer, sel).toContain(sel)
    }
    expect(composer).toMatch(/onCancel\(\)\s*\n\s*\}/)
  })
})

describe('工作流批量：按 batchId 聚合 + 整批进度', () => {
  it('共享类型带上整批进度', () => {
    expect(pipelineTypes).toContain('export interface PipelineBatchProgress')
    expect(pipelineTypes).toMatch(/batchProgress\?: PipelineBatchProgress/)
  })

  it('主进程按全表 GROUP BY batch_id 算进度（50 行窗口裁不到它）', () => {
    expect(pipelineStore).toMatch(/FROM pipeline_runs WHERE batch_id IN \(\$\{placeholders\}\) GROUP BY batch_id/)
    expect(pipelineStore).toContain('SUM(CASE WHEN status = \'running\' THEN 1 ELSE 0 END) AS running')
    expect(pipelineStore).toContain('SUM(CASE WHEN status = \'success\' THEN 1 ELSE 0 END) AS success')
    expect(pipelineStore).toContain('SUM(CASE WHEN status = \'failed\' THEN 1 ELSE 0 END) AS failed')
    expect(pipelineStore).toContain('run.batchProgress = progress')
    // 进度查询失败不拖垮列表：行照常返回
    expect(pipelineStore).toContain('batch progress query failed')
    expect(pipelineStore).toMatch(/return runs\s*\n\s*\},/)
  })

  it('时间线每批只留一行，状态由整批进度导出', () => {
    expect(sidebar).toContain('const seenBatches = new Set<string>()')
    expect(sidebar).toContain('if (seenBatches.has(run.batchId)) continue')
    expect(sidebar).toContain("t('routineWorkspace.batchSucceeded', { success: progress?.success ?? 0, total: progress?.total ?? 1 })")
    expect(sidebar).toContain("progress && progress.running > 0")
    expect(sidebar).toContain("progress && progress.failed > 0 ? 'failed' : 'success'")
    expect(sidebar).toContain('batchId: run.batchId,')
  })

  it('批量代表行停止整批（pipelineBatchStop），确认文案分开', () => {
    expect(sidebar).toContain('window.electronAPI.pipelineBatchStop(batchId)')
    expect(sidebar).toContain("batchId ? t('routineWorkspace.stopWorkflowBatchTitle') : t('routineWorkspace.stopRunTitle')")
    expect(sidebar).toContain("row.batchId ? t('routineWorkspace.stopWorkflowBatchTooltip') : t('routineWorkspace.stopTooltip')")
    // 文案双语可解析（批次与单次是两句不同后果）
    for (const key of ['stopWorkflowBatchTitle', 'stopWorkflowBatchContent', 'stopWorkflowBatchTooltip', 'batchSucceeded']) {
      expect(get(zhDict, `routineWorkspace.${key}`), `zh:${key}`).toBeTruthy()
      expect(get(enDict, `routineWorkspace.${key}`), `en:${key}`).toBeTruthy()
    }
  })
})

describe('错误卡：详情与日志入口', () => {
  it('复制的是原始全文（额度卡展示剥壳后的 providerMessage，复制仍给 raw）', () => {
    expect(errorDisplay).toContain('navigator.clipboard.writeText(message)')
    expect(errorDisplay).toContain("data-pm-error-copy={copied ? 'copied' : 'idle'}")
    expect(errorDisplay).toContain("t('chatView.errorDisplay.copyDetails')")
    expect(errorDisplay).toContain("t('chatView.errorDisplay.copied')")
  })

  it('打开日志目录走 getDataPaths + openFolder，失败 toast 说明', () => {
    expect(errorDisplay).toContain('await window.electronAPI.getDataPaths()')
    expect(errorDisplay).toContain('window.electronAPI.openFolder(`${paths.dataDir}/logs`)')
    expect(errorDisplay).toContain("notifyFailure('errorDisplay.openLogs', err, t('chatView.errorDisplay.openLogsFailed'))")
    expect(errorDisplay).toContain("notifyFailure('errorDisplay.copy', err, t('common.copyFailed'))")
  })

  it('新文案双语可解析', () => {
    for (const key of ['copyDetails', 'copied', 'openLogs', 'openLogsFailed']) {
      expect(get(zhDict, `chatView.errorDisplay.${key}`), `zh:${key}`).toBeTruthy()
      expect(get(enDict, `chatView.errorDisplay.${key}`), `en:${key}`).toBeTruthy()
    }
    expect(zhSource).not.toContain("openLogs: ''")
    expect(enSource).not.toContain("openLogs: ''")
  })
})
