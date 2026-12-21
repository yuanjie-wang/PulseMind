/**
 * Hosted prompt router (PLAN-browser-extension M0.2 / M3.1): watches session
 * status events and routes the engine's "the user must decide" moments to the
 * client that is actually driving the loop:
 *
 *   awaiting_approval   → approval.request  (per held tool, callId = toolUseId)
 *   awaiting_user_input → ask_user.request  (the ask_user tool's question)
 *
 * The desktop UI is untouched: it keeps reading the same status events, and
 * sessions without a hosted client bound never enter this router. Timeouts
 * follow the "silence means no" rule — an unanswered approval is rejected, an
 * unanswered question is answered with a timeout note so the loop continues.
 */
import type {
  AgentEventData,
  ApprovalKind,
  ApprovalResponseParams,
  AskUserResponseParams,
  IterationLimitResponseParams,
  StatusToolInfo,
} from '../../../shared/agent-protocol'
import { agentClientRegistry, isHostedClientId, type ClientTransport } from '../client-registry'
import type { AgentServiceSessions } from '../service-sessions'
import { auditStore } from '../../storage/audit-store'

const APPROVAL_TIMEOUT_MS = 120_000
const ASK_USER_TIMEOUT_MS = 300_000

interface PendingPrompt {
  sessionId: string
  transport: ClientTransport
  toolUseId: string
  timer: NodeJS.Timeout
}

const KIND_BY_TOOL: Partial<Record<string, ApprovalKind>> = {
  write: 'write',
  edit: 'write',
  office_edit: 'write',
  office_export: 'write',
  exec: 'shell',
}

function approvalKindFor(toolName: string): ApprovalKind {
  const known = KIND_BY_TOOL[toolName]
  if (known) return known
  if (toolName === 'page_execute_js') return 'page_exec'
  if (toolName.startsWith('page_')) return 'browser_write'
  if (toolName.startsWith('mcp__')) return 'mcp'
  return 'shell'
}

/** Composite key: the same toolUseId can legitimately appear in two sessions,
 *  so keying prompts by callId alone cross-talks sessions. */
function promptKey(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`
}

class HostedPromptRouter {
  private sessions: AgentServiceSessions | null = null
  private unsubscribe: (() => void) | null = null
  /** (sessionId, toolUseId) → in-flight confirmation. */
  private approvals = new Map<string, PendingPrompt>()
  private asks = new Map<string, PendingPrompt>()

  /** Locate a pending prompt by the response's identity and verify that the
   *  answering connection owns the prompt. With sessionId the lookup is exact;
   *  legacy clients omit it and are accepted only when the callId is unique
   *  across sessions. */
  private findPending(
    kind: 'approvals' | 'asks',
    params: { callId?: unknown; sessionId?: unknown },
    transport?: ClientTransport,
  ): { key: string; entry: PendingPrompt } | null {
    const map = kind === 'approvals' ? this.approvals : this.asks
    const callId = String(params.callId ?? '')
    const sessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : ''
    let key: string | null = null
    if (sessionId) {
      const candidate = promptKey(sessionId, callId)
      if (map.has(candidate)) key = candidate
    } else {
      const matches = [...map.entries()].filter(([, entry]) => entry.toolUseId === callId)
      if (matches.length === 1) key = matches[0][0]
      else if (matches.length > 1) {
        console.warn(`[HostedPrompts] ${kind === 'approvals' ? 'approval' : 'ask_user'}.response for ambiguous callId across sessions: ${callId} (send sessionId)`)
        return null
      }
    }
    if (!key) {
      console.warn(`[HostedPrompts] ${kind === 'approvals' ? 'approval' : 'ask_user'}.response for unknown callId: ${callId}${sessionId ? ` (session ${sessionId})` : ''}`)
      return null
    }
    const entry = map.get(key)!
    if (transport && entry.transport !== transport) {
      console.warn(`[HostedPrompts] ${kind === 'approvals' ? 'approval' : 'ask_user'}.response from a connection that does not own the prompt: ${callId} (session ${entry.sessionId})`)
      return null
    }
    return { key, entry }
  }

  /** Wire to the effective session manager (startAgentService owns the lifetime). */
  attach(sessions: AgentServiceSessions): void {
    this.detach()
    this.sessions = sessions
    this.unsubscribe = sessions.onEvent((sessionId, data) => this.onEvent(sessionId, data))
  }

  detach(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    this.sessions = null
    for (const entry of this.approvals.values()) clearTimeout(entry.timer)
    for (const entry of this.asks.values()) clearTimeout(entry.timer)
    this.approvals.clear()
    this.asks.clear()
  }

  /** Settle one parked approval. Returns whether the callId was still pending —
   *  the ws server turns a false into an error reply so the remote client's
   *  button reports a stale answer (server-side timeouts reject silently; the
   *  panel's buttons can easily outlive their prompt). */
  handleApprovalResponse(params: ApprovalResponseParams, transport?: ClientTransport): boolean {
    const found = this.findPending('approvals', params, transport)
    if (!found) return false
    const { key, entry } = found
    this.clear('approvals', key)
    this.engineCall(entry.sessionId, params.approved ? 'approveTool' : 'rejectTool', [entry.toolUseId])
    return true
  }

  /** Same contract as handleApprovalResponse: true when the question was still
   *  pending and the answer was dispatched into the engine. */
  handleAskUserResponse(params: AskUserResponseParams, transport?: ClientTransport): boolean {
    const found = this.findPending('asks', params, transport)
    if (!found) return false
    const { key, entry } = found
    this.clear('asks', key)
    this.engineCall(entry.sessionId, 'respondToTool', [entry.toolUseId, String(params.response ?? '')])
    return true
  }

  /** Loop-limit decision from the panel: continue extends the loop, anything
   *  else stops it. No pending state — the status event itself is the prompt. */
  handleIterationLimit(params: IterationLimitResponseParams): void {
    this.engineCall(params.sessionId, params.approved ? 'extendLoop' : 'stopExecution', [])
  }

  /** Connection died: its pending confirmations can never be answered — settle
   *  them now (reject approvals, answer asks with a timeout note). */
  dropTransport(transport: ClientTransport): void {
    for (const [callId, entry] of this.approvals) {
      if (entry.transport !== transport) continue
      this.clear('approvals', callId)
      this.engineCall(entry.sessionId, 'rejectTool', [entry.toolUseId])
    }
    for (const [callId, entry] of this.asks) {
      if (entry.transport !== transport) continue
      this.clear('asks', callId)
      this.engineCall(entry.sessionId, 'respondToTool', [entry.toolUseId, '（浏览器连接已断开，未能回答）'])
    }
  }

  pendingCounts(): { approvals: number; asks: number } {
    return { approvals: this.approvals.size, asks: this.asks.size }
  }

  private onEvent(sessionId: string, data: AgentEventData): void {
    if (data.type !== 'status') return
    if (data.status === 'awaiting_approval' && data.tools?.length) this.routeApprovals(sessionId, data.tools)
    else if (data.status === 'awaiting_user_input' && data.tools?.length) this.routeAskUser(sessionId, data.tools)
  }

  /** Only hosted clients get prompts routed: the desktop UI confirms its own
   *  sessions by reading status events directly. */
  private routeApprovals(sessionId: string, tools: StatusToolInfo[]): void {
    const transport = agentClientRegistry.get(sessionId)
    if (!transport || !isHostedClientId(transport.clientId)) return
    for (const tool of tools) {
      const key = promptKey(sessionId, tool.toolUseId)
      if (this.approvals.has(key)) continue // already prompted (re-emit guard)
      const entry: PendingPrompt = {
        sessionId,
        transport,
        toolUseId: tool.toolUseId,
        timer: setTimeout(() => {
          if (this.approvals.delete(key)) {
            this.audit(transport.clientId, sessionId, tool.name, 'timeout')
            this.engineCall(sessionId, 'rejectTool', [tool.toolUseId])
          }
        }, APPROVAL_TIMEOUT_MS),
      }
      this.approvals.set(key, entry)
      this.audit(transport.clientId, sessionId, tool.name, 'requested')
      transport.sendApprovalRequest({
        sessionId,
        callId: tool.toolUseId,
        kind: approvalKindFor(tool.name),
        summary: tool.detail ? `${tool.name} — ${tool.detail}` : tool.name,
      })
    }
  }

  private routeAskUser(sessionId: string, tools: StatusToolInfo[]): void {
    const transport = agentClientRegistry.get(sessionId)
    if (!transport || !isHostedClientId(transport.clientId)) return
    // EVERY ask in the parked batch gets an entry, not just the first: the
    // engine settles each question by its own callId, and the panel's batch
    // card (the desktop's AskUserBatchCard mirror) answers them in dispatch
    // order — an entry only for tools.find(...) made every answer after the
    // first bounce with `unknown callId` (user report 2026-10-10, code -32602).
    for (const tool of tools.filter((t) => t.name === 'ask_user')) {
      const key = promptKey(sessionId, tool.toolUseId)
      if (this.asks.has(key)) continue // already prompted (re-emit guard)
      const question = (tool.args as { prompt?: string } | undefined)?.prompt ?? tool.detail ?? '请选择'
      const entry: PendingPrompt = {
        sessionId,
        transport,
        toolUseId: tool.toolUseId,
        timer: setTimeout(() => {
          if (this.asks.delete(key)) {
            this.engineCall(sessionId, 'respondToTool', [tool.toolUseId, '（超时未回答，请继续或换个方式）'])
          }
        }, ASK_USER_TIMEOUT_MS),
      }
      this.asks.set(key, entry)
      transport.sendAskUserRequest({ sessionId, callId: tool.toolUseId, question })
    }
  }

  private clear(kind: 'approvals' | 'asks', key: string): void {
    const map = kind === 'approvals' ? this.approvals : this.asks
    const entry = map.get(key)
    if (entry) clearTimeout(entry.timer)
    map.delete(key)
  }

  private engineCall(sessionId: string, method: string, args: unknown[]): void {
    this.sessions?.engineCall(sessionId, method, args).catch((err) => {
      console.warn(`[HostedPrompts] engineCall(${method}) failed:`, err instanceof Error ? err.message : err)
    })
  }

  private audit(actor: string | undefined, sessionId: string, tool: string, decision: string): void {
    try {
      auditStore.record({ scope: 'hosted-approval', actor, action: tool, target: sessionId, decision })
    } catch { /* best-effort */ }
  }
}

export const hostedPromptRouter = new HostedPromptRouter()
