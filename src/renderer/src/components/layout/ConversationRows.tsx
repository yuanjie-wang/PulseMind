// ── Shared sidebar conversation rows ──
// One row design for both sidebar history tabs (对话 and 项目): a single-line
// label with the relative time parked at its right edge, a reserved gutter for
// the task-status light, the pin indicator, an active highlight, and a swap on
// hover/active that hides the time and reveals the row menu (pin / rename /
// delete) with its rename modal. Tabs slice their slice of
// conversations and hand them here; rows sort pinned-first, then by recency,
// so the two tabs can never drift apart again. The 对话 tab additionally passes
// `groupByDate`, which wraps the rows in 置顶 / 今天 / 昨天 / 更早 sections
// (groupConversationsByDate below); the project tab keeps the flat order
// inside each project group.
//
// Each of those sections is a BLOCK for paging: the first 10 render, and a
// 显示更多 button under the block loads 10 more. 置顶除外 — the pin pool (and
// pinned rows in the project tab's flat list) render whole, because a pin
// hidden behind a button is a pin that failed.

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Dropdown, Input, Modal, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  EllipsisOutlined,
  ExportOutlined,
  FolderOpenOutlined,
  FullscreenOutlined,
  PushpinOutlined
} from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { CLOCK_TICK_MS, bucketDayByDate, describeRelativeTimeText, type DayBucket } from '../../utils/relative-time'
import { ConversationLightDot, ConversationLightDotStyle } from './ConversationLightDot'
import { ConversationInfoPanel } from './sidebar-info-panel'
import { hoverCardStyles, sidebarEdgeOffset } from '../common/hover-card'
import { PRESS_CLASS, PRESS_ROW_CLASS } from '../common/press'
import { useProjectStore } from '../../stores/projectStore'
import { useConvLightsStore } from '../../stores/convLightsStore'
import type { ConversationLight } from '../../hooks/useConversationEngine'
import type { ConversationListItem } from '../../types/conversation'

/** Gutter reserved for the task-status light, so titles line up whether or not one is lit. */
const STATUS_GUTTER_WIDTH = 10
/** Right slot holding the time / pin / menu swap at a fixed width, so the title
 *  never reflows when hover trades the time for the row menu. Sized for the
 *  pin plus the longest common relative time ("N分钟前"). */
const ACTION_SLOT_WIDTH = 72

/** Section header of a time group — the routine center's bucket-label recipe
 *  (11px grey small caps), so the app's two grouping surfaces read alike. */
const GROUP_HEADER_STYLE: React.CSSProperties = {
  fontSize: 11, color: 'var(--pm-text-muted)', fontWeight: 600,
  padding: '9px 8px 4px', textTransform: 'uppercase', letterSpacing: 0.3,
  userSelect: 'none'
}

const GROUP_LABEL_KEY: Record<ConversationDateGroup['bucket'], string> = {
  pinned: 'conversationSidebar.groupPinned',
  today: 'conversationSidebar.groupToday',
  yesterday: 'conversationSidebar.groupYesterday',
  earlier: 'conversationSidebar.groupEarlier'
}

/** First page of a block — and how much each 显示更多 click loads. Both tabs'
 *  blocks start at 10: 今天/昨天/更早 in the 对话 tab, each project's list in
 *  the project tab. The 置顶 block is outside the count (see header). */
export const CONVERSATION_PAGE_SIZE = 10

/** The block's 显示更多 row — rendered only while rows remain hidden. */
function ShowMoreBlock({
  blockKey,
  remaining,
  onMore
}: {
  blockKey: string
  remaining: number
  onMore: (blockKey: string) => void
}): React.ReactElement {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      className="conv-show-more"
      data-conv-more={blockKey}
      onClick={() => onMore(blockKey)}
    >
      {t('conversationSidebar.showMore', { count: remaining })}
    </button>
  )
}

interface ConversationRowsProps {
  conversations: ConversationListItem[]
  activeKey: string | undefined
  /** Per-conversation sidebar light, keyed by conversation id (statusToLight). */
  lights?: Record<string, ConversationLight>
  /** 每会话仍在跑的后台任务数（PLAN-background-tasks B）——灯槽里的小标记；
   *  状态灯亮着时让位（灯更紧急），只在灯未亮时画。 */
  backgroundCounts?: Record<string, number>
  /** Wrap the rows in 置顶 / 今天 / 昨天 / 更早 sections instead of one flat
   *  list. The 对话 tab turns this on; the project tab keeps the flat order. */
  groupByDate?: boolean
  onSelect: (key: string) => void
  onDelete: (key: string) => void
  onRename: (key: string, newLabel: string) => void
  onTogglePin: (key: string, pinned: boolean) => void
  /** Pop this conversation out into its own window (PLAN-conversation-popout).
   *  Optional: absent = the menu item is hidden (surfaces that predate the
   *  feature keep their three-item menu). */
  onPopout?: (key: string, label: string) => void
  /** Open the owning project's immersive window on this conversation. Only
   *  rendered for project conversations (projectId present); absent hides the
   *  item (the chats tab has no project rows to open). */
  onEnterImmersive?: (conv: ConversationListItem) => void
}

/** Pinned first, then most recently updated — the order both history tabs share
 *  (and the manage modal, so its rows read exactly like the list behind it). */
export function byPinnedThenRecency(a: ConversationListItem, b: ConversationListItem): number {
  if (a.pinned && !b.pinned) return -1
  if (!a.pinned && b.pinned) return 1
  return (b.updatedAt || '').localeCompare(a.updatedAt || '')
}

/** One rendered section: the 置顶 pin pool or a calendar-day bucket of the
 *  unpinned conversations. */
export interface ConversationDateGroup {
  bucket: 'pinned' | DayBucket
  items: ConversationListItem[]
}

/** Split the chats-tab list into the sections it renders. Pinning floats a
 *  conversation above every time bucket (its own leading group, or the pin's
 *  whole point is lost), the rest bucket by LOCAL calendar day of `updatedAt`
 *  — yesterday 23:59 stays 昨天 even one minute before midnight rolls it over.
 *  Within a group the shared pinned-then-recency order survives (recency, once
 *  the pins are pulled out); empty groups are omitted, so a quiet yesterday
 *  never paints a header with nothing under it. */
export function groupConversationsByDate(
  conversations: ConversationListItem[],
  now: number
): ConversationDateGroup[] {
  const byRecency = [...conversations].sort(byPinnedThenRecency)
  const pinned = byRecency.filter((c) => c.pinned)
  const buckets: Record<DayBucket, ConversationListItem[]> = { today: [], yesterday: [], earlier: [] }
  for (const conv of byRecency) {
    if (!conv.pinned) buckets[bucketDayByDate(conv.updatedAt, now)].push(conv)
  }
  const groups: ConversationDateGroup[] = []
  if (pinned.length > 0) groups.push({ bucket: 'pinned', items: pinned })
  // Object.keys iterates string keys in insertion order: today, yesterday, earlier.
  for (const bucket of Object.keys(buckets) as DayBucket[]) {
    if (buckets[bucket].length > 0) groups.push({ bucket, items: buckets[bucket] })
  }
  return groups
}

// The solid dots (color table + blink keyframes) moved into the shared
// ConversationLightDot — the immersive window's header conversation switcher
// renders the same dot, and one table keeps the two surfaces from drifting.

interface ConversationRowProps {
  /** The conversation's list key, re-declared so the row root can carry it as
   *  the `data-conv-row` probe hook (`key` is React's own, never a prop). */
  convKey: string
  label: string
  timeText: string | null
  active: boolean
  /** Owning project's display name (the hover panel's 所属项目 row); absent
   *  for loose conversations and while the project store is still loading. */
  projectName?: string
  /** Persisted message count from the last list load (hover panel). */
  messageCount?: number
  /** 会话创建时刻的相对描述（悬停面板的「首次活动」行）——与 timeText
   *  同一套模糊口径（刚 / N分钟前 / N小时前 / N天前，更早才落到日期）。 */
  firstActiveText?: string | null
  /** Per-conversation overrides for tests / non-store surfaces. When absent
   *  the row subscribes to the lights store by key (selector leaves). */
  lights?: Record<string, ConversationLight>
  backgroundCounts?: Record<string, number>
  pinned: boolean
  /** Pointer is over the row: reveal the row menu, hide the pin. */
  hovered: boolean
  /** The row's dropdown is open — keep the menu revealed together with it. */
  menuOpen: boolean
  menu: MenuProps
  /** Roving tabindex: exactly one row in the list is a Tab stop. */
  tabStop: boolean
  /** 该会话的最后活跃时刻（epoch ms 或 ISO 串）：行挂载时判断「10s 内活跃」
   *  才播入场短升，历史水合（启动、切 tab 重挂）不动画（手感批次 D）。 */
  updatedAtMs?: string | number
  /** 确认删除后、真删除前的收拢动画窗：行播 220ms 收拢，onDelete 由宿主
   *  延迟到动画完才调（手感批次 D）。 */
  removing?: boolean
  onSelect: () => void
  onHover: (hovered: boolean) => void
  onMenuOpenChange: (open: boolean) => void
  /** Double-click on the title (and F2 while focused) opens the rename modal. */
  onStartRename: () => void
  /** Keeps the roving Tab stop on whichever row the pointer/keyboard landed on. */
  onFocus: () => void
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
}

/** One conversation row: status gutter, single-line label with the relative
 *  time at its right, and a hover swap to the row menu. Pure presentation. */
const ConversationRow = React.memo(function ConversationRow({
  convKey,
  label,
  timeText,
  active,
  projectName,
  messageCount,
  firstActiveText,
  lights,
  backgroundCounts,
  pinned,
  hovered,
  menuOpen,
  menu,
  tabStop,
  updatedAtMs,
  removing,
  onSelect,
  onHover,
  onMenuOpenChange,
  onStartRename,
  onFocus,
  onKeyDown
}: ConversationRowProps): React.ReactElement {
  const { t } = useTranslation()
  // Keyed selector leaves: a light flip only re-renders the row whose key
  // changed, never the whole sidebar list.
  const storeLight = useConvLightsStore((s) => s.convLights[convKey] ?? null)
  const storeBackgroundCount = useConvLightsStore((s) => s.bgRunningCounts[convKey] ?? 0)
  const light = lights ? (lights[convKey] ?? null) : storeLight
  const backgroundCount = backgroundCounts ? (backgroundCounts[convKey] ?? 0) : storeBackgroundCount
  // 入场动画的一次性判定：挂载时会话 10s 内活跃才播短升——历史水合不动画，
  // 与 motion.tsx 的水合原则一致。惰性初始化只读一次时钟（useAnimatedNumber
  // 同纪律），严格模式双跑无害。
  const [enterOnMount] = useState(() => {
    const ms = typeof updatedAtMs === 'number' ? updatedAtMs : updatedAtMs != null ? Date.parse(updatedAtMs) : NaN
    return Number.isFinite(ms) && Date.now() - ms <= 10_000
  })
  // The active row gets the same treatment as hover: time hidden, row menu
  // revealed — the selected conversation always offers its actions.
  const revealMenu = hovered || menuOpen || active
  // 侧栏悬停面板的边界对齐（2026-12-18）：面板左缘贴住 Sider 右缘，而不是
  // 贴在标题 span 右缘（那会压住行尾操作槽和侧栏边缘）。宽度可拖，故在行
  // 悬停时现量：`sidebarEdgeOffset` 返回从标题右缘到 Sider 右缘的差值，
  // 作为 placement="right" 的 align offset（antd 默认 4px 间隙被它替换，
  // 贴齐=0）。无 Sider 时返回 null，交回 antd 默认对齐。
  const panelAnchorRef = useRef<HTMLSpanElement>(null)
  const [panelOffsetX, setPanelOffsetX] = useState<number | null>(null)
  const measurePanelOffset = (): void => {
    const next = sidebarEdgeOffset(panelAnchorRef.current)
    setPanelOffsetX((prev) => (prev === next ? prev : next))
  }
  return (
    <Dropdown menu={menu} trigger={['contextMenu']}>
      <div
        data-conv-row={convKey}
        role="button"
        aria-current={active || undefined}
        tabIndex={tabStop ? 0 : -1}
        onClick={onSelect}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        className={`${PRESS_ROW_CLASS}${enterOnMount ? ' pm-row-enter' : ''}${removing ? ' pm-row-removing' : ''}`}
        onMouseEnter={() => { onHover(true); measurePanelOffset() }}
        onMouseLeave={() => onHover(false)}
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          padding: '5px 8px', marginBottom: 2, borderRadius: 6, cursor: 'pointer', userSelect: 'none',
          transition: 'background 0.2s, filter 0.12s ease, opacity 0.12s ease',
          background: active ? 'var(--pm-hover-strong)' : hovered ? 'var(--pm-hover)' : 'transparent'
        }}
      >
      {/* The light sits in a reserved gutter rather than in the flow, so a running task
          never shifts the title sideways. One dot shape for every state; only the
          running dot animates (user ruling 2026-09-30: the ring read badly — a slow
          opacity blink on the link-blue dot instead, same 6px as the rest). */}
      <span style={{ width: STATUS_GUTTER_WIDTH, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
        {light && <ConversationLightDot light={light} />}
        {/* 后台运行中标记（PLAN-background-tasks B）：灯未亮时灯槽画它——灯更
            紧急，亮着就让位。数字即仍在跑的后台任务数。 */}
        {!light && backgroundCount > 0 && (
          <span
            data-bg-running={convKey}
            title={t('conversationSidebar.bgRunning', { count: backgroundCount })}
            style={{
              fontSize: 11, lineHeight: '14px', fontWeight: 600, color: 'var(--pm-link)',
              fontVariantNumeric: 'tabular-nums', userSelect: 'none',
            }}
          >
            {backgroundCount}
          </span>
        )}
      </span>
      {/* Hover info panel (2026-12-04): attached to the TITLE span, not the
          row — the row's right slot turns into the ⋯ menu on hover, and a
          row-wide tooltip would pop while the pointer travelled there.
          Placement right (2026-12-18): open into the main interaction area
          instead of above the row, so the card overlays the chat column. */}
      <Tooltip
        title={
          <ConversationInfoPanel
            label={label}
            projectName={projectName}
            light={light}
            messageCount={messageCount}
            firstActiveText={firstActiveText}
            lastActiveText={timeText}
          />
        }
        placement="right"
        mouseEnterDelay={1}
        arrow={false}
        align={panelOffsetX == null ? undefined : { offset: [panelOffsetX, 0] }}
        styles={hoverCardStyles(420)}
      >
        <span
          ref={panelAnchorRef}
          onDoubleClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onStartRename()
          }}
          style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--pm-row-ink)', fontSize: 14, lineHeight: '20px' }}
        >
          {label}
        </span>
      </Tooltip>
      {/* Idle: the relative time (plus the pin for pinned rows) at the row's right.
          Hover or active: the time hides and the row menu takes the slot. The slot
          keeps a fixed width and height across the swap so the row never reflows
          or grows. */}
      <span style={{ width: ACTION_SLOT_WIDTH, height: 20, flexShrink: 0, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 4 }}>
        {revealMenu ? (
          <Dropdown open={menuOpen} onOpenChange={onMenuOpenChange} menu={menu} trigger={['hover']}>
            <span
              className={PRESS_CLASS}
              onClick={(e) => e.stopPropagation()}
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, borderRadius: 4, color: 'var(--pm-text-muted)', fontSize: 14, cursor: 'pointer' }}
            >
              <EllipsisOutlined />
            </span>
          </Dropdown>
        ) : (
          <>
            {pinned && <PushpinOutlined style={{ fontSize: 13, color: 'var(--pm-text-faint)', flexShrink: 0 }} />}
            {timeText && (
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--pm-text-muted)', fontSize: 11, lineHeight: '15px' }}>
                {timeText}
              </span>
            )}
          </>
        )}
      </span>
      </div>
    </Dropdown>
  )
})

function ConversationRows({
  conversations,
  activeKey,
  lights,
  backgroundCounts,
  groupByDate = false,
  onSelect,
  onDelete,
  onRename,
  onTogglePin,
  onPopout,
  onEnterImmersive
}: ConversationRowsProps): React.ReactElement {
  const { t } = useTranslation()
  // Destructive action guard: deleting is irreversible from the UI, so the row
  // menu asks once (same modal.confirm recipe as the other destructive paths).
  const { modal } = AntdApp.useApp()
  // Project display names for the hover panel. The project tab's own list
  // reloads the store; the chats tab only shows loose rows, which have no
  // project to name.
  const projects = useProjectStore((s) => s.projects)
  // "Now" is an input to the rendered times, so tick it to keep them current.
  const [now, setNow] = useState(() => Date.now())
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null)
  const [renamingKey, setRenamingKey] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  // Roving tabindex: the row that owns Tab / the last keyboard move. Falls back
  // to the active conversation, then the first row, whenever the key leaves
  // the list (deleted row, tab switch).
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  // Per-block visible count, keyed by block (bucket name, or 'flat' for the
  // project tab's one list). Absent = the first page. Local to this mount: a
  // tab switch or a collapsed project group starts back at 10, like the rest
  // of the list's transient state (collapsedIds).
  const [limits, setLimits] = useState<Record<string, number>>({})
  // 确认删除后、真删除前的收拢动画窗（手感批次 D）：行先播 220ms 收拢，
  // 动画完 onDelete 才落地——瞬间消失读作「闪一下没了」，收拢读作退场。
  const [removingKeys, setRemovingKeys] = useState<ReadonlySet<string>>(new Set())
  const showMore = (blockKey: string): void =>
    setLimits((prev) => ({ ...prev, [blockKey]: (prev[blockKey] ?? CONVERSATION_PAGE_SIZE) + CONVERSATION_PAGE_SIZE }))

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  const sorted = useMemo(() => [...conversations].sort(byPinnedThenRecency), [conversations])
  const presentKeys = useMemo(() => new Set(conversations.map((c) => c.key)), [conversations])
  const tabStopKey =
    focusKey && presentKeys.has(focusKey)
      ? focusKey
      : activeKey && presentKeys.has(activeKey)
        ? activeKey
        : sorted[0]?.key ?? null

  // Keep the selected conversation in view — the palette / search can hand us
  // a key that sits far below the current scroll position, and an active row
  // that isn't visible reads as "nothing happened".
  useEffect(() => {
    if (!activeKey) return
    const raf = requestAnimationFrame(() => {
      const target = Array.from(
        listRef.current?.querySelectorAll<HTMLElement>('[data-conv-row]') ?? []
      ).find((row) => row.dataset.convRow === activeKey)
      target?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(raf)
  }, [activeKey])

  // Arrow keys walk the rows in DOM order (across day groups too); Enter opens,
  // F2 renames — the keyboard twin of the pointer gestures below.
  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-conv-row]') ?? [])
    if (rows.length === 0) return
    e.preventDefault()
    const current = rows.indexOf(document.activeElement as HTMLElement)
    const next =
      current < 0
        ? e.key === 'ArrowDown' ? 0 : rows.length - 1
        : Math.max(0, Math.min(rows.length - 1, current + (e.key === 'ArrowDown' ? 1 : -1)))
    rows[next].focus()
    setFocusKey(rows[next].dataset.convRow ?? null)
  }

  const confirmDelete = (conv: ConversationListItem): void => {
    // 运行灯亮着就把后果点名（2026-12-12 Nielsen P2）：删除会立即中止运行中的
    // 任务——这个代价不该只靠用户自己把灯和确认框对上号。
    const running = (lights ? lights[conv.key] : useConvLightsStore.getState().convLights[conv.key]) === 'running'
    modal.confirm({
      title: t('conversationSidebar.deleteTitle'),
      content: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span>{t('conversationSidebar.deleteContent', { label: conv.label })}</span>
          {running && <span>{t('conversationSidebar.deleteRunningContent')}</span>}
        </div>
      ),
      okText: t('conversationSidebar.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => {
        setRemovingKeys((prev) => new Set(prev).add(conv.key))
        window.setTimeout(() => onDelete(conv.key), 220)
      }
    })
  }

  // 打开该会话的工作区目录：工作区路径现查 DB（新建会话的列表条目可能还没
  // 带上 workspaceDir），不盲目 mkdir——mint 出来但从未使用的目录、或已删除
  // 的悬空 worktree 路径都可能在磁盘上不存在，缺失时给出明确提示。
  const openWorkspace = async (conv: ConversationListItem): Promise<void> => {
    try {
      const dir = await window.electronAPI.getConversationWorkspaceDir(conv.key)
      if (!dir) {
        notify.info(t('conversationSidebar.openWorkspaceMissing'))
        return
      }
      const stat = await window.electronAPI.getFileStat(dir)
      if (!stat || !stat.isDirectory) {
        notify.info(t('conversationSidebar.openWorkspaceMissing'))
        return
      }
      await window.electronAPI.openFolder(dir)
    } catch (err) {
      notifyFailure('conversationSidebar.openWorkspace', err, t('conversationSidebar.openWorkspaceFailed'))
    }
  }

  const menuFor = (conv: ConversationListItem): MenuProps => ({
    items: [
      ...(onEnterImmersive && conv.projectId ? [{
        label: t('appLayout.enterImmersive'),
        icon: <FullscreenOutlined />,
        key: 'immersive',
        onClick: () => { setOpenMenuKey(null); onEnterImmersive(conv) }
      }] : []),
      ...(onPopout ? [{
        label: t('conversationSidebar.popOut'),
        icon: <ExportOutlined />,
        key: 'popout',
        onClick: () => { setOpenMenuKey(null); onPopout(conv.key, conv.label) }
      }] : []),
      {
        label: t('conversationSidebar.openWorkspace'),
        icon: <FolderOpenOutlined />,
        key: 'openWorkspace',
        onClick: () => { setOpenMenuKey(null); void openWorkspace(conv) }
      },
      {
        label: t(conv.pinned ? 'conversationSidebar.unpin' : 'conversationSidebar.pin'),
        icon: <PushpinOutlined />,
        key: 'pin',
        onClick: () => { setOpenMenuKey(null); onTogglePin(conv.key, !conv.pinned) }
      },
      {
        label: t('conversationSidebar.rename'),
        icon: <EditOutlined />,
        key: 'rename',
        onClick: () => { setOpenMenuKey(null); setRenamingKey(conv.key); setRenameValue(conv.label) }
      },
      {
        label: t('conversationSidebar.delete'),
        icon: <DeleteOutlined />,
        key: 'delete',
        danger: true,
        onClick: () => { setOpenMenuKey(null); confirmDelete(conv) }
      }
    ]
  })

  const handleRenameOk = () => {
    if (renamingKey && renameValue.trim()) {
      onRename(renamingKey, renameValue.trim())
    }
    setRenamingKey(null)
    setRenameValue('')
  }

  const handleRenameCancel = () => {
    setRenamingKey(null)
    setRenameValue('')
  }

  const renderRow = (conv: ConversationListItem): React.ReactElement => (
    <ConversationRow
      key={conv.key}
      convKey={conv.key}
      label={conv.label}
      timeText={describeRelativeTimeText(conv.updatedAt, now, t)}
      updatedAtMs={conv.updatedAt}
      removing={removingKeys.has(conv.key)}
      firstActiveText={describeRelativeTimeText(conv.createdAt, now, t)}
      active={conv.key === activeKey}
      projectName={conv.projectId ? projects.find((p) => p.id === conv.projectId)?.name : undefined}
      messageCount={conv.messageCount}
      lights={lights}
      backgroundCounts={backgroundCounts}
      pinned={!!conv.pinned}
      hovered={hoveredKey === conv.key}
      menuOpen={openMenuKey === conv.key}
      menu={menuFor(conv)}
      tabStop={conv.key === tabStopKey}
      onSelect={() => onSelect(conv.key)}
      onHover={(on) => setHoveredKey(on ? conv.key : null)}
      onMenuOpenChange={(open) => setOpenMenuKey(open ? conv.key : null)}
      onStartRename={() => { setRenamingKey(conv.key); setRenameValue(conv.label) }}
      onFocus={() => setFocusKey(conv.key)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(conv.key)
        } else if (e.key === 'F2') {
          e.preventDefault()
          setRenamingKey(conv.key)
          setRenameValue(conv.label)
        }
      }}
    />
  )

  // The chats tab renders sections (置顶 → 今天 → 昨天 → 更早, empties dropped);
  // the project tab keeps the one flat pinned-first list. Both read the same
  // ticking `now`, so a conversation re-buckets within a minute of midnight.
  const groups = groupByDate ? groupConversationsByDate(conversations, now) : null

  // The project tab's flat list pages too: pins render whole, the unpinned
  // tail takes the first page (置顶除外 — same rule as the pin group above).
  const flatLimit = limits.flat ?? CONVERSATION_PAGE_SIZE
  const flatRest = sorted.filter((c) => !c.pinned)
  const flatVisible = flatRest.slice(0, flatLimit)

  return (
    <div ref={listRef} onKeyDown={handleListKeyDown}>
      <ConversationLightDotStyle />
      <style>{`
        .conv-show-more {
          display: block; width: 100%; text-align: left;
          border: none; background: transparent; cursor: pointer;
          font: inherit; font-size: 12px; color: var(--pm-text-muted);
          /* Aligned with the rows above (10px gutter + 6px gap + 8px pad). */
          padding: 4px 8px 4px 24px; margin-bottom: 2px; border-radius: 6px;
        }
        .conv-show-more:hover { color: var(--pm-ink); background: var(--pm-hover); }
        /* ── 行的进出场（手感批次 D）── */
        /* 收拢退场：确认删除后行播 220ms 收拢，动画完宿主才调真删除。
           max-height 是上限，from 32px ≈ 行自然高 30px + 余量——from 帧
           不改变静止渲染，收拢几乎立即开始。keyframes 覆盖内联 padding/
           margin（animation 优先于内联 style），行高在此场景恒 30px。 */
        @keyframes pm-row-collapse {
          from { max-height: 32px; opacity: 1; padding-top: 5px; padding-bottom: 5px; margin-bottom: 2px; }
          to { max-height: 0; opacity: 0; padding-top: 0; padding-bottom: 0; margin-bottom: 0; }
        }
        .pm-row-removing { animation: pm-row-collapse 0.22s ease-in forwards; overflow: hidden; pointer-events: none; }
        /* 新会话行入场：只在「行挂载时会话 10s 内活跃」时播一次短升；历史
           水合（启动、切 tab 重挂）不动画——motion.tsx 的水合原则。 */
        @keyframes pm-row-enter { from { opacity: 0; transform: translateY(3px); } }
        .pm-row-enter { animation: pm-row-enter 0.18s ease-out; }
        @media (prefers-reduced-motion: reduce) {
          .pm-row-removing, .pm-row-enter { animation-duration: 0.01ms; }
        }
      `}</style>
      {groups
        ? groups.map((group) => {
          // 置顶除外: the pin pool renders whole; a day bucket pages at 10.
          const limit = group.bucket === 'pinned' ? group.items.length : limits[group.bucket] ?? CONVERSATION_PAGE_SIZE
          const items = group.items.slice(0, limit)
          const remaining = group.items.length - items.length
          return (
            <div key={group.bucket}>
              <div data-conv-group={group.bucket} style={GROUP_HEADER_STYLE}>
                {t(GROUP_LABEL_KEY[group.bucket])}
              </div>
              {items.map(renderRow)}
              {remaining > 0 && (
                <ShowMoreBlock blockKey={group.bucket} remaining={remaining} onMore={showMore} />
              )}
            </div>
          )
        })
        : (
          <>
            {sorted.filter((c) => c.pinned).map(renderRow)}
            {flatVisible.map(renderRow)}
            {flatRest.length - flatVisible.length > 0 && (
              <ShowMoreBlock
                blockKey="flat"
                remaining={flatRest.length - flatVisible.length}
                onMore={showMore}
              />
            )}
          </>
        )}
      <Modal
        title={t('conversationSidebar.renameTitle')}
        open={renamingKey !== null}
        onOk={handleRenameOk}
        onCancel={handleRenameCancel}
      >
        <Input
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          placeholder={t('conversationSidebar.renamePlaceholder')}
          onPressEnter={handleRenameOk}
          // Select the whole name so typing replaces it, the way every rename
          // dialog does: autoFocus alone parks a caret and makes the user
          // Cmd+A first.
          onFocus={(e) => e.currentTarget.select()}
          autoFocus
        />
      </Modal>
    </div>
  )
}

export default React.memo(ConversationRows)
