// @vitest-environment jsdom
/**
 * review-diff 的真实 DOM 渲染（jsdom + 真 EditorView）：单行修改必须在同一行
 * 内联展示（黄色行 + 红色删除片段 + 绿色新增片段），不再是整行红 + 整行绿；
 * 整行新增/删除与多行重写仍走块级展示且无按钮。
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

describe('review-diff DOM：单行修改内联渲染', () => {
  it('用户实报样例：一行内联，黄行 + 旧片段红 + 新片段绿，无红/绿整行', () => {
    const view = mount('第五行：第五次修改', '第五行：第六次修改')
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    const del = view.dom.querySelector('.cm-deletedText')
    expect(del?.tagName).toBe('DEL')
    expect(del?.textContent).toBe('第五次修改')
    const changed = view.dom.querySelector('.cm-changedText')
    expect(changed?.textContent).toBe('第六次修改')
    expect(view.dom.querySelectorAll('.cm-inlineChangedLineGutter').length).toBe(1)
  })

  it('尾换行差异不破坏内联（旧文件无尾换行、新文件多一个 \\n）', () => {
    const view = mount('第五行：第五次修改', '第五行：第六次修改\n')
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(0)
  })

  it('新增整行仍是绿色整行（不误判为 inline）', () => {
    const view = mount('# 标题\n', '# 标题\nnew\n')
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
  })

  it('删除整行仍是红色删除块，无按钮', () => {
    const view = mount('a\nb\n', 'a\n')
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk button').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    expect(view.dom.querySelectorAll('.cm-deletedLineGutter').length).toBeGreaterThan(0)
  })

  it('修改行紧邻新增行（probe 场景）：修改行 inline，新增行绿色整行，无红块与按钮', () => {
    const view = mount('# 标题\n正文\n', '# 标题\n正文已改写\n新增一行\n')
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    expect(view.dom.querySelectorAll('button').length).toBe(0)
  })

  it('用户实报行的紧邻新增场景：旧行整行被替换也显示为同一行 inline', () => {
    const view = mount(
      'diff 实验文件\n\n第一行：第三次修改\n第三行：保持不变\n第五行：第六次修改\n第七行：新增的结尾\n第八行：第四次新增的一行\n第九行：第五次新增的一行\n',
      'diff 实验文件\n\n第一行：第三次修改\n第三行：保持不变\n第五行：第六次修改\n第七行：新增的结尾\n第八行：第四次新增的一行\n第九行：第六次修改\n第十行：第六次新增的一行\n',
    )
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(0)
    expect(view.dom.querySelector('.cm-inlineChangedLine .cm-deletedText')?.textContent).toBe('第五次新增的一行')
    expect(view.dom.querySelector('.cm-inlineChangedLine .cm-changedText')?.textContent).toBe('第六次修改')
  })

  it('删中间一行 + 末尾新增一行：相同行保持普通行，只标删除行、内联行和新增行', () => {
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
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-deletedChunk').length).toBe(1)
    expect(view.dom.querySelectorAll('.cm-changedLine').length).toBe(1)
    expect(view.dom.querySelector('.cm-deletedChunk')?.textContent).toContain('第八行：第四次新增的一行')
    expect(view.dom.querySelector('.cm-changedLine')?.textContent).toBe('第十一行：第七次新增的一行')
    const unchangedLines = [...view.dom.querySelectorAll('.cm-line')].filter((el) =>
      ['第九行：第六次修改', '第十行：第六次新增的一行'].includes(el.textContent ?? ''),
    )
    expect(unchangedLines).toHaveLength(2)
    for (const line of unchangedLines) {
      expect(line.className).not.toContain('cm-changedLine')
      expect(line.className).not.toContain('cm-inlineChangedLine')
    }
  })

  it('删行紧跟在修改行之后：删除块仍显示在修改行下方，不颠倒顺序', () => {
    const view = mount('第五行：旧内容\n待删除的一行\n保留行\n', '第五行：新内容\n保留行\n')
    const inline = view.dom.querySelector('.cm-inlineChangedLine')
    const deleted = view.dom.querySelector('.cm-deletedChunk')
    expect(inline).not.toBeNull()
    expect(deleted).not.toBeNull()
    expect(deleted?.textContent).toContain('待删除的一行')
    expect(inline!.compareDocumentPosition(deleted!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('删行在修改行之前：删除块显示在修改行上方', () => {
    const view = mount('待删除的一行\n第五行：旧内容\n保留行\n', '第五行：新内容\n保留行\n')
    const inline = view.dom.querySelector('.cm-inlineChangedLine')
    const deleted = view.dom.querySelector('.cm-deletedChunk')
    expect(inline).not.toBeNull()
    expect(deleted).not.toBeNull()
    expect(deleted!.compareDocumentPosition(inline!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('同一行内多处修改：每处旧片段与新片段都按原位置顺序成对显示', () => {
    const view = mount('旧标题：foo bar', '新标题：foo baz')
    const inline = view.dom.querySelector('.cm-inlineChangedLine')
    expect(inline).not.toBeNull()
    const dels = [...view.dom.querySelectorAll('.cm-inlineChangedLine .cm-deletedText')].map((e) => e.textContent)
    const adds = [...view.dom.querySelectorAll('.cm-inlineChangedLine .cm-changedText')].map((e) => e.textContent)
    expect(dels).toEqual(['旧标题', 'bar'])
    expect(adds).toEqual(['新标题', 'baz'])
    expect(inline?.textContent).toBe('旧标题新标题：foo barbaz')
  })

  it('CRLF 文档：装饰按真实行号落位，第二行修改不会错标到第一行', () => {
    const view = mount('第一行\r\n第二行：旧\r\n第三行\r\n', '第一行\r\n第二行：新\r\n第三行\r\n')
    const changedLines = [...view.dom.querySelectorAll('.cm-inlineChangedLine')]
    expect(changedLines).toHaveLength(1)
    expect(changedLines[0].textContent).toContain('第二行')
    expect(changedLines[0].textContent).not.toContain('第一行')
    {
      // 未改行不得带任何 diff 类。
      const allLines = [...view.dom.querySelectorAll('.cm-line')]
      const first = allLines.find((el) => el.textContent?.includes('第一行'))
      const third = allLines.find((el) => el.textContent?.includes('第三行'))
      expect(first?.className).not.toContain('cm-inlineChangedLine')
      expect(third?.className).not.toContain('cm-inlineChangedLine')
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

  it('行内纯插入 / 纯删除：仍按内联行展示，新片段/旧片段各自正确', () => {
    const inserted = mount('abc', 'abcdef')
    expect(inserted.dom.querySelectorAll('.cm-inlineChangedLine')).toHaveLength(1)
    expect(inserted.dom.querySelectorAll('.cm-inlineChangedLine .cm-deletedText')).toHaveLength(0)
    expect(inserted.dom.querySelector('.cm-inlineChangedLine .cm-changedText')?.textContent).toBe('def')

    const removed = mount('abcdef', 'abc')
    expect(removed.dom.querySelectorAll('.cm-inlineChangedLine')).toHaveLength(1)
    expect(removed.dom.querySelectorAll('.cm-inlineChangedLine .cm-changedText')).toHaveLength(0)
    expect(removed.dom.querySelector('.cm-inlineChangedLine .cm-deletedText')?.textContent).toBe('def')
  })

  it('基线切换的两段式 reconfigure：旧装饰消失，新基线内联生效', () => {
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
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
    view.dispatch({ effects: comp.reconfigure([]) })
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    view.dispatch({ effects: comp.reconfigure(reviewDiffExtension('hello there')) })
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(0)
    view.dispatch({ effects: comp.reconfigure([]) })
    view.dispatch({ effects: comp.reconfigure(reviewDiffExtension('hello world!')) })
    expect(view.dom.querySelectorAll('.cm-inlineChangedLine').length).toBe(1)
  })
})
