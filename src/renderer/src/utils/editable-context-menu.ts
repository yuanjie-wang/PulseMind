// 输入框右键的原生编辑菜单（2026-12-16 P0 右键四刀之一）。
//
// Electron 对 input/textarea/contenteditable 的右键默认什么都不弹——⌘C/⌘V 走
// 应用菜单的 Edit roles（menu.ts）可用，右键粘贴一直是死的。本模块是唯一调度
// 者：右键落在可编辑元素上才请主进程弹（app.handler.ts 按 CONTEXT_MENU_EDIT
// 弹 roles 菜单，popup 缺省在光标处）。主进程绝不按 webContents
// 'context-menu' 自动兜底：那个事件无视渲染端 preventDefault，转写里有选中
// 文本时右键会话行/页签条会与 antd 自定义菜单双开——调度权全在渲染端。
//
// 与自定义菜单面的协调靠事件状态本身：antd Dropdown 的 contextMenu 触发器会
// preventDefault，看到 defaultPrevented 就让路；可编辑元素上没有任何自定义
// 菜单，preventDefault 由这里补上。main.tsx 在 React 挂载前安装一次（与
// installMotionSheet 同一节），主窗与 popout/project 窗共用同一入口。
import { tCurrent } from '../i18n'

/** 工作区编辑器（CodeMirror 6 的代码/文本视图、Milkdown/WYSIWYG 的 md 视图）
 *  内的当前选区原文；不在编辑器内或选区为空时返回 ''。只有这里才给原生菜单
 *  加「提问」——普通输入框里选中自己的提示词没有提问语义。 */
function readWorkspaceEditorSelection(editable: Element): string {
  const editor = editable.closest('[data-pm-cm-editor], [data-pm-wysiwyg-editor]')
  if (!editor) return ''
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return ''
  const range = sel.getRangeAt(0)
  if (!editor.contains(range.commonAncestorContainer)) return ''
  const text = sel.toString()
  return text.trim() ? text : ''
}

export function installEditableContextMenu(): void {
  // 主进程原生菜单点「提问」后回送原文：清选区（与转录工具条提问一致）并
  // 广播给 ChatBody，由它走既有 quoteRequest 通道变成 Composer 引用 chip。
  window.electronAPI.onContextMenuEditAsk((text) => {
    if (typeof text !== 'string' || !text.trim()) return
    window.getSelection()?.removeAllRanges()
    window.dispatchEvent(new CustomEvent('pulsemind-ask-selection', { detail: text }))
  })
  document.addEventListener('contextmenu', (e) => {
    // A renderer-side custom menu (antd Dropdown trigger=['contextMenu']) owns
    // this right-click — stand down.
    if (e.defaultPrevented) return
    const target = e.target
    if (!(target instanceof Element)) return
    const editable = target.closest(
      'input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
    )
    if (!editable) return
    e.preventDefault()
    // 选区要在 focus 之前读：个别编辑器 focus 会重置 live selection。
    const askText = readWorkspaceEditorSelection(editable)
    // Right-click does not focus by itself; the native cut/copy/paste roles act
    // on the focused element, so an unfocused input would silently edit
    // whatever holds focus instead. Focus before the popup.
    if (editable instanceof HTMLElement) editable.focus()
    window.electronAPI.showContextMenuEdit(
      askText ? { askText, askLabel: tCurrent('chatView.selectionToolbar.ask') } : undefined,
    )
  })
}
