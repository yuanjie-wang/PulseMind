// ── 工作区 tab (workbench): the conversation workspace's file tree ──
// One lazy DirectoryTree over the workspace dir: each expansion lists one
// level through util:list-dir, and clicking a file previews it beside this
// tree (previewPaneStore.openFile also brings the workbench up on this tab).
// The header carries the search box and 刷新 — the path lives in the address
// bar inside the preview column (WorkspacePane, 2026-10-30 layout ruling).
//
// Three things this view owes the user:
//   * the expansion state is cached per workspace dir in workspaceTreeStore —
//     WorkbenchPane unmounts this component on every tab switch, so anything
//     held in component state is gone by the time the user comes back;
//   * every row opens a context menu (2026-12-16 P0 右键四刀) carrying
//     查看 diff / 在系统中打开 / 打开文件位置 / 复制路径 / 重命名 / 删除.
//     The hover cluster now keeps only the diff button (filter mode) — the
//     three row buttons 在系统中打开 / 重命名 / 删除 were removed 2027-01-01
//     (user ruling: the context menu already covers them, and adding icons to
//     it makes the menu the single affordance). 删除 still asks first, being
//     the one action here that clicking again cannot undo. Clicks on the
//     remaining hover button must not also select or expand the row
//     (DirectoryTree's expandAction is 'click'), hence stopPropagation;
//     「在系统中打开」 is the folder's Finder entry point, added 2026-10-30: the
//     address bar now speaks for the previewed file only, so a folder that is
//     merely selected would otherwise have no way out of the app;
//   * 搜索 walks the whole workspace recursively (not just the loaded levels —
//     a filter over lazy levels would only ever search what happens to be
//     open), debounced, with the matched paths and their ancestors materialized
//     as a flat-by-comparison result tree, all levels expanded.
// Selection is controlled by the parent (WorkspacePane) so the tree rows and
// an agent-opened preview can highlight the same file.
// Rows the SESSION touched are painted (2026-10-28, user: 用不同颜色区分由本轮
// 会话新增或改变的文件): a file the conversation's tools created reads in
// --pm-ws-created, one they rewrote in --pm-ws-modified, and a folder takes its
// subtree's colour (any rewrite inside → modified, else created). The source is
// the engine's own ledger (sessionFileChangesStore ← `file_changes` event +
// the initial pull below), not mtimes — a build step or the user's editor
// touching a file is not "the session changed it". A created file's parent
// level is re-listed in place so the new row shows up without 刷新.
// Labels stay hardcoded Chinese — the pane's own convention
// (工作区/浏览器/工作计划).

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tree, Tooltip, Button, Input, Modal, message, Dropdown } from 'antd'
import type { MenuProps } from 'antd'
import { EmptyState } from '../common/EmptyState'
import { Skeleton } from '../common/Skeleton'
import type { DataNode, EventDataNode } from 'antd/es/tree'
import {
  CheckCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  DiffOutlined,
  EditOutlined,
  ExportOutlined,
  FileOutlined,
  FilterOutlined,
  FieldTimeOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { usePreviewPaneStore, openInPreviewPane, previewTabKey } from '../../stores/previewPaneStore'
import { useTranslation } from '../../i18n/useTranslation'
import { isDirty } from '../../stores/preview-edit'
import { basenameOfPath } from '../../../../shared/workspace-path'
import { useWorkspaceTreeStore, NO_EXPANDED_KEYS } from '../../stores/workspaceTreeStore'
import { loadedAncestor, parentDir, removeNode } from '../../stores/workspace-tree'
import { NO_FILE_CHANGES, useSessionFileChangesStore } from '../../stores/sessionFileChangesStore'
import { buildChangedFilesTree, fileChangeMarks, normalizeChangePath, sessionChangeTotals, turnChangeDelta, type ChangedFileNode } from '../../../../shared/agent-session/file-changes'
import { MAX_MATCHES, walkTreeSearch, type TreeSearchResult } from '../../../../shared/workspace-tree-search'
import type { SessionFileChange, SessionFileChangeKind } from '../../../../shared/agent-protocol'
import { VerifyPanel } from './VerifyPanel'
import { FILE_TREE_BASE_CSS } from './file-tree-style'

/** 刀一验证面板的入口旗标（2026-10-31 用户裁定「有点鸡肋，先隐藏让我再
 *  想想」）：false = 工具条按钮不渲染。strip/互斥/失败解析链全部保留在位，
 *  拨回 true 即恢复——不删代码，等用户想清楚去留。 */
const VERIFY_ENTRY_ENABLED = false

const { DirectoryTree } = Tree

/** Row CSS. Scoped to this tree: the base tree visuals (indent step, tight
 *  caret→icon gap, flexing title) live in FILE_TREE_BASE_CSS under `.pm-tree`
 *  — shared with the skill browser's tree (2026-11-28, PLAN-0.5.3 一; the
 *  trees carry both classes). Everything below is this view's own: the row
 *  layout, the hover actions and the session-change inks. */
const TREE_CSS = `
.pm-ws-row { position: relative; flex: 1; min-width: 0; display: flex; align-items: center; }
.pm-ws-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-ws-hit { background: var(--pm-warn-bg); border-radius: 2px; }
/* Session-change inks (see the header). On the name span, not the row: the
   selected row's grey wash and ink come from the theme's directoryNodeSelected*
   tokens on the wrapper, and the name keeps its colour on top of them the way
   an editor's explorer does. */
.pm-ws-name.pm-ws-created { color: var(--pm-ws-created); }
.pm-ws-name.pm-ws-modified { color: var(--pm-ws-modified); }
/* Hover actions are an OVERLAY, not a reservation (2026-10-31, user: 给按钮
   预留空间让名字提前截断很奇怪，有没有优化方案). Absolute at the row's right
   edge, they never consume layout width — the name rides the full row and
   only truncates when it genuinely hits the column edge, ~64px later than the
   reserved-block layout allowed. The 2026-10-30 no-reflow ruling survives in
   a stronger form: the name's geometry is constant across hover because the
   buttons float above it; what keeps them legible over the name's tail is the
   fade below, not reserved emptiness. */
.pm-ws-actions {
  position: absolute; right: 0; top: 50%; transform: translateY(-50%);
  display: flex; align-items: center; gap: 2px; visibility: hidden;
}
.pm-ws-tree .ant-tree-treenode:hover .pm-ws-actions,
.pm-ws-tree .ant-tree-treenode:focus-within .pm-ws-actions { visibility: visible; }
/* The fade mirrors the visibility toggle exactly (hover / focus-within): while
   the button floats, the name's tail dissolves before its left edge — the
   cluster now holds only the diff button (18px), so the gradient reaches full
   transparency at 18px and starts dissolving 34px earlier, a soft slope rather
   than a hard cut. Scoped through :has so a row with NO actions (the common
   case since 2027-01-01 removed the three row buttons) never fades its name.
   Paint-only: a mask changes no geometry, so the no-reflow check keeps
   measuring identical boxes. */
.pm-ws-tree .ant-tree-treenode:hover .pm-ws-row:has(.pm-ws-actions) .pm-ws-name,
.pm-ws-tree .ant-tree-treenode:focus-within .pm-ws-row:has(.pm-ws-actions) .pm-ws-name {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 52px), transparent calc(100% - 18px));
  mask-image: linear-gradient(to right, #000 calc(100% - 52px), transparent calc(100% - 18px));
}
.pm-ws-btn {
  width: 18px; height: 18px; padding: 0; border: none; border-radius: 4px;
  display: inline-flex; align-items: center; justify-content: center;
  background: transparent; color: var(--pm-graph-ink-dim); font-size: 11px; cursor: pointer;
}
/* The inks reuse the graph ladder's exact hexes (#8c8c8c/#595959): one role per
   value, and the dark column's counterparts come with them. */
.pm-ws-btn:hover { background: var(--pm-hover); color: var(--pm-graph-ink); }
/* The delete button deliberately keeps .pm-ws-btn's grey on hover — destructive
   actions are not painted red anywhere (buildAntdTheme scopes Button.colorError
   to the same grey). */
`

interface Props {
  conversationId: string | undefined
  /** The selected row, controlled by WorkspacePane (the address bar mirrors
   *  it; an agent-opened preview highlights itself through the same state). */
  selectedPath: string | null
  onSelectPath: (path: string | null) => void
  /** 沉浸窗口形态（WorkspacePane 传入）。2026-11-01 用户裁定「只有沉浸模式
   *  提供全量的编辑和操作能力，普通模式保持简洁」：工具条的「新建」只在
   *  沉浸形态渲染；工作台形态（缺省）不渲染。 */
  immersive?: boolean
}

interface WorkspaceEntry {
  name: string
  path: string
  isDir: boolean
}

/** A tree node keeps the listing entry it came from — the hover actions need
 *  the path and the kind, and rc-tree only hands `titleRender` the node. */
type WorkspaceNode = DataNode & { entry?: WorkspaceEntry }

function entryToNode(entry: WorkspaceEntry): WorkspaceNode {
  return entry.isDir ? { title: entry.name, key: entry.path, entry } : { title: entry.name, key: entry.path, entry, isLeaf: true }
}

/** A 「只看本会话改动」 synthetic row keeps the live tree's affordances by
 *  carrying a fabricated entry — same shape, real path (the hover actions and
 *  the marks ink all read it). */
function changedNode(node: ChangedFileNode): WorkspaceNode {
  const entry: WorkspaceEntry = { name: node.name, path: node.path, isDir: node.children != null }
  return entry.isDir
    ? { title: node.name, key: node.path, entry, children: node.children!.map(changedNode) }
    : { title: node.name, key: node.path, entry, isLeaf: true }
}

/** Replace one node's children (matched by key) anywhere in the loaded tree.
 *  A child that already had a loaded subtree KEEPS it: this is called both by
 *  the restore below and by rc-tree's `loadData`, and re-reading a level must
 *  not collapse the deeper folders the user still has open. */
function withChildren(nodes: WorkspaceNode[], key: React.Key, children: WorkspaceNode[]): WorkspaceNode[] {
  return nodes.map((node) => {
    if (node.key === key) return { ...node, children: keepSubtrees(node.children as WorkspaceNode[] | undefined, children) }
    return node.children ? { ...node, children: withChildren(node.children as WorkspaceNode[], key, children) } : node
  })
}

/** Look up a listed entry by path inside the loaded levels (新建's target-dir
 *  resolution: is the selected row a directory?). Unloaded levels answer
 *  null — the caller falls back to the path's parent. */
function findEntry(nodes: WorkspaceNode[], target: string): WorkspaceEntry | null {
  for (const node of nodes) {
    if (node.entry?.path === target) return node.entry
    if (node.children) {
      const hit = findEntry(node.children as WorkspaceNode[], target)
      if (hit) return hit
    }
  }
  return null
}

/** The fresh level, with each child's already-loaded children carried over. */
function keepSubtrees(prev: WorkspaceNode[] | undefined, next: WorkspaceNode[]): WorkspaceNode[] {
  if (!prev || prev.length === 0) return next
  const loaded = new Map(prev.map((n) => [String(n.key), n]))
  return next.map((n) => {
    const before = loaded.get(String(n.key))
    return before?.children ? { ...n, children: before.children } : n
  })
}

/** Whether `path` lives inside (or is) `root`, understanding both separators
 *  (tree keys are path.join output; Windows backslashes are real). */
function isUnderRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
}

/** The workspace root a path belongs to (longest matching root wins, so a
 *  nested workspace root is attributed to itself rather than its parent). */
function rootForPath(roots: string[], path: string): string | null {
  let hit: string | null = null
  for (const root of roots) {
    if (!isUnderRoot(path, root)) continue
    if (!hit || root.length > hit.length) hit = root
  }
  return hit
}

/** One level re-read in place — a workspace root (which has no node of its
 *  own; multi-workspace trees hold several roots' top levels side by side) or
 *  a nested dir — keeping every deeper subtree the user has open. */
function replaceLevel(entries: WorkspaceNode[], roots: string[], dir: string, level: WorkspaceEntry[]): WorkspaceNode[] {
  const children = level.map(entryToNode)
  if (roots.includes(dir)) {
    // Multi-root trees wrap each root in a synthetic node keyed by its path —
    // relisting the root replaces that wrapper's children in place.
    if (entries.some((n) => String(n.key) === dir)) return withChildren(entries, dir, children)
    const isOwn = (n: WorkspaceNode): boolean => isUnderRoot(String(n.key), dir)
    const replaced = keepSubtrees(entries.filter(isOwn), children)
    const firstIdx = entries.findIndex(isOwn)
    if (firstIdx < 0) return [...entries, ...replaced]
    const before = entries.slice(0, firstIdx)
    const after = entries.slice(firstIdx).filter((n) => !isOwn(n))
    return [...before, ...replaced, ...after]
  }
  return withChildren(entries, dir, children)
}

/** Multi-workspace root heading: each workspace root is wrapped in a
 *  non-interactive node (no row hover actions, so 删除/重命名 can never target
 *  the root itself) carrying its basename and muted full path. */
function RootTitle({ name, path }: { name: string; path: string }): React.ReactElement {
  return (
    <span
      title={path}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%', fontWeight: 600 }}
    >
      <FolderOpenOutlined style={{ fontSize: 12, color: 'var(--pm-text-muted)', flexShrink: 0 }} />
      <span style={{ flexShrink: 0 }}>{name}</span>
      <span
        style={{
          fontSize: 11,
          fontWeight: 400,
          color: 'var(--pm-text-faint)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {path}
      </span>
    </span>
  )
}

/** The tree column's whole-body states (no workspace / unreadable / empty /
 *  no search hits) on the shared EmptyState — compact, the column is narrow. */
function Hint({ text }: { text: string }): React.ReactElement {
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 16px' }}>
      <EmptyState compact title={text} />
    </div>
  )
}

/** Scroll shell that measures itself and hands the content the inner viewport
 *  height (2026-10-30 perf: 大项目目录树卡顿). rc-tree only virtualizes when
 *  `height` is set — without it EVERY expanded row is a real DOM node and every
 *  expand/select/ledger repaint walks them all. The tree renders only after
 *  the first measurement (a blank frame beats an unvirtualized first paint of
 *  a few thousand rows); the 12px is the wrapper's own vertical padding. */
function TreeScrollShell({ children }: { children: (viewportH: number) => React.ReactNode }): React.ReactElement {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const [h, setH] = useState(0)
  useEffect(() => {
    const el = shellRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <div ref={shellRef} className="auto-hide-scroll" style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: '6px 4px' }}>
      {children(Math.max(0, h - 12))}
    </div>
  )
}

/** git diff 文本的逐行着色（刀三）：+绿 −红 @@蓝，头行弱化。git 的 -U80 上下文
 *  原样展示，不做二次 diff 解析——行首前缀就是 git 自己的标记。 */
function DiffLines({ text }: { text: string }): React.ReactElement {
  return (
    <>
      {text.split('\n').map((line, i) => {
        const color =
          line.startsWith('+++') || line.startsWith('---')
            ? 'var(--pm-text-faint)'
            : line.startsWith('@@')
              ? 'var(--pm-link)'
              : line.startsWith('+')
                ? 'var(--pm-success)'
                : line.startsWith('-')
                  ? 'var(--pm-error)'
                  : undefined
        return (
          <div
            key={i}
            style={{
              color,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              fontSize: 11,
              lineHeight: 1.6,
              fontFamily: 'Menlo, Consolas, monospace',
            }}
          >
            {line || ' '}
          </div>
        )
      })}
    </>
  )
}

interface RowProps {
  entry: WorkspaceEntry
  highlight?: string
  /** The session-change ink for this row (file or folder), if any. */
  mark?: SessionFileChangeKind
  onDelete: (entry: WorkspaceEntry) => void
  /** Shell-open the row's path — files in their default app, folders in
   *  Finder (2026-10-30: the address bar's 📂 speaks for the previewed file
   *  alone, so this row context-menu entry is a folder's way out of the app). */
  onOpenOs: (entry: WorkspaceEntry) => void
  /** Rename-in-place (PLAN-project-ide 刀三): opens the name Modal. */
  onRename: (entry: WorkspaceEntry) => void
  /** The session-diff action (PLAN-ide-linkage 刀三): only handed down in
   *  「只看改动」 mode. Since 0.5.3 阶段 C 另一半 the button renders on rows
   *  whose ledger entry carries counts (`diffable`) — exactly the writes the
   *  ledger also recorded a diff segment for, created files included (their
   *  diff is the session's all-added hunk). Uncountable shapes (office
   *  export, script write, whole-file overwrite) stay button-less: nothing
   *  honest to show. */
  onDiff?: (entry: WorkspaceEntry) => void
  /** The row's ledger entry carries counts — the session-diff pull will have
   *  a segment to render. Undefined/absent = not diffable. */
  diffable?: boolean
}

/** The name with every case-insensitive hit of `highlight` painted; an empty
 *  highlight renders the plain name. */
function HighlightedName({ name, highlight }: { name: string; highlight?: string }): React.ReactElement {
  if (!highlight) return <>{name}</>
  const lower = name.toLowerCase()
  const needle = highlight.toLowerCase()
  const parts: React.ReactNode[] = []
  let at = 0
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, at)) {
    if (i > at) parts.push(name.slice(at, i))
    parts.push(
      <span key={i} className="pm-ws-hit">
        {name.slice(i, i + needle.length)}
      </span>,
    )
    at = i + needle.length
  }
  if (at < name.length) parts.push(name.slice(at))
  return <>{parts}</>
}

/** The hover actions are transient overlay affordances, so they must not take
 *  DOM focus: a focused button INSIDE a tree row meets the virtualized tree's
 *  row re-creation on the next expand, and that focus/restore interplay spins
 *  the renderer dry — a real user's next folder expand after clicking 在系统
 *  打开/删除/… hard-wedged the process (diagnosed 2026-11-01, exposed by the
 *  probe's first expand-after-os-click; the synthetic .click() and the hover
 *  alone are both innocent, only the mousedown-borne focus poisons).
 *  preventDefault on mousedown is the standard transient-toolbar pattern and
 *  leaves the click (and its stopPropagation) untouched. */
function noFocusSteal(e: React.MouseEvent): void {
  e.preventDefault()
}

/** One row's title: the name, then the hover actions. Rendered through
 *  `titleRender` so the handlers are always the current ones while the tree
 *  data stays plain data. */
function TreeRow({ entry, highlight, mark, onDelete, onOpenOs, onRename, onDiff, diffable }: RowProps): React.ReactElement {
  const { t } = useTranslation()
  // ── 行右键菜单（2026-12-16 P0 右键四刀）：三棵树（常驻/搜索/只看改动）
  // 共用同一个 titleRender，一处挂菜单全覆盖。上段 = 悬停钮同款四动作
  // （diff 沿用同一对门：仅改动模式 + diffable 行）；中段 = 复制路径 /
  // 打开文件位置——文件页签右键（WorkspaceTabStrip tabContextMenu）的两件
  // 标配，措辞同走 previewPane.* 两键，同一动作全 app 一句话。revealItem 的
  // stat 门在主进程，条目已被删会 throw → toast（静默失败 = 用户以为点了
  // 没按到，同 openInOs 的既有纪律）。
  // 2027-01-01 用户裁定：树行的 在系统中打开/重命名/删除 三个悬停钮撤掉，
  // 这三个功能已由本菜单覆盖——菜单补上图标成为唯一入口（与全 app 其余
  // 菜单同节奏），悬停簇只保留改动模式下的 diff 钮。
  const rowMenu: MenuProps = {
    items: [
      ...(onDiff && diffable
        ? [{ key: 'diff', label: t('workspaceTree.diffRowTitle'), icon: <DiffOutlined style={{ fontSize: 13 }} /> }]
        : []),
      { key: 'openOs', label: t('workspaceTree.openOs'), icon: <ExportOutlined style={{ fontSize: 13 }} /> },
      { key: 'reveal', label: t('previewPane.openFileLocation'), icon: <FolderOpenOutlined style={{ fontSize: 13 }} /> },
      { key: 'copyPath', label: t('previewPane.copyPath'), icon: <CopyOutlined style={{ fontSize: 13 }} /> },
      { type: 'divider' },
      { key: 'rename', label: t('workspaceTree.rename'), icon: <EditOutlined style={{ fontSize: 13 }} /> },
      { key: 'delete', label: t('workspaceTree.delete'), icon: <DeleteOutlined style={{ fontSize: 13 }} />, danger: true }
    ],
    onClick: ({ key, domEvent }) => {
      // The menu portals out of the row, but React events still bubble back
      // through the Dropdown wrapper to the tree node — without this guard a
      // menu click also selects/expands the row it belongs to (openOs's
      // openFolder must not listDir the folder it opened).
      domEvent.stopPropagation()
      switch (key) {
        case 'diff':
          onDiff?.(entry)
          break
        case 'openOs':
          onOpenOs(entry)
          break
        case 'reveal':
          window.electronAPI.revealItem(entry.path).catch((err: unknown) => {
            void message.error(err instanceof Error ? err.message : t('workspaceTree.openFailed'))
          })
          break
        case 'copyPath':
          void navigator.clipboard.writeText(entry.path).catch(() => {
            void message.error(t('common.copyFailed'))
          })
          break
        case 'rename':
          onRename(entry)
          break
        case 'delete':
          onDelete(entry)
          break
      }
    }
  }
  return (
    <Dropdown menu={rowMenu} trigger={['contextMenu']}>
    <span className="pm-ws-row" data-ws-path={entry.path}>
      <span className={mark ? `pm-ws-name pm-ws-${mark}` : 'pm-ws-name'} data-ws-mark={mark}>
        <HighlightedName name={entry.name} highlight={highlight} />
      </span>
      {/* 2027-01-01 用户裁定：在系统中打开 / 重命名 / 删除 三个悬停钮撤掉，
          功能已由行右键菜单覆盖。悬停簇只剩改动模式下的 diff 钮；整段条件
          渲染（不在 DOM 就没有 .pm-ws-actions），CSS 的 :has 守卫才不会让
          没有按钮的普通行白白淡出名字尾巴。 */}
      {onDiff && diffable && (
        <span className="pm-ws-actions">
          <Tooltip title={t('workspaceTree.diffRowTitle')}>
            <button
              type="button"
              className="pm-ws-btn"
              aria-label={t('workspaceTree.diffRowAria', { name: entry.name })}
              onMouseDown={noFocusSteal}
              onClick={(e) => {
                e.stopPropagation()
                onDiff(entry)
              }}
            >
              <DiffOutlined />
            </button>
          </Tooltip>
        </span>
      )}
    </span>
    </Dropdown>
  )
}

/** A deleted path has no file left to preview, so its tab goes with it — but a
 *  tab holding unsaved edits stays, keeping the draft (PLAN-preview-edit D10:
 *  edits are never discarded silently). */
function dropPreviewTab(conversationId: string | undefined, path: string): void {
  const pv = usePreviewPaneStore.getState()
  const open = pv.tabsByConversation[previewTabKey(conversationId)]?.some((t) => t.path === path)
  const draft = pv.drafts[path]
  if (open && !(draft && isDirty(draft))) pv.closeTab(conversationId ?? null, path)
}

// ── 搜索 (2026-10-25): a recursive name walk over the workspace. ──
// The walk is bounded — a runaway tree (node_modules under a project workspace)
// must not pin the renderer — and the result is pruned to matched entries plus
// the ancestor folders that reach them, every level expanded. The walk itself
// lives in shared/workspace-tree-search.ts so vitest can drive it against a
// fake listDir (the 2026-10-31 「漏」 fixes live there: matched directories
// are retained as leaves, dependency/VCS trees are skipped by name).
const SEARCH_DEBOUNCE_MS = 250

/** Session-created files re-list their parent level after this quiet window:
 *  a sub-agent scaffolding ten files fires ten ledger events in a burst, and
 *  one re-read per touched level is all the tree needs. */
const LIVE_RELIST_DEBOUNCE_MS = 300

export function WorkspaceTree({ conversationId, selectedPath, onSelectPath, immersive }: Props): React.ReactElement {
  const { t } = useTranslation()
  const workspaceDir = usePreviewPaneStore((s) => s.workspaceDir)
  const workspaceDirsStore = usePreviewPaneStore((s) => s.workspaceDirs)
  // Every root the tree covers (active workspace first, then the project's
  // other workspaces). Single-workspace projects collapse to [workspaceDir].
  const roots = useMemo(() => {
    const out: string[] = []
    for (const dir of [workspaceDir, ...workspaceDirsStore]) {
      if (dir && !out.includes(dir)) out.push(dir)
    }
    return out
  }, [workspaceDir, workspaceDirsStore])
  const rootsKey = roots.join('\u0000')
  const setWorkspaceExpanded = useWorkspaceTreeStore((s) => s.setExpanded)
  // Cached expansion for THIS root; NO_EXPANDED_KEYS is one shared array so the
  // prop's identity is stable (DirectoryTree re-syncs its internal state from
  // it, and a fresh [] per render would loop).
  const expandedKeys = useWorkspaceTreeStore((s) => (workspaceDir ? (s.expandedByDir[workspaceDir] ?? NO_EXPANDED_KEYS) : NO_EXPANDED_KEYS))
  const [tick, setTick] = useState(0)
  const [searchTick, setSearchTick] = useState(0)
  // Root listing, tagged with the request it answers: a switch or refresh bumps
  // reqKey and the render reads the state as "loading" until the matching
  // result lands — no state reset inside the effect to flap through.
  const reqKey = `${rootsKey}#${tick}`
  const [root, setRoot] = useState<{ key: string; entries: WorkspaceNode[]; failed: boolean } | null>(null)
  const current = root && root.key === reqKey ? root : null

  // ── 搜索: debounced query → recursive walk. The result carries its own
  // request tag too, so a query typed during an in-flight walk can never
  // render the previous walk's rows. ──
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const searching = debounced !== ''
  const [search, setSearch] = useState<{ key: string; result: TreeSearchResult } | null>(null)
  const searchReqKey = `${rootsKey}#${debounced}#${searchTick}`
  const searchCurrent = search && search.key === searchReqKey ? search.result : null

  // ── 只看本会话改动 (PLAN-ide-linkage 刀二) / 只看本轮改动 (2026-12-27 回合分桶) ──
  // A toggle, not a live-tree filter: the tree is lazy, so after a restart or
  // tab switch a changed file's ancestors may not be listed at all — filtering
  // loaded levels would silently miss rows. The synthetic tree is built from
  // the ledger alone (self-contained at any moment) and re-derives live as the
  // ledger grows.
  // 「只看本轮改动」用同一套合成树机制，数据源即着色用的 turnDelta
  // （`entries − turnStart`，引擎 prepareTurn 打标，file_turn_start 事件 /
  // getFileTurnStart 拉取 / 快照 fileTurnStart 三条路进 store）。两个过滤
  // 互斥——一次只看一个范围。基线缺席（无活跃引擎已上报）时 delta 为空，
  // 视图如实显示空，而不是把会话累计谎报成本轮。
  // 状态声明放在搜索 effect 之前：过滤态命中的是改动集内的子串过滤（见
  // visibleChanges），live 树 IPC 搜索要短路，effect 需要读 filterActive。
  const [onlyChanges, setOnlyChanges] = useState(false)
  const [onlyTurn, setOnlyTurn] = useState(false)
  const filterActive = onlyChanges || onlyTurn

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    // 过滤视图的搜索框只做改动集内的子串过滤（上面 visibleChanges），不走
    // live 树的 IPC 全文搜索——同一 query 两条通路各管各的视图。
    if (roots.length === 0 || filterActive || !debounced) {
      setSearch(null)
      return
    }
    let cancelled = false
    void (async (): Promise<void> => {
      const results = await Promise.all(
        roots.map((root) => walkTreeSearch(root, debounced, (dir) => window.electronAPI.listDir(dir))),
      )
      if (cancelled) return
      const expanded = results.flatMap((r) => r.expanded)
      let nodes: TreeSearchResult['nodes']
      if (roots.length > 1) {
        // Same root headings as the browsing tree, so hits from different
        // workspaces stay attributable. Roots with no hits are omitted.
        nodes = []
        roots.forEach((root, i) => {
          const part = results[i]
          if (!part || part.nodes.length === 0) return
          expanded.push(root)
          nodes.push({
            title: <RootTitle name={basenameOfPath(root) || root} path={root} />,
            key: root,
            isLeaf: false,
            children: part.nodes,
          } as unknown as TreeSearchResult['nodes'][number])
        })
      } else {
        nodes = results.flatMap((r) => r.nodes)
      }
      const result: TreeSearchResult = {
        nodes,
        expanded,
        truncated: results.some((r) => r.truncated),
      }
      setSearch({ key: searchReqKey, result })
    })()
    return () => {
      cancelled = true
    }
  }, [roots, debounced, searchReqKey, filterActive])

  useEffect(() => {
    if (roots.length === 0) return
    let cancelled = false
    // Restore the cached expansion (see workspaceTreeStore). rc-tree only calls
    // `loadData` for a node the user expands in THIS mount, so handing it the
    // cached keys would reopen the folders EMPTY and never fetch them — the
    // levels have to be read here. Parents come first (`sort` puts a prefix
    // before its children, which is the order the walk below needs), and a
    // level that vanished from disk is simply skipped. Multi-workspace roots
    // list side by side: each root's top-level entries are merged into one
    // keyed list (absolute paths are unique across roots).
    const restore = [...(useWorkspaceTreeStore.getState().expandedByDir[workspaceDir ?? roots[0]] ?? [])].sort()
    void (async (): Promise<void> => {
      const listed = await Promise.all(
        roots.map(async (root) => ({ root, res: await window.electronAPI.listDir(root) })),
      )
      if (cancelled) return
      let entries: WorkspaceNode[] = []
      if (roots.length > 1) {
        for (const item of listed) {
          const name = basenameOfPath(item.root) || item.root
          entries.push({
            title: <RootTitle name={name} path={item.root} />,
            key: item.root,
            isLeaf: false,
            children: item.res ? item.res.entries.map(entryToNode) : [],
          })
        }
      } else {
        for (const item of listed) {
          if (item.res) entries.push(...item.res.entries.map(entryToNode))
        }
      }
      for (const key of restore) {
        const level = await window.electronAPI.listDir(key)
        if (cancelled) return
        if (level) entries = withChildren(entries, key, level.entries.map(entryToNode))
      }
      setRoot({ key: reqKey, entries, failed: listed.every((item) => !item.res) })
    })()
    return () => {
      cancelled = true
    }
  }, [roots, workspaceDir, tick, reqKey])

  const loadData = useCallback(
    async (node: EventDataNode<DataNode>): Promise<void> => {
      const res = await window.electronAPI.listDir(String(node.key))
      if (!res) return
      const children = res.entries.map(entryToNode)
      setRoot((prev) => (prev && prev.key === reqKey ? { ...prev, entries: withChildren(prev.entries, node.key, children) } : prev))
    },
    [reqKey],
  )

  // ── Turn-change paint (2026-12-27, user「树是会话级而预览 diff 是轮次级，
  // 不一致」) ──
  // The ledger copy for THIS conversation; the paint map derives every row's
  // ink from the TURN delta (entries − turnStart) so the tree and the preview
  // review diff tell ONE story: last turn's created file no longer paints
  // green this turn, exactly as its preview shows no diff. Session-wide marks
  // remain one toggle away (只看本会话改动). NO_FILE_CHANGES keeps an
  // untouched conversation's memo input stable.
  const changes = useSessionFileChangesStore((s) => (conversationId ? s.byConversation[conversationId] : undefined)) ?? NO_FILE_CHANGES
  const turnStartRaw = useSessionFileChangesStore((s) => (conversationId ? s.turnStartByConversation[conversationId] : undefined))
  const turnDelta = useMemo(() => turnChangeDelta(changes, turnStartRaw ?? null), [changes, turnStartRaw])
  const marks = useMemo(() => {
    const map = new Map<string, SessionFileChangeKind>()
    for (const root of roots) {
      for (const [path, kind] of fileChangeMarks(turnDelta, root)) map.set(path, kind)
    }
    return map
  }, [turnDelta, roots])

  const activeChanges = onlyTurn ? turnDelta : changes
  // 过滤视图内的搜索框真实生效（2026-12-27 user「不用把搜索按钮隐藏」）：
  // 按规范化路径子串过滤，命中行的祖先目录由 buildChangedFilesTree 自带；
  // 汇总（totals）仍按 activeChanges 全集计（按视图取集，不随搜索词变——
  // 它是这个改动集的摘要，不是当前列表的行数）。
  const queryLower = query.trim().toLowerCase()
  const visibleChanges = useMemo(
    () => (filterActive && queryLower ? activeChanges.filter((c) => normalizeChangePath(c.path).toLowerCase().includes(queryLower)) : activeChanges),
    [filterActive, queryLower, activeChanges],
  )
  const changed = useMemo(() => {
    const nodes: ChangedFileNode[] = []
    const expanded: string[] = []
    for (const root of roots) {
      const part = buildChangedFilesTree(visibleChanges, root)
      nodes.push(...part.nodes)
      expanded.push(...part.expanded)
    }
    return { nodes, expanded }
  }, [visibleChanges, roots])
  const [filterExpanded, setFilterExpanded] = useState<string[] | null>(null)
  const changedNodes = useMemo(() => changed.nodes.map(changedNode), [changed])
  // 顶部那条汇总（0.5.3 阶段 C 半刀）：文件数 + 可计文件的 +/- 合计。
  // 旧形态用的是 `changed.nodes.length`，那是合成树的**顶层节点数**——有
  // 目录时一堆文件数成 1 个，与「N 个文件」的文案不符，这里顺手改准。
  const totals = useMemo(() => {
    const total = { files: 0, added: 0, removed: 0, counted: 0, unknown: 0 }
    for (const root of roots) {
      const part = sessionChangeTotals(activeChanges, root)
      total.files += part.files
      total.added += part.added
      total.removed += part.removed
      total.counted += part.counted
      total.unknown += part.unknown
    }
    return total
  }, [activeChanges, roots])
  // Rows whose ledger entry carries counts (0.5.3 阶段 C 另一半): the diff
  // button shows on exactly these — every countable write also recorded a
  // diff segment, so the button never opens a strip with nothing to render.
  const diffablePaths = useMemo(() => {
    const set = new Set<string>()
    for (const c of activeChanges) if (c.added !== undefined || c.removed !== undefined) set.add(normalizeChangePath(c.path))
    return set
  }, [activeChanges])

  // ── 改动 diff (PLAN-ide-linkage 刀三；0.5.3 阶段 C 另一半起会话优先) ──
  // A row's 「查看 diff」 pulls the ledger's session segment first (getFileDiff,
  // one file on demand — the counts-only event/snapshot ruling stays intact):
  // what the session itself wrote is the truthful answer to 「本次改动」, and it
  // works in a non-repo workspace and for created files. When no segment comes
  // back (engine reset race), a modified row falls back to the original
  // read-only git action (pathspec limited to that file, cwd = the workspace;
  // an empty diff means staged or moved back), a created row says so honestly.
  const [diffTarget, setDiffTarget] = useState<string | null>(null)
  const [diffState, setDiffState] = useState<{ kind: 'loading' | 'session' | 'repo' | 'nosession' | 'norepo' | 'empty' | 'error'; text: string } | null>(null)
  // ── 验证面板 (PLAN-project-ide 刀一) ──
  // The diff strip's sibling: ONE strip at a time — two half-height strips
  // would starve the tree they sit under. Every opener closes the other;
  // the verify button itself is hidden behind VERIFY_ENTRY_ENABLED (2026-10-31
  // user ruling: 「有点鸡肋，先隐藏让我再想想」) — the strip wiring stays.
  // （内容搜索 strip 已随其工具条入口退场，2026-11-01 用户裁定：全文搜索
  //  按钮两形态都去掉、普通模式保持简洁——该能力的唯一入口是沉浸左卡切换
  //  器（WorkspacePane 的 SearchPanel 整卡形态），树列底条不再保留。）
  const [verifyOpen, setVerifyOpen] = useState(false)
  const closeStrips = (): void => {
    setDiffTarget(null)
    setDiffState(null)
    setVerifyOpen(false)
  }
  const showDiff = async (entry: WorkspaceEntry): Promise<void> => {
    if (roots.length === 0) return
    const diffCwd = rootForPath(roots, entry.path) ?? workspaceDir ?? roots[0]
    setVerifyOpen(false)
    setDiffTarget(entry.path)
    setDiffState({ kind: 'loading', text: '' })
    // 会话 diff 优先：台账记的是本会话亲手写下的文本，对「本次改动」是比 git
    // 更诚实的答案——工作树后来被手改、非 git 工作区、created 行（无 git 历史
    // 可比）三者它都成立。按钮只挂在有计数（= 有段）的行上，这里的 null/异常
    // 是竞态兜底：modified 落回下面的 git 视角，created 如实告知。
    if (conversationId) {
      try {
        const seg = await window.electronAPI.agentSessionEngineCall(conversationId, 'getFileDiff', [entry.path])
        if (typeof seg === 'string' && seg.length > 0) {
          setDiffState({ kind: 'session', text: seg })
          return
        }
      } catch {
        /* no live session — fall through to the git view */
      }
      if (marks.get(entry.path) === 'created') {
        setDiffState({ kind: 'nosession', text: '' })
        return
      }
    }
    try {
      const res = await window.electronAPI.gitInvoke({ action: 'diff', cwd: diffCwd, files: [entry.path] })
      if (!res.ok) {
        setDiffState({ kind: 'error', text: res.error?.message ?? t('workspaceTree.diffFailed') })
        return
      }
      const data = res.data as { isRepo?: boolean; diff?: string } | undefined
      if (!data?.isRepo) {
        setDiffState({ kind: 'norepo', text: '' })
        return
      }
      const diff = data.diff ?? ''
      setDiffState(diff ? { kind: 'repo', text: diff } : { kind: 'empty', text: '' })
    } catch (err) {
      setDiffState({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }

  // Initial pull: the desktop mirror is built from events alone (it never
  // snapshots), so a tree mounted AFTER the writes — tab switch, window reload
  // — would start blank without asking main for the ledger. Re-runs on 刷新 so
  // the colours re-read with the disk. A conversation with no live session
  // (opened, never sent) has nothing to paint and the call simply fails.
  useEffect(() => {
    if (!conversationId) return
    let cancelled = false
    window.electronAPI
      .agentSessionEngineCall(conversationId, 'getFileChanges', [])
      .then((v) => {
        if (!cancelled && Array.isArray(v)) useSessionFileChangesStore.getState().set(conversationId, v as SessionFileChange[])
      })
      .catch(() => {
        /* no live session — nothing to paint */
      })
    // 回合基线同拍拉取（2026-12-27 回合分桶）：与 file_changes 的初始拉取同一
    // 理由——store 靠事件积累，树晚挂载时事件早过去了。引擎侧 hydrate 已把
    // 基线初始化为 entries，所以重启后的会话这里拿到的是「本轮为空」的诚实值。
    window.electronAPI
      .agentSessionEngineCall(conversationId, 'getFileTurnStart', [])
      .then((v) => {
        if (!cancelled && Array.isArray(v)) useSessionFileChangesStore.getState().setTurnStart(conversationId, v as SessionFileChange[])
      })
      .catch(() => {
        /* no live session — the turn view stays empty */
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, tick])

  // Live re-list: a file the session just CREATED is missing from the level
  // the tree already listed (rewrites need nothing — the row exists, only its
  // ink changes). Re-read the nearest loaded ancestor of each new file, in
  // place through setRoot, never through `tick`
  // (which remounts the tree: spinner, lost scroll). Entries handled for this
  // tree load are remembered so a later ledger event re-reads only what is
  // new; a fresh load (new reqKey) already reflects the disk and starts over.
  // `current` is read through a ref: it is what the setRoot below changes,
  // and a dep on it would cancel this effect's own batch mid-flight.
  const currentRef = useRef(current)
  useEffect(() => {
    currentRef.current = current
  }, [current])
  const relistedRef = useRef<{ key: string; seen: Set<string> }>({ key: '', seen: new Set() })
  useEffect(() => {
    if (roots.length === 0 || searching) return
    if (relistedRef.current.key !== reqKey) relistedRef.current = { key: reqKey, seen: new Set() }
    const seen = relistedRef.current.seen
    const fresh = changes.filter((c) => c.kind === 'created' && !seen.has(c.path))
    if (fresh.length === 0) return
    let cancelled = false
    const timer = setTimeout(async () => {
      const cur = currentRef.current
      // Still loading: the listing in flight is newer than any ledger entry,
      // so there is nothing to re-read — and nothing is marked seen, so the
      // entries are reconsidered on the next ledger event.
      if (!cur || cur.key !== reqKey) return
      const dirs = new Set<string>()
      for (const c of fresh) {
        seen.add(c.path)
        // Normalized like the paint map's keys: the ledger spells the model's
        // own segments (`./notes/a.md`), the tree's keys are path.join's.
        const normalized = normalizeChangePath(c.path)
        const root = rootForPath(roots, normalized)
        if (!root) continue
        const dir = loadedAncestor(cur.entries, root, parentDir(normalized))
        if (dir) dirs.add(dir)
      }
      for (const dir of dirs) {
        const level = await window.electronAPI.listDir(dir)
        if (cancelled) return
        if (level) setRoot((prev) => (prev && prev.key === reqKey ? { ...prev, entries: replaceLevel(prev.entries, roots, dir, level.entries) } : prev))
      }
    }, LIVE_RELIST_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [changes, roots, searching, reqKey])

  // Click = selection, and a file click also previews beside the tree
  // (openFile brings the workbench up on 工作区, so a click still opens the
  // pane when it was folded). Clicking the selected row again deselects; the
  // address bar falls back to the workspace root.
  const onSelect = (keys: React.Key[], info: { node: EventDataNode<DataNode> }): void => {
    const next = keys.length === 0 ? null : String(keys[0])
    onSelectPath(next)
    if (next && info.node.isLeaf) usePreviewPaneStore.getState().openFile(conversationId ?? null, next)
  }

  const onExpand = (keys: React.Key[]): void => {
    // The search result owns its expansion (always fully open); a collapse
    // there must not write into the browsing cache.
    if (searching || roots.length === 0) return
    setWorkspaceExpanded(workspaceDir ?? roots[0], keys.map(String))
  }

  /** The same executable-gated IPC the address bar's 📂 rides. That button
   *  only ever opens the previewed file now — a folder needs this row action. */
  const openInOs = (entry: WorkspaceEntry): void => {
    void window.electronAPI.openFolder(entry.path).catch((err: unknown) => {
      void message.error(err instanceof Error ? err.message : t('workspaceTree.openFailed'))
    })
  }

  const deleteEntry = async (entry: WorkspaceEntry): Promise<void> => {
    try {
      const res = await window.electronAPI.deletePath(entry.path)
      if (res && res.success === false) {
        void message.error(res.error || t('workspaceTree.deleteFailed'))
        return
      }
      // Take the row out of the loaded tree by hand instead of re-listing the
      // parent: the clicked node cannot be stale, and nothing else on screen
      // needs re-reading. The search result prunes the same way when one is
      // showing.
      setRoot((prev) => (prev && prev.key === reqKey ? { ...prev, entries: removeNode(prev.entries, entry.path) } : prev))
      setSearch((prev) => (prev ? { ...prev, result: { ...prev.result, nodes: removeNode(prev.result.nodes, entry.path) } } : prev))
      // The key must leave the expansion cache too, or the next mount would try
      // to re-expand a directory that no longer exists.
      useWorkspaceTreeStore.getState().dropDeleted(entry.path)
      dropPreviewTab(conversationId, entry.path)
      // The selection follows the row — UNLESS the preview still shows the
      // deleted file (a dirty draft keeps its tab alive): the address bar must
      // keep naming what is on screen. dropPreviewTab ran first, so a tab that
      // just closed is already reflected here.
      if (selectedPath === entry.path) {
        const key = previewTabKey(conversationId)
        const activePath = usePreviewPaneStore.getState().activeByConversation[key] ?? null
        if (activePath !== entry.path) onSelectPath(null)
      }
      void message.success(t('workspaceTree.deleted', { name: entry.name }))
    } catch (err) {
      void message.error(err instanceof Error ? err.message : t('workspaceTree.deleteFailed'))
    }
  }

  const requestDelete = (entry: WorkspaceEntry): void => {
    Modal.confirm({
      title: entry.isDir ? t('workspaceTree.deleteFolderTitle') : t('workspaceTree.deleteFileTitle'),
      content: entry.isDir
        ? t('workspaceTree.deleteFolderContent', { name: entry.name })
        : t('workspaceTree.deleteFileContent', { name: entry.name }),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => deleteEntry(entry),
    })
  }

  // ── 新建 / 重命名 (PLAN-project-ide 刀三) ──
  // 新建落在「选中目录」（选中行是目录就是它，是文件则其父目录），无选中 =
  // 根。重命名是单段名称操作：分隔符在主进程 svcRenamePath 拒，这里也先挡
  // 一道省一次往返。两者完成后重列受影响的一层——根走 tick 全量、子目录走
  // withChildren 原地替换（与 created 文件的实时重列同款，不走重挂）。
  const [createKind, setCreateKind] = useState<'file' | 'dir' | null>(null)
  const [createName, setCreateName] = useState('')
  const [renameTarget, setRenameTarget] = useState<WorkspaceEntry | null>(null)
  const [renameName, setRenameName] = useState('')

  const openCreate = (kind: 'file' | 'dir'): void => {
    setCreateKind(kind)
    setCreateName('')
  }

  /** The directory a 新建 lands in: the selected row's own dir, else the
   *  selected file's parent, else the workspace root. */
  const createTargetDir = (): string => {
    if (roots.length === 0) return ''
    if (selectedPath) {
      const entry = current ? findEntry(current.entries, selectedPath) : null
      if (entry?.isDir) return entry.path
      if (rootForPath(roots, selectedPath)) return parentDir(selectedPath)
    }
    return workspaceDir ?? roots[0]
  }

  /** Re-list ONE affected level in place through replaceLevel (root keeps
   *  loaded subtrees, a nested level swaps its children) — no `tick`, so no
   *  remount/spinner/lost scroll, the same discipline as the created-file
   *  re-list above. */
  const relistDir = async (dir: string): Promise<void> => {
    if (!dir || roots.length === 0) return
    const res = await window.electronAPI.listDir(dir)
    if (!res) return
    setRoot((prev) => (prev && prev.key === reqKey ? { ...prev, entries: replaceLevel(prev.entries, roots, dir, res.entries) } : prev))
  }

  const confirmCreate = async (): Promise<void> => {
    const kind = createKind
    const name = createName.trim()
    if (!kind || !name) return
    if (name.includes('/') || name.includes('\\')) {
      void message.error(t('workspaceTree.invalidName'))
      return
    }
    const dir = createTargetDir()
    const target = `${dir}/${name}`
    // 同名预检（2026-12-12 Nielsen 审查 P0-1）：writeFile 不带 expectContent 时
    // 主进程是无条件覆盖——输入一个已存在的文件名会把原文件清零还报「已创建」，
    // mkdir recursive 对已存在目录同样谎报成功。先 stat 拒掉，与 svcRenamePath
    // 的同名拒绝同一语义（想覆盖：删掉再建，两步都有确认）。
    const existing = await window.electronAPI.getFileStat(target)
    if (existing) {
      void message.error(
        existing.isDirectory
          ? t('workspaceTree.existsFolder', { name })
          : t('workspaceTree.existsFile', { name }),
      )
      return
    }
    try {
      if (kind === 'dir') {
        const res = await window.electronAPI.createDir(target)
        if (!res.success) {
          void message.error(res.error || t('workspaceTree.createFailed'))
          return
        }
        void message.success(t('workspaceTree.createdFolder', { name }))
      } else {
        // An empty-file create rides the preview-save write path: same guard,
        // and it materializes nested parents for free.
        const res = await window.electronAPI.writeFile({ filePath: target, content: '' })
        if (!res.success) {
          void message.error(res.error || t('workspaceTree.createFailed'))
          return
        }
        openInPreviewPane(target)
        void message.success(t('workspaceTree.createdFile', { name }))
      }
      setCreateKind(null)
      await relistDir(dir)
    } catch (err) {
      void message.error(err instanceof Error ? err.message : t('workspaceTree.createFailed'))
    }
  }

  const requestRename = (entry: WorkspaceEntry): void => {
    setRenameTarget(entry)
    setRenameName(entry.name)
  }

  const confirmRename = async (): Promise<void> => {
    const entry = renameTarget
    if (!entry) return
    const name = renameName.trim()
    if (!name || name === entry.name) {
      setRenameTarget(null)
      return
    }
    if (name.includes('/') || name.includes('\\')) {
      void message.error(t('workspaceTree.invalidName'))
      return
    }
    try {
      const res = await window.electronAPI.renamePath(entry.path, name)
      if (!res.success) {
        void message.error(res.error || t('workspaceTree.renameFailed'))
        return
      }
      const parent = parentDir(entry.path)
      setRenameTarget(null)
      // The old key leaves the expansion cache (a renamed DIR must not have its
      // children re-expanded onto a path that no longer exists), the open tab
      // follows the delete's semantics — a dirty draft keeps its tab — and the
      // selection moves to the new path so the highlight survives.
      useWorkspaceTreeStore.getState().dropDeleted(entry.path)
      dropPreviewTab(conversationId, entry.path)
      if (selectedPath === entry.path) onSelectPath(`${parent}/${name}`)
      await relistDir(parent)
      void message.success(t('workspaceTree.renamed', { name }))
    } catch (err) {
      void message.error(err instanceof Error ? err.message : t('workspaceTree.renameFailed'))
    }
  }

  const titleRender = (node: DataNode): React.ReactNode => {
    const entry = (node as WorkspaceNode).entry
    if (!entry) return node.title as React.ReactNode
    return (
      <TreeRow
        entry={entry}
        highlight={searching ? debounced : undefined}
        mark={marks.get(entry.path)}
        onDelete={requestDelete}
        onOpenOs={openInOs}
        onRename={requestRename}
        onDiff={filterActive ? showDiff : undefined}
        diffable={diffablePaths.has(entry.path)}
      />
    )
  }

  const refresh = () => {
    setTick((n) => n + 1)
    // An in-flight search re-runs too: 刷新 means re-read the disk, whatever
    // mode the tree is in.
    setSearchTick((n) => n + 1)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <style>{FILE_TREE_BASE_CSS}{TREE_CSS}</style>
      {/* Tree header: search + 过滤钮 + (沉浸形态)新建 + 刷新.
          The root path lives in the address bar. 过滤态搜索框常驻且真实生效
          （2026-12-27 user「不用把搜索按钮隐藏，然后展示统计信息」：在改动
          集里按名过滤）。统计信息**另起一行**（不占工具条宽度——user 实报
          放在搜索框旁会把搜索框挤扁），指向未过滤全集。全文搜索按钮已退场
          （2026-11-01 用户裁定，能力走沉浸左卡切换器），新建只在沉浸形态
          渲染（普通模式保持简洁）。 */}
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '4px 6px 4px 8px',
          borderBottom: '1px solid var(--pm-separator-faint)',
        }}
      >
        <Input
          size="small"
          aria-label={t('workspaceTree.searchAria')}
          placeholder={t('workspaceTree.searchPlaceholder')}
          prefix={<SearchOutlined style={{ fontSize: 11, color: 'var(--pm-text-quiet)' }} />}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          allowClear
          disabled={!workspaceDir}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Tooltip title={changes.length > 0 ? t('workspaceTree.onlyChangesOn', { count: changes.length }) : t('workspaceTree.onlyChangesOff')}>
          <Button
            type="text"
            size="small"
            aria-label={t('workspaceTree.onlyChangesAria')}
            icon={<FilterOutlined style={{ fontSize: 12, color: onlyChanges ? 'var(--pm-link)' : 'var(--pm-text-quiet)' }} />}
            disabled={!workspaceDir || changes.length === 0}
            onClick={() => {
              const next = !onlyChanges
              setOnlyChanges(next)
              if (next) setOnlyTurn(false)
              setFilterExpanded(null)
              if (next) {
                setQuery('')
                setSearch(null)
              } else {
                setDiffTarget(null)
                setDiffState(null)
              }
            }}
            style={{ width: 22, height: 22, minWidth: 22, padding: 0 }}
          />
        </Tooltip>
        <Tooltip title={turnDelta.length > 0 ? t('workspaceTree.onlyTurnOn', { count: turnDelta.length }) : t('workspaceTree.onlyTurnOff')}>
          <Button
            type="text"
            size="small"
            aria-label={t('workspaceTree.onlyTurnAria')}
            data-pm-only-turn=""
            icon={<FieldTimeOutlined style={{ fontSize: 12, color: onlyTurn ? 'var(--pm-link)' : 'var(--pm-text-quiet)' }} />}
            disabled={!workspaceDir || turnDelta.length === 0}
            onClick={() => {
              const next = !onlyTurn
              setOnlyTurn(next)
              if (next) setOnlyChanges(false)
              setFilterExpanded(null)
              if (next) {
                setQuery('')
                setSearch(null)
              } else {
                setDiffTarget(null)
                setDiffState(null)
              }
            }}
            style={{ width: 22, height: 22, minWidth: 22, padding: 0 }}
          />
        </Tooltip>
        {VERIFY_ENTRY_ENABLED && (
          <Tooltip title={t('workspaceTree.verifyTitle')}>
            <Button
              type="text"
              size="small"
              aria-label={t('workspaceTree.verifyAria')}
              icon={<CheckCircleOutlined style={{ fontSize: 12, color: verifyOpen ? 'var(--pm-link)' : 'var(--pm-text-quiet)' }} />}
              disabled={!workspaceDir}
              onClick={() => {
                const next = !verifyOpen
                if (next) closeStrips()
                setVerifyOpen(next)
              }}
              style={{ width: 22, height: 22, minWidth: 22, padding: 0 }}
            />
          </Tooltip>
        )}
        {immersive && (
          <Dropdown
            trigger={['click']}
            disabled={!workspaceDir}
            menu={{
              items: [
                { key: 'file', icon: <FileOutlined />, label: t('workspaceTree.newFile') },
                { key: 'dir', icon: <FolderOutlined />, label: t('workspaceTree.newFolder') },
              ],
              onClick: ({ key }) => openCreate(key === 'dir' ? 'dir' : 'file'),
            }}
          >
            <Tooltip title={t('workspaceTree.newTitle')}>
              <Button
                type="text"
                size="small"
                aria-label={t('workspaceTree.newAria')}
                icon={<PlusOutlined style={{ fontSize: 12, color: 'var(--pm-text-quiet)' }} />}
                disabled={!workspaceDir}
                style={{ width: 22, height: 22, minWidth: 22, padding: 0 }}
              />
            </Tooltip>
          </Dropdown>
        )}
        <Tooltip title={t('workspaceTree.refresh')}>
          <Button
            type="text"
            size="small"
            aria-label={t('workspaceTree.refresh')}
            icon={<ReloadOutlined style={{ fontSize: 12, color: 'var(--pm-text-quiet)' }} />}
            disabled={!workspaceDir}
            onClick={refresh}
            style={{ width: 22, height: 22, minWidth: 22, padding: 0 }}
          />
        </Tooltip>
      </div>

      {/* 过滤态统计行：独立一行（不挤搜索框），整行宽度可用；不可计行数带
          悬停说明。按视图取标签（本轮/本会话）。 */}
      {filterActive && (
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '3px 10px',
            borderBottom: '1px solid var(--pm-separator-faint)',
            fontSize: 11,
            lineHeight: '15px',
            color: 'var(--pm-text-muted)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          }}
        >
          <Tooltip
            title={
              totals.unknown > 0
                ? t('workspaceTree.changesTotalsUnknown', { count: totals.unknown, counted: totals.counted })
                : undefined
            }
          >
            <span data-pm-change-totals style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {`${t(onlyTurn ? 'workspaceTree.changesTotalsTurn' : 'workspaceTree.changesTotals', { files: totals.files })}${totals.counted > 0 ? ` · +${totals.added} −${totals.removed}` : ''}${totals.unknown > 0 ? ' *' : ''}`}
            </span>
          </Tooltip>
        </div>
      )}

      {!workspaceDir ? (
        <Hint text={t('workspaceTree.emptyNoWorkspace')} />
      ) : filterActive ? (
        changed.nodes.length === 0 ? (
          <Hint text={t('workspaceTree.emptyNoChanges')} />
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div className="auto-hide-scroll" style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: '6px 4px' }}>
              <DirectoryTree
                className="pm-ws-tree pm-tree"
                blockNode
                treeData={changedNodes}
                expandedKeys={filterExpanded ?? changed.expanded}
                onExpand={(keys) => setFilterExpanded(keys.map(String))}
                onSelect={onSelect}
                selectedKeys={selectedPath ? [selectedPath] : []}
                titleRender={titleRender}
                style={{ fontSize: 12 }}
              />
            </div>
            {/* The diff strip (刀三): a modified row's 查看 diff lands here —
                the tree keeps its height, the diff takes up to ~half below. */}
            {diffTarget && (
              <div
                data-ws-diff-panel
                style={{
                  flexShrink: 0,
                  maxHeight: '48%',
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  borderTop: '1px solid var(--pm-separator-faint)',
                  background: 'var(--pm-bg)',
                }}
              >
                <div
                  style={{
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 8px',
                    borderBottom: '1px solid var(--pm-separator-faint)',
                  }}
                >
                  <DiffOutlined style={{ fontSize: 11, color: 'var(--pm-text-quiet)', flexShrink: 0 }} />
                  {diffState?.kind === 'session' && (
                    <span
                      style={{
                        flexShrink: 0,
                        fontSize: 11,
                        lineHeight: '15px',
                        color: 'var(--pm-link)',
                        border: '1px solid var(--pm-link)',
                        borderRadius: 4,
                        padding: '0 4px',
                      }}
                    >
                      {t('workspaceTree.diffSessionBadge')}
                    </span>
                  )}
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 11,
                      color: 'var(--pm-text-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      direction: 'rtl',
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ direction: 'ltr', unicodeBidi: 'embed' }}>{diffTarget}</span>
                  </span>
                  <Tooltip title={t('workspaceTree.diffClose')}>
                    <button
                      type="button"
                      className="pm-ws-btn"
                      aria-label={t('workspaceTree.diffClose')}
                      onClick={() => {
                        setDiffTarget(null)
                        setDiffState(null)
                      }}
                    >
                      <CloseOutlined />
                    </button>
                  </Tooltip>
                </div>
                <div className="auto-hide-scroll" style={{ overflow: 'auto', minHeight: 0, padding: '6px 10px' }}>
                  {!diffState || diffState.kind === 'loading' ? (
                    <Skeleton lines={6} label={t('workspaceTree.diffLoading')} />
                  ) : diffState.kind === 'norepo' ? (
                    <div style={{ fontSize: 12, color: 'var(--pm-text-muted)', padding: '4px 0' }}>{t('workspaceTree.diffNoRepo')}</div>
                  ) : diffState.kind === 'empty' ? (
                    <div style={{ fontSize: 12, color: 'var(--pm-text-muted)', padding: '4px 0' }}>{t('workspaceTree.diffEmpty')}</div>
                  ) : diffState.kind === 'nosession' ? (
                    <div style={{ fontSize: 12, color: 'var(--pm-text-muted)', padding: '4px 0' }}>{t('workspaceTree.diffNoSession')}</div>
                  ) : diffState.kind === 'error' ? (
                    <div style={{ fontSize: 12, color: 'var(--pm-error)', padding: '4px 0', whiteSpace: 'pre-wrap' }}>{diffState.text}</div>
                  ) : (
                    <DiffLines text={diffState.text} />
                  )}
                </div>
              </div>
            )}
          </div>
        )
      ) : searching ? (
        !searchCurrent ? (
          <Skeleton variant="rows" rows={8} label={t('workspaceTree.searchLoading')} style={{ padding: '6px 4px' }} />
        ) : searchCurrent.nodes.length === 0 ? (
          <Hint text={t('workspaceTree.searchNoMatch')} />
        ) : (
          <div className="auto-hide-scroll" style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: '6px 4px' }}>
            <DirectoryTree
              className="pm-ws-tree pm-tree"
              blockNode
              treeData={searchCurrent.nodes}
              expandedKeys={searchCurrent.expanded}
              onSelect={onSelect}
              selectedKeys={selectedPath ? [selectedPath] : []}
              titleRender={titleRender}
              style={{ fontSize: 12 }}
            />
            {searchCurrent.truncated && (
              <div style={{ padding: '4px 12px', fontSize: 11, color: 'var(--pm-text-faint)' }}>{t('workspaceTree.searchTruncated', { count: MAX_MATCHES })}</div>
            )}
          </div>
        )
      ) : !current ? (
        <Skeleton variant="rows" rows={8} label={t('workspaceTree.searchLoading')} style={{ padding: '6px 4px' }} />
      ) : current.failed ? (
        <Hint text={t('workspaceTree.loadFailed')} />
      ) : current.entries.length === 0 ? (
        <Hint text={t('workspaceTree.emptyDir')} />
      ) : (
        <TreeScrollShell>
          {(viewportH) =>
            viewportH > 0 ? (
              <DirectoryTree
                key={reqKey}
                className="pm-ws-tree pm-tree"
                blockNode
                treeData={current.entries}
                height={viewportH}
                expandedKeys={expandedKeys}
                onExpand={onExpand}
                loadData={loadData}
                onSelect={onSelect}
                selectedKeys={selectedPath ? [selectedPath] : []}
                titleRender={titleRender}
                style={{ fontSize: 12 }}
              />
            ) : null
          }
        </TreeScrollShell>
      )}
      {/* The verify strip (PLAN-project-ide 刀一): tree-column bottom strip,
          sibling of the diff strip (mutually exclusive). Search mode hides it —
          the strip would squeeze the result list it sits under. */}
      {verifyOpen && !searching && workspaceDir != null && <VerifyPanel workspaceDir={workspaceDir} onClose={() => setVerifyOpen(false)} />}

      {/* 新建 / 重命名 Modals（PLAN-project-ide 刀三） */}
      <Modal
        title={createKind === 'dir' ? t('workspaceTree.createTitleFolder') : t('workspaceTree.createTitleFile')}
        open={createKind != null}
        okText={t('workspaceTree.createOk')}
        cancelText={t('common.cancel')}
        onCancel={() => setCreateKind(null)}
        onOk={() => void confirmCreate()}
        destroyOnClose
      >
        <Input
          aria-label={t('workspaceTree.createNameAria')}
          placeholder={t('workspaceTree.namePlaceholder')}
          value={createName}
          autoFocus
          onChange={(e) => setCreateName(e.target.value)}
          onPressEnter={() => void confirmCreate()}
        />
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--pm-text-muted)' }}>{t('workspaceTree.location', { path: createTargetDir() })}</div>
      </Modal>
      <Modal
        title={t('workspaceTree.renameTitle')}
        open={renameTarget != null}
        okText={t('workspaceTree.renameOk')}
        cancelText={t('common.cancel')}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void confirmRename()}
        destroyOnClose
      >
        <Input
          aria-label={t('workspaceTree.renameNameAria')}
          value={renameTarget ? renameName : ''}
          autoFocus
          onChange={(e) => setRenameName(e.target.value)}
          onPressEnter={() => void confirmRename()}
        />
      </Modal>
    </div>
  )
}
