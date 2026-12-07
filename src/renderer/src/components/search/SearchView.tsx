// ── Search center ──
// One entry point for the app's four content stores: conversation titles, message
// bodies, memories (FTS5) and knowledge (FTS5 with fallbacks). Every store is queried
// independently, so one failing store still leaves the other groups usable.

import React, { useEffect, useRef, useState } from 'react'
import { Input } from 'antd'
import { SearchOutlined, DatabaseOutlined, MessageOutlined, CommentOutlined, BulbOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { reportSilentFailure } from '../../utils/notify-core'
import { useNavigationStore } from '../../stores/navigationStore'
import { EmptyState } from '../common/EmptyState'
import { Skeleton, SkeletonBar, SkeletonCircle } from '../common/Skeleton'
import type { MemoryEntry } from '../../memory/types'

/** Queries settle before searching, so typing does not fire a request per keystroke. */
const DEBOUNCE_MS = 300
/** Per-store cap — the groups are a way into the content, not a full export. */
const RESULT_LIMIT = 20

interface ConversationHit {
  id: string
  title: string
  summary: string | null
}

interface MessageHit {
  conversationId: string
  conversationTitle: string
  role: 'user' | 'assistant'
  snippet: string
}

interface KnowledgeHit {
  id: string
  filePath: string
  title: string
  excerpts: string[]
}

interface SearchResults {
  conversations: ConversationHit[]
  messages: MessageHit[]
  memories: MemoryEntry[]
  knowledge: KnowledgeHit[]
}

/** Results tagged with the keyword they were fetched for: anything the render reads
 *  that is not tagged with the *current* keyword is still in flight, so the view needs
 *  no separate "searching" flag and never shows one keyword's hits under another. */
interface SearchState {
  keyword: string
  results: SearchResults
  failed: boolean
}

export interface SearchViewProps {
  /** Open a conversation in the chat view. */
  onOpenConversation?: (conversationKey: string) => void
}

/** A group heading plus its rows; renders nothing when the group came back empty. */
function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode }): React.ReactElement | null {
  if (count === 0) return null
  return (
    <section style={{ marginBottom: 22 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, margin: '0 0 6px', fontSize: 12, color: 'var(--pm-text-muted)' }}>
        <span>{title}</span>
        <span style={{ color: 'var(--pm-text-ghost)' }}>{count}</span>
      </div>
      <div style={{ border: '1px solid var(--pm-border-hairline)', borderRadius: 8, overflow: 'hidden' }}>{children}</div>
    </section>
  )
}

/** One result: a title line, an optional meta line, and the matched text. */
function Row({
  icon,
  title,
  meta,
  body,
  index,
  active,
  onClick,
  onMouseEnter,
}: {
  icon: React.ReactNode
  title: string
  meta?: string
  body?: string
  /** Position in the flattened result list — the keyboard cursor's anchor. */
  index: number
  active: boolean
  onClick: () => void
  onMouseEnter: () => void
}): React.ReactElement {
  return (
    <div
      className="search-row"
      data-search-idx={index}
      data-active={active || undefined}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-text-title)', flexShrink: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          <span style={{ color: 'var(--pm-text-muted)', marginRight: 6 }}>{icon}</span>
          {title}
        </span>
        {meta && <span style={{ fontSize: 11, color: 'var(--pm-text-soft)', flexShrink: 0 }}>{meta}</span>}
      </div>
      {body && <div style={{ fontSize: 12, color: 'var(--pm-text-secondary)', marginTop: 3, lineHeight: 1.6, wordBreak: 'break-word' }}>{body}</div>}
    </div>
  )
}

export function SearchView({ onOpenConversation }: SearchViewProps): React.ReactElement {
  const { t } = useTranslation()
  const navigate = useNavigationStore((s) => s.navigate)
  const [query, setQuery] = useState('')
  const [state, setState] = useState<SearchState | null>(null)
  // Every run gets an id: a slower earlier query must not settle after a newer one.
  const runIdRef = useRef(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  // Keyboard cursor over the flattened result list (conversations → messages →
  // memories → knowledge, the render order). Reset whenever a keyword settles.
  const [activeIdx, setActiveIdx] = useState(0)
  const [prevKeyword, setPrevKeyword] = useState<string | undefined>(undefined)

  const openConversation = (key: string): void => {
    navigate({ kind: 'chat' })
    onOpenConversation?.(key)
  }

  // Keyword snapshot the render and the keyboard handler share.
  const keyword = query.trim()
  const settled = state && state.keyword === keyword ? state : null
  const results = settled?.results
  const total = results ? results.conversations.length + results.messages.length + results.memories.length + results.knowledge.length : 0

  // One flat action list in render order: index N in the list is exactly the
  // Nth `.search-row` on screen, so ↑/↓ and Enter need no group awareness.
  const flatRows: Array<{ key: string; run: () => void }> = []
  if (results) {
    results.conversations.forEach((hit) =>
      flatRows.push({ key: `c:${hit.id}`, run: () => openConversation(hit.id) }))
    results.messages.forEach((hit, index) =>
      flatRows.push({ key: `m:${hit.conversationId}:${index}`, run: () => openConversation(hit.conversationId) }))
    results.memories.forEach((hit) =>
      flatRows.push({ key: `mem:${hit.id}`, run: () => navigate({ kind: 'settings', settingsTab: 'memory' }) }))
    results.knowledge.forEach((hit) =>
      flatRows.push({ key: `k:${hit.id}`, run: () => navigate({ kind: 'knowledge' }) }))
  }
  const rowIndex = new Map(flatRows.map((row, index) => [row.key, index]))

  // A new settled keyword starts the cursor at the top. Adjusted during render
  // (the documented adjust-state-on-prop-change pattern, same as
  // CommandPalette) instead of an effect — an effect would paint one frame
  // with the stale cursor.
  if (settled?.keyword !== prevKeyword) {
    setPrevKeyword(settled?.keyword)
    setActiveIdx(0)
  }

  // Keep the keyboard cursor visible while arrowing past the scrollport.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-search-idx="${activeIdx}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx])

  const onSearchKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      setQuery('')
      return
    }
    if (flatRows.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => (i + 1) % flatRows.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => (i - 1 + flatRows.length) % flatRows.length)
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      flatRows[activeIdx]?.run()
    }
  }

  useEffect(() => {
    const keyword = query.trim()
    const runId = ++runIdRef.current
    if (!keyword) return

    const timer = setTimeout(async () => {
      // A store that throws reports null: the group is dropped, the rest still show.
      // A failing group reports null: it's dropped, the rest still show. Only
      // when ALL four fail does the view render its 搜索失败 state, so partial
      // failures used to be invisible — they now leave a tagged trace while
      // staying non-blocking (the search is still useful with 3/4 groups).
      async function group<T>(p: Promise<T>, name: string): Promise<T | null> {
        try {
          return await p
        } catch (err) {
          reportSilentFailure(`search.${name}`, err)
          return null
        }
      }
      const [conversations, messages, memories, knowledge] = await Promise.all([
        group(window.electronAPI.searchConversationsByKeyword(keyword, RESULT_LIMIT), 'conversations'),
        group(window.electronAPI.searchMessagesByKeyword(keyword, RESULT_LIMIT), 'messages'),
        group(window.electronAPI.searchMemories({ query: keyword, limit: RESULT_LIMIT }), 'memories'),
        group(window.electronAPI.knowledgeSearchContent(keyword), 'knowledge'),
      ])
      if (runIdRef.current !== runId) return

      setState({
        keyword,
        failed: [conversations, messages, memories, knowledge].every((group) => group === null),
        results: {
          conversations: conversations ?? [],
          messages: messages ?? [],
          memories: memories ?? [],
          knowledge: (knowledge ?? []).slice(0, RESULT_LIMIT),
        },
      })
    }, DEBOUNCE_MS)

    return () => clearTimeout(timer)
  }, [query])

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--pm-bg)' }}>
      <div style={{ padding: '18px 24px 12px' }}>
        <Input
          autoFocus
          allowClear
          size="large"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder={t('search.placeholder')}
          prefix={<SearchOutlined style={{ color: 'var(--pm-text-faint)' }} />}
        />
      </div>

      <div ref={listRef} style={{ flex: 1, overflow: 'auto', padding: '0 24px 24px' }}>
        {!keyword ? (
          // 入门提示：一句可读的引导（muted），不是空态——还没搜过，谈不上「没有结果」。
          <div style={{ color: 'var(--pm-text-muted)', fontSize: 13, padding: '40px 0', textAlign: 'center' }}>{t('search.hint')}</div>
        ) : !settled ? (
          // 结果在途：按「两组、每组组头 + 三条命中」的形状占位。
          <Skeleton label={t('common.loading')} style={{ padding: '4px 0' }}>
            {[0, 1].map((g) => (
              <div key={g} style={{ marginBottom: 14 }}>
                <SkeletonBar width={72} height={12} style={{ margin: '10px 4px 6px' }} />
                {[0, 1, 2].map((r) => (
                  <div key={r} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 8 }}>
                    <SkeletonCircle size={8} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <SkeletonBar width={`${64 - r * 14}%`} height={12} />
                      <SkeletonBar width="88%" height={10} style={{ marginTop: 6 }} />
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </Skeleton>
        ) : settled.failed ? (
          <EmptyState title={t('search.failed')} />
        ) : total === 0 ? (
          <EmptyState title={t('search.noResults', { q: keyword })} />
        ) : (
          <>
            <Group title={t('search.groups.conversations')} count={results!.conversations.length}>
              {results!.conversations.map((hit) => {
                const key = `c:${hit.id}`
                const index = rowIndex.get(key) ?? 0
                return (
                  <Row
                    key={key}
                    index={index}
                    active={activeIdx === index}
                    icon={<MessageOutlined />}
                    title={hit.title || hit.id}
                    body={hit.summary ?? undefined}
                    onClick={() => openConversation(hit.id)}
                    onMouseEnter={() => setActiveIdx(index)}
                  />
                )
              })}
            </Group>

            <Group title={t('search.groups.messages')} count={results!.messages.length}>
              {results!.messages.map((hit, i) => {
                const key = `m:${hit.conversationId}:${i}`
                const index = rowIndex.get(key) ?? 0
                return (
                  <Row
                    key={key}
                    index={index}
                    active={activeIdx === index}
                    icon={<CommentOutlined />}
                    title={hit.conversationTitle || hit.conversationId}
                    meta={hit.role === 'user' ? t('search.roleUser') : t('search.roleAssistant')}
                    body={hit.snippet}
                    onClick={() => openConversation(hit.conversationId)}
                    onMouseEnter={() => setActiveIdx(index)}
                  />
                )
              })}
            </Group>

            <Group title={t('search.groups.memories')} count={results!.memories.length}>
              {results!.memories.map((hit) => {
                const key = `mem:${hit.id}`
                const index = rowIndex.get(key) ?? 0
                return (
                  <Row
                    key={key}
                    index={index}
                    active={activeIdx === index}
                    icon={<BulbOutlined />}
                    title={hit.content}
                    meta={t('search.openMemory')}
                    onClick={() => navigate({ kind: 'settings', settingsTab: 'memory' })}
                    onMouseEnter={() => setActiveIdx(index)}
                  />
                )
              })}
            </Group>

            <Group title={t('search.groups.knowledge')} count={results!.knowledge.length}>
              {results!.knowledge.map((hit) => {
                const key = `k:${hit.id}`
                const index = rowIndex.get(key) ?? 0
                return (
                  <Row
                    key={key}
                    index={index}
                    active={activeIdx === index}
                    icon={<DatabaseOutlined />}
                    title={hit.title || hit.filePath}
                    body={hit.excerpts[0]}
                    onClick={() => navigate({ kind: 'knowledge' })}
                    onMouseEnter={() => setActiveIdx(index)}
                  />
                )
              })}
            </Group>
          </>
        )}
      </div>

      <style>{`
        .search-row {
          padding: 10px 14px;
          cursor: pointer;
          border-bottom: 1px solid var(--pm-border-faint);
          transition: background 0.15s;
        }
        .search-row:last-child { border-bottom: none; }
        .search-row:hover { background: var(--pm-row-hover); }
        /* Keyboard cursor (↑/↓): same wash as hover, so the pointer and the
           keyboard never disagree about which row Enter will open. */
        .search-row[data-active] { background: var(--pm-row-hover); }
      `}</style>
    </div>
  )
}

export default SearchView
