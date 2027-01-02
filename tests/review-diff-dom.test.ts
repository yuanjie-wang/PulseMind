// @vitest-environment jsdom
/**
 * review-diff 的真实 DOM 渲染（jsdom + 真 EditorView）：单行修改按业界 −/+ 两行
 * 形态展示（2026-12-27，user「同行部分变更反而不符合业界习惯」）——旧行整行进上方
 * 红色删除块（只加深变更片段），新行整行绿底 + 绿色新增片段；合并黄行
 * （cm-inlineChangedLine）退役。整行新增/删除与多行重写仍走块级展示且无按钮。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { reviewDiffExtension } from '../src/renderer/src/components/preview/review-diff'

const views: EditorView[] = []
function mount(original: string, after: string): EditorView {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  const view = new EditorView({
    state: EditorState.create({ doc: after, extensions: [reviewDiffExtension(original)] }),
    parent,
  })
  views.push(view)
  return view
}
afterEach(() => {
  for (const view of views.splice(0)) {
    view.destroy()
    view.dom.parentElement?.remove()
  }
})

describe('review-diff DOM：单行修改两行渲染', () => {
  it('用户实报样例：−/+ 两行，旧行整行进删除块（只加深旧片段）、新行绿底加深新片段', () => {
    const view = mount('第五行：第五次修改', '第五行：第六次修改')
    // 合并黄行退役
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    // 旧行：删除块携带整行旧文本，只有变更片段带 cm-deletedText
    const chunk = view.dom.querySelector('.cm-deletedChunk')
    expect(chunk?.textContent).toBe('第五行：第五次修改')
    const del = chunk?.querySelector('.cm-deletedText')
    // 删除块内的片段是 span.cm-deletedText（appendHighlightedLine），不是 <del>
    expect(del?.tagName).toBe('SPAN')
    expect(del?.textContent).toBe('第五次修改')
    // 新行：绿底整行 + 新片段 mark
    const changedLine = view.dom.querySelector('.cm-changedLine')
    expect(changedLine?.textContent).toBe('第五行：第六次修改')
    expect(changedLine?.querySelector('.cm-changedText')?.textContent).toBe('第六次修改')
    // 删除块的 gutter 条存在（deletedLineGutter 走 widgetMarker）
    expect(view.dom.querySelectorAll('.cm-deletedLineGutter').length).toBeGreaterThan(0)
  })

  it('尾换行差异不破坏两行形态（旧文件无尾换行、新文件多一个 \\n）', () => {
    const view = mount('第五行：第五次修改', '第五行：第六次修改\n')
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
  })

  it('新增整行仍是绿色整行（无删除块、无合并黄行），且只有浅色行底——深色片段只给修改行（业界层级）', () => {
    const view = mount('# 标题\n', '# 标题\nnew\n')
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    // 纯新增行不铺深色片段：整行 20% 深绿会把「新增行 > 修改行未变部分」的
    // 层级读反（GitHub/GitLab 约定：深色只标修改行内真正变化的词）。
    expect(view.dom.querySelectorAll('.cm-changedText').length).toBe(0)
  })

  it('删除整行仍是红色删除块（浅色整行、无深色片段），无按钮', () => {
    const view = mount('a\nb\n', 'a\n')
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk button').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedLineGutter').length).toBeGreaterThan(0)
    // 纯删除行同样不铺深色片段（与纯新增行对称的业界约定）。
    expect(view.dom.querySelectorAll('.cm-deletedText').length).toBe(0)
  })

  it('修改行紧邻新增行（probe 场景）：修改行成对（旧行进删除块）+ 新增行绿色整行，无按钮', () => {
    const view = mount('# 标题\n正文\n', '# 标题\n正文已改写\n新增一行\n')
    // 修改行配对的旧版本（'正文'）+ 新增行各自成块/行
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelector('.cm-deletedChunk')?.textContent).toBe('正文')
    const changedLines = [...view.dom.querySelectorAll('.cm-changedLine')].map((el) => el.textContent)
    expect(changedLines).toEqual(['正文已改写', '新增一行'])
    expect(view.dom.querySelectorAll('button').length).toBe(0)
  })

  it('用户实报行的紧邻新增场景：旧行整行被替换 = 旧行进删除块 + 新行绿行', () => {
    const view = mount(
      'diff 实验文件\n\n第一行：第三次修改\n第三行：保持不变\n第五行：第六次修改\n第七行：新增的结尾\n第八行：第四次新增的一行\n第九行：第五次新增的一行\n',
      'diff 实验文件\n\n第一行：第三次修改\n第三行：保持不变\n第五行：第六次修改\n第七行：新增的结尾\n第八行：第四次新增的一行\n第九行：第六次修改\n第十行：第六次新增的一行\n',
    )
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelector('.cm-deletedChunk .cm-deletedText')?.textContent).toBe('第五次新增的一行')
    expect(view.dom.querySelector('.cm-deletedChunk')?.textContent).toBe('第九行：第五次新增的一行')
    const changedLines = [...view.dom.querySelectorAll('.cm-changedLine')].map((el) => el.textContent)
    expect(changedLines).toEqual(['第九行：第六次修改', '第十行：第六次新增的一行'])
    expect(view.dom.querySelector('.cm-changedLine .cm-changedText')?.textContent).toBe('第六次修改')
  })

  it('删中间一行 + 末尾新增一行：相同行保持普通行，只标删除块与新增行', () => {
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
    const view = mount(original, after)
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    // 两个删除块：修改对的旧版本（第五行：第六次修改）+ 纯删除行（第八行…）
    const chunks = [...view.dom.querySelectorAll('.cm-deletedChunk')].map((el) => el.textContent)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toBe('第五行：第六次修改')
    expect(chunks[1]).toBe('第八行：第四次新增的一行')
    const changedLines = [...view.dom.querySelectorAll('.cm-changedLine')].map((el) => el.textContent)
    expect(changedLines).toEqual(['第五行：第七次修改', '第十一行：第七次新增的一行'])
    const unchangedLines = [...view.dom.querySelectorAll('.cm-line')].filter((el) =>
      ['第九行：第六次修改', '第十行：第六次新增的一行'].includes(el.textContent ?? ''),
    )
    expect(unchangedLines).toHaveLength(2)
    for (const line of unchangedLines) {
      expect(line.className).not.toContain('cm-changedLine')
      expect(line.className).not.toContain('cm-inlineChangedLine')
    }
  })

  it('删行紧跟在修改行之后：旧版本删除块在绿行上方，纯删除块仍在绿行下方，不颠倒顺序', () => {
    const view = mount('第五行：旧内容\n待删除的一行\n保留行\n', '第五行：新内容\n保留行\n')
    const oldLineChunk = view.dom.querySelector('.cm-deletedChunk')
    const changedLine = view.dom.querySelector('.cm-changedLine')
    expect(oldLineChunk).not.toBeNull()
    expect(changedLine).not.toBeNull()
    expect(oldLineChunk!.textContent).toBe('第五行：旧内容')
    // 旧版本块 → 绿行
    expect(oldLineChunk!.compareDocumentPosition(changedLine!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 纯删除行（待删除的一行）在绿行之后
    const pureDelete = [...view.dom.querySelectorAll('.cm-deletedChunk')].find((el) => el.textContent?.includes('待删除的一行'))
    expect(pureDelete).not.toBeNull()
    expect(changedLine!.compareDocumentPosition(pureDelete!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('删行在修改行之前：纯删除块显示在修改对（旧版本块 + 绿行）上方', () => {
    const view = mount('待删除的一行\n第五行：旧内容\n保留行\n', '第五行：新内容\n保留行\n')
    const pureDelete = [...view.dom.querySelectorAll('.cm-deletedChunk')].find((el) => el.textContent?.includes('待删除的一行'))
    const oldLineChunk = [...view.dom.querySelectorAll('.cm-deletedChunk')].find((el) => el.textContent === '第五行：旧内容')
    const changedLine = view.dom.querySelector('.cm-changedLine')
    expect(pureDelete).not.toBeNull()
    expect(oldLineChunk).not.toBeNull()
    expect(changedLine).not.toBeNull()
    expect(pureDelete!.compareDocumentPosition(oldLineChunk!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(oldLineChunk!.compareDocumentPosition(changedLine!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('同一行内多处修改：旧块收全部旧片段、绿行收全部新片段，各自按原位置顺序', () => {
    const view = mount('旧标题：foo bar', '新标题：foo baz')
    const chunk = view.dom.querySelector('.cm-deletedChunk')
    const changedLine = view.dom.querySelector('.cm-changedLine')
    expect(chunk).not.toBeNull()
    expect(changedLine).not.toBeNull()
    // 整行旧文本保留（不是只留片段），未变部分不带高亮
    expect(chunk?.textContent).toBe('旧标题：foo bar')
    expect(changedLine?.textContent).toBe('新标题：foo baz')
    const dels = [...chunk!.querySelectorAll('.cm-deletedText')].map((e) => e.textContent)
    const adds = [...changedLine!.querySelectorAll('.cm-changedText')].map((e) => e.textContent)
    expect(dels).toEqual(['旧标题', 'bar'])
    expect(adds).toEqual(['新标题', 'baz'])
  })

  it('CRLF 文档：装饰按真实行号落位，第二行修改不会错标到第一行', () => {
    const view = mount('第一行\r\n第二行：旧\r\n第三行\r\n', '第一行\r\n第二行：新\r\n第三行\r\n')
    const changedLines = [...view.dom.querySelectorAll('.cm-changedLine')]
    expect(changedLines).toHaveLength(1)
    expect(changedLines[0].textContent).toContain('第二行')
    expect(changedLines[0].textContent).not.toContain('第一行')
    expect(view.dom.querySelector('.cm-deletedChunk')?.textContent).toBe('第二行：旧')
    {
      // 未改行不得带任何 diff 类。
      const allLines = [...view.dom.querySelectorAll('.cm-line')]
      const first = allLines.find((el) => el.textContent?.includes('第一行'))
      const third = allLines.find((el) => el.textContent?.includes('第三行'))
      expect(first?.className).not.toContain('cm-changedLine')
      expect(first?.className).not.toContain('cm-inlineChangedLine')
      expect(third?.className).not.toContain('cm-changedLine')
    }
  })

  it('删除最后一行（无尾换行）：删除块仍正确渲染，空白删除行不崩', () => {
    const view = mount('保留行\n最后一行', '保留行')
    expect(view.dom.querySelectorAll('.cm-deletedChunk')).toHaveLength(1)
    expect(view.dom.querySelector('.cm-deletedChunk')?.textContent).toBe('最后一行')
  })

  it('空文件到内容 / 内容到空文件：整文件新增/删除，不抛错', () => {
    const added = mount('', 'new line\n')
    expect(added.dom.querySelectorAll('.cm-changedLine').length).toBeGreaterThan(0)
    const removed = mount('old line\n', '')
    expect(removed.dom.querySelectorAll('.cm-deletedChunk').length).toBeGreaterThan(0)
  })

  it('行内纯插入 / 纯删除：旧块对应侧无高亮片段，另一侧片段各自正确', () => {
    const inserted = mount('abc', 'abcdef')
    expect(inserted.dom.querySelectorAll('.cm-inlineChangedLine')).toHaveLength(0)
    const insChunk = inserted.dom.querySelector('.cm-deletedChunk')
    expect(insChunk?.textContent).toBe('abc')
    // 纯插入：旧侧没有可删片段，整行保持素色（不整行加深）
    expect(insChunk?.querySelectorAll('.cm-deletedText')).toHaveLength(0)
    expect(inserted.dom.querySelector('.cm-changedLine .cm-changedText')?.textContent).toBe('def')

    const removed = mount('abcdef', 'abc')
    expect(removed.dom.querySelectorAll('.cm-inlineChangedLine')).toHaveLength(0)
    const delChunk = removed.dom.querySelector('.cm-deletedChunk')
    expect(delChunk?.textContent).toBe('abcdef')
    expect(delChunk?.querySelector('.cm-deletedText')?.textContent).toBe('def')
    // 纯删除：新行与旧行逐字相同，无新片段
    expect(removed.dom.querySelectorAll('.cm-changedText')).toHaveLength(0)
    expect(removed.dom.querySelector('.cm-changedLine')?.textContent).toBe('abc')
  })

  it('编辑态轻量标记：只给改动/新增行铺 cm-aiChangedLine + gutter 条，不插删除块', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      state: EditorState.create({
        doc: '第五行：第六次修改\n新增一行\n',
        extensions: [reviewDiffExtension('第五行：第五次修改\n', { style: 'markers' })],
      }),
      parent,
    })
    views.push(view)
    const changedLines = [...view.dom.querySelectorAll('.cm-aiChangedLine')].map((el) => el.textContent)
    expect(changedLines).toEqual(['第五行：第六次修改', '新增一行'])
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-aiChangedGutter').length).toBeGreaterThan(0)
    expect(view.dom.classList.contains('cm-ai-markers')).toBe(true)
  })

  it('轻量模式切回完整 diff：同一 Compartment 重配后删除块回来、轻量类消失', () => {
    const comp = new Compartment()
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      state: EditorState.create({
        doc: '新内容',
        extensions: [comp.of(reviewDiffExtension('旧内容', { style: 'markers' }))],
      }),
      parent,
    })
    views.push(view)
    expect(view.dom.querySelectorAll('.cm-aiChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    view.dispatch({ effects: comp.reconfigure([]) })
    view.dispatch({ effects: comp.reconfigure(reviewDiffExtension('旧内容', { style: 'full' })) })
    expect(view.dom.querySelectorAll('.cm-aiChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
  })

  it('基线切换的两段式 reconfigure：旧装饰消失，新基线两行形态生效', () => {
    const comp = new Compartment()
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      state: EditorState.create({
        doc: 'hello there',
        extensions: [comp.of(reviewDiffExtension('hello world'))],
      }),
      parent,
    })
    views.push(view)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    view.dispatch({ effects: comp.reconfigure([]) })
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(0)
    view.dispatch({ effects: comp.reconfigure(reviewDiffExtension('hello there')) })
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    view.dispatch({ effects: comp.reconfigure([]) })
    view.dispatch({ effects: comp.reconfigure(reviewDiffExtension('hello world!')) })
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
  })
})
