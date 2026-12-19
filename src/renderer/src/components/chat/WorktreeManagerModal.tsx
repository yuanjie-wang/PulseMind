// ── Worktree manager modal (worktree capability, 2026-12-15) ──
// The review lifecycle lives here: every tree of the repo with its status,
// the diff against the main checkout's branch, and the two USER-only endings —
// merge back / discard. git is the single source of truth (no PulseMind-side
// worktree table): the list is `git worktree list --porcelain`, "merged" is a
// rev-list count of zero, all carried by the worktree_list action.
// Merge/remove/branch_delete are refused outright in agent sessions (the ALS
// gate in git.service) — this modal is the only surface that may call them.

import React, { useCallback, useEffect, useState } from 'react'
import { Button, Modal, Spin, Tag, Tooltip } from 'antd'
import { BranchesOutlined, DiffOutlined, MergeOutlined, DeleteOutlined } from '@ant-design/icons'
import { notify } from '../../utils/notify'
import { useTranslation } from '../../i18n/useTranslation'
import { WorktreeCreateModal } from './WorktreeCreateModal'
import type { GitBranchList, GitStatusInfo, GitWorktreeEntry, GitWorktreeList } from '../../../../shared/types/git'

const WARN = 'var(--pm-warn)'
const QUIET = 'var(--pm-text-quiet)'

const CODE_FONT =
  "'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace"

interface ReviewData {
  stat: string
  diff: string
}

export function WorktreeManagerModal({ open, onClose, cwd, onChanged }: {
  open: boolean
  onClose: () => void
  /** The repo directory the manager is scoped to (project workspaceDir). */
  cwd: string
  /** Called after every mutation so the parent (branch picker section) can refresh. */
  onChanged?: () => void
}): React.ReactElement {
  const { t } = useTranslation()
  const [list, setList] = useState<GitWorktreeList | null>(null)
  const [loading, setLoading] = useState(false)
  const [baseBranch, setBaseBranch] = useState<string | null>(null)
  const [expandedPath, setExpandedPath] = useState<string | null>(null)
  const [review, setReview] = useState<ReviewData | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [busyPath, setBusyPath] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const brR = await window.electronAPI.gitInvoke({ action: 'branch_list', cwd })
      const current = brR.ok ? (brR.data as GitBranchList).current : null
      setBaseBranch(current)
      const wtR = await window.electronAPI.gitInvoke({ action: 'worktree_list', cwd, compareRef: current ?? undefined })
      if (!wtR.ok) throw new Error(wtR.error?.message ?? 'git invoke failed')
      setList(wtR.data as GitWorktreeList)
    } catch (err) {
      setList(null)
      notify.error(t('chatView.gitWorktree.failed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setLoading(false)
    }
  }, [cwd, t])

  useEffect(() => {
    if (!open) return
    // Resets live inside the async callback — sync setState in the effect body
    // is the red牌 the react-hooks lint enforces.
    void (async () => {
      setExpandedPath(null)
      setReview(null)
      await load()
    })()
  }, [open, load])

  const confirm = (title: string, content: string, okText: string): Promise<boolean> =>
    new Promise((resolve) => {
      Modal.confirm({
        title,
        content,
        okText,
        okButtonProps: { danger: true },
        cancelText: t('common.cancel'),
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      })
    })

  const toggleReview = async (entry: GitWorktreeEntry): Promise<void> => {
    if (expandedPath === entry.path) {
      setExpandedPath(null)
      setReview(null)
      return
    }
    if (!entry.branch || !baseBranch) return
    setExpandedPath(entry.path)
    setReview(null)
    setReviewLoading(true)
    try {
      const [statR, diffR] = await Promise.all([
        window.electronAPI.gitInvoke({ action: 'diff', cwd: entry.path, statOnly: true, fromRef: baseBranch, toRef: entry.branch }),
        window.electronAPI.gitInvoke({ action: 'diff', cwd: entry.path, fromRef: baseBranch, toRef: entry.branch }),
      ])
      if (!statR.ok || !diffR.ok) throw new Error(statR.error?.message ?? diffR.error?.message)
      setReview({
        stat: (statR.data as { stat?: string }).stat ?? '',
        diff: (diffR.data as { diff?: string }).diff ?? '',
      })
    } catch (err) {
      notify.error(t('chatView.gitWorktree.failed', { message: err instanceof Error ? err.message : String(err) }))
      setExpandedPath(null)
    } finally {
      setReviewLoading(false)
    }
  }

  const afterMutation = async (): Promise<void> => {
    await load()
    onChanged?.()
  }

  const doMerge = async (entry: GitWorktreeEntry): Promise<void> => {
    if (!entry.branch || !list?.main || busyPath) return
    const ok = await confirm(
      t('chatView.gitWorktree.mergeTitle', { branch: entry.branch }),
      t('chatView.gitWorktree.mergeBody', { main: list.main }),
      t('chatView.gitWorktree.mergeOk'),
    )
    if (!ok) return
    setBusyPath(entry.path)
    try {
      // Live re-probe, not the list snapshot: the modal may have been open
      // while the user (or an agent) touched the main checkout.
      const stR = await window.electronAPI.gitInvoke({ action: 'status', cwd: list.main })
      const st = stR.ok ? (stR.data as GitStatusInfo) : null
      const dirty = st ? st.staged.length + st.unstaged.length + st.untracked.length : 0
      if (dirty > 0) {
        notify.warning(t('chatView.gitWorktree.mainDirty', { count: dirty }))
        return
      }
      // The review baseline was captured when the modal opened; the main
      // checkout's checked-out branch can drift while the modal sits open.
      // Merge would land on whatever HEAD is now — re-check before mutating.
      const brR = await window.electronAPI.gitInvoke({ action: 'branch_list', cwd: list.main })
      const current = brR.ok ? (brR.data as GitBranchList).current : null
      if (baseBranch && current !== baseBranch) {
        notify.warning(t('chatView.gitWorktree.mainBranchChanged', { base: baseBranch, branch: current ?? '—' }))
        await afterMutation()
        return
      }
      const r = await window.electronAPI.gitInvoke({ action: 'merge', cwd: list.main, branch: entry.branch })
      if (!r.ok) throw new Error(r.error?.message ?? 'unknown git error')
      const ff = (r.data as { fastForward: boolean }).fastForward
      notify.success(t(ff ? 'chatView.gitWorktree.mergedFf' : 'chatView.gitWorktree.mergedCommit', { branch: entry.branch }))
      await afterMutation()
    } catch (err) {
      notify.error(t('chatView.gitWorktree.failed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusyPath(null)
    }
  }

  const doRemove = async (entry: GitWorktreeEntry): Promise<void> => {
    if (busyPath) return
    const name = entry.branch ?? entry.path
    if (entry.dirty > 0) {
      const ok = await confirm(
        t('chatView.gitWorktree.removeDirtyTitle'),
        t('chatView.gitWorktree.removeDirtyBody', { count: entry.dirty }),
        t('chatView.gitWorktree.removeDirtyOk'),
      )
      if (!ok) return
    } else {
      const ok = await confirm(
        t('chatView.gitWorktree.removeTitle', { name }),
        t('chatView.gitWorktree.removeBody', { path: entry.path, branch: entry.branch ?? '—' }),
        t('chatView.gitWorktree.removeDirtyOk'),
      )
      if (!ok) return
    }
    setBusyPath(entry.path)
    try {
      const r = await window.electronAPI.gitInvoke({
        action: 'worktree_remove',
        cwd,
        path: entry.path,
        force: entry.dirty > 0,
      })
      if (!r.ok) throw new Error(r.error?.message ?? 'unknown git error')
      // 主进程在删除后把还指着这棵树的非项目会话改绑到主检出（worktree
      // parity，2026-12-16）；计数随 mutation 回来，>0 才提——0 是常态静默。
      const rebound = (r.data as { reboundConversations?: number }).reboundConversations ?? 0
      notify.success(rebound > 0 ? t('chatView.gitWorktree.removedOkRebound', { count: rebound }) : t('chatView.gitWorktree.removedOk'))
      // Branch cleanup is a separate, explicit consent — `-d` (merged-only) is
      // the default; an unmerged branch makes git refuse and the error surfaces
      // honestly. A `-D` override stays in the terminal by design.
      if (entry.branch && !entry.detached) {
        const cleanup = await confirm(
          t('chatView.gitWorktree.branchCleanupTitle', { branch: entry.branch }),
          t('chatView.gitWorktree.branchCleanupBody'),
          t('chatView.gitWorktree.branchCleanupOk'),
        )
        if (cleanup) {
          const brR = await window.electronAPI.gitInvoke({ action: 'branch_delete', cwd, name: entry.branch })
          if (!brR.ok) notify.warning(t('chatView.gitWorktree.failed', { message: brR.error?.message ?? '' }))
        }
      }
      await afterMutation()
    } catch (err) {
      notify.error(t('chatView.gitWorktree.failed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusyPath(null)
    }
  }

  const renderEntry = (entry: GitWorktreeEntry): React.ReactNode => {
    const isMain = entry.path === list?.main
    const name = entry.path.split('/').filter(Boolean).pop() ?? entry.path
    // "merged" is a claim about the branch, but the tree can still hold
    // uncommitted work (dirty > 0) — showing the green tag there invites a
    // force-remove that discards it. Require a clean tree as well.
    const merged =
      entry.branch !== null && !entry.detached && !isMain && entry.ahead === 0 && entry.dirty === 0 && baseBranch !== null && entry.branch !== baseBranch
    const reviewable = !entry.bare && entry.branch !== null && !entry.detached && baseBranch !== null
    const expanded = expandedPath === entry.path
    return (
      <div key={entry.path} style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid var(--pm-border-veil)', marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500 }}>
              <BranchesOutlined style={{ fontSize: 12, color: QUIET }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={entry.path}>
                {name}
              </span>
              {isMain && <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>{t('chatView.gitWorktree.mainTree')}</Tag>}
              {merged && <Tag color="success" style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>{t('chatView.gitWorktree.merged')}</Tag>}
              {entry.locked && <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>{t('chatView.gitWorktree.locked')}</Tag>}
              {entry.dirty === -1 && <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>{t('chatView.gitWorktree.stale')}</Tag>}
            </div>
            <div style={{ fontSize: 11, color: QUIET, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={entry.path}>
              {entry.detached
                ? `${t('chatView.gitBranch.detached')}${entry.head ? `@${entry.head.slice(0, 7)}` : ''}`
                : entry.branch ?? entry.head?.slice(0, 7) ?? '—'}
              {entry.dirty > 0 && <span style={{ color: WARN }}> · ● {entry.dirty}</span>}
              {entry.ahead !== null && entry.ahead > 0 && <span> · ↑{entry.ahead}</span>}
              {entry.behind !== null && entry.behind > 0 && <span> · ↓{entry.behind}</span>}
            </div>
          </div>
          {!isMain && !entry.bare && (
            <div style={{ flexShrink: 0, display: 'flex', gap: 2 }}>
              <Tooltip title={reviewable ? t('chatView.gitWorktree.review') : t('chatView.gitWorktree.reviewUnavailable')}>
                <Button type="text" size="small" disabled={!reviewable} icon={<DiffOutlined />} aria-label={t('chatView.gitWorktree.review')} onClick={() => void toggleReview(entry)} />
              </Tooltip>
              <Tooltip title={entry.branch ? t('chatView.gitWorktree.mergeInto') : t('chatView.gitWorktree.reviewUnavailable')}>
                <Button
                  type="text"
                  size="small"
                  disabled={!entry.branch || busyPath === entry.path}
                  loading={busyPath === entry.path}
                  icon={<MergeOutlined />}
                  aria-label={t('chatView.gitWorktree.mergeInto')}
                  onClick={() => void doMerge(entry)}
                />
              </Tooltip>
              <Tooltip title={t('chatView.gitWorktree.remove')}>
                <Button
                  type="text"
                  size="small"
                  danger
                  loading={busyPath === entry.path}
                  icon={<DeleteOutlined />}
                  aria-label={t('chatView.gitWorktree.remove')}
                  onClick={() => void doRemove(entry)}
                />
              </Tooltip>
            </div>
          )}
        </div>
        {expanded && (
          <div style={{ marginTop: 8, borderTop: '1px solid var(--pm-border-veil)', paddingTop: 8 }}>
            {reviewLoading ? (
              <div style={{ padding: '8px 0', textAlign: 'center' }}>
                <Spin size="small" />
              </div>
            ) : entry.dirty > 0 ? (
              <div style={{ fontSize: 12, color: WARN, marginBottom: 6 }}>
                {t('chatView.gitWorktree.reviewDirtyHint', { count: entry.dirty })}
              </div>
            ) : null}
            {reviewLoading ? null : review ? (
              review.stat.trim() ? (
                <div style={{ maxHeight: 300, overflowY: 'auto' }}>
                  <pre
                    style={{
                      margin: 0,
                      fontSize: 11,
                      fontFamily: CODE_FONT,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                      color: 'var(--pm-text-secondary)',
                    }}
                  >
                    {review.stat}
                    {'\n'}
                    {review.diff}
                  </pre>
                </div>
              ) : (
                <div style={{ fontSize: 12, color: QUIET }}>{t('chatView.gitWorktree.reviewEmpty', { base: baseBranch ?? '' })}</div>
              )
            ) : null}
          </div>
        )}
      </div>
    )
  }

  const onlyMain = (list?.worktrees.length ?? 0) <= 1

  return (
    <>
      <Modal
        title={t('chatView.gitWorktree.managerTitle')}
        open={open}
        onCancel={onClose}
        footer={null}
        width={560}
        focusable={{ focusTriggerAfterClose: false }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 }}>
          {loading ? (
            <div style={{ padding: '24px 0', textAlign: 'center' }}>
              <Spin />
            </div>
          ) : !list?.isRepo ? (
            <div style={{ fontSize: 12, color: QUIET, padding: '12px 0' }}>{t('chatView.gitWorktree.notRepo')}</div>
          ) : onlyMain ? (
            <div style={{ fontSize: 12, color: QUIET, padding: '12px 0' }}>{t('chatView.gitWorktree.noWorktrees')}</div>
          ) : (
            list.worktrees.map(renderEntry)
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', borderTop: '1px solid var(--pm-border-veil)', paddingTop: 10 }}>
            <Button type="primary" size="small" onClick={() => setCreateOpen(true)}>
              {t('chatView.gitWorktree.create')}
            </Button>
          </div>
        </div>
      </Modal>
      <WorktreeCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        repoDir={cwd}
        onCreated={() => afterMutation()}
      />
    </>
  )
}
