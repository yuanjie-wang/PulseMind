/**
 * Agent-change review diff（2026-11-01 pivot）：agent write/edit 落盘后，
 * 预览 VIEW 态以 UnifiedMergeView 只读高亮「它改了什么」（改动前文本 vs
 * 新盘文，无接受/拒绝控件）。用户自己的输入不产生 diff（用户裁定）。
 *
 * 三层，与仓库测试纪律一致：
 *   - store 语义走真 store：capture 消费、base 生命周期（保存清、关页签清）、
 *     diffVisible 缺省 = 自动显示且新变动重置显式隐藏；
 *   - 重建纯逻辑：old_str/new_str 反推改动前文本（首处 / multi 全部）；
 *   - 接线扫描钉住渲染面（view 态专用、无控件、两段式 reconfigure、编辑态
 *     不挂）+ sync 捕获次序（先 spec 后 bumpReload）。
 *
 * 浏览器内行为（标记 DOM、关闭态、保存清空）归 scripts/probe-preview-edit.mjs。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reconstructPreChangeText } from '../src/shared/diff/reconstruct-baseline'

// 同一条 store 的一次导入（旧文件连写两条 await import——tests 不在任何
// tsconfig include 里，类型永不检查，重复是纯噪音）。
const { DRAFT_CONVERSATION_KEY, usePreviewPaneStore, openInPreviewPane } = await import('../src/renderer/src/stores/previewPaneStore')

const ROOT = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('previewPaneStore：按会话隔离的 agentDiff 三张图', () => {
  it('noteLoadedText 记录最近盘文（capture 的基线来源），关页签一起遗忘', () => {
    const p = '/w/cap.ts'
    usePreviewPaneStore.getState().noteLoadedText(null, p, '旧文本\n')
    expect(usePreviewPaneStore.getState().loadedTexts[DRAFT_CONVERSATION_KEY]?.[p]).toBe('旧文本\n')
    usePreviewPaneStore.getState().closeTab(null, p)
    expect(usePreviewPaneStore.getState().loadedTexts[DRAFT_CONVERSATION_KEY]?.[p]).toBeUndefined()
  })

  it('setAgentDiffCapture 落 reconstruct spec，clear 单独摘除；closeTab 同批清', () => {
    const st0 = usePreviewPaneStore.getState()
    const spec = { mode: 'reconstruct' as const, oldStr: '旧', newStr: '新', multiAll: false }
    st0.setAgentDiffCapture('conv-cap', '/w/b.ts', spec)
    expect(usePreviewPaneStore.getState().agentDiffCaptures['conv-cap']?.['/w/b.ts']).toEqual(spec)
    usePreviewPaneStore.getState().clearAgentDiffCapture('conv-cap', '/w/b.ts')
    expect(usePreviewPaneStore.getState().agentDiffCaptures['conv-cap']?.['/w/b.ts']).toBeUndefined()
    usePreviewPaneStore.getState().setAgentDiffCapture('conv-cap', '/w/b.ts', spec)
    usePreviewPaneStore.getState().closeTab('conv-cap', '/w/b.ts')
    expect(usePreviewPaneStore.getState().agentDiffCaptures['conv-cap']?.['/w/b.ts']).toBeUndefined()
  })

  it('agentDiffBases：text/missing 两种基线；set/clear 幂等（clear 不存在的键返回原引用）', () => {
    const st = usePreviewPaneStore.getState()
    st.setAgentDiffBase('conv-base', '/w/r.ts', { kind: 'text', content: '改动前' })
    expect(usePreviewPaneStore.getState().agentDiffBases['conv-base']?.['/w/r.ts']).toEqual({ kind: 'text', content: '改动前' })
    st.setAgentDiffBase('conv-base', '/w/new.ts', { kind: 'missing' })
    expect(usePreviewPaneStore.getState().agentDiffBases['conv-base']?.['/w/new.ts']).toEqual({ kind: 'missing' })
    const before = usePreviewPaneStore.getState().agentDiffBases
    usePreviewPaneStore.getState().clearAgentDiffBase('conv-base', '/w/absent.ts')
    expect(usePreviewPaneStore.getState().agentDiffBases).toBe(before)
    usePreviewPaneStore.getState().clearAgentDiffBase('conv-base', '/w/r.ts')
    expect(usePreviewPaneStore.getState().agentDiffBases['conv-base']?.['/w/r.ts']).toBeUndefined()
  })

  it('同一路径的基线在不同会话间互不串、cleanup 只影响本会话', () => {
    const st = usePreviewPaneStore.getState()
    const p = '/w/shared.ts'
    st.noteLoadedText('conv-a', p, 'A 的旧文')
    st.noteLoadedText('conv-b', p, 'B 的旧文')
    st.setAgentDiffBase('conv-a', p, { kind: 'text', content: 'A base' })
    st.setAgentDiffBase('conv-b', p, { kind: 'text', content: 'B base' })
    st.setDiffVisible('conv-a', p, false)
    st.closeTab('conv-a', p)
    const after = usePreviewPaneStore.getState()
    expect(after.loadedTexts['conv-a']?.[p]).toBeUndefined()
    expect(after.agentDiffBases['conv-a']?.[p]).toBeUndefined()
    expect(after.diffVisible['conv-a']?.[p]).toBeUndefined()
    expect(after.loadedTexts['conv-b']?.[p]).toBe('B 的旧文')
    expect(after.agentDiffBases['conv-b']?.[p]).toEqual({ kind: 'text', content: 'B base' })
  })

  it('diffVisible 缺省 = 自动显示；显式 false 在新 capture 落地时由消费方重置', () => {
    expect(usePreviewPaneStore.getState().diffVisible['conv-vis']?.['/w/x.ts']).toBeUndefined()
    usePreviewPaneStore.getState().setDiffVisible('conv-vis', '/w/x.ts', false)
    expect(usePreviewPaneStore.getState().diffVisible['conv-vis']?.['/w/x.ts']).toBe(false)
  })

  it('reviewModes：按会话记录 diff/edit，关页签/新回合/遗忘会清理且不串会话', () => {
    const s = () => usePreviewPaneStore.getState()
    expect(s().reviewModes['conv-rm']?.['/w/x.ts']).toBeUndefined()
    s().setReviewMode('conv-rm', '/w/x.ts', 'edit')
    s().setReviewMode('conv-keep-rm', '/w/x.ts', 'diff')
    expect(s().reviewModes['conv-rm']?.['/w/x.ts']).toBe('edit')
    expect(s().reviewModes['conv-keep-rm']?.['/w/x.ts']).toBe('diff')
    s().closeTab('conv-rm', '/w/x.ts')
    expect(s().reviewModes['conv-rm']?.['/w/x.ts']).toBeUndefined()
    expect(s().reviewModes['conv-keep-rm']?.['/w/x.ts']).toBe('diff')
    s().setReviewMode('conv-rm2', '/w/y.ts', 'edit')
    s().resetAgentDiffBases('conv-rm2')
    expect(s().reviewModes['conv-rm2']).toBeUndefined()
    s().setReviewMode('conv-rm3', '/w/z.ts', 'edit')
    s().forgetConversation('conv-rm3')
    expect(s().reviewModes['conv-rm3']).toBeUndefined()
  })

  it('resetAgentDiffBases：新用户回合清空本会话基线/捕获/盘文并推进 epoch，不影响其他会话', () => {
    const st = usePreviewPaneStore.getState()
    const p = '/w/turn.ts'
    st.noteLoadedText('conv-turn-reset', p, '上一轮旧文')
    st.setAgentDiffBase('conv-turn-reset', p, { kind: 'text', content: '上一轮基线' })
    st.setAgentDiffCapture('conv-turn-reset', p, { mode: 'reconstruct', oldStr: '旧', newStr: '新', multiAll: false })
    st.setAgentDiffBase('conv-keep-turn', p, { kind: 'text', content: '保留' })
    const epochBefore = usePreviewPaneStore.getState().agentDiffEpochs['conv-turn-reset'] ?? 0
    usePreviewPaneStore.getState().resetAgentDiffBases('conv-turn-reset')
    const after = usePreviewPaneStore.getState()
    expect(after.agentDiffBases['conv-turn-reset']).toBeUndefined()
    expect(after.agentDiffCaptures['conv-turn-reset']).toBeUndefined()
    expect(after.loadedTexts['conv-turn-reset']).toBeUndefined()
    expect(after.agentDiffEpochs['conv-turn-reset']).toBe(epochBefore + 1)
    expect(after.agentDiffBases['conv-keep-turn']?.[p]).toEqual({ kind: 'text', content: '保留' })
    usePreviewPaneStore.getState().resetAgentDiffBases('conv-turn-reset')
    expect(usePreviewPaneStore.getState().agentDiffEpochs['conv-turn-reset']).toBe(epochBefore + 2)
  })

  it('forgetConversation 按会话批量遗忘 loadedTexts/captures/bases', () => {
    usePreviewPaneStore.getState().setWorkspaceDir('/ws')
    openInPreviewPane('src/conv-diff.ts')
    const p = usePreviewPaneStore.getState().activeByConversation[DRAFT_CONVERSATION_KEY]!
    const st = usePreviewPaneStore.getState()
    st.noteLoadedText(DRAFT_CONVERSATION_KEY, p, 'x')
    st.setAgentDiffCapture(DRAFT_CONVERSATION_KEY, p, { mode: 'reconstruct', oldStr: '旧', newStr: '新', multiAll: false })
    st.setAgentDiffBase(DRAFT_CONVERSATION_KEY, p, { kind: 'text', content: 'y' })
    st.setAgentDiffBase('conv-other', p, { kind: 'text', content: 'keep' })
    usePreviewPaneStore.getState().resetAgentDiffBases(DRAFT_CONVERSATION_KEY)
    expect(usePreviewPaneStore.getState().agentDiffEpochs[DRAFT_CONVERSATION_KEY]).toBeGreaterThan(0)
    usePreviewPaneStore.getState().forgetConversation(DRAFT_CONVERSATION_KEY)
    const after = usePreviewPaneStore.getState()
    expect(after.loadedTexts[DRAFT_CONVERSATION_KEY]).toBeUndefined()
    expect(after.agentDiffCaptures[DRAFT_CONVERSATION_KEY]).toBeUndefined()
    expect(after.agentDiffBases[DRAFT_CONVERSATION_KEY]).toBeUndefined()
    expect(after.agentDiffEpochs[DRAFT_CONVERSATION_KEY]).toBeUndefined()
    expect(after.agentDiffBases['conv-other']?.[p]).toEqual({ kind: 'text', content: 'keep' })
  })
})

describe('重建纯逻辑：old_str/new_str 反推改动前文本', () => {
  // review_20261103 中5：这里过去是手抄实现，「测试全绿而生产代码有两个真错」
  // 正是它造成的——现在生产（PreviewContent resolve）与测试同源导入
  // src/shared/diff/reconstruct-baseline.ts；sync 侧的 spec 形状由接线扫描钉住。
  const rebuild = (after: string, oldStr: string, newStr: string, multiAll: boolean): string => reconstructPreChangeText(after, { oldStr, newStr, multiAll })

  it('首处替换：只回退第一次出现', () => {
    expect(rebuild('A新B新C', '旧', '新', false)).toBe('A旧B新C')
  })
  it('multi 全部替换：回退每一次出现', () => {
    expect(rebuild('A新B新C', '旧', '新', true)).toBe('A旧B旧C')
  })
  it('new_str 未命中（盘文已再变）：回落原样 = 空 diff，诚实不猜', () => {
    expect(rebuild('原样', '旧', '新', false)).toBe('原样')
  })

  // ── review_20261103 中3：替换串里的 $ 是数据不是模式 ── String.replace 对
  // 替换串解释 $&/$`/$'/$$——bash 的 $$、ANSI-C $'…'、Makefile 的 $$ 必中；
  // split/join（multiAll 臂）从不解释，两臂不一致即证明是疏漏。修法 = 函数替换器。
  // 夹具方向：after（盘文）含的是 new_str（agent 改后的文本），重建回 old_str。
  it('替换串里的 $ 按字面处理（bash $$ / ANSI-C $… 不再被解释成模式）', () => {
    // 旧实现：'a$$2b'.replace('$$2', '$$1') → 'a$1b'（$$ 折叠成一个 $）
    expect(rebuild('a$$2b', '$$1', '$$2', false)).toBe('a$$1b')
    // 旧实现：替换串 $' 展开成「匹配之后的尾巴」= '' → 'echo旧'
    expect(rebuild("echo $'新'", "$'旧'", "$'新'", false)).toBe("echo $'旧'")
    // 旧实现：'kill -0 $PID'.replace('$PID', '$$') → 'kill -0 $'（$$ → $）
    expect(rebuild('kill -0 $PID', '$$', '$PID', false)).toBe('kill -0 $$')
    // multiAll 臂行为不变（split/join 本就不解释模式）
    expect(rebuild('x!y!z', '$$', '!', true)).toBe('x$$y$$z')
  })

  // ── review_20261103 中3：纯删除 edit（newStr=''）── 旧守卫只挡空 oldStr，
  // `after.replace('', oldStr)` 把 old_str 插到开头，multiAll 臂更是逐字符间插
  // ——整文档级假 diff。
  it('空 new_str（纯删除 edit）：诚实空 diff，不做文档级假 diff', () => {
    expect(rebuild('正文内容', '正文内容', '', false)).toBe('正文内容')
    expect(rebuild('正文内容', '文', '', true)).toBe('正文内容')
  })
  it('空 old_str 同样直接原样返回（防御：sync 捕获守卫已拒）', () => {
    expect(rebuild('原样', '', '新', false)).toBe('原样')
  })

  // ── review_20261103 中4：CRLF 容忍 ── 主侧 editFile 明确做了归一匹配→写回
  // 还原 CRLF；重建臂拿模型发出的 LF 形态去匹配 CRLF 原文，多行 needle 永不
  // 命中，Windows 作者的文件上这条审阅路径系统性空转。
  it('CRLF 文件：LF 形态的 old_str/new_str 照常命中，重建结果还原 CRLF', () => {
    const after = 'function a() {\r\n  return 2\r\n}\r\n'
    expect(rebuild(after, 'return 1', 'return 2', false)).toBe('function a() {\r\n  return 1\r\n}\r\n')
    // 多行 needle：模型发出的 LF 换行在 CRLF 盘文上照常命中
    const multiAfter = 'fn a() {\r\n  return 2\r\n}\r\nfn b() {\r\n  x\r\n}\r\n'
    expect(rebuild(multiAfter, 'return 1\r\n}\r\nfn b', 'return 2\r\n}\r\nfn b', true)).toBe('fn a() {\r\n  return 1\r\n}\r\nfn b() {\r\n  x\r\n}\r\n')
  })
  it('LF 文件行为不变（单行无换行的 edit 天然命中，不受归一影响）', () => {
    expect(rebuild('a\nB\nc', 'b', 'B', false)).toBe('a\nb\nc')
  })
})

describe('wiring 扫描：审阅 diff 四环节', () => {
  it('CodeMirrorEditor：有基线即挂（预览即编辑下可编辑态也挂，dirty 由调用方置空）+ 自研只读 diff 无控件', () => {
    const cm = src('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    expect(cm).toContain('reviewDiffExtension(original, { style })')
    expect(cm).not.toContain('unifiedMergeView')
    // 2027-01-01 预览即编辑：text 的 view 态可编辑，干净时仍挂审阅 diff；
    // 无基线落空 reconfigure（dirty 由 PreviewContent 清空 viewDiffBase）。
    const fn = cm.slice(cm.indexOf('// Agent-change review diff'), cm.indexOf('// Reveal: scroll the target line'))
    expect(fn).toContain('if (viewDiffBase == null)')
    expect(fn).toContain('mergeComp.reconfigure([])')
    expect(fn).toContain('mergeComp.reconfigure(buildMergeExt(viewDiffBase, reviewDiffStyle))')
    // 无控件（用户裁定「不用接受和拒绝按钮」）。 phrases/locale 依赖曾是
    // 该裁定的推论（无按钮→无文案），2026-11-02 搜索面板 i18n 落地后
    // 失效——CodeMirrorEditor 现从 useTranslation 取 cmSearch 词表；裁定
    // 本身（merge 视图零控件）由下行 + review-diff 无按钮 widget 钉住。
    expect(cm).not.toContain('mergeAccept')
    const reviewDiff = src('src/renderer/src/components/preview/review-diff.ts')
    expect(reviewDiff).not.toContain('<button')
    expect(reviewDiff).not.toContain('mergeAccept')
  })

  it('CodeMirrorEditor：审阅 diff 的行/字/删除块/折叠条全走主题 token（不回落 CM 默认浅色）', () => {
    const cm = src('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    const theme = cm.slice(cm.indexOf('const mergeTheme'), cm.indexOf('function buildMergeExt'))
    // 两侧一律走 token：行底 + 行内 token + gutter 条
    expect(theme).toContain('--pm-success')
    expect(theme).toContain('--pm-error')
    // 2026-12-27 业界两行形态：合并黄行（cm-inlineChangedLine / 其 gutter）退役
    // ——旧行走 cm-deletedChunk、新行走 cm-changedLine，黄色 token 随之退场。
    expect(theme).not.toContain('.cm-inlineChangedLine')
    for (const sel of [
      '.cm-changedLine',
      '.cm-changedText',
      '.cm-changedLineGutter',
      '.cm-deletedChunk',
      '.cm-deletedText',
      '.cm-deletedLineGutter',
      '.cm-collapsedLines',
      '.cm-aiChangedLine',
      '.cm-aiChangedGutter',
    ]) {
      expect(theme, `mergeTheme 未覆盖 ${sel}`).toContain(sel)
    }
    // 不把 @codemirror/merge 的硬编码亮色抄回来（它们在 dark 下会发白/刺眼）
    for (const hard of ['#2b2', '#e43', '#22bb22', '#ff000033', 'rgba(160,128,100']) {
      expect(theme, `mergeTheme 残留硬编码色 ${hard}`).not.toContain(hard)
    }
  })

  it('PreviewContent：审阅态不因草稿脏消失（固定基线 + 编辑态轻量标记）+ 固定任务基线/missing 消费 + capture 解析兜底', () => {
    const content = src('src/renderer/src/components/preview/PreviewContent.tsx')
    expect(content).not.toContain('const textDraftClean')
    expect(content).toContain('const storedReviewMode =')
    expect(content).toContain("const textReviewMode: PreviewReviewMode = !diffOn ? 'edit' : (storedReviewMode ?? (draftDirty ? 'edit' : 'diff'))")
    expect(content).toContain('const viewDiffBase =')
    expect(content).toContain('const agentBase = taskBaselineText(agentBaseline)')
    expect(content).toContain('viewDiffBase={viewDiffBase}')
    expect(content).toContain('reviewDiffStyle={textReviewStyle}')
    // 消费端：resolve 后清 spec、置 base、重置显式隐藏并回到完整 diff（新变动自动现身）
    expect(content).toContain("st.setAgentDiffBase(conversationId, path, { kind: 'text', content: before })")
    expect(content).toContain('st.clearAgentDiffCapture(conversationId, path)')
    expect(content).toContain('st.setDiffVisible(conversationId, path, true)')
    expect(content).toContain("const liveDirty = !!liveDraft && isDirty(liveDraft)")
    expect(content).toContain("if (!liveDirty) st.setDiffVisible(conversationId, path, true)")
    expect(content).toContain("st.setReviewMode(conversationId, path, liveDirty ? 'edit' : 'diff')")
    // 用户输入切编辑态并记住；远程采用回传等于盘文时不误切
    expect(content).toContain("st.setReviewMode(conversationId, path, 'edit')")
    expect(content).toContain('next !== state.text')
    // loadedTexts 上报（无主进程基线时的兜底来源），按会话隔离
    expect(content).toContain('noteLoadedText(conversationId, path, capped.text)')
    // 打开/重开文件时从主进程恢复本回合已持久化的基线；epoch 不一致则丢弃迟到回复
    expect(content).toContain('window.electronAPI.getTaskBaseline(conversationId, path)')
    expect(content).toContain('const epochBefore = usePreviewPaneStore.getState().agentDiffEpochs[convKey] ?? 0')
    expect(content).toContain('if ((st.agentDiffEpochs[convKey] ?? 0) !== epochBefore) return')
    // 编辑态不传 diff：props 面只有 text 查看态与 RenderedDiffPane 只读差异态
    // （markdown + html 同用一处，2026-12-27 html 接入渲染/差异双模式）
    expect(content.split('viewDiffBase={viewDiffBase}').length - 1).toBe(3)
    expect(content).toContain('const htmlDiffAvailable = !editMode && agentBase != null')
  })

  it('PreviewContent：markdown 查看态有 AI 改动时提供 渲染/差异 切换，差异走只读 merge 视图', () => {
    const content = src('src/renderer/src/components/preview/PreviewContent.tsx')
    expect(content).toContain('const markdownDiffAvailable = !editMode && agentBase != null')
    expect(content).toContain('data-pm-md-diff-bar')
    expect(content).toContain('<FileEditor value={state.text} path={path} readOnly viewDiffBase={viewDiffBase} />')
    expect(content).toContain('setDiffVisible(conversationId, path, false)')
    expect(content).toContain('setDiffVisible(conversationId, path, true)')
    expect(content).toContain("t('previewPane.mdDiffRendered')")
    expect(content).toContain("t('previewPane.mdDiffSource')")
    // markdown 无改动时保持渲染（2026-12-31 起渲染半边是所见即所得编辑器，
    // 截断/超大回落只读 MarkdownPreview）——回落字面量与 wysiwyg 半边同钉。
    expect(content).toContain('wysiwygEl ?? <TruncationNotice show={state.truncated}><MarkdownPreview text={state.text} /></TruncationNotice>')
    expect(content).toContain('rendered={renderedHalf}')
  })

  it('sync：主进程当前回合基线优先，loadedTexts / reconstruct 仅作无基线兜底，先于 reload', () => {
    const sync = src('src/renderer/src/hooks/usePreviewPaneSync.ts')
    const fetchIdx = sync.indexOf('await window.electronAPI.getTaskBaseline(sessionId, abs)')
    const taskIdx = sync.indexOf('current.setAgentDiffBase(sessionId, abs, taskBaseline)')
    const bumpIdx = sync.indexOf('current.bumpReload(abs)')
    expect(fetchIdx).toBeGreaterThan(0)
    expect(taskIdx).toBeGreaterThan(fetchIdx)
    expect(bumpIdx).toBeGreaterThan(taskIdx)
    // 兜底顺序：主进程基线 → 面板曾持有的旧盘文 → edit 工具 old_str/new_str 重建
    expect(sync).toContain("current.setAgentDiffBase(sessionId, abs, { kind: 'text', content: before })")
    expect(sync).toContain("const nextReviewMode = draftDirty ? 'edit' : 'diff'")
    expect((sync.match(/current\.setReviewMode\(sessionId, abs, nextReviewMode\)/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect((sync.match(/if \(!draftDirty\) current\.setDiffVisible\(sessionId, abs, true\)/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(sync).toContain('} else if (meta?.reconstruct) {')
    expect(sync).toContain('current.setAgentDiffCapture(sessionId, abs, meta.reconstruct)')
    expect(sync).toContain("mode: 'reconstruct' as const, oldStr, newStr, multiAll: input?.multi === true")
    // 发射即弃（review_20261104 中5）：原始 old_str/new_str 只活到发射这一拍，
    // known 不再持有第二副本（文件头纪律；store 侧副本 resolve 时自清）。
    const deleteIdx = sync.indexOf('known.delete(ev.toolUseId)')
    expect(deleteIdx).toBeGreaterThan(0)
    expect(deleteIdx).toBeLessThan(sync.indexOf('await window.electronAPI.getTaskBaseline(sessionId, abs)'))
    // 新回合重置竞态：await 前取 epoch，基线/兜底写入必须被 epoch 检查包住
    expect(sync).toContain('const epochBefore = store.agentDiffEpochs[sessionId] ?? 0')
    expect(sync).toContain('if ((current.agentDiffEpochs[sessionId] ?? 0) === epochBefore) {')
    expect(sync.indexOf('if ((current.agentDiffEpochs[sessionId] ?? 0) === epochBefore) {')).toBeLessThan(
      sync.indexOf('current.setAgentDiffBase(sessionId, abs, taskBaseline)'),
    )
  })

  it('新用户回合事件在渲染端全局清掉该会话缓存（不依赖当前视图/镜像）', () => {
    const engine = src('src/renderer/src/hooks/useConversationEngine.ts')
    expect(engine).toContain("import { usePreviewPaneStore } from '../stores/previewPaneStore'")
    const gate = engine.indexOf("if (data.type === 'preview_baseline_reset') {")
    const mirror = engine.indexOf('const st = statesRef.current.get(sessionId)')
    expect(gate).toBeGreaterThan(0)
    expect(gate).toBeLessThan(mirror)
    const handler = engine.slice(gate, mirror)
    expect(handler).toContain('usePreviewPaneStore.getState().resetAgentDiffBases(sessionId)')
  })

  it('固定基线跨用户保存保留；保存只清待重建 capture；菜单门在有 base 时才可用', () => {
    // 保存序列在 2026-12-22 抽到 preview-save.ts（自动保存调度器需要在
    // PreviewPane 卸载后存活）；PreviewPane 继续 re-export 历史 API。
    const save = src('src/renderer/src/components/preview/preview-save.ts')
    expect(save).not.toContain('clearAgentDiffBase(')
    expect(save).toContain('current.clearAgentDiffCapture(conversationId, path)')
    const pane = src('src/renderer/src/components/preview/PreviewPane.tsx')
    expect(pane).not.toContain('store.clearAgentDiffBase(path)')
    expect(pane).toContain('savePreviewDraftImpl(path, conversationId)')
    const actions = src('src/renderer/src/components/workbench/preview-file-actions.tsx')
    expect(actions).toContain('const diffDisabled = !activePath || !agentDiffBases?.[activePath]')
    expect(actions).toContain("diffOn ? t('previewPane.diffHide') : t('previewPane.diffShow')")
    expect(actions).toContain("if (!diffOn) st.setReviewMode(conversationId ?? null, activePath, 'diff')")
  })

  it('locale：开关两键在，按钮文案键已删', () => {
    const en = src('src/renderer/src/i18n/locales/en.ts')
    const zh = src('src/renderer/src/i18n/locales/zh.ts')
    for (const key of ['diffShow', 'diffHide']) {
      expect(en).toContain(`${key}: '`)
      expect(zh).toContain(`${key}: '`)
    }
    expect(en).not.toContain('mergeAccept')
    expect(zh).not.toContain('mergeReject')
  })
})

describe('review-diff：单行修改一律 inline（不再因上游阈值退回红/绿两行）', () => {
  it('用户实报样例：第五行：第五次修改 → 第五行：第六次修改', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const { chunks } = planReviewDiff('第五行：第五次修改', '第五行：第六次修改')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].inline).toBe(true)
    expect(chunks[0].aText).toBe('第五行：第五次修改')
    expect(chunks[0].bText).toBe('第五行：第六次修改')
  })

  it('短行整行替换与行尾追加仍是 inline；仅尾换行差异不算改动或只算同行 inline', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const one = planReviewDiff('a', 'b')
    expect(one.chunks).toHaveLength(1)
    expect(one.chunks[0].inline).toBe(true)
    const append = planReviewDiff('abc', 'abc def')
    expect(append.chunks).toHaveLength(1)
    expect(append.chunks[0].inline).toBe(true)
    const trailingAdded = planReviewDiff('第五行：第五次修改', '第五行：第六次修改\n')
    expect(trailingAdded.chunks).toHaveLength(1)
    expect(trailingAdded.chunks[0].inline).toBe(true)
    expect(planReviewDiff('line\n', 'line').chunks).toHaveLength(0)
  })

  it('新增整行 / 删除整行保持块级（新增绿行 / 删除红块），大段多行重写也不 inline', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const inserted = planReviewDiff('# 标题\n', '# 标题\nnew\n')
    expect(inserted.chunks.length).toBeGreaterThan(0)
    expect(inserted.chunks.every((c) => !c.inline)).toBe(true)
    const removed = planReviewDiff('a\nb\n', 'a\n')
    expect(removed.chunks.length).toBeGreaterThan(0)
    expect(removed.chunks.every((c) => !c.inline)).toBe(true)
    const rewrite = planReviewDiff('abc\ndef', 'xyz\nuvw')
    expect(rewrite.chunks.length).toBeGreaterThan(0)
    expect(rewrite.chunks.every((c) => !c.inline)).toBe(true)
  })

  it('CRLF 与 LF 等价（不把换行差异当全文改动）', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const { chunks } = planReviewDiff('第五行：第五次修改\r\n第二行\r\n', '第五行：第六次修改\n第二行\n')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].inline).toBe(true)
  })

  it('修改行紧邻新增行（行数不等的混合块）：修改行仍配对成 inline，新增行单独 added', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const { chunks } = planReviewDiff('第九行：第五次新增的一行\n', '第九行：第六次修改\n第十行：第六次新增的一行\n')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].inline).toBe(false)
    const ops = chunks[0].lineOps ?? []
    expect(ops).toHaveLength(2)
    expect(ops[0]).toMatchObject({ kind: 'inline', aText: '第九行：第五次新增的一行', bText: '第九行：第六次修改' })
    expect(ops[1]).toMatchObject({ kind: 'added', bText: '第十行：第六次新增的一行' })
  })

  it('修改行紧邻删除行：修改行 inline，被删行是 deleted', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const { chunks } = planReviewDiff('第五行：第五次修改\n第六行：待删除\n', '第五行：第六次修改\n')
    expect(chunks).toHaveLength(1)
    const ops = chunks[0].lineOps ?? []
    expect(ops.some((o) => o.kind === 'inline' && o.bText === '第五行：第六次修改')).toBe(true)
    expect(ops.some((o) => o.kind === 'deleted' && o.aText === '第六行：待删除')).toBe(true)
  })

  it('新增行在前、修改行在后：按相似度配对后面的修改行（不把新增行配给旧行）', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const { chunks } = planReviewDiff('B\n', 'NEW\nBmod\n')
    expect(chunks).toHaveLength(1)
    const ops = chunks[0].lineOps ?? []
    expect(ops.some((o) => o.kind === 'added' && o.bText === 'NEW')).toBe(true)
    expect(ops.some((o) => o.kind === 'inline' && o.aText === 'B' && o.bText === 'Bmod')).toBe(true)
  })

  it('删中间一行 + 末尾新增一行：不搞错位（相同行不被标成删除/新增，截图场景）', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const original = [
      'diff 实验文件',
      '',
      '第一行：第三次修改',
      '第三行：保持不变',
      '第五行：第六次修改',
      '第七行：新增的结尾',
      '第八行：第四次新增的一行',
      '第九行：第六次修改',
      '第十行：第六次新增的一行',
      '',
      '',
      '',
    ].join('\n')
    const after = [
      'diff 实验文件',
      '',
      '第一行：第三次修改',
      '第三行：保持不变',
      '第五行：第七次修改',
      '第七行：新增的结尾',
      '第九行：第六次修改',
      '第十行：第六次新增的一行',
      '第十一行：第七次新增的一行',
      '',
      '',
      '',
    ].join('\n')
    const { chunks } = planReviewDiff(original, after)
    expect(chunks).toHaveLength(3)
    expect(chunks[0].inline).toBe(true)
    expect(chunks[0].aText).toBe('第五行：第六次修改')
    expect(chunks[0].bText).toBe('第五行：第七次修改')
    expect(chunks[1].lineOps).toEqual([{ kind: 'deleted', aText: '第八行：第四次新增的一行' }])
    expect(chunks[2].lineOps).toEqual([{ kind: 'added', bText: '第十一行：第七次新增的一行', bFrom: expect.any(Number), bLine: expect.any(Number) }])
    // 第九/十行是相同行，任何 hunk 的 aText/bText 都不应包含它们。
    for (const chunk of chunks) {
      expect(chunk.aText).not.toContain('第九行：第六次修改')
      expect(chunk.bText).not.toContain('第九行：第六次修改')
    }
  })

  it('空文件 → 内容 / 内容 → 空文件：按整行新增/删除处理，不显示成空白行内联', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const added = planReviewDiff('', 'new line\n')
    expect(added.chunks).toHaveLength(1)
    expect(added.chunks[0].inline).toBe(false)
    expect(added.chunks[0].lineOps).toEqual([{ kind: 'added', bText: 'new line', bFrom: 0, bLine: 0 }])
    const removed = planReviewDiff('old line\n', '')
    expect(removed.chunks).toHaveLength(1)
    expect(removed.chunks[0].inline).toBe(false)
    expect(removed.chunks[0].lineOps).toEqual([{ kind: 'deleted', aText: 'old line' }])
  })

  it('超大改动的两个上限：字符/行对齐降级为整块，不分配巨型 DP、也不强行配对', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const original = Array.from({ length: 1100 }, (_, i) => `old-${i}`).join('\n')
    const after = Array.from({ length: 1100 }, (_, i) => `new-${i}`).join('\n')
    const t0 = Date.now()
    const { chunks } = planReviewDiff(original, after)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].inline).toBe(false)
    const ops = chunks[0].lineOps ?? []
    expect(ops.filter((o) => o.kind === 'deleted')).toHaveLength(1100)
    expect(ops.filter((o) => o.kind === 'added')).toHaveLength(1100)
    expect(ops.some((o) => o.kind === 'inline')).toBe(false)
  })

  it('确定性随机序列（含重复行/空行/尾换行/CRLF）：lineOps 完整重建两侧文本，未改行不被吞进 hunk', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    const alphabet = ['A', 'B', '', 'A A', ' A', 'B', 'prefix-1', 'prefix-2']
    let seed = 0x5eed1234
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const makeDoc = (): string => {
      const n = Math.floor(rand() * 7)
      const lines = Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)])
      let text = lines.join(rand() < 0.15 ? '\r\n' : '\n')
      if (n > 0 && rand() < 0.5) text += rand() < 0.15 ? '\r\n' : '\n'
      return text
    }
    for (let caseNo = 0; caseNo < 300; caseNo++) {
      const original = makeDoc()
      const after = makeDoc()
      const plan = planReviewDiff(original, after)
      const aText = plan.aDoc.toString()
      const bText = plan.bDoc.toString()
      const aLines = aText === '' ? [] : aText.split('\n')
      const bLines = bText === '' ? [] : bText.split('\n')
      let aCursor = 0
      let bCursor = 0
      for (const chunk of plan.chunks) {
        const ops = chunk.lineOps ?? []
        const aStart = chunk.aStartLine
        const bStart = chunk.bStartLine
        expect(aStart, `case ${caseNo} original=${JSON.stringify(original)} after=${JSON.stringify(after)}`).toBeGreaterThanOrEqual(aCursor)
        expect(bStart, `case ${caseNo} original=${JSON.stringify(original)} after=${JSON.stringify(after)}`).toBeGreaterThanOrEqual(bCursor)
        // 两个 hunk 之间必须是两侧完全相同的未改行。
        expect(aLines.slice(aCursor, aStart)).toEqual(bLines.slice(bCursor, bStart))
        const chunkA: string[] = []
        const chunkB: string[] = []
        let bConsumed = 0
        for (const op of ops) {
          if (op.kind !== 'added') chunkA.push(op.aText ?? '')
          if (op.kind !== 'deleted') {
            chunkB.push(op.bText ?? '')
            expect(op.bLine).toBe(bStart + bConsumed)
            bConsumed++
          }
        }
        expect(chunkA).toEqual(aLines.slice(aStart, aStart + chunkA.length))
        expect(chunkB).toEqual(bLines.slice(bStart, bStart + chunkB.length))
        aCursor = aStart + chunkA.length
        bCursor = bStart + chunkB.length
      }
      expect(aLines.slice(aCursor)).toEqual(bLines.slice(bCursor))
      if (original.replace(/\r\n?/g, '\n') === after.replace(/\r\n?/g, '\n')) {
        expect(plan.chunks).toHaveLength(0)
      }
    }
  })

  it('大文件只在首尾各改一行（含大量重复空行）：稀疏 Myers 精确拆成两个 hunk，不把中间相同行标红/绿', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    for (const middle of [Array.from({ length: 1100 }, (_, i) => `原样行-${i}`), Array.from({ length: 1100 }, () => '')]) {
      const original = ['首行：旧', ...middle, '尾行：旧'].join('\n')
      const after = ['首行：新', ...middle, '尾行：新'].join('\n')
      const { chunks } = planReviewDiff(original, after)
      expect(chunks).toHaveLength(2)
      expect(chunks.every((c) => c.inline)).toBe(true)
      expect(chunks[0]).toMatchObject({ aStartLine: 0, aText: '首行：旧', bText: '首行：新' })
      expect(chunks[1]).toMatchObject({ aStartLine: 1101, aText: '尾行：旧', bText: '尾行：新' })
      for (const chunk of chunks) {
        expect(chunk.aText).not.toContain('原样行-')
        expect(chunk.bText).not.toContain('原样行-')
      }
    }
  })

  it('大文件稀疏编辑（触发 Myers 路径）随机序列：只覆盖真正改动的行，未改行不进任何 hunk', async () => {
    const { planReviewDiff } = await import('../src/renderer/src/components/preview/review-diff')
    let seed = 0x13572468
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const base = Array.from({ length: 1001 }, (_, i) => `line-${i}`)
    for (let caseNo = 0; caseNo < 20; caseNo++) {
      const changed = new Set<number>()
      const nChanges = 1 + Math.floor(rand() * 12)
      while (changed.size < nChanges) changed.add(Math.floor(rand() * base.length))
      const after = base.map((line, i) => (changed.has(i) ? `${line}-edited-${caseNo}` : line))
      // 保持至少一个行首/行尾也变化，避免 prefix/suffix 直接裁掉整块。
      if (!changed.has(0)) {
        changed.add(0)
        after[0] = `${base[0]}-edited-${caseNo}`
      }
      if (!changed.has(base.length - 1)) {
        changed.add(base.length - 1)
        after[base.length - 1] = `${base[base.length - 1]}-edited-${caseNo}`
      }
      const { chunks } = planReviewDiff(base.join('\n'), after.join('\n'))
      const covered = new Set<number>()
      let aCursor = 0
      let bCursor = 0
      for (const chunk of chunks) {
        const ops = chunk.lineOps ?? []
        const chunkA = ops.filter((o) => o.kind !== 'added').map((o) => o.aText ?? '')
        const chunkB = ops.filter((o) => o.kind !== 'deleted').map((o) => o.bText ?? '')
        expect(base.slice(aCursor, chunk.aStartLine)).toEqual(after.slice(bCursor, chunk.bStartLine))
        expect(chunkA).toEqual(base.slice(chunk.aStartLine, chunk.aStartLine + chunkA.length))
        expect(chunkB).toEqual(after.slice(chunk.bStartLine, chunk.bStartLine + chunkB.length))
        aCursor = chunk.aStartLine + chunkA.length
        bCursor = chunk.bStartLine + chunkB.length
        for (let k = chunk.aStartLine; k < aCursor; k++) {
          expect(changed.has(k), `case ${caseNo}: unchanged A line ${k} entered hunk`).toBe(true)
          covered.add(k)
        }
        for (let k = chunk.bStartLine; k < bCursor; k++) {
          expect(changed.has(k), `case ${caseNo}: unchanged B line ${k} entered hunk`).toBe(true)
        }
      }
      expect(base.slice(aCursor)).toEqual(after.slice(bCursor))
      expect([...covered].sort((a, b) => a - b)).toEqual([...changed].sort((a, b) => a - b))
    }
  })
})
