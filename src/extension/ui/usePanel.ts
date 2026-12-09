/** Panel state hook: folds the service event stream into a session mirror.
 *
 * The fold itself is the shared reducer (`shared/agent-session/mirror`) that the
 * desktop chat client and the tool studio use too, so the panel interprets the
 * wire protocol identically to the rest of the product (PLAN-browser-extension
 * §3.1.4). This hook only owns React plumbing: attach/subscribe, re-attach after
 * reconnects, and the command surface. */

import { useCallback, useEffect, useRef, useState } from 'react'
import { applySessionEvent, freshSessionState, isActiveStatus, mirroredStatus, type SessionState } from '../../shared/agent-session/mirror'
import type { AgentMessage } from '../../renderer/src/types/agent'
import type { SandboxApprovalMode } from '../../shared/sandbox/policy'
import type { ModelState } from '../../shared/agent-protocol'
import type { ConnectionState, PanelNotification, PanelSnapshot, SessionSummary } from '../bridge'
import { onNotification, request } from '../content/bridge'

const IDLE_CONNECTION: ConnectionState = { state: 'connecting', connected: false }

export interface PanelApi {
  sessionId: string | null
  connection: ConnectionState
  /** Panel visibility (persisted per tab so a reload keeps it open). */
  open: boolean
  sessions: SessionSummary[]
  /** 「已转出」空态（PLAN-extension-handoff）：本页签会话已移交桌面端。 */
  handedOff: boolean
  session: SessionState
  /** The conversation's tool-approval level (授权), mirrored from the desktop. */
  approvalMode: SandboxApprovalMode | undefined
  /** Selectable models (模型) + the active one. Global, like the desktop picker. */
  model: ModelState | undefined
  busy: boolean
  error: string | null
  setError: (err: string | null) => void
  setOpen: (open: boolean) => void
  ask: (content: string) => Promise<void>
  cancel: () => void
  newSession: () => Promise<void>
  resumeSession: (sessionId: string) => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  renameSession: (sessionId: string, title: string) => Promise<void>
  /** 授权按钮：写入 conversations.approval_mode，下一条消息生效。 */
  setApprovalMode: (mode: SandboxApprovalMode) => Promise<void>
  /** 模型下拉：写入 settings.activeProfileId（与桌面端同一个字段），服务端顺手把
   *  活跃会话换到新模型上，所以下一条消息即生效。 */
  setModel: (profileId: string) => Promise<void>
  /** A held tool call: approve or skip it (the engine is parked on the answer). */
  respondToApproval: (toolUseId: string, approved: boolean) => void
  /** The model's ask_user question. */
  answerQuestion: (toolUseId: string, response: string) => void
  /** The loop-limit prompt (awaiting_extension): continue extends the engine's
   *  loop budget, stop ends the run. */
  respondIteration: (approved: boolean) => void
  /** 转到桌面端继续（PLAN-extension-handoff）：移交当前页签会话（含 cookie）。 */
  handoff: (page: { url: string; title?: string }) => Promise<boolean>
}

export function usePanel(): PanelApi {
  const mirror = useRef<SessionState>(freshSessionState())
  /** Synchronous twin of the `sessionId` state: the event filter reads the ref
   *  (seed() updates both; see the seed body for the resume race it closes). */
  const sessionIdRef = useRef<string | null>(null)
  const [session, setSession] = useState<SessionState>(mirror.current)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [connection, setConnection] = useState<ConnectionState>(IDLE_CONNECTION)
  const [open, setOpenState] = useState(false)
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [handedOff, setHandedOff] = useState(false)
  const [approvalMode, setApprovalModeState] = useState<SandboxApprovalMode | undefined>(undefined)
  const [model, setModelState] = useState<ModelState | undefined>(undefined)

  /** Replace the mirror in place, keeping the same ref for later folds. */
  const seed = useCallback((snapshot: PanelSnapshot) => {
    const next = mirror.current
    next.messages = snapshot.messages as AgentMessage[]
    next.streamingBlocks = snapshot.streamingBlocks as SessionState['streamingBlocks']
    // The re-attach still-life of the three folded states (2026-10-31): a
    // snapshot from an older service (history fallback) omits them and the
    // mirror keeps what its events already folded — for a fresh mirror that is
    // the honest empty.
    if (snapshot.plan !== undefined) next.plan = (snapshot.plan as SessionState['plan']) ?? null
    if (snapshot.fileChanges !== undefined) next.fileChanges = snapshot.fileChanges as SessionState['fileChanges']
    if (snapshot.lastCompaction !== undefined) next.lastCompaction = (snapshot.lastCompaction as SessionState['lastCompaction']) ?? null
    // 回合计时载体（2026-12-09）：同写同清是镜像自己的纪律——快照带着的
    // 一对写入、idle 快照的两字段缺席把旧值一并清掉。缺席即不画运行行，
    // 旧版 worker 的快照自然落进这条诚实缺席。
    next.turnMs = snapshot.turnMs
    next.turnMsAt = snapshot.turnMsAt
    // The retry carriers ride the snapshot since 2026-10-31 (the history
    // fallback omits them): the same pair discipline mirroredStatus applies to
    // the live event — only attempt AND maxRetries together rebuild the count.
    next.agentStatus = mirroredStatus({
      status: snapshot.status,
      error: snapshot.statusError,
      ...(snapshot.attempt !== undefined && snapshot.maxRetries !== undefined
        ? { attempt: snapshot.attempt, maxRetries: snapshot.maxRetries, delayMs: snapshot.delayMs }
        : {}),
    })
    setSession({ ...next })
    setSessionId(snapshot.sessionId)
    // Synchronous twin of the state below: the `panel/event` filter reads this,
    // because a resume's in-flight old-session event can land between seed()
    // and React's commit — the state would still name the previous session and
    // its event would pollute the newly seeded mirror.
    sessionIdRef.current = snapshot.sessionId
    setConnection(snapshot.connection)
    setOpenState(snapshot.panelOpen)
    setSessions(snapshot.sessions)
    setHandedOff(snapshot.handedOff === true)
    setApprovalModeState(snapshot.approvalMode)
    // Absent while the service is unreachable (or older than the field): keep
    // whatever we had rather than blanking a picker the user is looking at.
    if (snapshot.model) setModelState(snapshot.model)
    setBusy(isActiveStatus(next.agentStatus))
  }, [])

  const attach = useCallback(async () => {
    const res = await request({ type: 'panel/attach' })
    if (res.ok && res.snapshot) seed(res.snapshot)
    else if (res.error) setError(res.error)
  }, [seed])

  // Attach on mount, and again whenever the service becomes reachable: a fresh
  // worker (or a desktop restart) has to resume the session and pull history.
  const wasConnected = useRef(false)
  useEffect(() => {
    void attach()
  }, [attach])

  useEffect(() => {
    if (connection.connected && !wasConnected.current) {
      wasConnected.current = true
      void attach()
    } else if (!connection.connected) {
      wasConnected.current = false
    }
  }, [connection.connected, attach])

  useEffect(() => {
    return onNotification((msg: PanelNotification) => {
      switch (msg.type) {
        case 'panel/snapshot':
          seed(msg.payload)
          break
        case 'panel/event': {
          // Events for a session this panel is not showing (another tab's, or a
          // session this tab just resumed away from — the ref, not the state,
          // because seed() and React's commit are not atomic, see seed).
          if (sessionIdRef.current && msg.sessionId !== sessionIdRef.current) return
          applySessionEvent(mirror.current, msg.data)
          const next = mirror.current
          setSession({ ...next })
          setBusy(isActiveStatus(next.agentStatus))
          break
        }
        case 'panel/connection':
          setConnection(msg.payload)
          break
        case 'panel/sessions':
          // The sender addresses only the tab that owns this list (review
          // 20261104 高1 — a broadcast replaced every open panel's 历史会话
          // menu with the requesting tab's rows), so a full swap is safe here.
          setSessions(msg.payload)
          break
        // No 'panel/model' branch: the 模型 switch is per conversation now,
        // so only the clicking tab's model moved and its own request answer
        // (snapshot.model, session-scoped service-side) carries the truth.
      }
    })
    // Deliberately NOT keyed on the sessionId state: the filter above reads the
    // ref, and re-subscribing on every seed would drop in-flight notifications.
  }, [seed])

  const ask = useCallback(
    async (content: string) => {
      const pageContext = { url: location.href, title: document.title }
      const res = await request({ type: 'panel/ask', content, pageContext })
      if (!res.ok) {
        setError(res.error ?? '发送失败')
        return
      }
      if (res.snapshot) seed(res.snapshot)
    },
    [seed],
  )

  const cancel = useCallback(() => {
    void request({ type: 'panel/cancel' })
  }, [])

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next)
    void request({ type: 'panel/set-open', open: next })
  }, [])

  const newSession = useCallback(async () => {
    const res = await request({ type: 'panel/new-session' })
    if (res.snapshot) seed(res.snapshot)
    else if (res.error) setError(res.error)
  }, [seed])

  const resumeSession = useCallback(
    async (id: string) => {
      const res = await request({ type: 'panel/resume-session', sessionId: id })
      if (res.snapshot) seed(res.snapshot)
      else if (res.error) setError(res.error)
    },
    [seed],
  )

  const deleteSession = useCallback(
    async (id: string) => {
      const res = await request({ type: 'panel/delete-session', sessionId: id })
      if (res.snapshot) seed(res.snapshot)
      else if (res.error) setError(res.error)
    },
    [seed],
  )

  const renameSession = useCallback(async (id: string, title: string) => {
    const res = await request({ type: 'panel/rename-session', sessionId: id, title })
    if (!res.ok) setError(res.error ?? '重命名失败')
  }, [])

  /** 授权：level 写在 conversations.approval_mode 上（与桌面端同一个字段、同一
   *  个语义 —— 下一条消息生效），所以本地立即回显、失败则回退到服务端的答案。 */
  const setApprovalMode = useCallback(
    async (mode: SandboxApprovalMode) => {
      const previous = approvalMode
      setApprovalModeState(mode)
      const res = await request({ type: 'panel/set-approval', mode })
      if (!res.ok) {
        setApprovalModeState(previous)
        setError(res.error ?? '设置授权方式失败')
      }
    },
    [approvalMode],
  )

  /** 模型下拉：把本会话的会话固定到所选模型（conversations.profile_id），
   *  本地先回显、失败回退。服务端返回写后的权威状态（按会话解析的
   *  activeId），用它覆盖乐观值，避免两边不一致。 */
  const setModel = useCallback(
    async (profileId: string) => {
      const previous = model
      if (previous) setModelState({ ...previous, activeId: profileId })
      const res = await request({ type: 'panel/set-model', profileId })
      if (!res.ok) {
        setModelState(previous)
        setError(res.error ?? '切换模型失败')
        return
      }
      const authoritative = res.snapshot?.model
      if (authoritative) setModelState(authoritative)
    },
    [model],
  )

  /** Both of these answer a prompt the service is holding: the engine is parked
   *  until it arrives (approval 2 分钟 / ask_user 5 分钟超时由服务端兜底），
   *  so a refused answer must not look like a dead button. */
  const respondToApproval = useCallback((toolUseId: string, approved: boolean) => {
    void request({ type: 'panel/approval-response', callId: toolUseId, approved }).then((res) => {
      if (!res.ok) setError(res.error ?? '提交授权结果失败')
    })
  }, [])

  const answerQuestion = useCallback((toolUseId: string, response: string) => {
    void request({ type: 'panel/answer', callId: toolUseId, response }).then((res) => {
      if (!res.ok) setError(res.error ?? '提交回答失败')
    })
  }, [])

  /** Same fire-and-forget shape as the two above: the engine parks on the
   *  loop-limit decision until it arrives, and the resulting status event (not
   *  this reply) is what updates the panel. */
  const respondIteration = useCallback((approved: boolean) => {
    void request({ type: 'panel/iteration-response', approved }).then((res) => {
      if (!res.ok) setError(res.error ?? '提交续跑决定失败')
    })
  }, [])

  /** 转到桌面端（PLAN-extension-handoff）：成功后面板进「已转出」空态（快照由
   *  后续 attach 送达，这里先乐观置位）；失败原样报错，绑定不动。 */
  const handoff = useCallback(async (page: { url: string; title?: string }): Promise<boolean> => {
    const res = await request({ type: 'panel/handoff', page })
    if (!res.ok) {
      setError(res.error ?? '转到桌面端失败')
      return false
    }
    // 「已转出」空态要连旧转录一起清（mirror 重置 + sessionId 置空）——横幅
    // 底下挂着已移交会话的转录，读起来像两端同时活着（2026-11-08 交互返工）。
    mirror.current = freshSessionState()
    setSession({ ...mirror.current })
    sessionIdRef.current = null
    setSessionId(null)
    setBusy(false)
    setHandedOff(true)
    return true
  }, [])

  return {
    sessionId,
    connection,
    open,
    sessions,
    handedOff,
    session,
    approvalMode,
    model,
    busy,
    error,
    setError,
    setOpen,
    ask,
    cancel,
    newSession,
    resumeSession,
    deleteSession,
    renameSession,
    setApprovalMode,
    setModel,
    respondToApproval,
    answerQuestion,
    respondIteration,
    handoff,
  }
}
