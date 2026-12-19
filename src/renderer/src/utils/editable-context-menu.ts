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
export function installEditableContextMenu(): void {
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
    // Right-click does not focus by itself; the native cut/copy/paste roles act
    // on the focused element, so an unfocused input would silently edit
    // whatever holds focus instead. Focus before the popup.
    if (editable instanceof HTMLElement) editable.focus()
    window.electronAPI.showContextMenuEdit()
  })
}
