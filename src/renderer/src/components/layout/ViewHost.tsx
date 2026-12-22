// ── View host ──
// PLAN-0.4.0 M1.4: renders the active non-chat content view from the navigation
// registry. Chat is NOT rendered here — AppLayout keeps it permanently mounted
// (display:none while another view is active) so streaming is never interrupted.
// EVERY branch is lazy, and that is the rule rather than an optimization applied
// to one of them: a static import in this file puts the whole view's subtree in
// the first-paint chunk, and these views carry the heaviest dependencies in the
// renderer (echarts in StatisticsPage, the routine editor's assistant column,
// the knowledge panel). The switch below must therefore never gain a static
// import of a view module — only `lazy(() => import(...))` — and every slot
// wraps its branch in `Suspense` so a new branch cannot be added without it.
// The three centers (capability/knowledge/tools) share one page (D4a revision);
// their tab is the view kind itself. Settings / usage / about are the former
// modal & drawers, promoted to standard views.
//
// ── Two slots; the outgoing content stays until the incoming has revealed, and
// then UNDER it until its fade has run (2026-12-07) ──
// The switch used to be a hard cut through an empty pane: the chat column hid
// and the old view unmounted the moment the store changed, and the lazy branch
// filled the void when its chunk arrived (33–77ms cold on the packaged build —
// a flicker on a fast machine, a blank beat on a slow one). ViewHost now
// renders into one of two fixed slots. The incoming branch mounts unseen in the
// free slot under its own Suspense boundary; a sentinel inside that boundary
// reports the reveal, and only then does the new slot become visible, fading up
// (view-motion.ts) OVER the content it replaces. The outgoing slot — or, on the
// first reveal, the chat column, which `onPendingChange` tells AppLayout to
// keep on screen — stays painted underneath for the fade's duration and
// unmounts after it. (Without that hold the reveal frame hid the old content
// while the new one was still at opacity 0: two frames of bare background,
// measured — the hard cut with extra steps.)
//
// Why two slots rather than a fallback: a Suspense fallback is a different
// element position, so "previous view as fallback" would REMOUNT it (state,
// scroll and effects lost) just to show it for a few frames, and the incoming
// view would remount again on commit. With fixed slots each view mounts exactly
// once per visit, as before.

import React, { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { useNavigationStore } from '../../stores/navigationStore'
import { WORKFLOW_TASKS_UI } from '../../feature-flags'
import type { KnowledgeManager } from '../../knowledge/KnowledgeManager'
import type { MemoryManager } from '../../memory/MemoryManager'
import type { SkillState } from '../../skills/types'
import type { ToolState } from '../../tools/types'
import type { AppView } from '../../navigation/types'
import { VIEW_ENTER_CLASS, VIEW_ENTER_HOLD_MS } from './view-motion'

// Every branch is memo-wrapped ON TOP OF lazy: App-state churn (a streaming
// tick, a sidebar light) still re-renders ViewHost — AppLayout's memo is
// broken by the children prop by design — and a bare lazy branch would
// re-render its whole page subtree each time (StatisticsPage's echarts
// rebuilds were the visible symptom, 2026-12-18). React.memo with stable
// props (manager instances; store-subscribed leaves) short-circuits at the
// branch root: an unrelated App re-render stops AT the page boundary. A page
// whose props actually change still re-renders, exactly as before.
const LazyCentersPage = memo(lazy(() => import('../centers/CentersPage')))
const LazyRoutineCenter = memo(lazy(() => import('../routine/RoutineCenter')))
const LazyTaskWizardPage = memo(lazy(() => import('../routine/TaskWizardPage')))
const LazyWorkflowRunViewPage = memo(lazy(() => import('../routine/WorkflowRunViewPage')))
const LazySearchView = memo(lazy(() => import('../search/SearchView')))
const LazySettingsPage = memo(lazy(() => import('../settings/SettingsPage')))
const LazyStatisticsPage = memo(lazy(() => import('./StatisticsPage')))

export interface ViewHostProps {
  knowledgeManager?: KnowledgeManager
  memoryManager?: MemoryManager
  tools?: ToolState[]
  onToggleTool?: (name: string) => void
  skills?: SkillState[]
  onToggleSkill?: (name: string) => void
  onImportSkill?: () => void
  onRefreshSkills?: () => void
  onDeleteSkill?: (name: string) => void
  importError?: string | null
  onSelectConversation?: (key: string) => void
  /** M4 (review 2026-09-18): forwarded to the settings page so 常规's 数据清理
   *  save (a tightened retention window) refreshes the sidebar's conversation list. */
  onReloadConversations?: () => void
  conversationCount?: number
  onEnforceConversationLimit?: (limit: number) => Promise<string[]>
  /** True from the moment this host mounts until the FIRST branch it reveals
   *  has finished fading in. The chat column is what that first view fades in
   *  over, and only AppLayout can keep it on screen — so for that whole span
   *  (chunk load + fade) chat → view is never an empty pane. Reported from a
   *  layout effect: every flip lands before the browser paints. */
  onPendingChange?: (pending: boolean) => void
}

function contentOf(
  view: AppView,
  {
    knowledgeManager,
    memoryManager,
    tools,
    onToggleTool,
    skills,
    onToggleSkill,
    onImportSkill,
    onRefreshSkills,
    onDeleteSkill,
    importError,
    onSelectConversation,
    onReloadConversations,
    conversationCount,
    onEnforceConversationLimit,
  }: ViewHostProps,
): React.ReactElement | null {
  switch (view.kind) {
    case 'search':
      return <LazySearchView onOpenConversation={onSelectConversation} />
    // M19 fallback: a stale `kind:'about'` (persisted view state from before
    // 0.4.0, or a navigation the two redirected entries missed) used to reach
    // `default: null` — a blank pane with no escape. About lives inside
    // Settings now, so the kind renders Settings like `settings` does.
    case 'settings':
    case 'about':
      return (
        <LazySettingsPage
          memoryManager={memoryManager}
          onReloadConversations={onReloadConversations}
          conversationCount={conversationCount}
          onEnforceConversationLimit={onEnforceConversationLimit}
        />
      )
    case 'usage':
      return <LazyStatisticsPage />
    case 'routines':
      // routineEditing routes to the dedicated create/edit page (list · form ·
      // assistant); without it the kind renders the card grid / run workspace.
      // P3 任务中心：编辑统一为分步向导（TaskWizardPage）——routineEditing =
      // routine 分支（既有参数：routineId/templateId/routineDraft 全保留），
      // workflowEditing = workflow 分支；页面分支渲染混排卡片网格。
      // WORKFLOW_TASKS_UI=false 时 workflow 分支不接客：陈旧导航态（页面内
      // state，跨重启不存活）落到列表，而不是把一个隐藏功能的编辑器打开。
      if (view.workflowRunViewId && WORKFLOW_TASKS_UI) {
        // 工作流运行的整页运行视图（user 2026-11-16：模态框太小 → 页面）：
        // 左流程图 + 右阶段执行面板，返回键回任务中心列表。
        return <LazyWorkflowRunViewPage runId={view.workflowRunViewId} />
      }
      if (view.routineEditing) {
        return (
          <LazyTaskWizardPage
            kind="routine"
            routineId={view.routineId}
            templateId={view.routineTemplateId}
            routineDraft={view.routineDraft}
            expertId={view.routineExpertId}
          />
        )
      }
      if (view.workflowEditing && WORKFLOW_TASKS_UI) {
        return <LazyTaskWizardPage kind="workflow" workflowId={view.workflowId} templateId={view.workflowTemplateId} />
      }
      return <LazyRoutineCenter runHistoryOf={view.runHistoryOf} />
    case 'capability':
    case 'knowledge':
    case 'tools':
      return (
        <LazyCentersPage
          knowledgeManager={knowledgeManager}
          skills={skills}
          onToggleSkill={onToggleSkill}
          onImportSkill={onImportSkill}
          onRefreshSkills={onRefreshSkills}
          onDeleteSkill={onDeleteSkill}
          importError={importError}
          tools={tools}
          onToggleTool={onToggleTool}
        />
      )
    default:
      return null
  }
}

/**
 * Which switch BRANCH a view renders through — the unit that mounts as one
 * piece. Params inside a branch (the settings section, a run record, the
 * centers' tab) update the mounted view in place, exactly as the plain switch
 * did; a different branch is a different component and mounts afresh. Must
 * mirror `contentOf`'s routing, gates included.
 */
export function branchOf(view: AppView): string {
  switch (view.kind) {
    case 'search':
      return 'search'
    case 'settings':
    case 'about':
      return 'settings'
    case 'usage':
      return 'usage'
    case 'capability':
    case 'knowledge':
    case 'tools':
      return 'centers'
    case 'routines':
      if (view.workflowRunViewId && WORKFLOW_TASKS_UI) return 'routine-run'
      if (view.routineEditing) return 'routine-edit'
      if (view.workflowEditing && WORKFLOW_TASKS_UI) return 'workflow-edit'
      return 'routines'
    default:
      return view.kind
  }
}

type SlotIndex = 0 | 1

/**
 * Mounts only once its Suspense boundary has revealed content — i.e. the
 * branch's chunk arrived and the view's first render committed. Reports from a
 * LAYOUT effect so the host swaps slots in the same frame, before paint.
 * `onReveal` is a stable callback and the sentinel belongs to one slot, so the
 * effect runs once per reveal.
 */
function Revealed({ index, onReveal }: { index: SlotIndex; onReveal: (index: SlotIndex) => void }): null {
  useLayoutEffect(() => {
    onReveal(index)
  }, [index, onReveal])
  return null
}

// Each slot is the full content box, stacked. A view root's `height: 100%`
// resolves against the slot (definite, inset: 0) as it did against the pane.
const VISIBLE_SLOT: React.CSSProperties = { position: 'absolute', inset: 0 }
// The pending slot is unseen but NOT `visibility: hidden`: a hidden box cannot
// take focus, and views autofocus on mount (SearchView's query box, the task
// wizard's first field) — with opacity the focus lands exactly as it did when
// the view mounted in plain sight, and shows up the moment the slot is revealed.
// Click-through so the outgoing view underneath stays usable meanwhile.
const PENDING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, opacity: 0, pointerEvents: 'none' }
// The enter fade, as a cross-fade: the entering slot paints over the leaving
// one, which stays mounted (inert, hidden from assistive tech) until the fade
// has run. Outside the fade no slot carries a z-index — at rest a view has no
// stacking context of its own, exactly as before.
const ENTERING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, zIndex: 2 }
const LEAVING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, zIndex: 1, pointerEvents: 'none' }

/** A branch and the slot it is painted in. */
interface Slot {
  view: AppView
  index: SlotIndex
}

/** The hand-over bookkeeping — one object, because every transition below
 *  moves its fields together. */
interface Handover {
  /** The branch on screen and the slot it occupies. `view: null` = nothing has
   *  revealed yet: the host was just mounted from the chat column. */
  settled: { view: AppView | null; index: SlotIndex }
  /** The branch `settled` replaced, still painted UNDER it while the fade runs. */
  leaving: Slot | null
  /** 0 = no fade in flight; otherwise which reveal it belongs to, so a second
   *  reveal inside the hold re-arms the timer instead of inheriting a stale one. */
  fadeSeq: number
  /** True from mount until the first reveal's fade is over. The CHAT column is
   *  what the first view fades in over, and only AppLayout can keep it painted
   *  — this is the flag it reads. A later hand-over always has a leaving slot
   *  of this host's own underneath, so the flag clears for good after it. */
  coverChat: boolean
}

function ViewHostImpl(props: ViewHostProps): React.ReactElement | null {
  const { onPendingChange } = props
  const view = useNavigationStore((s) => s.view)

  const [hand, setHand] = useState<Handover>({ settled: { view: null, index: 0 }, leaving: null, fadeSeq: 0, coverChat: true })

  const handleReveal = useCallback(
    (index: SlotIndex): void => {
      // The store, not a closure: a param may have moved while the chunk was
      // in flight (another navigation before the reveal), and what the
      // boundary revealed is the LATEST branch by construction — React only
      // ever reveals the most recent children.
      const latest = useNavigationStore.getState().view
      setHand((prev) => {
        if (prev.settled.view === latest && prev.settled.index === index) return prev
        const { settled } = prev
        return {
          settled: { view: latest, index },
          // The branch being replaced stays as the leaving slot — unless the
          // reveal re-landed on the very same slot, which has nothing under it.
          leaving: settled.view !== null && settled.index !== index ? { view: settled.view, index: settled.index } : null,
          fadeSeq: prev.fadeSeq + 1,
          coverChat: prev.coverChat,
        }
      })
    },
    [],
  )

  // The hold: once the enter fade has run, the leaving branch unmounts and
  // (first reveal only) the chat column is released.
  useEffect(() => {
    if (hand.fadeSeq === 0) return
    const timer = window.setTimeout(
      () => setHand((prev) => (prev.fadeSeq === 0 ? prev : { ...prev, leaving: null, fadeSeq: 0, coverChat: false })),
      VIEW_ENTER_HOLD_MS,
    )
    return () => clearTimeout(timer)
  }, [hand.fadeSeq])

  const { settled } = hand
  const settledIsTarget = settled.view !== null && branchOf(settled.view) === branchOf(view)
  // The incoming branch takes the slot the settled one is NOT in.
  const incomingIndex: SlotIndex = settled.view === null || settled.index === 1 ? 0 : 1
  // The leaving slot exists only while the branch that replaced it is the one
  // on screen. A new navigation drops it in the first render that commits:
  // while the next branch's chunk is in flight its boundary suspends and React
  // holds the last committed tree (measured — the screen keeps the new view
  // over the old one), so in practice it goes when the next branch reveals.
  // Its slot is the incoming one's, and the settled view covers it anyway.
  const leaving: Slot | null = settledIsTarget ? hand.leaving : null

  useLayoutEffect(() => {
    onPendingChange?.(hand.coverChat)
  }, [hand.coverChat, onPendingChange])
  // Unmounted before the first fade ran (the user went back to chat): the host
  // must not keep the chat column flagged.
  useLayoutEffect(() => () => onPendingChange?.(false), [onPendingChange])

  const slot = (index: SlotIndex): React.ReactElement | null => {
    let content: React.ReactElement | null
    let style: React.CSSProperties = VISIBLE_SLOT
    let entering = false
    let leavingSlot = false
    if (settledIsTarget) {
      if (index === settled.index) {
        content = contentOf(view, props)
        entering = true
        if (hand.fadeSeq > 0) style = ENTERING_SLOT
      } else if (leaving !== null && index === leaving.index) {
        content = contentOf(leaving.view, props)
        leavingSlot = true
        style = LEAVING_SLOT
      } else {
        return null
      }
    } else if (index === settled.index && settled.view !== null) {
      // Outgoing while the next branch is still loading: what the user sees.
      content = contentOf(settled.view, props)
    } else if (index === incomingIndex) {
      content = contentOf(view, props)
      style = PENDING_SLOT
    } else {
      return null
    }
    return (
      <div style={style} className={entering ? VIEW_ENTER_CLASS : undefined} aria-hidden={leavingSlot ? true : undefined}>
        {/* The boundary stays wrapped around a revealed slot too: dropping it
            on commit would be an element-type change at this position and
            remount the view it just finished mounting. */}
        <Suspense fallback={null}>
          {content}
          <Revealed index={index} onReveal={handleReveal} />
        </Suspense>
      </div>
    )
  }

  // Two fixed positions, so a slot's subtree keeps its identity as it goes
  // incoming (pending) → settled (entering, then at rest) → outgoing (still
  // shown) — or, the other way round, settled → leaving (under the fade) → gone.
  return (
    <>
      {slot(0)}
      {slot(1)}
    </>
  )
}

/** Memoized host root: AppLayout's memo is broken by the children prop, so an
 *  unrelated App render must not re-render the host (and its lazy subtree). */
export const ViewHost = memo(ViewHostImpl)
