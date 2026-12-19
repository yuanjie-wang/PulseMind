// ── Worktree create modal (worktree capability, 2026-12-15) ──
// One modal, two consumers: the branch picker's 「在新 worktree 中开始」 (M3
// session binding — onCreated plants the pending binding) and the manager's
// 新建 worktree (standalone tree). The path field is pre-filled from
// shared/worktree-base's deterministic default (<parent>/<repo>.worktrees/
// <slug>) and stays editable — a UI creation is an explicit user action, the
// same trust level as picking a project workspace; only the AGENT face is
// pinned to the default base (git.service's ALS gate).
// The repo root is probed (repo_root), not assumed: the project dir may sit
// nested inside the repo, and the preview must match where git.service will
// actually land the tree (it anchors the ALS gate on rev-parse root too).
//
// State reset happens in a render-phase adjustment on open (2026-12-17): the
// old afterOpenChange hook runs only AFTER the open animation, so reopening
// showed the previous branch/path for a moment (the task-center modals hit the
// same antd timing and were fixed the same way). The probe effect is guarded
// against stale responses with a cancelled flag.

import React, { useEffect, useRef, useState } from 'react'
import { Button, Input, Modal, Space } from 'antd'
import { FolderOpenOutlined } from '@ant-design/icons'
import { notify } from '../../utils/notify'
import { useTranslation } from '../../i18n/useTranslation'
import { defaultWorktreePath } from '../../../../shared/worktree-base'
import type { GitBranchList } from '../../../../shared/types/git'

export function WorktreeCreateModal({ open, onClose, repoDir, onCreated }: {
  open: boolean
  onClose: () => void
  /** The directory to treat as the repo (usually the project workspaceDir). */
  repoDir: string
  /** Called after a successful create. Manager flow omits it (just refreshes). */
  onCreated?: (treePath: string, branch: string) => void | Promise<void>
}): React.ReactElement {
  const { t } = useTranslation()
  const [branch, setBranch] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [path, setPath] = useState('')
  const [pathTouched, setPathTouched] = useState(false)
  const [rootPath, setRootPath] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [currentBranch, setCurrentBranch] = useState<string | null>(null)
  const pathTouchedRef = useRef(false)

  // Reset synchronously when `open` flips true (render-phase adjustment —
  // React's sanctioned "adjust state on prop change" shape; no effect-body
  // setState). Reopening never flashes the previous entry's values.
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setBranch('')
      setBaseRef('')
      setPath('')
      setPathTouched(false)
      setRootPath(null)
      setCreating(false)
      setCurrentBranch(null)
    }
  }

  // Probe the repo root + current branch whenever the modal opens, so the
  // preview and the baseRef placeholder reflect git's own view before the
  // first keystroke. The cancelled flag drops a response from a closed/
  // reopened dialog; pathTouchedRef keeps a late probe from overwriting a
  // path the user already typed.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    pathTouchedRef.current = false
    void (async () => {
      try {
        const rootR = await window.electronAPI.gitInvoke({ action: 'repo_root', cwd: repoDir })
        if (cancelled) return
        const root = rootR.ok ? ((rootR.data as { root: string | null }).root ?? repoDir) : repoDir
        setRootPath(root)
        const brR = await window.electronAPI.gitInvoke({ action: 'branch_list', cwd: repoDir })
        if (cancelled) return
        setCurrentBranch(brR.ok ? (brR.data as GitBranchList).current : null)
        if (!pathTouchedRef.current) setPath(defaultWorktreePath(root, 'worktree'))
      } catch {
        if (!cancelled) setRootPath(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, repoDir])

  // Preview follows the branch slug while the user has not hand-edited the path.
  const updateBranch = (next: string): void => {
    setBranch(next)
    if (!pathTouched && rootPath) setPath(defaultWorktreePath(rootPath, next.trim() || 'worktree'))
  }

  const updatePath = (next: string): void => {
    pathTouchedRef.current = true
    setPath(next)
    setPathTouched(true)
  }

  const pickDir = async (): Promise<void> => {
    const res = await window.electronAPI.showOpenDialog({ properties: ['openDirectory'] })
    if (!res.canceled && res.filePaths[0]) updatePath(res.filePaths[0])
  }

  const canSubmit = Boolean(branch.trim() && path.trim())

  const create = async (): Promise<void> => {
    if (!canSubmit || creating) return
    setCreating(true)
    try {
      const r = await window.electronAPI.gitInvoke({
        action: 'worktree_add',
        cwd: repoDir,
        path: path.trim(),
        branch: branch.trim(),
        baseRef: baseRef.trim() || undefined,
      })
      if (!r.ok) throw new Error(r.error?.message ?? 'unknown git error')
      notify.success(t('chatView.gitWorktree.createdOk', { branch: branch.trim() }))
      await onCreated?.(path.trim(), branch.trim())
      onClose()
    } catch (err) {
      notify.error(t('chatView.gitWorktree.failed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Modal
      title={t('chatView.gitWorktree.createTitle')}
      open={open}
      onCancel={onClose}
      width={480}
      cancelText={t('common.cancel')}
      okText={t('chatView.gitWorktree.createOk')}
      onOk={() => void create()}
      okButtonProps={{ loading: creating, disabled: !canSubmit }}
      focusable={{ focusTriggerAfterClose: false }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 4 }}>
        <div>
          <div style={{ marginBottom: 6, fontSize: 13 }}>{t('chatView.gitWorktree.repoLabel')}</div>
          <code style={{ fontSize: 12, color: 'var(--pm-text-secondary)', wordBreak: 'break-all' }}>{repoDir}</code>
        </div>
        <div>
          <div style={{ marginBottom: 6, fontSize: 13 }}>{t('chatView.gitWorktree.branchLabel')}</div>
          <Input
            value={branch}
            onChange={(e) => updateBranch(e.target.value)}
            placeholder={t('chatView.gitWorktree.branchPlaceholder')}
            autoFocus
            onPressEnter={() => void create()}
          />
        </div>
        <div>
          <div style={{ marginBottom: 6, fontSize: 13 }}>
            {t('chatView.gitWorktree.baseLabel')}
            <span style={{ color: 'var(--pm-text-muted)', marginLeft: 4 }}>
              {currentBranch ? t('chatView.gitWorktree.baseCurrent', { branch: currentBranch }) : t('chatView.gitWorktree.basePlaceholder')}
            </span>
          </div>
          <Input value={baseRef} onChange={(e) => setBaseRef(e.target.value)} placeholder={t('chatView.gitWorktree.basePlaceholder')} />
        </div>
        <div>
          <div style={{ marginBottom: 6, fontSize: 13 }}>{t('chatView.gitWorktree.pathLabel')}</div>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              value={path}
              onChange={(e) => updatePath(e.target.value)}
              placeholder={rootPath ? '' : t('chatView.gitWorktree.pathProbing')}
            />
            <Button icon={<FolderOpenOutlined />} onClick={() => void pickDir()} />
          </Space.Compact>
        </div>
      </div>
    </Modal>
  )
}
