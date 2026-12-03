// ── 语音快捷键（⌥V / Alt+V）的窗口级派发（user 2026-12-02）──
//
// 旧实现把 keydown 监听装在每个 InputArea 里，并且要求 document.activeElement
// 就是自己的 textarea——「聚焦输入框即可用」（裁定 #9）。user 的反馈是这条路
// 太绕：光标停在消息列表/按钮/页面空白时按 ⌥V 毫无反应，还得先点回输入框。
//
// 现在把「这次按键归谁」收成一处：每个带语音的 InputArea 登记一个宿主，窗口上
// 只有一个 keydown 派发器。判定顺序见 pickVoiceShortcutHost——焦点宿主优先，
// 焦点落在别的可编辑控件或整窗浮层（Modal/Drawer）上时谁也不响应，其余情况
// 交给唯一的可见宿主。焦点不在输入框时锚点落到末尾（见 InputArea 的宿主实现）：
// 失焦后的 selectionStart 读出来是 0，拿它当起点会把整段语音塞到最前面
// （2026-11-23 的老坑）。
//
// 为什么不走 globalShortcut：那是应用级（甚至系统级）注册，会把键从整个窗口
// 抢走——焦点在搜索框里打字、在网页里输入时也要能正常敲「⌥V」的字符；窗口内
// 的 keydown 派发天然只作用于本窗。
import { hasOccludingOverlay } from '../../utils/overlay-occlusion'

/** 一个持有语音能力的输入框。回调都读 ref，因此宿主对象可以长期存活。 */
export interface VoiceShortcutHost {
  /** 本次按键的主动作（开录/停止/收引导卡）。返回 false = 这一相位无事可做。 */
  onShortcut: () => boolean
  /** 自己的输入框是否持有焦点（能拿到真实光标做插入锚点）。 */
  ownsFocus: () => boolean
  /** 自己的输入框是否真的在屏上（display:none 的隐藏宿主不响应）。 */
  isVisible: () => boolean
}

/**
 * 这次 keydown 是不是语音快捷键。修饰键判据与旧实现逐字一致：mac 上 ⌥V 打出
 * 来的是「√」，所以只认 e.code（e.key 随键盘布局变）；⌘V/⌃V 是粘贴类命令，
 * 绝不能吃掉。
 */
export function isVoiceShortcutEvent(e: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'code'>): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey) return false
  if (e.code !== 'KeyV') return false
  return true
}

/**
 * 纯判定：这批宿主里谁该响应这次按键，null = 谁也不响应。DOM 相关的环境事实
 * （别处是否聚焦了可编辑控件、是否有整窗浮层）由调用方先算好传进来，好让这条
 * 规则能在 node 里直测。
 */
export function pickVoiceShortcutHost(
  hosts: readonly VoiceShortcutHost[],
  env: { editableFocused: boolean; occluded: boolean },
): VoiceShortcutHost | null {
  // 1. 焦点宿主优先。多个宿主并存（隐藏视图保挂载）时也只有它能胜出。
  const focused = hosts.find((h) => h.ownsFocus())
  if (focused) return focused
  // 2. 焦点在别的可编辑控件（搜索框/设置项/弹窗输入框）→ 不抢。用户在别处
  //    打字，这个键属于那个控件。
  if (env.editableFocused) return null
  // 3. 整窗浮层在屏上（Modal/Drawer）→ 不响应。后台的输入框不该在用户看着
  //    弹窗时偷偷开麦，转写文字也落进了看不见的地方。
  if (env.occluded) return null
  // 4. 恰好一个可见宿主 → 归它（焦点不在输入框，锚点落到末尾）。
  // 5. 零个（欢迎页/无语音能力的宿主）或多个可见 → 不响应。多个输入框一起
  //    开始听写，比快捷键这一下不灵糟得多；正常布局里视图是整块换挂载的，
  //    同时可见的语音输入框只会是接线错误，宁可不做事。
  const visible = hosts.filter((h) => h.isVisible())
  return visible.length === 1 ? visible[0] : null
}

/** 焦点是否落在可编辑控件上。按 tagName 判而不走 instanceof：跨 realm（iframe、
 *  测试桩）时 instanceof 会漏判。`closest` 覆盖「焦点落在 contenteditable 的
 *  子节点上」的形态；body/文档本身不算。 */
function editableFocused(doc: Document): boolean {
  const el = doc.activeElement
  if (!el || el === doc.body || el === doc.documentElement) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return Boolean(el.closest?.('[contenteditable]:not([contenteditable="false"])'))
}

const hosts = new Set<VoiceShortcutHost>()
let listening = false

function onVoiceShortcutKey(e: KeyboardEvent): void {
  if (!isVoiceShortcutEvent(e)) return
  if (hosts.size === 0) return
  const host = pickVoiceShortcutHost([...hosts], {
    editableFocused: editableFocused(document),
    occluded: hasOccludingOverlay(),
  })
  if (!host) return
  // 只有真的响应了才改默认行为：转写中这一下没有可做的事，不该拦（那时
  // textarea 是 readOnly，本来也打不进字）。
  if (!host.onShortcut()) return
  e.preventDefault()
  e.stopPropagation()
}

/**
 * 登记一个语音宿主，返回注销函数。首次登记时装上窗口监听，最后一个注销时
 * 摘掉——语音能力被关掉的会话（features.voice=false）不该留着全局监听。
 */
export function registerVoiceShortcutHost(host: VoiceShortcutHost): () => void {
  hosts.add(host)
  if (!listening) {
    window.addEventListener('keydown', onVoiceShortcutKey)
    listening = true
  }
  // 幂等注销：同一个 disposer 调用两次不会误摘别人的监听。
  let live = true
  return () => {
    if (!live) return
    live = false
    hosts.delete(host)
    if (hosts.size === 0 && listening) {
      window.removeEventListener('keydown', onVoiceShortcutKey)
      listening = false
    }
  }
}