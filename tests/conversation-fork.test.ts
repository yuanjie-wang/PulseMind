/**
 * 会话分叉（消息级，2026-12-13，Pi 对标第一刀）：从第 N 条消息分叉 = 新会话
 * 复制 [0..N] 含该消息。DB 层真库往返走 scripts/probe-conversation-fork.mjs
 * （better-sqlite3 是 Electron ABI，vitest 起不来）——这里钉契约与接线：
 *   - 主进程：消息/工具结果 id 全量重铸（messages.id 是全局 PK，tool_results
 *     ref_id 是派生键）、history_summary 只在 frontier 落在复制区间内才带、
 *     计费/压缩/置顶不复制、分叉共享 workspace_dir 因此删除路径要查共享引用；
 *   - 通道：CONVERSATION_FORK 四层（channels/handler/preload/bridge）；
 *   - 渲染端：forkFromMessage 先冲防抖再 IPC、乐观插列表、走同一冷开激活；
 *     用户气泡与 assistant ⋯ 菜单两个入口。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const dbSource = read('src/main/storage/conversation.db.ts')
const workspaceSource = read('src/main/storage/conversation-workspace.ts')
const handlerSource = read('src/main/ipc/conversation.handler.ts')
const channelsSource = read('src/shared/ipc-channels.ts')
const preloadSource = read('src/preload/index.ts')
const bridgeSource = read('src/shared/types/electron-bridge.ts')
const controllerSource = read('src/renderer/src/hooks/useChatController.ts')
const groupSource = read('src/renderer/src/components/chat/MessageGroup.tsx')
const segmentSource = read('src/renderer/src/components/chat/SegmentView.tsx')
const chatViewSource = read('src/renderer/src/components/layout/ChatView.tsx')
const appSource = read('src/renderer/src/App.tsx')
const popoutSource = read('src/renderer/src/popout/PopoutApp.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

const forkBody = (): string => {
  const start = dbSource.indexOf('export function forkConversation')
  expect(start).toBeGreaterThan(0)
  return dbSource.slice(start, dbSource.indexOf('listExpiredConversationIds', start))
}

describe('分叉：DB 层契约', () => {
  it('源会话行直读全列（hydrate 不带的那批）', () => {
    expect(forkBody()).toMatch(
      /SELECT title, type, project_id, workspace_dir, approval_mode, profile_id, plan_mode, work_mode,\s*summary, keywords, history_summary, history_summary_frontier, fork_seed_id\s*\n\s*FROM conversations WHERE id = \? AND deleted_at IS NULL/,
    )
  })

  it('消息按 created_at + rowid 稳定排序，区间含分叉点', () => {
    const body = forkBody()
    expect(body).toContain('ORDER BY created_at ASC, rowid ASC')
    expect(body).toContain('let kept = rows.slice(0, cut + 1)')
    expect(body).toContain('if (cut === -1) return null')
  })

  it('会话与消息 id 全部重铸（messages.id 是全局 PK）', () => {
    const body = forkBody()
    expect(body).toContain('newIdOf.set(m.id, `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`)')
    expect(body).toContain('INSERT INTO messages')
    expect(body).toContain('newMsgId, newId, m.role')
  })

  it('tool_results 随消息复制，ref_id 按新 msg id 派生重铸', () => {
    const body = forkBody()
    expect(body).toContain('SELECT content, is_error, tool_name FROM tool_results WHERE ref_id = ?')
    expect(body).toContain('const newRef = `${newMsgId}_${tr.tool_use_id}`')
    // 2026-12-16 性能刀：复制行带上落库的 tool_name（统计侧免回填分叉行）
    expect(body).toContain('insertToolResult.run(newRef, newId, newMsgId, idx, tr.tool_use_id, data.content, data.is_error, data.tool_name ?? null)')
    expect(body).toContain('tool_result_id: newRef')
  })

  it('history_summary 只在 frontier 落在复制区间内才带（id 对不上比丢摘要更糟）', () => {
    const body = forkBody()
    expect(body).toContain('newIdOf.get(source.history_summary_frontier) ?? null')
    expect(body).toContain('const keepSummary = Boolean(source.history_summary && mappedFrontier)')
    expect(body).toContain('keepSummary ? source.history_summary : null')
    expect(body).toContain('keepSummary ? mappedFrontier : null')
  })

  it('复制的是「对话语境」：审批/模型/项目随行', () => {
    const body = forkBody()
    for (const col of ['project_id', 'workspace_dir', 'approval_mode', 'profile_id', 'plan_mode', 'work_mode', 'summary', 'keywords']) {
      expect(body).toContain(col)
    }
  })

  it('不复制计费/压缩/置顶（新会话归零）', () => {
    const body = forkBody()
    // 源 SELECT 与会话 INSERT 都不碰这三列。
    expect(body).not.toContain('token_usage')
    expect(body).not.toMatch(/SELECT[\s\S]{0,200}last_compaction/)
    expect(body).not.toMatch(/INSERT INTO conversations[\s\S]{0,300}pinned/)
  })

  it('计费三列与 compressed_ids 不随消息行（计费从零开始要贯穿到全量保存）', () => {
    const body = forkBody()
    // 消息 INSERT 不碰计费列与 compressed_ids：全量保存会按消息计费列重播
    // 计费行（saveConversationInner），列不清空＝分叉历史在用量统计里翻倍
    // （2026-12-17 实锤）；compressed_ids 引用源会话的消息 id，随行只会悬空。
    expect(body).not.toMatch(/INSERT INTO messages[\s\S]{0,300}input_tokens/)
    expect(body).not.toMatch(/INSERT INTO messages[\s\S]{0,300}compressed_ids/)
    expect(body).toContain('m.liked ?? 0, m.favorited ?? 0, m.processing_ms, m.auto_summary ?? 0')
  })

  it('边界修补：纯 tool_result 后随消息并入，悬空 tool_use 剥块、剥空弃整条', () => {
    const body = forkBody()
    // 并入臂：紧随切割点的纯 tool_result 消息（一混用户文本就停）
    expect(body).toContain("blocks.every((b) => b.type === 'tool_result')")
    expect(body).toContain("!blocks!.some((b) => b.type === 'tool_result' && !resolved.has((b as ToolResultBlock).tool_use_id))")
    // 剥块臂：源会话被打断、结果从未落库的调用不进分叉
    expect(body).toContain("b.type === 'tool_use' && !resolved.has((b as ToolUseBlock).id)")
    expect(body).toContain('if (filtered.length === 0) return false')
  })

  it('单事务写入：半截分叉不存在', () => {
    const body = forkBody()
    const tx = body.indexOf('database.transaction(() => {')
    const convRun = body.indexOf('.run(\n      newId')
    const msgLoop = body.indexOf('const newMsgId = newIdOf.get(m.id)!')
    const commit = body.indexOf('})()', tx)
    expect(tx).toBeGreaterThan(0)
    expect(convRun).toBeGreaterThan(tx)
    expect(msgLoop).toBeGreaterThan(convRun)
    expect(commit).toBeGreaterThan(msgLoop)
  })

  it('新 id 同秒碰撞加 -2/-3 后缀（与渲染端铸造形态同族）', () => {
    expect(forkBody()).toContain("let newId = `conv_${ts}`")
    expect(forkBody()).toMatch(/newId = `conv_\$\{ts\}-\$\{n\}`/)
  })
})

describe('分叉：共享工作区守卫', () => {
  it('删除会话的工作区前查「另一行活会话是否还引用同一目录」', () => {
    expect(workspaceSource).toContain(
      "SELECT 1 FROM conversations WHERE workspace_dir = ? AND id <> ? AND deleted_at IS NULL LIMIT 1",
    )
  })

  it('共享时跳过删除（分叉全部删除后源清理路径自然恢复）', () => {
    expect(workspaceSource).toMatch(/const shared = getDb\(\)[\s\S]{0,300}if \(shared\) return false\s*\n\s*await rm\(dir,/)
  })
})

describe('分叉：IPC 四层', () => {
  it('通道注册', () => {
    expect(channelsSource).toContain("CONVERSATION_FORK: 'conversation:fork'")
  })

  it('handler 调用 forkConversation 并广播标题事件（其它窗口侧栏同步）', () => {
    expect(handlerSource).toContain('IPC_CHANNELS.CONVERSATION_FORK')
    expect(handlerSource).toContain('forkConversation(sourceId, upToMessageId, title)')
    expect(handlerSource).toMatch(/CONVERSATION_TITLE_CHANGED[\s\S]{0,200}result\.id/)
  })

  it('失败如实返回 null（源/消息不存在由主进程判，不抛给 UI）', () => {
    expect(handlerSource).toMatch(
      /try \{[\s\S]{0,400}forkConversationIntoNewWorktree\(sourceId, upToMessageId, title\)[\s\S]{0,900}catch \(e\) \{[\s\S]{0,200}return null/,
    )
  })

  it('preload 与 bridge 签名同步（title 本地化在渲染端，主进程语言中立；opts 落新树）', () => {
    expect(preloadSource).toMatch(
      /forkConversation: \(sourceId: string, upToMessageId: string, title\?: string, opts\?: \{ newWorktree\?: boolean \}\) =>\s*ipcRenderer\.invoke\(IPC_CHANNELS\.CONVERSATION_FORK, sourceId, upToMessageId, title, opts\)/,
    )
    expect(bridgeSource).toContain('forkConversation: (sourceId: string, upToMessageId: string, title?: string, opts?: { newWorktree?: boolean }) => Promise<ConversationForkResult | null>')
    expect(read('src/shared/types/conversation.ts')).toContain('export interface ConversationForkResult')
  })
})

describe('分叉：落新工作树（worktree parity，2026-12-16）', () => {
  const serviceSource = read('src/main/services/conversation-fork-service.ts')
  const convTypeSource = read('src/shared/types/conversation.ts')

  it('service：先分叉后建树；path:\'\' 强制默认基目录；成功改绑新会话的 workspace_dir', () => {
    expect(serviceSource).toContain('forkConversation(sourceId, upToMessageId, title)')
    expect(serviceSource).toContain('checkIsRepo(repoDir)')
    expect(serviceSource).toContain("gitWorktreeAdd(repoDir, '', branch)")
    expect(serviceSource).toContain('setConversationWorkspaceDir(result.id, tree.path)')
    expect(serviceSource).toContain("branch = `fork/${worktreeSlug(title?.trim() || 'fork')}-${hhmmss}-${suffix}`")
    // 同秒同标题靠随机后缀避免撞分支（2026-12-17）
    expect(serviceSource).toContain("Math.random().toString(36).slice(2, 6)")
  })

  it('git 失败诚实降级：分叉成立、worktreeNote 带错误原文（绝不静默换语义）', () => {
    expect(serviceSource).toMatch(/catch \(err\) \{[\s\S]{0,200}return \{ \.\.\.result, worktreeNote:/)
    expect(convTypeSource).toContain('worktree?: { path: string; branch: string }')
    expect(convTypeSource).toContain('worktreeNote?: string')
  })

  it('handler 按 opts.newWorktree 路由到 service', () => {
    expect(handlerSource).toMatch(/opts\?\.newWorktree\s*\?\s*await forkConversationIntoNewWorktree/)
  })

  it('渲染端：三处菜单共用 forkMenuItems（落新树项 + newWorktree: true）', () => {
    expect(groupSource).toMatch(/forkMenuItems[\s\S]{0,700}fork-worktree[\s\S]{0,300}newWorktree: true/)
    expect((groupSource.match(/\.\.\.forkMenuItems/g) ?? []).length).toBe(3)
    // 悬停快分叉钮保持原语义，不带落树
    const hoverIdx = groupSource.indexOf('user-msg-fork')
    expect(groupSource.slice(hoverIdx, hoverIdx + 400)).toContain('onForkFromMessage(persistedMsgId)')
    expect(groupSource.slice(hoverIdx, hoverIdx + 400)).not.toContain('newWorktree')
  })

  it('controller：opts 穿透 + 落树回执/降级 toast', () => {
    expect(controllerSource).toMatch(/forkFromMessage[\s\S]{0,200}opts\?: \{ newWorktree\?: boolean \}/)
    expect(controllerSource).toContain('forkConversation(convId, messageId, title, opts)')
    expect(controllerSource).toContain('chatView.forkWorktreeOk')
    expect(controllerSource).toContain('chatView.forkWorktreeFallback')
  })

  it('i18n 两 locale 同步（落树项 + 回执 + 降级）', () => {
    for (const key of ['forkFromHereNewWorktree', 'forkWorktreeOk', 'forkWorktreeFallback']) {
      expect(zhSource).toContain(key)
      expect(enSource).toContain(key)
    }
  })
})

describe('分叉：渲染端接线', () => {
  it('forkFromMessage：冲防抖 → IPC → 乐观插列表 → 冷开激活', () => {
    const start = controllerSource.indexOf('const forkFromMessage')
    expect(start).toBeGreaterThan(0)
    const body = controllerSource.slice(start, start + 1600)
    expect(body).toContain('saveCurrentConversation')
    expect(body).toContain('forkConversation(')
    expect(body).toContain("'prepend'")
    expect(body).toContain('handleSelectConversation(result.id)')
    expect(body).toContain('chatView.forkFailed')
    expect(body).toContain('chatView.forkedTitle')
  })

  it('用户气泡悬停条与 assistant ⋯ 菜单两个入口', () => {
    expect(groupSource).toContain('onForkFromMessage')
    expect(groupSource).toContain('user-msg-fork')
    expect(groupSource).toContain("key: 'fork'")
    expect(groupSource).toContain('BranchesOutlined')
  })

  it('props 逐层转发到 App / Popout', () => {
    expect(segmentSource).toContain('onForkFromMessage')
    expect(chatViewSource).toContain('onForkFromMessage')
    expect(appSource).toContain('onForkFromMessage={forkFromMessage}')
    expect(popoutSource).toContain('onForkFromMessage={forkFromMessage}')
  })

  it('i18n 两 locale 同步', () => {
    for (const key of ['forkFromHere', 'forkedTitle', 'forkFailed']) {
      expect(zhSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
      expect(enSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
    }
  })
})
