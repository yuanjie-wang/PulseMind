// ── Conversation-lights store ──
// 侧栏状态灯（user ruling 2026-09-30）与每会话后台运行计数（PLAN-background-tasks
// B）。曾经是 useConversationEngine 的 useState 并经 useChatController → App →
// AppLayout / ChatView 层层 props 下发：任何会话（包括后台会话）的引擎事件都
// 重渲染 App 根，children 引用随之更换、击穿 AppLayout 的 React.memo，级联进
// ViewHost 下的整页（StatisticsPage 等）。改 zustand 后：写侧（事件 fold）不经
// React 渲染路径，读侧只有真正画灯的叶子订阅——灯变化不再触碰 App 根。
// 内存态、不落盘，与原 useState 同命（重启回归零）。popout 窗读的是自己的
// convLights（secondary-window.test 钉的是那条独立链路），不消费本 store。

import { create } from 'zustand'
import type { AgentStatus } from '../types/agent'

// ── Sidebar status light (user ruling 2026-09-30) ──
/** The four lights a conversation's mirrored status can paint in the sidebar.
 *  All of them derive from the ONE agentStatus, so they can never disagree:
 *  自动执行中 spins, waiting parks are the orange dot, API-level exceptions the
 *  red dot, and a turn completed unread the green dot. */
export type ConversationLight = 'running' | 'waiting' | 'error' | 'unread'

/** Map a session's mirrored status onto its sidebar light (null = unlit).
 *  自动执行中 = streaming/executing/awaiting_extension → the spinning ring.
 *  等待用户反馈 = awaiting_approval / awaiting_user_input / awaiting_continue
 *  (the 暂停 park — 继续执行/停止任务 is also a user decision) → orange dot.
 *  异常 = retrying backoff and the turn's error end (api 请求异常、网络及非
 *  正常响应) → red dot, tied to the status: it clears when the next turn moves
 *  the status, not when the conversation is opened. 任务完成未读 → green dot,
 *  lit when the completed status lands while the conversation is NOT the
 *  active one (watching the turn finish is the read), cleared by
 *  activateEngine (clearUnread). */
export function statusToLight(status: AgentStatus['status'], isRead: boolean): ConversationLight | null {
  switch (status) {
    case 'queued':
    case 'streaming':
    case 'executing':
    case 'awaiting_extension':
      // `queued` = 已受理、等全局并发槽位：回合还没开跑，但它不再「空闲」——
      // 灯亮着才说得清「消息出去了，只是还没轮到」（2026-12-04 首条消息停在
      // welcome 的用户报告：队列那一臂此前连灯都没有）。
      return 'running'
    case 'awaiting_approval':
    case 'awaiting_user_input':
    case 'awaiting_continue':
      return 'waiting'
    case 'retrying':
    case 'error':
      return 'error'
    case 'completed':
      return isRead ? null : 'unread'
    default:
      return null
  }
}

/** Opening a conversation is the read receipt: only the 未读 light goes out —
 *  error/waiting/running lights track the status, not the reading. Returns the
 *  SAME object when nothing changed so the store write can bail out. */
export function clearUnreadLight(
  prev: Record<string, ConversationLight>,
  convId: string
): Record<string, ConversationLight> {
  if (prev[convId] !== 'unread') return prev
  const next = { ...prev }
  delete next[convId]
  return next
}

/** Fold one conversation's light into the map (null = unlit). Returns the SAME
 *  object when nothing changed so the store write can bail out. */
export function foldConvLight(
  prev: Record<string, ConversationLight>,
  convId: string,
  light: ConversationLight | null
): Record<string, ConversationLight> {
  if ((prev[convId] ?? null) === light) return prev
  const next = { ...prev }
  if (light) next[convId] = light
  else delete next[convId]
  return next
}

interface ConvLightsState {
  convLights: Record<string, ConversationLight>
  /** 每会话后台运行中任务数（exec 工具结果带 backgroundPid 时 +1、
   *  background_task exit 事件归零），侧栏状态灯槽画标记用。 */
  bgRunningCounts: Record<string, number>
  /** 一条 status 事件落灯（null = 熄灭）。内容不变时整个 store 原地返回，
   *  订阅方一个都不动。 */
  foldLight: (convId: string, light: ConversationLight | null) => void
  /** 本会话已有灯时保持原样，否则按未读点亮——background_task exit 的
   *  「后台完成了」与「回合完成了」同族信号的折叠。 */
  keepOrMarkUnread: (convId: string) => void
  /** 打开会话 = 已读回执：只熄未读灯。 */
  clearUnread: (convId: string) => void
  /** 后台运行计数落一个会话的最新值；归零删除键，保持 map 只装活数。 */
  setRunningCount: (convId: string, size: number) => void
}

export const useConvLightsStore = create<ConvLightsState>()((set) => ({
  convLights: {},
  bgRunningCounts: {},

  foldLight: (convId, light) =>
    set((s) => {
      const next = foldConvLight(s.convLights, convId, light)
      return next === s.convLights ? s : { convLights: next }
    }),

  keepOrMarkUnread: (convId) =>
    set((s) => {
      const next = foldConvLight(s.convLights, convId, s.convLights[convId] ?? 'unread')
      return next === s.convLights ? s : { convLights: next }
    }),

  clearUnread: (convId) =>
    set((s) => {
      const next = clearUnreadLight(s.convLights, convId)
      return next === s.convLights ? s : { convLights: next }
    }),

  setRunningCount: (convId, size) =>
    set((s) => {
      if ((s.bgRunningCounts[convId] ?? 0) === size) return s
      const next = { ...s.bgRunningCounts, [convId]: size }
      if (size <= 0) delete next[convId]
      return { bgRunningCounts: next }
    }),
}))
