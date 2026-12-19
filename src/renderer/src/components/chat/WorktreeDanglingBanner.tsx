// ── Dangling-worktree recovery banner (worktree parity, 2026-12-16) ──
// 对标 ZCode 的 removed-worktree 分类：会话绑定的树被外部（终端/文件管理器）
// 删掉时，session create 的 workspaceDangling 回报把这里点亮。没有横幅时，
// 下一次文件写入会把树路径静默重建为脱离 git 的普通空目录——先于它把两条
// 出路摆给用户：回主检出（改绑 workspace_dir）或重建树（同路径 checkout 原
// 分支）。两条都是显式用户动作：主进程只检测，从不自动改绑/自动 mkdir。
// 重建树的分支来源是主仓残留的 worktree 管理条目（worktree_list 的陈条目
// dirty === -1 且仍带 branch）——git 是唯一真源，本地不记分支名。

import React from 'react'
import { Button, Modal } from 'antd'
import { WarningOutlined } from '@ant-design/icons'
import { notify } from '../../utils/notify'
import { useTranslation } from '../../i18n/useTranslation'
import { FONT_SIZE, FONT_WEIGHT, RADIUS } from '../../theme/tokens'
import type { GitWorktreeList } from '../../../../shared/types/git'

const WARN = 'var(--pm-warn)'
const QUIET = 'var(--pm-text-quiet)'

/** Last path segment (both separators) — worktree-base 的同名纪律：渲染端
 *  纯字符串数学，不碰 node:path。 */
function lastSegment(p: string): string {
  const norm = p.replace(/[\\/]+$/, '')
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'))
  return i === -1 ? norm : norm.slice(i + 1)
}

export function WorktreeDanglingBanner({ convId, workspaceDir, dangling, onResolved }: {
  convId: string
  /** The dangling tree path (= the conversation's workspace_dir). */
  workspaceDir: string
  dangling: { repoRoot: string | null }
  /** 恢复落定后的本地回写：更新镜像缓存的 workspaceDir 并清悬空标记。 */
  onResolved: (dir: string) => void
}): React.ReactElement {
  const { t } = useTranslation()
  const [busy, setBusy] = React.useState<'rebind' | 'recreate' | null>(null)
  const repoRoot = dangling.repoRoot

  const rebindToRepo = async (): Promise<void> => {
    if (!repoRoot || busy) return
    setBusy('rebind')
    try {
      await window.electronAPI.setConversationWorkspaceDir(convId, repoRoot)
      notify.success(t('chatView.gitWorktree.dangling.rebindOk', { repo: repoRoot }))
      onResolved(repoRoot)
    } catch (err) {
      notify.error(t('chatView.gitWorktree.dangling.failed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(null)
    }
  }

  const recreateTree = async (): Promise<void> => {
    if (!repoRoot || busy) return
    setBusy('recreate')
    let branch: string | null = null
    try {
      const listR = await window.electronAPI.gitInvoke({ action: 'worktree_list', cwd: repoRoot })
      if (!listR.ok) throw new Error(listR.error?.message ?? 'git invoke failed')
      const worktrees = (listR.data as GitWorktreeList).worktrees
      // 陈条目匹配：列表已归一为 realpath 拼写，存储的 workspace_dir 是词法
      // 拼写——尾段（slug）相同即认。detached/无 branch 的陈条目给不出重建
      // 分支，诚实降级为只剩「回主检出」。
      const stale = worktrees.find((e) => e.path === workspaceDir || lastSegment(e.path) === lastSegment(workspaceDir))
      branch = stale && !stale.detached ? stale.branch : null
    } catch (err) {
      notify.error(t('chatView.gitWorktree.dangling.failed', { message: err instanceof Error ? err.message : String(err) }))
      setBusy(null)
      return
    }
    setBusy(null)
    if (!branch) {
      notify.warning(t('chatView.gitWorktree.dangling.recreateNoBranch'))
      return
    }
    Modal.confirm({
      title: t('chatView.gitWorktree.dangling.recreateTitle', { branch }),
      content: t('chatView.gitWorktree.dangling.recreateBody', { path: workspaceDir }),
      okText: t('chatView.gitWorktree.dangling.recreateOk'),
      cancelText: t('common.cancel'),
      onOk: async () => {
        try {
          const r = await window.electronAPI.gitInvoke({ action: 'worktree_recreate', cwd: repoRoot, path: workspaceDir, branch: branch! })
          if (!r.ok) throw new Error(r.error?.message ?? 'unknown git error')
          notify.success(t('chatView.gitWorktree.dangling.recreateDone', { branch }))
          onResolved(workspaceDir)
        } catch (err) {
          notify.error(t('chatView.gitWorktree.dangling.failed', { message: err instanceof Error ? err.message : String(err) }))
        }
      },
    })
  }

  return (
    <div
      role="alert"
      data-pm-worktree-dangling
      style={{
        margin: '16px 0',
        padding: 12,
        background: 'var(--pm-warn-bg)',
        border: '1px solid var(--pm-warn-border)',
        borderRadius: RADIUS.sm,
        fontSize: FONT_SIZE.md,
      }}
    >
      <div style={{ color: WARN, fontWeight: FONT_WEIGHT.semibold, marginBottom: 4 }}>
        <WarningOutlined style={{ marginInlineEnd: 6 }} />
        {t('chatView.gitWorktree.dangling.title')}
      </div>
      <div style={{ color: 'var(--pm-text)', wordBreak: 'break-word' }}>{workspaceDir}</div>
      <div style={{ marginTop: 6, lineHeight: 1.6, color: 'var(--pm-text-secondary)' }}>
        {t('chatView.gitWorktree.dangling.body')}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <Button size="small" type="primary" disabled={!repoRoot} loading={busy === 'rebind'} onClick={() => void rebindToRepo()}>
          {t('chatView.gitWorktree.dangling.rebindMain')}
        </Button>
        <Button size="small" disabled={!repoRoot} loading={busy === 'recreate'} onClick={() => void recreateTree()}>
          {t('chatView.gitWorktree.dangling.recreate')}
        </Button>
        <span style={{ fontSize: FONT_SIZE.xs, color: QUIET, alignSelf: 'center' }} title={repoRoot ?? undefined}>
          {t('chatView.gitWorktree.dangling.repoUnknown')}
        </span>
      </div>
    </div>
  )
}
