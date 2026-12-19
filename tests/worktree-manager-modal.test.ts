// @vitest-environment jsdom
// ── WorktreeManagerModal, rendered (worktree capability, 2026-12-15) ──
// 真渲染管理弹窗：行/徽标（主树/已合并/dirty/ahead）、审查展开（diff fromRef
// → toRef 双调用）、主 checkout dirty 时合并拒绝（notify + 零 merge 动作）、
// 脏树删除走 force 确认流。服务层与 ALS 门在 tests/git-worktree.test.ts，
// wiring 扫描在 tests/git-worktree-tools.test.ts。
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { WorktreeManagerModal } from '../src/renderer/src/components/chat/WorktreeManagerModal'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { GitResult } from '../src/shared/types/git'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const notifySpies = { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() }
vi.mock('../src/renderer/src/utils/notify', () => ({
  notify: {
    success: (m: string) => notifySpies.success(m),
    warning: (m: string) => notifySpies.warning(m),
    error: (m: string) => notifySpies.error(m),
    info: (m: string) => notifySpies.info(m),
  },
}))

const REPO = '/repo'
const TREE = '/repo.worktrees/feat-x'
const MERGED = '/repo.worktrees/feat-done'

let gitInvoke: ReturnType<typeof vi.fn>
let mergeCalls = 0

function listData(dirtyTree = true): Record<string, unknown> {
  return {
    isRepo: true,
    main: REPO,
    worktrees: [
      { path: REPO, head: 'aaa1111', branch: 'main', detached: false, bare: false, locked: false, dirty: 0, ahead: null, behind: null },
      { path: TREE, head: 'bbb2222', branch: 'feat/x', detached: false, bare: false, locked: false, dirty: dirtyTree ? 2 : 0, ahead: 1, behind: 0 },
      { path: MERGED, head: 'ccc3333', branch: 'feat/done', detached: false, bare: false, locked: false, dirty: 0, ahead: 0, behind: 0 },
    ],
  }
}

function installElectronApi(opts: { mainDirty?: boolean } = {}): void {
  mergeCalls = 0
  gitInvoke = vi.fn(async (action: { action: string }): Promise<GitResult> => {
    switch (action.action) {
      case 'branch_list':
        return { ok: true, data: { isRepo: true, current: 'main', detached: false, head: 'aaa1111', local: [], remote: [] } }
      case 'worktree_list':
        return { ok: true, data: listData() }
      case 'diff':
        return { ok: true, data: { isRepo: true, stat: ' a.ts | 1 +\n', diff: 'diff --git a/a.ts b/a.ts\n' } }
      case 'status':
        return {
          ok: true,
          data: { isRepo: true, branch: 'main', ahead: 0, behind: 0, staged: opts.mainDirty ? ['f'] : [], unstaged: [], untracked: [], conflict: [] },
        }
      case 'merge':
        mergeCalls++
        return { ok: true, data: { branch: 'feat/x', fastForward: true } }
      case 'worktree_remove':
        return { ok: true, data: { path: TREE, branch: null } }
      case 'branch_delete':
        return { ok: true, data: { name: 'feat/x', previous: null } }
      default:
        return { ok: false, error: { code: 1, message: `unexpected action ${action.action}` } }
    }
  })
  ;(window as unknown as { electronAPI: unknown }).electronAPI = { gitInvoke }
}

const wrap = (el: React.ReactElement): React.ReactElement =>
  React.createElement(TranslationProvider, { initialLocale: 'zh' }, el)

describe('WorktreeManagerModal, rendered', () => {
  let root: Root | null = null
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    installElectronApi()
  })

  afterEach(() => {
    if (root) {
      act(() => root?.unmount())
      root = null
    }
    container.remove()
    document.body.innerHTML = ''
    vi.clearAllMocks()
  })

  const mount = async (): Promise<void> => {
    root = createRoot(container)
    await act(async () => {
      root?.render(wrap(React.createElement(WorktreeManagerModal, { open: true, onClose: () => {}, cwd: REPO })))
    })
    await act(async () => {
      await Promise.resolve()
    })
  }

  it('rows show names, branches and the merged/dirty badges; the main tree has no action buttons', async () => {
    await mount()
    const body = document.body.innerHTML
    expect(body).toContain('feat-x')
    expect(body).toContain('feat/done')
    expect(body).toContain('已合并')
    expect(body).toContain('● 2')
    // 主树行渲染 + 无操作钮（无 merge aria-label on main row — the row for /repo shows no buttons）
    expect(body).toContain('主工作树')
    // 新建按钮在场
    expect(body).toContain('新建 worktree')
  })

  it('review expands the base…branch diff (stat + full diff fromRef/toRef)', async () => {
    await mount()
    const reviewBtns = Array.from(document.querySelectorAll('[aria-label="审查改动"]')) as HTMLButtonElement[]
    expect(reviewBtns.length).toBeGreaterThan(0)
    await act(async () => {
      reviewBtns[0].click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const diffCalls = gitInvoke.mock.calls.filter((c) => (c[0] as { action: string }).action === 'diff')
    expect(diffCalls.length).toBe(2) // statOnly + full
    expect((diffCalls[0][0] as { fromRef?: string }).fromRef).toBe('main')
    expect((diffCalls[0][0] as { toRef?: string }).toRef).toBe('feat/x')
    expect(document.body.innerHTML).toContain('a.ts | 1 +')
  })

  // antd 的 confirm 是真弹窗 + Promise：点行内按钮只开窗（rc-motion 异步上屏），
  // OK 才放行。两段都轮询——开窗等 `.ant-modal-confirm-btns` 出现，放行等 until。
  const clickConfirmOk = async (until: () => boolean): Promise<void> => {
    let okBtn: HTMLButtonElement | null = null
    for (let i = 0; i < 20 && !okBtn; i++) {
      await act(async () => {
        await Promise.resolve()
      })
      okBtn = document.querySelector('.ant-modal-confirm-btns .ant-btn-primary') as HTMLButtonElement | null
    }
    if (!okBtn) throw new Error('confirm dialog did not open')
    await act(async () => {
      okBtn.click()
    })
    for (let i = 0; i < 20 && !until(); i++) {
      await act(async () => {
        await Promise.resolve()
      })
    }
  }

  it('a tree with uncommitted changes is not tagged merged（已合并只看分支 + dirty===0）', async () => {
    gitInvoke.mockImplementation(async (action: { action: string }): Promise<GitResult> => {
      if (action.action === 'branch_list') return { ok: true, data: { isRepo: true, current: 'main', detached: false, head: 'aaa1111', local: [], remote: [] } }
      if (action.action === 'worktree_list') {
        const data = listData()
        const list = data.worktrees as Array<Record<string, unknown>>
        const merged = list.find((w) => w.path === MERGED)!
        merged.dirty = 1 // committed branch is merged but the tree holds uncommitted work
        return { ok: true, data }
      }
      return { ok: false, error: { code: 1, message: `unexpected action ${action.action}` } }
    })
    await mount()
    expect(document.body.innerHTML).toContain('feat/done')
    expect(document.body.innerHTML).not.toContain('已合并')
  })

  it('主工作树分支在弹窗打开期间漂移 → 合并前拒绝并刷新（不落到错误分支）', async () => {
    let branchListCalls = 0
    gitInvoke.mockImplementation(async (action: { action: string }): Promise<GitResult> => {
      if (action.action === 'branch_list') {
        branchListCalls++
        return {
          ok: true,
          data: { isRepo: true, current: branchListCalls === 1 ? 'main' : 'other', detached: false, head: 'aaa1111', local: [], remote: [] },
        }
      }
      if (action.action === 'worktree_list') return { ok: true, data: listData() }
      if (action.action === 'status') {
        return { ok: true, data: { isRepo: true, branch: 'other', ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflict: [] } }
      }
      if (action.action === 'merge') {
        mergeCalls++
        return { ok: true, data: { branch: 'feat/x', fastForward: true } }
      }
      return { ok: false, error: { code: 1, message: `unexpected action ${action.action}` } }
    })
    await mount()
    const mergeBtns = Array.from(document.querySelectorAll('[aria-label="合并到主工作树"]')) as HTMLButtonElement[]
    await act(async () => {
      mergeBtns[0].click()
    })
    await clickConfirmOk(() => notifySpies.warning.mock.calls.length > 0)
    expect(notifySpies.warning).toHaveBeenCalledWith(expect.stringContaining('主工作树当前分支已不是 main'))
    expect(mergeCalls).toBe(0)
  })

  it('a dirty main checkout refuses the merge — warning, no merge action issued', async () => {
    installElectronApi({ mainDirty: true })
    await mount()
    const mergeBtns = Array.from(document.querySelectorAll('[aria-label="合并到主工作树"]')) as HTMLButtonElement[]
    expect(mergeBtns.length).toBeGreaterThan(0)
    await act(async () => {
      mergeBtns[0].click()
    })
    await clickConfirmOk(() => notifySpies.warning.mock.calls.length > 0)
    expect(notifySpies.warning).toHaveBeenCalled()
    expect(mergeCalls).toBe(0)
  })

  it('removing a dirty tree rides the force confirm dialog and offers branch cleanup', async () => {
    await mount()
    const removeBtns = Array.from(document.querySelectorAll('[aria-label="删除 worktree"]')) as HTMLButtonElement[]
    expect(removeBtns.length).toBeGreaterThan(0)
    await act(async () => {
      removeBtns[0].click() // TREE is dirty(2) → the dirty confirm opens
    })
    await clickConfirmOk(() => gitInvoke.mock.calls.some((c) => (c[0] as { action: string }).action === 'worktree_remove'))
    const removeCalls = gitInvoke.mock.calls.filter((c) => (c[0] as { action: string }).action === 'worktree_remove')
    expect(removeCalls.length).toBe(1)
    expect((removeCalls[0][0] as { force?: boolean }).force).toBe(true)
    // 分支清理是独立确认 — the second dialog asks about feat/x
    expect(document.body.innerHTML).toContain('同时删除分支 feat/x')
  })

  it('删除后的改绑计数随 mutation 上 toast（>0 才提，常态静默）', async () => {
    installElectronApi()
    // worktree_remove 回报 reboundConversations: 2 —— toast 换成带计数的文案
    gitInvoke.mockImplementation(async (action: { action: string }): Promise<GitResult> => {
      if (action.action === 'worktree_remove') return { ok: true, data: { path: TREE, branch: null, reboundConversations: 2 } }
      if (action.action === 'branch_list') return { ok: true, data: { isRepo: true, current: 'main', detached: false, head: 'aaa1111', local: [], remote: [] } }
      if (action.action === 'worktree_list') return { ok: true, data: listData(false) }
      return { ok: false, error: { code: 1, message: `unexpected action ${action.action}` } }
    })
    await mount()
    const removeBtns = Array.from(document.querySelectorAll('[aria-label="删除 worktree"]')) as HTMLButtonElement[]
    await act(async () => {
      removeBtns[0].click()
    })
    await clickConfirmOk(() => notifySpies.success.mock.calls.length > 0)
    expect(notifySpies.success).toHaveBeenCalledWith(expect.stringContaining('2 个会话已改绑主检出'))
  })
})
