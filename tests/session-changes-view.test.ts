/**
 * 会话改动视图 + 地址栏标记（PLAN-ide-linkage 刀三，2026-10-30）。
 *
 * 树着色回答「在哪个目录」，这一刀补「一共改了啥」：改动列表行上的
 * 「查看 diff」最初走 git 读动作（pathspec 限定单文件、cwd=工作区）；台账不
 * 依赖 git，非仓库工作区列表照常可用并如实告知。0.5.3 阶段 C 另一半起改
 * 会话优先——先拉台账的 diff 段（engineCall getFileDiff，单文件按需，事件/
 * 快照仍只带计数），段缺席时 modified 落回原 git 读动作、created 如实告知。
 * git 侧用真仓库驱动（git-repo-gate 同款 harness）。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { invokeGitAction } from '../src/main/git/git.service'

const root = join(__dirname, '..')

const ROOT = mkdtempSync(join(tmpdir(), 'pulsemind-changes-view-'))
const REPO = join(ROOT, 'repo')
const PLAIN = join(ROOT, 'plain')

const GITC = ['-C', REPO, '-c', 'user.email=t@t', '-c', 'user.name=t']
mkdirSync(REPO)
writeFileSync(join(REPO, 'a.ts'), 'line one\nline two\n')
writeFileSync(join(REPO, 'b.ts'), 'untouched\n')
spawnSync('git', [...GITC, 'init', '-q'])
spawnSync('git', [...GITC, 'add', '.'])
spawnSync('git', [...GITC, 'commit', '-q', '-m', 'init'])
// 会话改了 a.ts，没碰 b.ts
writeFileSync(join(REPO, 'a.ts'), 'line one\nline two CHANGED\n')
mkdirSync(PLAIN)
writeFileSync(join(PLAIN, 'note.txt'), 'not a repo\n')

afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('git diff 的单文件 pathspec（真仓库）', () => {
  it('files 限定单文件——diff 只含目标文件，未改文件不出现', async () => {
    const out = await invokeGitAction({ action: 'diff', cwd: REPO, files: [join(REPO, 'a.ts')] })
    expect(out.ok).toBe(true)
    const data = out.data as { isRepo: boolean; diff?: string }
    expect(data.isRepo).toBe(true)
    expect(data.diff).toContain('line two CHANGED')
    expect(data.diff).toContain('+++ b/a.ts')
    expect(data.diff).not.toContain('b.ts')
  })

  it('未改的文件 → 空 diff（面板据此显示「无未暂存改动」）', async () => {
    const out = await invokeGitAction({ action: 'diff', cwd: REPO, files: [join(REPO, 'b.ts')] })
    expect(out.ok).toBe(true)
    const data = out.data as { isRepo: boolean; diff?: string }
    expect(data.isRepo).toBe(true)
    expect(data.diff ?? '').toBe('')
  })

  it('非 git 仓库 → 结构化 isRepo:false（列表照常、diff 如实告知的依据）', async () => {
    const out = await invokeGitAction({ action: 'diff', cwd: PLAIN, files: [join(PLAIN, 'note.txt')] })
    expect(out.ok).toBe(true)
    expect(out.data).toMatchObject({ isRepo: false })
  })
})

describe('wiring 扫描', () => {
  const src = (p: string): string => readFileSync(join(root, p), 'utf8')

  it('WorkspaceTree：diff 面板会话优先（getFileDiff 按需拉段）+ git 兜底 + 六态文案 + 仅过滤态放行 onDiff', () => {
    const tree = src('src/renderer/src/components/workbench/WorkspaceTree.tsx')
    // 会话优先：台账段是「本次改动」的诚实答案（0.5.3 阶段 C 另一半）。
    expect(tree).toContain("agentSessionEngineCall(conversationId, 'getFileDiff', [entry.path])")
    expect(tree).toContain("setDiffState({ kind: 'session', text: seg })")
    // git 兜底原样保留（段缺席的竞态：modified 落回 git 视角）。
    expect(tree).toContain("action: 'diff', cwd: workspaceDir, files: [entry.path]")
    expect(tree).toContain("t('workspaceTree.diffNoRepo')")
    expect(tree).toContain("t('workspaceTree.diffEmpty')")
    expect(tree).toContain("t('workspaceTree.diffNoSession')")
    expect(tree).toContain('onDiff={filterActive ? showDiff : undefined}')
    // 按钮挂在有计数的行（= 台账必有段）：created 带计数也有按钮，uncountable 无。
    expect(tree).toContain('onDiff && diffable')
    // created 拿不到段时不落 git（git 对它没有历史），如实告知。
    expect(tree).toContain("marks.get(entry.path) === 'created'")
  })

  it('TreeRow diff 按钮不抢选择/展开（stopPropagation 纪律）', () => {
    const tree = src('src/renderer/src/components/workbench/WorkspaceTree.tsx')
    // 锚该标签的「最后」出现处（2026-12-16 P0 右键四刀）：TreeRow 现在还有
    // 同标签的行右键菜单 rowMenu，先于悬停钮出现在文件里，indexOf 会切到
    // 菜单——这颗钉子的对象始终是悬停按钮。
    const diffBtn = tree.slice(tree.lastIndexOf("t('workspaceTree.diffRowTitle')"))
    expect(diffBtn.slice(0, 500)).toContain('e.stopPropagation()')
  })

  it('WorkspaceAddressBar：不带改动标记（2026-10-30 裁定，ink 归树行与页签文字）', () => {
    // 刀三曾把台账点放上地址栏；2026-10-30 用户裁定地址栏只是名牌，圆点全撤
    // （会话改动的 created/modified ink 活在树行与页签的文字色上）。
    const bar = src('src/renderer/src/components/workbench/WorkspaceAddressBar.tsx')
    expect(bar).not.toContain('useSessionFileChangesStore')
    expect(bar).not.toContain('data-ws-change-dot')
    expect(bar).not.toContain('fileChangeMarks')
  })
})
