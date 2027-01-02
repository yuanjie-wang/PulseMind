/**
 * Sub-agent lifecycle (PLAN-0.3.5 refactor, split 3/5): spawning, progress
 * reporting and completion resolution, extracted from AgentEngine. Holds a
 * back-reference to the owning engine — one SpawnManager per engine; the
 * spawned engine's own manager drives its loop.
 */
import { AgentEngine, type AgentEngineOptions } from '../AgentEngine'
import type { SubAgentResult, SpawnSubAgentConfig, SubAgentHandle } from '../agent-utils'
import { agentMessagesToConversation } from '../../utils/message-utils'
import type { AgentMessage } from '../../types/agent'
import type { ConversationPersistMeta } from '../../../../shared/types/conversation'
import { getLoopIterationLimit } from '../agent-utils'
import { getHost } from '../host'
import { worktreeSlug } from '../../../../shared/worktree-base'
import type { EngineCore } from './engine-core'

/** 续聊注册表的 LRU 帽（2026-10-28 续聊原语）：每条目是一个完整子引擎（含
 *  全部消息历史）——帽必须小，8 个覆盖一轮 6 路并行检视并留余量（帽 5 与
 *  并行上限 5 同值，6 路批次的第一个完成后必被淘汰，2027-01-02 实撞）。进程
 *  重启清空（引擎不入库；跨重启续聊=重水化，前瞻未做）。 */
export const SUB_AGENT_FOLLOWUP_KEEP = 8

/** Weighted LRU budget for the warm-engine registry (PLAN-subagent-unification
 *  nonfunctional gate): each retained child carries its whole transcript, so a
 *  handful of long-context children can outgrow the count cap. Evict oldest
 *  entries until both the count and the estimated JSON-byte total fit; the
 *  newest entry is always kept so the latest follow-up still resolves. */
export const SUB_AGENT_FOLLOWUP_MAX_BYTES = 2_000_000

function estimateRetainedEngineBytes(engine: AgentEngine): number {
  try { return JSON.stringify(engine.messages).length } catch { return 0 }
}

export class SpawnManager {
  private _lastSpawnProgressAt = 0

  // Needs the concrete class (not just EngineCore): this module is the engine
  // FACTORY — spawnSubAgent constructs full AgentEngine instances.
  constructor(private engine: EngineCore) {}

  /** Push a live progress line to the parent engine's UI (sub-agents only). Throttled to 800ms except forced transition updates. */
  reportProgress(msg: string, force = false): void {
    if (!this.engine.onSpawnProgress || (!this.engine.isSpawnedSubAgent && this.engine.opts.sessionRole !== 'subagent')) return
    const now = Date.now()
    if (!force && now - this._lastSpawnProgressAt < 800) return
    this._lastSpawnProgressAt = now
    this.engine.onSpawnProgress(msg)
  }


  async spawnSubAgent(config: SpawnSubAgentConfig): Promise<SubAgentHandle> {
    const id = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    const subConvId = config.subConvId || `sub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`

    // 落树软隔离（worktree parity，2026-12-16，user 裁定软隔离）：config.worktree
    // 时先建树再铸子引擎。建树/绑定/注册任何一步失败都放弃隔离、带 note 照常
    // 派发——降级是「共享工作区 + 诚实注记」，绝不让 spawn 因此失败（诚实降级
    // 的反义是静默换语义，不是失败重试）。
    let worktree: { path: string; branch: string } | null = null
    let worktreeNote: string | undefined
    if (config.worktree) {
      const prepared = await this.prepareSpawnWorktree(subConvId, config.title)
      worktree = prepared.worktree
      worktreeNote = prepared.note
    }

    const subOpts: AgentEngineOptions = {
      ...this.engine.opts,
      // 子代理的树就是子引擎的 workspaceDir（env 块、相对路径、exec cwd 全部
      // 随它走）；jail 侧树已注册进父 ctx 的 worktreeDirs（见 prepareSpawnWorktree
      // ——ALS 在父层，这是软隔离与硬隔离的分界：子代理保留继承的完整访问面）。
      ...(worktree ? { workspaceDir: worktree.path } : {}),
      conversationId: subConvId,
      // The expert budget belongs to the SESSION, not to the expert's own
      // sub-conversation: without this the child looks like a brand-new session
      // and gets three fresh slots (and a nested spawn starts another three)
      // instead of sharing the parent's three.
      sessionRootId: this.engine.opts.sessionRootId || this.engine.opts.conversationId,
      // PLAN-subagent-unification 风险 2：beforeLlmCall 是可能改写请求头的
      // 前缀钩子，父级有则子代理同跑（其余会话生命周期钩子仍不继承，避免
      // 子代理误触记忆/会话结算）。主进程 llm-request 脚本本来就对所有请求跑。
      hooks: this.engine.opts.hooks?.beforeLlmCall
        ? { beforeLlmCall: this.engine.opts.hooks.beforeLlmCall }
        : undefined,
      // 统一契约（PLAN-subagent-unification M1）：子代理不再抹掉影响前缀的
      // 字段（allowedTools/allowedMcpServers/allowedSkills/platformInfo/locale/
      // hostedAvailable/... 全部继承父级），schema 与父级逐字节一致；角色差异
      // 走 sessionRole + 执行期守卫与状态块。
      sessionRole: 'subagent' as const,
      ...(config.policy ? { policy: config.policy } : {}),
      ...(config.fixedPrefix ? { fixedPrefix: config.fixedPrefix } : {}),
      ...(config.sessionContextOverride !== undefined ? { sessionContextOverride: config.sessionContextOverride } : {}),
      ...(config.allowedMcpServers !== undefined ? { allowedMcpServers: config.allowedMcpServers } : {}),
      ...(config.allowedSkills !== undefined ? { allowedSkills: config.allowedSkills } : {}),
      systemPromptOverride: undefined,
      expert: undefined,
      // 阶段完成协议（2026-11-11）：finish_stage 是阶段会话自己的结算信号，绝不下放
      // 给子代理——子引擎记下的契约没人读（session-manager 只读阶段引擎），模型却
      // 会因「子代理说完成了」把整个阶段当成收工，阶段侧只能靠文本兜底重纠正。
      stageFinish: undefined,
      ...(config.planSplit ? { spawnPlanSplit: { nodeRef: config.planSplit.nodeRef, attemptId: config.planSplit.attemptId } } : {}),
    }

    const engine = new AgentEngine(subOpts)

    // 会话文件变更台账共享（2026-10-28 工作区树着色）：子引擎的 executor 直接持有
    // 父引擎的那一份——树着色的是「本会话改了什么」，子代理写的文件也算。引用
    // 共享让嵌套派发自然上卷到根引擎，completedSubAgents 的 LRU 淘汰也不丢记录；
    // onChange 只挂在根引擎那份上（AgentEngine 构造器接的是自己新建的台账，被
    // 这里换掉后成了孤儿），所以 file_changes 事件只从托管会话发出一次。
    engine.toolExecutor.fileChanges = this.engine.toolExecutor.fileChanges

    // The narrow parent-plan bridge (v2 R6): the executor is built before the
    // sub-engine knows its parent, so spawn-manager — the one module that sees
    // both — wires the merge callback here. S2 discipline holds: the sub-agent
    // gains exactly this one mouth to the parent plan, nothing else.
    // createdIds feeds the parent's spawn envelope ("this node split its
    // remainder into …") after waitForCompletion.
    if (config.planSplit) {
      const split = config.planSplit
      engine.toolExecutor.parentPlanMerge = (children, reason) => {
        const result = this.engine.planManager.mergeSplitProposal(split.nodeRef, split.attemptId, children, reason)
        if (result.ok) split.createdIds.push(...result.nodeIds)
        return result
      }
    }

    // 统一契约：子代理不再拥有独立 systemPrompt；worktree 语境写进任务消息
    // （M2 起 fork 的 sessionContext 必须保持与父级一致，派发特有说明只进
    // 任务消息/状态块尾部）。红线措辞与 git-tools 格式化器同一套。
    if (worktree) {
      const note = `\n\n[Worktree] 你在自己的 git worktree 中工作：${worktree.path}（分支 ${worktree.branch}）。改动只落进这棵树；合并或删除 worktree 是用户动作（Worktree 管理），完成后如实报告，绝不宣称已合并/已删除。`
      const msgs = config.initialMessages.map(m => ({ ...m }))
      let appended = false
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role !== 'user') continue
        const blocks = msgs[i].contentBlocks.map(b => b.type === 'text' ? { ...b, text: b.text + note } : b)
        msgs[i] = { ...msgs[i], contentBlocks: blocks }
        appended = true
        break
      }
      if (appended) config = { ...config, initialMessages: msgs }
    }
    engine.isSpawnedSubAgent = true
    engine.runsInBackground = config.background === true
    engine.spawnTitle = config.title
    engine.contextMode = config.contextMode ?? 'isolated'
    engine.inheritedMessageCount = config.inheritedMessageCount ?? 0
    if (config.forkSeedId) engine.forkSeedId = config.forkSeedId
    if (config.seedReady) engine.forkSeedReady = config.seedReady
    engine.onSpawnProgress = config.onProgress
    engine.completionPromise = new Promise<SubAgentResult>((resolve) => {
      engine.resolveCompletion = resolve
    })

    // Inject initial messages
    engine.messages = [...config.initialMessages]

    // Set max loop iterations for sub-agent
    if (config.maxLoopIterations) {
      engine.maxLoopCount = config.maxLoopIterations
    }

    // Start loop (async but handle doesn't await it)
    engine.startSpawnLoop(config)

    // Periodic save during sub-agent execution so progress survives crashes.
    // Appends only messages newer than the last tick (plus a small re-saved tail
    // for in-place block updates like exitCode) — a full-conversation rewrite
    // every 5s stalls the main process once a sub-agent's history grows long.
    const detachSaver = attachSubConversationSaver(engine, subConvId)
    // Liveness watchdog: a wedged sub-engine must settle loudly instead of
    // parking the parent's spawn batch (and the whole plan wave) forever.
    const detachWatchdog = attachSubAgentWatchdog(engine, subConvId)

    // Track for cancellation when the (parent) main agent is stopped
    const cleanup = (): void => {
      detachSaver()
      detachWatchdog()
      this.engine.activeSubAgents.delete(id)
      this.engine.backgroundSubAgents?.delete(id)
    }
    // 清理让出一个宏任务（worktree parity 刀引入 async spawn 后的时序不变量）：
    // 0 轮上限的 spawn 在 spawnSubAgent 的同步段就结算，cleanup 若跑微任务，
    // 会抢在「await spawnSubAgent 拿到 handle、回读 activeSubAgents」之前把
    // 注册删掉——handle 交到任何调用方手里时注册必须还在。延迟一拍无害
    // （saver/watchdog 多活一个 tick，活跃表晚清一格）。
    const scheduleCleanup = (): void => {
      setTimeout(cleanup, 0)
    }
    // 续聊注册表（2026-10-28）：settle 不再等于丢弃——结算把引擎保留进
    // completedSubAgents（LRU 帽），spawn_agent 的 agentId 从这里唤醒同一个
    // 引擎带全部上下文继续；重新派发从零开始的老二选一之外多了第三条路。
    engine.completionPromise!.then(() => {
      this.retainCompleted(subConvId, engine, config.title)
      scheduleCleanup()
    }, scheduleCleanup)

    const handle: SubAgentHandle = {
      id,
      subConvId,
      ...(worktreeNote ? { worktreeNote } : {}),
      get messages() { return engine.messages },
      get agentStatus() { return engine.agentStatus },
      abort: () => engine.stopExecution(),
      waitForCompletion: () => engine.completionPromise!,
    }

    if (engine.runsInBackground) this.engine.backgroundSubAgents?.set(id, engine)
    else this.engine.activeSubAgents.set(id, engine)
    return handle
  }

  /** 落树三步（worktree parity，2026-12-16）：建树（path:'' 结构性强制默认
   *  基目录，恒新分支 sub/<slug>-<HHmmss>）→ DB 绑定子会话行（stub-insert，
   *  让 per-scope 的显式门以树为界）→ 注册进**父**会话 sandbox ctx 的
   *  worktreeDirs（ALS 在父层：主进程托管的子代理工具调用解析到父 ctx，不
   *  注册则子代理写自己的树会被 jail 拒）。主进程托管的引擎经 mainHost 直连
   *  同两扇门（registerSessionWorktree 同名 IPC 面）。 */
  private async prepareSpawnWorktree(subConvId: string, title?: string): Promise<{ worktree: { path: string; branch: string } | null; note?: string }> {
    const repoDir = this.engine.opts.workspaceDir
    if (!repoDir) return { worktree: null, note: '父会话没有工作区目录，无法落 worktree' }
    try {
      const now = new Date()
      const hhmmss = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('')
      // 同秒同名（计划波次并发专家）会撞同一个 sub/<slug>-HHmmss 分支，后到者
      // 静默退回共享工作区——加随机后缀让两棵树都建得起来（2026-12-17）。
      const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
      const slug = worktreeSlug(title?.trim() || 'expert')
      const branch = `sub/${slug.slice(0, 40)}-${hhmmss}-${suffix}`
      const r = await getHost().gitInvoke({ action: 'worktree_add', cwd: repoDir, branch })
      if (!r.ok) throw new Error(r.error?.message ?? 'git invoke failed')
      const tree = r.data as { path: string; branch: string | null }
      const treePath = tree.path
      getHost().setConversationWorkspaceDir(subConvId, treePath)
      const parentSessionId = this.engine.opts.conversationId
      if (parentSessionId) await getHost().registerSessionWorktree(parentSessionId, treePath)
      return { worktree: { path: treePath, branch: tree.branch ?? branch } }
    } catch (err) {
      return { worktree: null, note: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Simplified loop entry for spawned agents — skips session/hooks/userMsg setup. */
  startSpawnLoop(config: SpawnSubAgentConfig): void {
    this.engine.loopCount = 0
    // Same base the engine constructor already read (getLoopIterationLimit()):
    // an omitted config used to silently cap a spawned agent at 10 rounds,
    // clobbering that value here.
    this.engine.maxLoopCount = config.maxLoopIterations ?? getLoopIterationLimit()
    this.engine.isCancelled = false
    this.engine.pendingToolIds = new Set()
    this.engine.opts.adapter.reconcileMessages?.(this.engine.messages)
    if (this.engine.messages.length === 0) {
      // Defensive only: spawn_agent now supplies the task AS the first user
      // message (visible in the sub-agent transcript), so this fixed line is
      // unreachable from that path — it exists so an empty-message spawn can
      // never send a request with no user turn at all.
      this.engine.messages = [{
        id: `spawn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
        role: 'user',
        contentBlocks: [{ type: 'text', text: 'Please execute the task described in the system prompt.' }],
        createdAt: new Date().toISOString()
      }]
    }
    // A sub-agent turn is a task in its own right: its duration is stamped on
    // its final answer and read in the node's 子代理会话, so the clock starts
    // with the kick-off message exactly as it does for a user's send.
    this.engine.turnClock.start()
    this.engine.continueLoopDetached('startSpawnLoop')
  }

  /** Resolve the spawn completion promise if this is a spawned agent. */
  /** 续聊注册表的 LRU 写入：同 id 重置（follow-up 完成后再次保留），帽外按
   *  Map 插入序淘汰最老。只在本引擎（父）的注册表上操作。 */
  retainCompleted(subConvId: string, engine: AgentEngine, title?: string): void {
    const registry = this.engine.completedSubAgents
    registry.delete(subConvId)
    const bytes = estimateRetainedEngineBytes(engine)
    registry.set(subConvId, { engine, title: title || 'Sub-agent', bytes })
    let totalBytes = 0
    for (const entry of registry.values()) totalBytes += entry.bytes ?? 0
    while (
      registry.size > SUB_AGENT_FOLLOWUP_KEEP
      || (registry.size > 1 && totalBytes > SUB_AGENT_FOLLOWUP_MAX_BYTES)
    ) {
      const oldest = registry.keys().next().value
      if (oldest === undefined) break
      const removed = registry.get(oldest)
      registry.delete(oldest)
      totalBytes -= removed?.bytes ?? 0
    }
  }

  /** agentId 续聊（2026-10-28）：从注册表取出已结算的子引擎，重绑保存器/
   *  看门狗/父会话 activeSubAgents（stop/cancel 面必须重新覆盖它），换新
   *  completionPromise，以 userText 追问同一个引擎——全上下文在场，发现成本
   *  只付一次。注册表未命中（LRU 淘汰/进程重启/双续聊竞态）返回 null，调用
   *  方给出「全新派发」的恢复话术。注意本方法运行在父引擎的 spawn-manager
   *  上（注册表在父引擎字段），对子引擎的唤醒经 engine.followUpRun。 */
  followUpCompleted(subConvId: string, userText: string): SubAgentHandle | null {
    const reg = this.engine.completedSubAgents.get(subConvId)
    if (!reg) return null
    const engine = reg.engine
    // 防御在飞：注册表只收 settled 引擎（pop 即离开注册表，双续聊竞态落到
    // null），但一个便宜的真值检查好过论证每一条交错路径。检查必须在
    // delete 之前——先删后检会在命中时把已出注册表的可继续上下文永久丢弃
    // ，调用方只能按全新派发重付发现成本（review_20261028 中3）。
    if (engine.pendingToolIds.size > 0 || engine.currentRequestId) return null
    this.engine.completedSubAgents.delete(subConvId)
    const id = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
    if (engine.runsInBackground) this.engine.backgroundSubAgents?.set(id, engine)
    else this.engine.activeSubAgents.set(id, engine)
    const detachSaver = attachSubConversationSaver(engine, subConvId)
    const detachWatchdog = attachSubAgentWatchdog(engine, subConvId)
    const cleanup = (): void => {
      detachSaver()
      detachWatchdog()
      this.engine.activeSubAgents.delete(id)
      this.engine.backgroundSubAgents?.delete(id)
    }
    engine.completionPromise = new Promise<SubAgentResult>((resolve) => {
      engine.resolveCompletion = resolve
    })
    engine.completionPromise.then(() => {
      this.retainCompleted(subConvId, engine, reg.title)
      cleanup()
    }, cleanup)
    engine.followUpRun(userText)
    const handle: SubAgentHandle = {
      id,
      subConvId,
      get messages() { return engine.messages },
      get agentStatus() { return engine.agentStatus },
      abort: () => engine.stopExecution(),
      waitForCompletion: () => engine.completionPromise!,
    }
    return handle
  }

  /** Resolve the spawn completion promise if this is a spawned agent. */
  resolveCompletionIfSpawned(status: SubAgentResult['status']): void {
    if (!this.engine.resolveCompletion) return
    const inherited = this.engine.inheritedMessageCount ?? 0
    const ownTail = this.engine.contextMode === 'fork' && inherited > 0
      ? this.engine.messages.slice(inherited)
      : this.engine.messages
    // Token statistics count only the child's own tail (the fork prefix is
    // the parent's bill, not the sub-agent's).
    const outputTokens = ownTail.reduce((sum, m) => sum + (m.outputTokens || 0), 0)

    const convId = this.engine.opts.conversationId
    if (convId && this.engine.messages.length > 0) {
      const firstText = this.engine.messages[0]?.contentBlocks?.find(b => b.type === 'text')?.text || ''
      const title = this.engine.spawnTitle || firstText || 'Sub-agent'
      // Tail-only persistence for fork children: await seed readiness before
      // writing own rows; if the seed failed, fall back to a full append so
      // the transcript never loses its prefix.
      void resolveTailPersistence(this.engine).then(({ msgs, meta }) => {
        if (msgs.length === 0) return
        const conv = agentMessagesToConversation(msgs, convId, title)
        return meta
          ? getHost().appendConversationMessages(convId, title, conv.messages, meta)
          : getHost().appendConversationMessages(convId, title, conv.messages)
      }).catch(err =>
        console.warn('[AgentEngine] Failed to save sub-agent conversation:', err)
      )
    }

    // The failure reason rides the result: every 'error' settle site writes
    // agentStatus immediately before calling this, so reading it back is the
    // message the turn actually closed with. 'aborted' has nothing to carry —
    // the user stopped it.
    const error = status === 'error' && this.engine.agentStatus.status === 'error'
      ? this.engine.agentStatus.error
      : undefined
    // 终态语义随结果一起交给父代理（2026-11-12）：被 max_tokens 截断的子代理
    // 结算仍是 'completed'（spawn-tool 18 处分支一律不动），但信封与卡片据此
    // 标注「可能不完整」。
    const stopReason = this.engine.agentStatus.status === 'completed' ? this.engine.agentStatus.stopReason : undefined
    this.engine.resolveCompletion({
      messages: this.engine.messages,
      status,
      outputTokens,
      subConversationId: convId ?? undefined,
      error,
      stopReason,
      contextMode: this.engine.contextMode ?? 'isolated',
      forkDowngradeReason: this.engine.forkDowngradeReason,
      inheritedMessageCount: inherited,
    })
    this.engine.resolveCompletion = undefined
    // completionPromise deliberately stays: a settled promise is inert, and an
    // expert that settles while spawnSubAgent is still on its synchronous path
    // (loop limit crossed on round 1) must leave `waitForCompletion()` and the
    // `.then(cleanup)` below a real promise — nulling here crashed both (T8).
  }

}

// ── Sub-agent lifecycle timers (extracted for testability) ──────────────

export const SUB_SAVE_INTERVAL = 5000
export const SUB_SAVE_TAIL = 8
export const SUB_WATCHDOG_INTERVAL = 30_000
export const SUB_WATCHDOG_STALL = 10 * 60_000

/** Periodic save during sub-agent execution so progress survives crashes.
 *  Appends only messages newer than the last tick (plus a small re-saved tail
 *  for in-place block updates like exitCode) — a full-conversation rewrite
 *  every 5s stalls the main process once a sub-agent's history grows long.
 *  savedCount advances ONLY on success: the append is an upsert (idempotent
 *  over the re-saved tail), so a failed tick is simply retried next tick.
 *  Advancing unconditionally (the old shape) made ONE transient failure
 *  permanently drop that window — conv_20260930091135 lost both stuck
 *  sub-agents' final rounds this way, silently, via the swallowed rejection. */
interface TailPersistence {
  msgs: AgentMessage[]
  meta?: ConversationPersistMeta
}

/** Resolve which messages are safe to persist for a spawned engine: fork
 *  children wait for their seed id and persist only the own tail; a failed
 *  seed falls back to the full message list (no half-referenced transcript). */
async function resolveTailPersistence(engine: EngineCore): Promise<TailPersistence> {
  const inherited = engine.inheritedMessageCount ?? 0
  if (engine.contextMode === 'fork' && inherited > 0) {
    let seedId = engine.forkSeedId ?? null
    if (!seedId && engine.forkSeedReady) {
      try { seedId = await engine.forkSeedReady } catch { seedId = null }
    }
    if (seedId) {
      engine.forkSeedId = seedId
      return {
        msgs: engine.messages.slice(inherited),
        meta: { forkSeedId: seedId, inheritedMessageCount: inherited },
      }
    }
  }
  const meta = engine.forkSeedId
    ? { forkSeedId: engine.forkSeedId, inheritedMessageCount: engine.inheritedMessageCount ?? 0 }
    : undefined
  return { msgs: engine.messages, meta }
}

export function attachSubConversationSaver(
  engine: EngineCore,
  subConvId: string,
  host: Pick<ReturnType<typeof getHost>, 'appendConversationMessages'> = getHost(),
): () => void {
  let savedCount = 0
  let saveInFlight = false
  const saveTimer = setInterval(() => {
    if (saveInFlight || engine.messages.length <= savedCount) return
    saveInFlight = true
    void (async () => {
      const { meta } = await resolveTailPersistence(engine)
      const ownStart = meta ? (meta.inheritedMessageCount ?? 0) : 0
      const totalNow = engine.messages.length
      const baseline = Math.max(ownStart, savedCount)
      if (totalNow <= baseline) {
        savedCount = Math.max(savedCount, totalNow)
        return
      }
      const fromIdx = Math.max(ownStart, baseline - SUB_SAVE_TAIL)
      const title = engine.spawnTitle || 'Sub-agent'
      const conv = agentMessagesToConversation(engine.messages.slice(fromIdx), subConvId, title)
      if (meta) await host.appendConversationMessages(subConvId, title, conv.messages, meta)
      else await host.appendConversationMessages(subConvId, title, conv.messages)
      savedCount = Math.max(savedCount, totalNow)
    })().catch((err: unknown) => {
      console.warn(`[SpawnManager] sub-agent save failed for ${subConvId} (will retry):`, err instanceof Error ? err.message : err)
    }).finally(() => { saveInFlight = false })
  }, SUB_SAVE_INTERVAL)
  return () => clearInterval(saveTimer)
}

/** Liveness watchdog (conv_20260930091135): a spawned engine that wedges on a
 *  dropped-resolver await below the request path parks forever — no in-flight
 *  request, no pending tool, no progress — and the parent's
 *  `await waitForCompletion()` plus the whole plan wave freeze with it. The
 *  settle signature cannot fire on legitimate work: a long tool run holds
 *  pendingToolIds, a long request holds currentRequestId (main-side retry
 *  sleeps included), and every other phase reports progress or grows
 *  messages. In-flight phases count as ALIVE, not merely exempt — the clock
 *  refreshes while they run, so a >stallMs stretch of legitimate work (retry
 *  stacking, a slow round) leaves no accrued debt behind when it ends and one
 *  tick can no longer land in the post-work gap to settle a healthy engine
 *  (the review_20261001 中1 shape, generalized off the frozen case).
 *  prepareLoopInProgress covers the build phase, where the compaction
 *  summary call awaits the same retrying transport with no currentRequestId
 *  armed. After SUB_WATCHDOG_STALL of neither, settle the spawn as an
 *  error so the envelope reaches the parent, the slots free up and the
 *  scheduler moves on; the zombie engine is frozen so a late-resolving await
 *  cannot revive it invisibly. A frozen engine (pauseExecution's
 *  awaiting_continue) accrues no stall debt — it is under human supervision,
 *  and a long pause must not pre-charge the clock for the post-resume gap. */
export function attachSubAgentWatchdog(
  engine: EngineCore,
  subConvId: string,
  opts?: { intervalMs?: number; stallMs?: number },
): () => void {
  const intervalMs = opts?.intervalMs ?? SUB_WATCHDOG_INTERVAL
  const stallMs = opts?.stallMs ?? SUB_WATCHDOG_STALL
  let lastLiveness = Date.now()
  let lastMsgCount = engine.messages.length
  const prevProgress = engine.onSpawnProgress
  engine.onSpawnProgress = (msg: string) => {
    lastLiveness = Date.now()
    prevProgress?.(msg)
  }
  const watchdogTimer = setInterval(() => {
    if (engine.messages.length !== lastMsgCount) {
      lastMsgCount = engine.messages.length
      lastLiveness = Date.now()
      return
    }
    if (engine.isCancelled) {
      // 冻结期（pauseExecution 的 awaiting_continue）= 人为监护中，停摆债不
      // 累积：钟随 tick 刷新。否则冻结 ≥ stallMs 后旧债满额，解冻到新请求挂上
      // 之间的异步间隙被一个 tick 命中就会把健康专家误结算
      // 为卡死（review_20261001 中1）。结算路径里的 isCancelled 卫兵语义不变。
      lastLiveness = Date.now()
      return
    }
    // 在途（请求 / 工具 / 请求构建期）计活而非仅豁免：钟随 tick 刷新，一段
    // 超过 stallMs 的合法在途（主侧重试堆叠、慢请求、构建期的压缩摘要调用）
    // 结束后不留旧债，收尾间隙不再有 tick 能命中满额钟把健康专家误结算。
    if (engine.pendingToolIds.size > 0 || engine.currentRequestId || engine.prepareLoopInProgress) {
      lastLiveness = Date.now()
      return
    }
    if (Date.now() - lastLiveness < stallMs) return
    // Forensics ride the settle (conv_20261227 sub_…l8ad7zi 复盘): the freeze
    // left NO trace — renderer console forwarding was cap-blind that window,
    // so the only evidence was this envelope. The line below answers the first
    // question any stall post-mortem asks (which round, last block shape, what
    // the flags read) through logDiagnostic — the sink ContextCalibration
    // proves stayed ALIVE through that very window, i.e. not subject to the
    // console cap.
    const lastMessage = engine.messages[engine.messages.length - 1]
    const forensics = [
      `conv=${subConvId}`,
      `round=${typeof engine.loopCount === 'number' ? engine.loopCount : '?'}`,
      `msgs=${engine.messages.length}`,
      `last=${lastMessage?.role ?? '?'}:${(lastMessage?.contentBlocks ?? []).map(b => b.type).join('+') || '?'}`,
      `status=${engine.agentStatus?.status ?? '?'}`,
      `pendingTools=${engine.pendingToolIds.size}`,
      `inflightReq=${engine.currentRequestId ? 'yes' : 'no'}`,
      `building=${engine.prepareLoopInProgress ? 'yes' : 'no'}`,
      `autoExec=${engine.isAutoExecuting ? 'yes' : 'no'}`,
    ].join(' ')
    console.error(`[SpawnManager] sub-agent ${subConvId} stalled ${Math.round(stallMs / 60_000)}min with no in-flight request, no pending tools and no progress — settling as error. ${forensics}`)
    try {
      getHost().logDiagnostic?.('SubAgentWatchdog', `stall settle ${forensics}`)
    } catch { /* no host installed (bare engine in tests) — the console line stands */ }
    engine.isCancelled = true
    engine.abortController?.abort()
    engine.agentStatus = { status: 'error', error: `子代理超过 ${Math.round(stallMs / 60_000)} 分钟无任何产出且无在途请求/工具，疑似内部卡死，已自动结算（可基于子会话已有进度重试）。[第 ${typeof engine.loopCount === 'number' ? engine.loopCount : '?'} 轮后停摆，证据见 logs/main.log]` }
    engine.notify()
    engine.resolveCompletionIfSpawned('error')
  }, intervalMs)
  return () => clearInterval(watchdogTimer)
}
