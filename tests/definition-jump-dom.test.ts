// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { definitionJumpExtension } from '../src/renderer/src/components/preview/definition-jump'
import { usePreviewPaneStore } from '../src/renderer/src/stores/previewPaneStore'

// 多候选弹层的 close 曾自引用递归（dismissOnOutside 包了一层 close→__pmClose→close），
// 点击行/点外部都会栈溢出：行点击不跳转、弹层不关闭、重复点击叠出多个弹层。
describe('definition-jump 多候选弹层交互（jsdom）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    usePreviewPaneStore.setState({ workspaceDir: '/proj', workspaceDirs: ['/proj'], activeConversationId: 'c1' })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      codeIndexDefinition: vi.fn(async () => ({
        word: 'formatNow',
        candidates: [
          { path: '/proj/src/DateUtils.java', line: 101, col: 4, name: 'formatNow', kind: 'method', containerName: 'DateUtils', signature: null },
          { path: '/proj/src/DateUtils.java', line: 111, col: 4, name: 'formatNow', kind: 'method', containerName: 'DateUtils', signature: null },
        ],
      })),
    }
  })

  it('点击候选行跳转到目标文件并关闭弹层；点外部关闭弹层', async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: 'class A { void f() { DateUtils.formatNow(); } }\n',
        extensions: [definitionJumpExtension({ path: '/proj/src/A.java' })],
      }),
      parent: document.body,
    })
    try {
      ;(view as unknown as { posAtCoords: () => number }).posAtCoords = () => 27
      ;(view as unknown as { coordsAtPos: () => { left: number; right: number; top: number; bottom: number } }).coordsAtPos = () => ({
        left: 10,
        right: 10,
        top: 10,
        bottom: 20,
      })

      view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, metaKey: true, button: 0, clientX: 10, clientY: 10 }))
      await new Promise((r) => setTimeout(r, 10))
      const rows = view.dom.querySelectorAll('button')
      expect(rows.length).toBe(2)

      rows[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
      await new Promise((r) => setTimeout(r, 10))
      expect(view.dom.querySelectorAll('button').length).toBe(0)
      const st = usePreviewPaneStore.getState()
      expect(st.activeByConversation['c1']).toBe('/proj/src/DateUtils.java')
      expect(st.revealTargets['/proj/src/DateUtils.java']?.target).toEqual({ mode: 'line', line: 101 })

      // 再次打开后点外部（document mousedown）应关闭
      view.contentDOM.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, metaKey: true, button: 0, clientX: 10, clientY: 10 }))
      await new Promise((r) => setTimeout(r, 10))
      expect(view.dom.querySelectorAll('button').length).toBe(2)
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
      expect(view.dom.querySelectorAll('button').length).toBe(0)
    } finally {
      view.destroy()
    }
  })
})
