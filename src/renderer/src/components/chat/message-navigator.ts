/**
 * 「定位我的消息」导航的纯逻辑层（PLAN-message-navigator，2026-10-04；
 * 交互第二轮用户裁定：第一轮的搜索浮层否决，改为悬浮按钮组——回到底部 +
 * 上/下一条用户消息步进对）。
 *
 * 本模块两件事：把消息数组派生成**有序的用户消息锚点列表**，以及步进
 * 按钮的**视口目标测算**（点击与置灰共用同一份；原住 MessageNavigator.tsx，
 * 2026-11-20 迁入纯逻辑层——算法只摸 window/document 两个全局，node 环境
 * 注入桩 rect 即可单测直驱）。哪些消息算「我发送的」：role === 'user'、
 * 不携带 tool_result（那是执行段内部回传结果的伪用户消息）、非 autoSummary
 * （历史摘要注入的伪用户消息）、非后台任务完成通知（[[background-notice]]
 * 合成消息，2026-12-31）、至少有一个非空 text 块。
 */
import type { AgentMessage } from '../../types/agent'
import { isBackgroundNoticeText } from '../../../../shared/background-notice'

export interface UserPromptAnchor {
  /** AgentMessage.id 原样——跳转请求用它（__后缀 的剥离由 ChatView 的
   *  msgIdToAnchorRef 锚点映射负责，与本层无关）。 */
  id: string
  /** DOM 锚 id（chat-msg-*）：剥离 __后缀 的消息 id，视口实测用它。 */
  anchorId: string
  /** 单行预览（消息列表弹层用，2026-12-31）：首个非空 text 块过
   *  promptPreview（空白折叠 + 截断）。用户消息发出即不可变，且宿主的
   *  memo key 是 ids 签名——text 随锚点缓存不引入过期风险。 */
  text: string
}

/** 列表条目的预览帽：更长的文本对快速定位没有信息量，单行省略号兜底。 */
export const PROMPT_PREVIEW_CAP = 120

/** 预览文本：折叠全部空白为单空格、超帽截断加省略号。纯函数——弹层条目
 *  与单测共用。 */
export function promptPreview(raw: string, cap = PROMPT_PREVIEW_CAP): string {
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (flat.length <= cap) return flat
  return `${flat.slice(0, cap)}…`
}

/** 哪些消息算「我发送的」——listUserPrompts 的谓词。单独导出：宿主
 * （ChatView）用它做锚点列表的廉价 ids 签名（memo key），两处共用一份
 * 判据，不会漂移。 */
export function isUserPromptMessage(msg: AgentMessage): boolean {
  if (msg.role !== 'user') return false
  if (msg.contentBlocks.some((b) => b.type === 'tool_result')) return false
  if (msg.autoSummary) return false
  // 后台任务完成通知（PLAN-background-tasks C）也是 user 角色的合成消息，
  // 但不是「我发送的」——消息历史列表里不能出现「后台任务已完成」行
  // （2026-12-31 user 实报）。marker 契约：只有首个 text 块带前缀。
  if (msg.contentBlocks.some((b) => b.type === 'text' && isBackgroundNoticeText(b.text))) return false
  return msg.contentBlocks.some((b) => b.type === 'text' && b.text.trim() !== '')
}

export function listUserPrompts(messages: AgentMessage[]): UserPromptAnchor[] {
  const anchors: UserPromptAnchor[] = []
  for (const msg of messages) {
    if (!isUserPromptMessage(msg)) continue
    const text = msg.contentBlocks.find((b) => b.type === 'text' && b.text.trim() !== '')
    anchors.push({
      id: msg.id,
      anchorId: msg.id.replace(/__\w+$/, ''),
      text: promptPreview(text && text.type === 'text' ? text.text : ''),
    })
  }
  return anchors
}

/**
 * 步进目标测算（视口实测，返回命中下标或 -1）。参照物三种情况：
 * 视口内有可见的用户消息 → 最接近视口中心的那条为「当前」，目标 = 它的
 * 前/后一条（连续点击逐条走；居中那条不会被同方向重复命中——「按同侧
 * 最近选目标」的旧算法在这里会命中当前条自己，点了像没动）；视口内一条
 * 都不可见 → 取刚越过视口边缘最近的那条；边缘也没有（视口在全部已挂载
 * 锚之上——懒加载窗口顶部边界附近，或刚 prepend 的一页里没有用户消息，
 * 2026-11-20 实锤的置灰死态）→ up 取首个已挂载锚的前一条：那是窗口外的
 * 未挂载历史，宿主的扩窗机制负责挂载它再滚动（首条已挂载锚已是
 * prompts[0] 时上面真没有更早的用户消息，置灰是正确行为）。未挂载的锚
 * 对视口实测不可见（getElementById 为 null 跳过）；一条都没挂载时全部
 * 在窗口之上，up 取最后一条，down 无处可去。
 */
export function measureStepTarget(prompts: UserPromptAnchor[], dir: -1 | 1): number {
  if (prompts.length === 0) return -1
  const center = window.innerHeight / 2
  let currentIdx = -1
  let currentDist = Infinity
  let edgeIdx = -1
  let edgeDist = Infinity
  let mountedSeen = false
  let firstMountedIdx = -1
  for (let i = 0; i < prompts.length; i++) {
    const el = document.getElementById(`chat-msg-${prompts[i].anchorId}`)
    if (!el) continue
    if (firstMountedIdx < 0) firstMountedIdx = i
    mountedSeen = true
    const rect = el.getBoundingClientRect()
    if (rect.bottom > 0 && rect.top < window.innerHeight) {
      const d = Math.abs((rect.top + rect.bottom) / 2 - center)
      if (d < currentDist) {
        currentDist = d
        currentIdx = i
      }
    }
    // dir 侧刚越过视口边缘的最近一条：up = 完全在视口顶之上（rect.bottom
    // 越大越近），down = 完全在视口底之下（rect.top 越小越近）。
    const past = dir === -1 ? -rect.bottom : rect.top - window.innerHeight
    if (past >= 0 && past < edgeDist) {
      edgeDist = past
      edgeIdx = i
    }
  }
  let targetIdx = -1
  if (currentIdx >= 0) {
    targetIdx = currentIdx + dir
  } else if (edgeIdx >= 0) {
    targetIdx = edgeIdx
  } else if (dir === -1) {
    // 视口在所有已挂载用户消息之上（含一条都没挂载的老形态）：目标指向
    // 视口上方最近的一条——挂载边界之外就轮到未挂载历史，扩窗兜底。
    // firstMountedIdx === 0 时目标越界判 -1：真的没有更早的用户消息。
    targetIdx = mountedSeen ? firstMountedIdx - 1 : prompts.length - 1
  }
  if (targetIdx < 0 || targetIdx >= prompts.length) return -1
  return targetIdx
}

/**
 * 列表弹层的「当前条」测算（2026-12-31，视口实测，返回下标或 -1）：与步进
 * 共用同一套参照物——视口内有可见用户消息 → 最接近视口中心的那条；一条
 * 都不可见 → 刚越过任一边缘最近的那条（上/下都算：弹层只是标记阅读位置，
 * 不分方向）；全部未挂载 → -1（无标记，列表按会话顺序原样展示）。返回值
 * 供弹层打开时高亮该条并把它滚进可视区。
 */
export function measureCurrentPromptIndex(prompts: UserPromptAnchor[]): number {
  if (prompts.length === 0) return -1
  const center = window.innerHeight / 2
  let currentIdx = -1
  let currentDist = Infinity
  let edgeIdx = -1
  let edgeDist = Infinity
  for (let i = 0; i < prompts.length; i++) {
    const el = document.getElementById(`chat-msg-${prompts[i].anchorId}`)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    if (rect.bottom > 0 && rect.top < window.innerHeight) {
      const d = Math.abs((rect.top + rect.bottom) / 2 - center)
      if (d < currentDist) {
        currentDist = d
        currentIdx = i
      }
    }
    // 不可见的一侧：完全在视口顶之上 → -rect.bottom，完全在底之下 →
    // rect.top - innerHeight；两者都 ≥ 0，取越界最小者。
    const past = rect.bottom <= 0 ? -rect.bottom : rect.top - window.innerHeight
    if (past >= 0 && past < edgeDist) {
      edgeDist = past
      edgeIdx = i
    }
  }
  return currentIdx >= 0 ? currentIdx : edgeIdx
}
