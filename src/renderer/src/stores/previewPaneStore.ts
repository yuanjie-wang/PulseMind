// ── Preview pane store (PLAN-preview-pane §设计2) ──
// Renderer-local state for the workbench's file previews (PLAN-workbench W7):
// tab strips scoped per conversation (switching away and back restores them)
// and per-path reload ticks the content components watch to re-read a changed
// file. Pane visibility and width live in workbenchStore — opening the first
// tab of a conversation brings the workbench up on the 工作区 tab, where the
// preview renders beside the tree (the standalone 文件预览 tab is gone, so
// there is no empty-tab fold-back either). Tab-list mutations live in
// preview-tabs.ts (pure, unit-tested).

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { openTabInList, closeTabInList, closeManyInList, reorderTabsInList, type PreviewTab } from './preview-tabs'
import { resolvePreviewPath } from '../../../shared/preview/file-kind'
import { autoOpenTab } from './workbenchStore'
import type { DraftEntry } from './preview-edit'
import { useHtmlEditStore } from './htmlEditStore'
import type { EditRevealTarget } from '../../../shared/tool-display/edit-reveal'

/** Pane display mode per path (PLAN-html-element-edit M3): html carries all
 *  three — preview / element editing / the advanced source editor (D2 of the
 *  element-edit plan); every other kind only ever uses view/source. */
import type { PreviewMode } from './preview-edit'
export type { PreviewMode }
export type PreviewReviewMode = 'diff' | 'edit'
import { touchRecord } from '../utils/lru-record'
import type { TaskBaseline } from '../../../shared/preview/task-baseline'

/** Per-conversation map keyed by path. Preview review state must never leak
 *  between conversations that point at the same workspace file: a diff base
 *  captured for task A is not task B's start baseline. */
type ConversationScoped<T> = Record<string, Record<string, T>>
type AgentDiffCapture = { mode: 'reconstruct'; oldStr: string; newStr: string; multiAll: boolean }

/** Key for conversations that have no id yet (new-task draft). */
export const DRAFT_CONVERSATION_KEY = '__draft__'

/** 沉浸项目窗口的页签作用域（user 2027-01-02「会话和工作区打开的文件不应该
 *  是绑定关系」）：文件面（页签 / 活动文件 / 最近关闭栈）归窗口所属项目，不归
 *  屏幕上的会话——正查看或编辑某个文件时新建/切换会话，同一个文件保持打开。
 *  null = 历史形态的按会话分桶（主窗、会话弹出窗）。启动时由 main.tsx 按
 *  ?project=<id> 钉成项目级键，持久化的不同项目页签互不混。 */
let tabsScopeKey: string | null = null

/** 项目级页签作用域键（带项目 id，重启恢复时不同项目不会串台）。 */
export function projectTabsScopeKey(projectId: string): string {
  return `__workspace__:${projectId}`
}

/** 启动期设置（main.tsx；单测可直接驱动）。null 还原为按会话分桶。 */
export function setTabsScopeKey(key: string | null): void {
  tabsScopeKey = key
}

/** 页签面映射（tabsByConversation / activeByConversation /
 *  closedTabsByConversation）的生效键：沉浸项目窗口里任何会话都解析到共享的
 *  项目作用域；其余窗口维持会话 id（未物化草稿用 draft 键）。审阅态映射
 *  （agentDiff* / diffVisible / loadedTexts）仍按会话，不走这个口子。 */
export function previewTabKey(conversationId: string | null | undefined): string {
  return tabsScopeKey ?? (conversationId ?? DRAFT_CONVERSATION_KEY)
}

/** Per-conversation tab maps kept by recency (insertion order); LRU cap. */
const MAX_CONVERSATION_MAPS = 10

interface PreviewPaneState {
  /** Immersive window default: code/text files open in source (edit) mode.
   *  Runtime-only (per window); the workbench keeps view as its default. */
  immersiveDefaultEdit: boolean
  setImmersiveDefaultEdit: (on: boolean) => void
  /** Per-conversation stack of recently closed tabs (P0-3 reopen). */
  closedTabsByConversation: Record<string, PreviewTab[]>
  /** Reopen the most recently closed tab for the conversation. */
  reopenClosedTab: (conversationId: string | null) => void
  /** Per-path in-flight save marks (status bar). */
  saveStates: Record<string, 'saving' | 'saved' | 'error'>
  setSaveState: (path: string, state: 'saving' | 'saved' | 'error' | null) => void
  activeConversationId: string | null
  /** Resolved working directory of the conversation currently on screen —
   *  entry points resolve tool-relative paths against it before opening. */
  workspaceDir: string | null
  /** All workspace roots the current project exposes (active workspace first).
   *  The workbench tree/search and code-index warm-up cover every entry; an
   *  empty array means "single-root — fall back to workspaceDir". */
  workspaceDirs: string[]
  tabsByConversation: Record<string, PreviewTab[]>
  /** path of the active tab per conversation */
  activeByConversation: Record<string, string | null>
  /** path → bump counter; content components re-read when it changes */
  reloadTicks: Record<string, number>
  // ── Editing (PLAN-preview-edit D4) ──
  /** path → draft. Kept in the STORE because PreviewContent remounts on every
   *  tab switch (key={active.path}) — component state would drop half an edit. */
  drafts: Record<string, DraftEntry>
  previewModes: Record<string, PreviewMode>
  /** path → true while an external (agent) change is waiting on the user's
   *  conflict decision; the banner must survive remounts too. */
  externalChanges: Record<string, true>
  /** path → the loaded text exceeds the edit size gate (D8); the toolbar's
   *  edit toggle disables on it. */
  oversized: Record<string, true>
  /** path → the merge diff (草稿 vs 基线，2026-11-01) was turned OFF by the
   *  ⋯ menu; ABSENT = show automatically whenever there is something to show
   *  (user ruling「编辑态自动显示」, reused by the agent-diff auto-show — a
   *  new agent change resets the flag so the next review lands visible).
   *  Stored per path so the choice survives the PreviewContent remounts a
   *  tab switch causes. */
  diffVisible: ConversationScoped<boolean>
  setDiffVisible: (conversationId: string | null, path: string, on: boolean) => void
  /** path → 审阅呈现模式（2027-01-02 审阅/编辑解耦）：'diff' = 完整 diff 视图，
   *  'edit' = 正常编辑 + 轻量 AI 改动标记。未设置 = 首次出现 AI 改动默认 'diff'；
   *  用户输入/切换写入 'edit' 后跨标签页记住，新 AI 改动由 sync 重置回 'diff'。 */
  reviewModes: ConversationScoped<PreviewReviewMode>
  setReviewMode: (conversationId: string | null, path: string, mode: PreviewReviewMode) => void
  // ── Agent-change review diff (2026-11-01 pivot: the diff shows what the
  // AGENT changed, in view mode, read-only — not the user's own typing). ──
  /** path → the text the pane last loaded from disk for it. Capture source
   *  for the agent-diff base (the pre-change disk text): usePreviewPaneSync
   *  snapshots it at the completion event, BEFORE the reload re-read lands.
   *  Nobody subscribes to it — written imperatively, zero re-render cost. */
  loadedTexts: ConversationScoped<string>
  noteLoadedText: (conversationId: string | null, path: string, text: string) => void
  /** A pending agent change whose pre-change text must be REBUILT (the pane
   *  did not hold the file — no loadedTexts snapshot): the edit tool's own
   *  old_str/new_str reconstructs it from the post-change read. Resolved
   *  once by PreviewContent when the fresh text lands. When the pane DID
   *  hold the file, the sync sets the base DIRECTLY from loadedTexts — no
   *  capture needed (resolve-time reads would have already overwritten it). */
  agentDiffCaptures: ConversationScoped<AgentDiffCapture>
  setAgentDiffCapture: (conversationId: string | null, path: string, spec: AgentDiffCapture) => void
  clearAgentDiffCapture: (conversationId: string | null | undefined, path: string) => void
  /** path → the current user turn's starting baseline (or a legacy fallback
   *  reconstructed from old_str/new_str / loadedTexts when main had none); the
   *  view-mode merge diff renders the loaded doc against it. The baseline is
   *  immutable within a turn and replaced when the next user message starts a
   *  new review round (resetAgentDiffBases drops the whole conversation scope). */
  agentDiffBases: ConversationScoped<TaskBaseline>
  setAgentDiffBase: (conversationId: string | null, path: string, baseline: TaskBaseline) => void
  clearAgentDiffBase: (conversationId: string | null | undefined, path: string) => void
  /** Monotonic per-conversation turn epoch, bumped by resetAgentDiffBases. Async
   *  baseline reads (main IPC) capture it before awaiting and drop a stale
   *  result if a new user turn reset the cache meanwhile. */
  agentDiffEpochs: Record<string, number>
  resetAgentDiffBases: (conversationId: string | null) => void
  /** path → pending reveal (PLAN-ide-linkage 1b): the scroll + flash
   *  PreviewContent performs once the file text is ready. Producers are the
   *  agent sync (a completed edit lands where the change did) and chat tool
   *  cards (a read card's range start, an edit card's path click). The tick
   *  keeps a second reveal from being consumed by the first one's expiry
   *  timer. */
  revealTargets: Record<string, { tick: number; target: EditRevealTarget }>
  requestReveal: (path: string, target: EditRevealTarget) => void
  consumeReveal: (path: string) => void
  setDraft: (path: string, entry: DraftEntry) => void
  clearDraft: (path: string) => void
  setPreviewMode: (path: string, mode: PreviewMode) => void
  markExternalChange: (path: string) => void
  clearExternalChange: (path: string) => void
  setOversized: (path: string, on: boolean) => void
  openFile: (conversationId: string | null, path: string) => void
  closeTab: (conversationId: string | null, path: string) => void
  /** Batch close (页签右键菜单：关闭其它/左侧/右侧/全部). Same per-path cleanup
   *  as closeTab, once for the whole batch; `closed` comes from the list helper
   *  so cleanup only touches paths that were actually open. */
  closeTabs: (conversationId: string | null, paths: string[]) => void
  /** Drag reorder (页签拖拽排序 2026-12-08). Order only — active path, drafts
   *  and every per-path map stay put; no-op moves leave the state alone. */
  reorderTab: (conversationId: string | null, path: string, toIndex: number) => void
  setActive: (conversationId: string | null, path: string) => void
  setWorkspaceDir: (dir: string | null) => void
  setWorkspaceDirs: (dirs: string[]) => void
  switchConversation: (conversationId: string | null) => void
  bumpReload: (path: string) => void
  forgetConversation: (conversationId: string) => void
}

const convKey = (id: string | null) => id ?? DRAFT_CONVERSATION_KEY

export const usePreviewPaneStore = create<PreviewPaneState>()(
  persist(
    (set, get) => ({
  activeConversationId: null,
  workspaceDir: null,
  workspaceDirs: [],
  immersiveDefaultEdit: false,
  closedTabsByConversation: {},
  saveStates: {},
  tabsByConversation: {},
  activeByConversation: {},
  reloadTicks: {},
  drafts: {},
  previewModes: {},
  externalChanges: {},
  oversized: {},
  diffVisible: {},
  reviewModes: {},
  loadedTexts: {},
  agentDiffCaptures: {},
  agentDiffBases: {},
  agentDiffEpochs: {},
  revealTargets: {},

  requestReveal: (path, target) =>
    set((s) => ({
      revealTargets: { ...s.revealTargets, [path]: { tick: (s.revealTargets[path]?.tick ?? 0) + 1, target } },
    })),
  consumeReveal: (path) => set((s) => ({ revealTargets: omitKey(s.revealTargets, path) })),

  setDraft: (path, entry) => set((s) => ({ drafts: { ...s.drafts, [path]: entry } })),
  clearDraft: (path) =>
    set((s) => {
      if (!(path in s.drafts)) return s
      const drafts = { ...s.drafts }
      delete drafts[path]
      return { drafts }
    }),
  setImmersiveDefaultEdit: (on) => {
    if (get().immersiveDefaultEdit === on) return
    set({ immersiveDefaultEdit: on })
  },
  setSaveState: (path, state) =>
    set((s) => {
      if (state === null) return { saveStates: omitKey(s.saveStates, path) }
      return { saveStates: { ...s.saveStates, [path]: state } }
    }),
  // Explicit choice wins over the immersive default — storing 'view' is what
  // lets a user turn editing off in the immersive window.
  setPreviewMode: (path, mode) => set((s) => ({ previewModes: { ...s.previewModes, [path]: mode } })),
  markExternalChange: (path) => set((s) => ({ externalChanges: { ...s.externalChanges, [path]: true } })),
  setOversized: (path, on) =>
    set((s) => {
      if (on) return s.oversized[path] ? s : { oversized: { ...s.oversized, [path]: true as const } }
      if (!(path in s.oversized)) return s
      const oversized = { ...s.oversized }
      delete oversized[path]
      return { oversized }
    }),
  clearExternalChange: (path) =>
    set((s) => {
      if (!(path in s.externalChanges)) return s
      const externalChanges = { ...s.externalChanges }
      delete externalChanges[path]
      return { externalChanges }
    }),
  setDiffVisible: (conversationId, path, on) =>
    set((s) => ({ diffVisible: scopedSet(s.diffVisible, conversationId, path, on) })),
  setReviewMode: (conversationId, path, mode) =>
    set((s) => ({ reviewModes: scopedSet(s.reviewModes, conversationId, path, mode) })),
  noteLoadedText: (conversationId, path, text) =>
    set((s) => ({ loadedTexts: scopedSet(s.loadedTexts, conversationId, path, text) })),
  setAgentDiffCapture: (conversationId, path, spec) =>
    set((s) => ({ agentDiffCaptures: scopedSet(s.agentDiffCaptures, conversationId, path, spec) })),
  clearAgentDiffCapture: (conversationId, path) =>
    set((s) => {
      const next = scopedOmit(s.agentDiffCaptures, conversationId, path)
      return next === s.agentDiffCaptures ? s : { agentDiffCaptures: next }
    }),
  setAgentDiffBase: (conversationId, path, baseline) =>
    set((s) => ({ agentDiffBases: scopedSet(s.agentDiffBases, conversationId, path, baseline) })),
  clearAgentDiffBase: (conversationId, path) =>
    set((s) => {
      const next = scopedOmit(s.agentDiffBases, conversationId, path)
      return next === s.agentDiffBases ? s : { agentDiffBases: next }
    }),
  resetAgentDiffBases: (conversationId) =>
    set((s) => {
      const key = convKey(conversationId)
      const dropScope = <T>(map: ConversationScoped<T>): ConversationScoped<T> => {
        if (!(key in map)) return map
        const next = { ...map }
        delete next[key]
        return next
      }
      return {
        agentDiffEpochs: { ...s.agentDiffEpochs, [key]: (s.agentDiffEpochs[key] ?? 0) + 1 },
        agentDiffBases: dropScope(s.agentDiffBases),
        agentDiffCaptures: dropScope(s.agentDiffCaptures),
        loadedTexts: dropScope(s.loadedTexts),
        reviewModes: dropScope(s.reviewModes),
      }
    }),

  openFile: (conversationId, path) => {
    const key = previewTabKey(conversationId)
    const tabs = openTabInList(get().tabsByConversation[key] ?? [], path)
    // Plain synchronous write: the burst case is handled one level up
    // (PreviewPane's useDeferredPreviewPath coalesces rapid clicks into one
    // content render), and a transition here delayed every store update's
    // commit — enough to race the probes' immediate assertions.
    set((s) => ({
      activeConversationId: key,
      tabsByConversation: touch(s.tabsByConversation, key, tabs),
      activeByConversation: { ...s.activeByConversation, [key]: path },
    }))
    // autoOpenTab（视图模式守卫）：文件优先模式下工作区已是主卡，不再弹
    // dock / 翻侧栏 tab。
    autoOpenTab(key, 'workspace')
  },

  closeTab: (conversationId, path) => {
    const key = previewTabKey(conversationId)
    const tabs = get().tabsByConversation[key] ?? []
    const activePath = get().activeByConversation[key] ?? null
    const result = closeTabInList(tabs, path, activePath)
    const closedEntry = tabs.find((t) => t.path === path)
    // Closing a tab drops its edit session with it (PLAN-preview-edit D4)
    // and the element-edit session with it (PLAN-html-element-edit M3).
    useHtmlEditStore.getState().forgetFile(path)
    set((s) => ({
      tabsByConversation: { ...s.tabsByConversation, [key]: result.tabs },
      ...(result.nextActive !== undefined ? { activeByConversation: { ...s.activeByConversation, [key]: result.nextActive } } : {}),
      drafts: omitKey(s.drafts, path),
      previewModes: omitKey(s.previewModes, path),
      externalChanges: omitKey(s.externalChanges, path),
      oversized: omitKey(s.oversized, path),
      diffVisible: scopedOmitPaths(s.diffVisible, conversationId, [path]),
      reviewModes: scopedOmitPaths(s.reviewModes, conversationId, [path]),
      loadedTexts: scopedOmitPaths(s.loadedTexts, conversationId, [path]),
      agentDiffCaptures: scopedOmitPaths(s.agentDiffCaptures, conversationId, [path]),
      agentDiffBases: scopedOmitPaths(s.agentDiffBases, conversationId, [path]),
      revealTargets: omitKey(s.revealTargets, path),
      saveStates: omitKey(s.saveStates, path),
      closedTabsByConversation: closedEntry
        ? {
            ...s.closedTabsByConversation,
            [key]: [...(s.closedTabsByConversation[key] ?? []), closedEntry].slice(-20),
          }
        : s.closedTabsByConversation,
    }))
    // No fold-back when the strip empties: the preview lives beside the 工作区
    // tree now, and closing the last tab just returns the tree to full width —
    // folding the pane would yank it away from a user who is browsing.
  },

  closeTabs: (conversationId, paths) => {
    const key = previewTabKey(conversationId)
    const tabs = get().tabsByConversation[key] ?? []
    const activePath = get().activeByConversation[key] ?? null
    const result = closeManyInList(tabs, paths, activePath)
    if (result.closed.length === 0) return
    const closedEntries = tabs.filter((t) => result.closed.includes(t.path))
    for (const path of result.closed) useHtmlEditStore.getState().forgetFile(path)
    set((s) => ({
      tabsByConversation: { ...s.tabsByConversation, [key]: result.tabs },
      ...(result.nextActive !== undefined ? { activeByConversation: { ...s.activeByConversation, [key]: result.nextActive } } : {}),
      drafts: omitKeys(s.drafts, result.closed),
      previewModes: omitKeys(s.previewModes, result.closed),
      externalChanges: omitKeys(s.externalChanges, result.closed),
      oversized: omitKeys(s.oversized, result.closed),
      diffVisible: scopedOmitPaths(s.diffVisible, conversationId, result.closed),
      reviewModes: scopedOmitPaths(s.reviewModes, conversationId, result.closed),
      loadedTexts: scopedOmitPaths(s.loadedTexts, conversationId, result.closed),
      agentDiffCaptures: scopedOmitPaths(s.agentDiffCaptures, conversationId, result.closed),
      agentDiffBases: scopedOmitPaths(s.agentDiffBases, conversationId, result.closed),
      revealTargets: omitKeys(s.revealTargets, result.closed),
      saveStates: omitKeys(s.saveStates, result.closed),
      closedTabsByConversation: {
        ...s.closedTabsByConversation,
        [key]: [...(s.closedTabsByConversation[key] ?? []), ...closedEntries].slice(-20),
      },
    }))
  },

  reopenClosedTab: (conversationId) => {
    const key = previewTabKey(conversationId)
    const stack = get().closedTabsByConversation[key] ?? []
    const entry = stack[stack.length - 1]
    if (!entry) return
    set((s) => {
      const rest = stack.slice(0, -1)
      const closedTabsByConversation = { ...s.closedTabsByConversation }
      if (rest.length > 0) closedTabsByConversation[key] = rest
      else delete closedTabsByConversation[key]
      const tabs = openTabInList(s.tabsByConversation[key] ?? [], entry.path)
      return {
        closedTabsByConversation,
        tabsByConversation: touch(s.tabsByConversation, key, tabs),
        activeByConversation: { ...s.activeByConversation, [key]: entry.path },
      }
    })
  },

  reorderTab: (conversationId, path, toIndex) => {
    const key = previewTabKey(conversationId)
    const tabs = get().tabsByConversation[key]
    if (!tabs) return
    const next = reorderTabsInList(tabs, path, toIndex)
    if (next === tabs) return
    set((s) => ({ tabsByConversation: { ...s.tabsByConversation, [key]: next } }))
  },

  setActive: (conversationId, path) => {
    const key = previewTabKey(conversationId)
    set((s) => ({ activeByConversation: { ...s.activeByConversation, [key]: path } }))
  },

  setWorkspaceDir: (dir) => set({ workspaceDir: dir }),
  setWorkspaceDirs: (dirs) => set({ workspaceDirs: dirs }),

  switchConversation: (conversationId) => {
    const key = previewTabKey(conversationId)
    if (get().activeConversationId === key) return
    set((s) => {
      const existing = s.tabsByConversation[key]
      // Only conversations holding tabs occupy LRU slots.
      return {
        activeConversationId: key,
        tabsByConversation: existing !== undefined ? touch(s.tabsByConversation, key, existing) : s.tabsByConversation,
      }
    })
  },

  bumpReload: (path) => set((s) => ({ reloadTicks: { ...s.reloadTicks, [path]: (s.reloadTicks[path] ?? 0) + 1 } })),

  forgetConversation: (conversationId) => {
    const reviewKey = convKey(conversationId)
    if (tabsScopeKey !== null) {
      // 沉浸项目窗口：页签/草稿是项目共享的，只带走该会话自己的审阅态
      // （基线/重建捕获/盘文快照/epoch），共享文件面原样保留。
      const dropScope = <T>(map: ConversationScoped<T>): ConversationScoped<T> => {
        if (!(reviewKey in map)) return map
        const next = { ...map }
        delete next[reviewKey]
        return next
      }
      set((s) => ({
        diffVisible: dropScope(s.diffVisible),
        reviewModes: dropScope(s.reviewModes),
        loadedTexts: dropScope(s.loadedTexts),
        agentDiffCaptures: dropScope(s.agentDiffCaptures),
        agentDiffBases: dropScope(s.agentDiffBases),
        agentDiffEpochs: omitKey(s.agentDiffEpochs, reviewKey),
      }))
      return
    }
    const key = reviewKey
    const paths = (get().tabsByConversation[key] ?? []).map((t) => t.path)
    for (const path of paths) useHtmlEditStore.getState().forgetFile(path)
    const dropConversation = <T>(map: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(map).filter(([k]) => k !== key))
    set((s) => {
      return {
        tabsByConversation: dropConversation(s.tabsByConversation),
        activeByConversation: dropConversation(s.activeByConversation),
        closedTabsByConversation: dropConversation(s.closedTabsByConversation),
        drafts: omitKeys(s.drafts, paths),
        previewModes: omitKeys(s.previewModes, paths),
        externalChanges: omitKeys(s.externalChanges, paths),
        oversized: omitKeys(s.oversized, paths),
        diffVisible: dropConversation(s.diffVisible),
        reviewModes: dropConversation(s.reviewModes),
        loadedTexts: dropConversation(s.loadedTexts),
        agentDiffCaptures: dropConversation(s.agentDiffCaptures),
        agentDiffBases: dropConversation(s.agentDiffBases),
        agentDiffEpochs: dropConversation(s.agentDiffEpochs),
        revealTargets: omitKeys(s.revealTargets, paths),
        saveStates: omitKeys(s.saveStates, paths),
      }
    })
  },
    }),
    {
      name: 'pulsemind-preview-pane',
      // P0-4: persist open preview tabs + active path per conversation so a
      // window reload / restart restores the file surface. Drafts stay
      // in-memory (dirty edits are guarded on close instead of replayed).
      partialize: (s) => ({
        tabsByConversation: s.tabsByConversation,
        activeByConversation: s.activeByConversation,
      }) as PreviewPaneState,
    },
  ),
)

/** Set one path in the conversation's scoped map, keeping other conversations intact. */
function scopedSet<T>(map: ConversationScoped<T>, conversationId: string | null, path: string, value: T): ConversationScoped<T> {
  const key = convKey(conversationId)
  return { ...map, [key]: { ...(map[key] ?? {}), [path]: value } }
}

/** Remove one path from one conversation scope (no-op identity when absent). */
function scopedOmit<T>(map: ConversationScoped<T>, conversationId: string | null | undefined, path: string): ConversationScoped<T> {
  if (conversationId === undefined) {
    let changed = false
    const out: ConversationScoped<T> = {}
    for (const [k, scope] of Object.entries(map)) {
      if (!(path in scope)) {
        out[k] = scope
        continue
      }
      changed = true
      const next = omitKey(scope, path)
      if (Object.keys(next).length > 0) out[k] = next
    }
    return changed ? out : map
  }
  const key = convKey(conversationId)
  const scope = map[key]
  if (!scope || !(path in scope)) return map
  const next = omitKey(scope, path)
  const out = { ...map, [key]: next }
  if (Object.keys(next).length === 0) delete out[key]
  return out
}

/** Remove a batch of paths from one conversation scope (no-op identity when absent). */
function scopedOmitPaths<T>(map: ConversationScoped<T>, conversationId: string | null, paths: string[]): ConversationScoped<T> {
  const key = convKey(conversationId)
  const scope = map[key]
  if (!scope) return map
  let next = scope
  for (const path of paths) next = omitKey(next, path)
  if (next === scope) return map
  const out = { ...map, [key]: next }
  if (Object.keys(next).length === 0) delete out[key]
  return out
}

/** Copy of `map` without `key` (no-op identity when the key is absent). */
function omitKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map
  const next = { ...map }
  delete next[key]
  return next
}

/** Copy of `map` without every key in `keys`. */
function omitKeys<T>(map: Record<string, T>, keys: string[]): Record<string, T> {
  if (keys.length === 0) return map
  const next = { ...map }
  for (const k of keys) delete next[k]
  return next
}

/** Re-insert a conversation's tab list as most-recently-used, then prune
 *  beyond the LRU cap (insertion order = recency order). */
function touch(map: Record<string, PreviewTab[]>, key: string, tabs: PreviewTab[]): Record<string, PreviewTab[]> {
  return touchRecord(map, key, tabs, MAX_CONVERSATION_MAPS)
}

/** Entry point for chat-side previews (tool cards, file chips): resolves
 *  tool-relative paths against the on-screen conversation's workspace and
 *  opens in the active conversation's tab strip. An optional reveal target
 *  (PLAN-ide-linkage 1c) rides the same resolution — the store keys reveals
 *  by the RESOLVED path, so both producers must resolve identically. */
/** The workspace root a (possibly relative) path belongs to, among the
 *  current project's workspaces; null when none contains it. Longest matching
 *  root wins so nested workspaces attribute to themselves. */
export function workspaceRootForPath(rawPath: string): string | null {
  const s = usePreviewPaneStore.getState()
  const abs = resolvePreviewPath(rawPath, s.workspaceDir)
  const roots = s.workspaceDirs.length > 0 ? s.workspaceDirs : (s.workspaceDir ? [s.workspaceDir] : [])
  let hit: string | null = null
  for (const root of roots) {
    if (!root) continue
    const inside =
      abs === root || abs.startsWith(`${root}/`) || abs.startsWith(`${root}\\`)
    if (inside && (!hit || root.length > hit.length)) hit = root
  }
  return hit
}

export function openInPreviewPane(rawPath: string, reveal?: EditRevealTarget): void {
  const s = usePreviewPaneStore.getState()
  const abs = resolvePreviewPath(rawPath, s.workspaceDir)
  s.openFile(s.activeConversationId, abs)
  if (reveal) s.requestReveal(abs, reveal)
}
