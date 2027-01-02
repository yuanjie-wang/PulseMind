/**
 * 预览即编辑（2027-01-01）：工作区预览 text/代码文件时直接可编辑，不再需要
 * 在「预览」「编辑」模式间切换。
 *
 * 钉住五处：
 * 1. PreviewContent 的 text 分支：view 态就是可编辑 CM（草稿接线常开），
 *    截断/超大才回落只读；冲突横幅在可编辑预览态同样在场。
 * 2. 大小门：text 不再走「编辑态 tooLarge」分支（view 态就处理超大回落）。
 * 3. 预览 diff（2027-01-02 审阅/编辑解耦）：草稿脏不再撤掉 diff；固定基线
 *    保留，编辑态切轻量标记（reviewDiffStyle='markers'）。
 * 4. 菜单：text 不再出现「编辑/预览」项；查找替换直接开带替换行的面板。
 * 5. 状态栏：可编辑的 text view 报「编辑中」，不再报「查看」。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { effectivePreviewMode } from '../src/renderer/src/stores/preview-edit'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')

const content = src('src/renderer/src/components/preview/PreviewContent.tsx')
const actions = src('src/renderer/src/components/workbench/preview-file-actions.tsx')
const cm = src('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
const bar = src('src/renderer/src/components/preview/EditorStatusBar.tsx')

describe('PreviewContent：text 预览即编辑', () => {
  it('text 分支在 view 态就渲染可编辑 FileEditor，草稿常开', () => {
    expect(content).toContain('const textEditable =')
    expect(content).toContain('state.status === \'ready\' && !state.truncated && !oversized')
    expect(content).toContain('readOnly={!textEditable}')
    expect(content).toContain('onChange={textEditable ? updateDraft : undefined}')
    expect(content).toContain('value={draft?.content ?? state.text}')
    expect(content).toContain('onSave=')
    // 冲突横幅在可编辑预览态同样在场（外部改动必须可见）
    expect(content).toContain('{textEditable && externalChange && <ConflictBanner path={path} diskText={state.text} />}')
  })

  it('截断/超大回落只读并保留提示（不在截断文本上编辑，避免保存丢数据）', () => {
    expect(content).toContain('<TruncationNotice show={state.truncated}>{body}</TruncationNotice>')
    expect(content).toContain('!state.truncated && !oversized && state.text.length <= MAX_EDITABLE_BYTES')
  })

  it('text 不再走「编辑态 tooLarge」分支（view 态用 textEditable 回落只读）', () => {
    expect(content).toContain("if (editMode && isEditableKind(kind) && kind !== 'text')")
  })

  it('预览 diff：不再按草稿是否干净撤掉 diff（审阅/编辑解耦）', () => {
    expect(content).not.toContain('const textDraftClean')
    expect(content).toContain('const storedReviewMode =')
    expect(content).toContain("const textReviewMode: PreviewReviewMode = !diffOn ? 'edit' : (storedReviewMode ?? (draftDirty ? 'edit' : 'diff'))")
    expect(content).toContain("const textReviewDisplay: PreviewReviewMode = textEditable ? textReviewMode : 'diff'")
    expect(content).toContain('const viewDiffBase = diffOn && agentDiffAvailable && (kind === \'text\' || !editMode) ? agentBase : null')
    expect(content).toContain('reviewDiffStyle={textReviewStyle}')
  })
})

describe('CodeMirrorEditor：可编辑态也能挂审阅 diff', () => {
  it('merge 动态挂载只由 viewDiffBase 决定（不再要求 readOnly）', () => {
    const fn = cm.slice(cm.indexOf('// Agent-change review diff'), cm.indexOf('// Reveal: scroll the target line'))
    expect(fn).toContain('if (viewDiffBase == null)')
    expect(fn).not.toContain('|| !readOnly')
    expect(fn).toContain('mergeComp.reconfigure(buildMergeExt(viewDiffBase, reviewDiffStyle))')
    expect(fn).toContain('[viewDiffBase, reviewDiffStyle]')
  })
})

describe('菜单：text 不再需要编辑/预览切换', () => {
  it('edit 菜单项对 text 隐藏；其它可编辑类型（md/html/csv）仍保留', () => {
    expect(actions).toContain("const directEditKind = activeKind === 'text'")
    expect(actions).toContain('...(directEditKind')
    expect(actions).toContain('toggleSource')
    expect(actions).toContain("setPreviewMode(activePath, editOn ? 'view' : 'source')")
  })

  it('查找替换对 text 直接开面板（不再先翻 source），其它类型维持翻 source 的 park 逻辑', () => {
    expect(actions).toContain('if (!directEditKind && !editOn) {')
    expect(actions).toContain('parkPreviewPanelOpen()')
    expect(actions).toContain('openPreviewSearchPanel()')
  })
})

describe('状态栏：可直接编辑的 text 预览报「编辑中」', () => {
  it('textDirectEdit 闸门 + statusEditing 分支', () => {
    expect(bar).toContain("const textDirectEdit = mode === 'view' && kind === 'text' && !oversized[activePath]")
    expect(bar).toContain("textDirectEdit\n            ? t('previewPane.statusEditing')")
  })
})

describe('模式纯函数：既有显式模式仍生效（不改现有语义）', () => {
  beforeEach(() => {
    // no store state needed — pure function
  })
  it('explicit choice wins；默认行为维持（text view 也可直接编辑，source 仍可作为显式态）', () => {
    expect(effectivePreviewMode(undefined, 'text', false)).toBe('view')
    expect(effectivePreviewMode(undefined, 'text', true)).toBe('source')
    expect(effectivePreviewMode('view', 'text', true)).toBe('view')
    expect(effectivePreviewMode(undefined, 'markdown', true)).toBe('view')
  })
})
