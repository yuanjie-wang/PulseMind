/**
 * 会话软删除 + 撤销窗 + 保留期 purge（2026-12-12 Nielsen 审查 P0-2）。
 * DB 层真库断言走 scripts/probe-* 惯例（better-sqlite3 是 Electron ABI，
 * vitest 起不来）——这里钉三层 wiring：
 *   - 主进程：迁移列、软删/恢复的 SQL 语义（守卫谓词必须在 WHERE 里）、
 *     七处用户可见查询的 IS NULL 过滤、handler 语义翻转、purge 收敛点
 *     （工作区目录先于行、保留期 30 天、启动 + 唤醒两臂）；
 *   - 通道：CONVERSATION_RESTORE 三件套（channels/preload/bridge）、
 *     deleteConversation 的 boolean 返回与 deleteWorkspace 旗标退役；
 *   - 渲染端：撤销 toast 接线（条目捕获、restore 假值不装成功、插回排序）
 *     与确认框的「运行中警示」。
 * 新增面向用户的会话查询面时，IS NULL 过滤缺一处即红。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const dbSource = read('src/main/storage/conversation.db.ts')
const workspaceSource = read('src/main/storage/conversation-workspace.ts')
const handlerSource = read('src/main/ipc/conversation.handler.ts')
const databaseSource = read('src/main/storage/database.ts')
const indexSource = read('src/main/index.ts')
const channelsSource = read('src/shared/ipc-channels.ts')
const preloadSource = read('src/preload/index.ts')
const bridgeSource = read('src/shared/types/electron-bridge.ts')
const persistenceSource = read('src/renderer/src/hooks/useConversationPersistence.ts')
const rowsSource = read('src/renderer/src/components/layout/ConversationRows.tsx')
const notifyCoreSource = read('src/renderer/src/utils/notify-core.ts')
const notifySource = read('src/renderer/src/utils/notify.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

describe('软删除：DB 层', () => {
  it('迁移列 deleted_at 存在', () => {
    expect(databaseSource).toContain("ALTER TABLE conversations ADD COLUMN deleted_at TEXT")
  })

  it('softDeleteConversation 只打未删行——重复删除不刷新撤销窗起点', () => {
    expect(dbSource).toMatch(
      /export function softDeleteConversation[\s\S]{0,200}SET deleted_at = \? WHERE id = \? AND deleted_at IS NULL/,
    )
  })

  it('restoreConversation 只清已删行——purge 过的行如实返回 false', () => {
    expect(dbSource).toMatch(
      /export function restoreConversation[\s\S]{0,200}SET deleted_at = NULL WHERE id = \? AND deleted_at IS NOT NULL/,
    )
  })

  it('硬删 deleteConversation 保留（项目删除/表单助手生命周期走它）', () => {
    expect(dbSource).toContain('DELETE FROM conversations WHERE id = ?')
  })

  // 七处面向用户的查询面：桌面列表 / 扩展列表 / 保留期候选 / 记忆 sweep /
  // 记忆提取窗口 / 会话关键词搜索 / 消息正文搜索。
  it('listConversations 过滤软删行', () => {
    expect(dbSource).toContain("WHERE c.type = 'normal'\n          AND c.deleted_at IS NULL")
  })
  it('listConversationsByOrigin 过滤软删行（扩展面板历史）', () => {
    expect(dbSource).toContain('WHERE c.origin = ?\n         AND c.deleted_at IS NULL')
  })
  it('listExpiredConversationIds 跳过软删行（purge 独占它们）', () => {
    expect(dbSource).toContain('pinned = 0) AND deleted_at IS NULL')
  })
  it('listMemorySweepCandidates 过滤软删行', () => {
    expect(dbSource).toContain("WHERE c.type = 'normal'\n      AND c.deleted_at IS NULL")
  })
  it('listConversationsForMemory 过滤软删行（撤销窗内不被后台 sweep 捞走）', () => {
    expect(dbSource).toMatch(/listConversationsForMemory[\s\S]{0,800}conditions\.push\('deleted_at IS NULL'\)/)
  })
  it('conversationExists 过滤软删行（记忆整理器「来源会话已删」信号，2026-12-21）', () => {
    expect(dbSource).toMatch(/export function conversationExists[\s\S]{0,200}deleted_at IS NULL/)
    expect(channelsSource).toContain("CONVERSATION_EXISTS: 'conversation:exists'")
    expect(handlerSource).toContain('CONVERSATION_EXISTS')
    expect(preloadSource).toContain('conversationExists: (id: string)')
    expect(bridgeSource).toContain('conversationExists: (id: string)')
    expect(read('src/renderer/src/agent/host/types.ts')).toContain("'conversationExists'")
    expect(read('src/main/agent/main-host.ts')).toContain('conversationExists: async (id) => conversationExists(id)')
  })
  it('searchConversationsByKeyword 过滤软删行', () => {
    expect(dbSource).toMatch(
      /searchConversationsByKeyword[\s\S]{0,1200}\[`type = 'normal' AND \(\$\{terms\.join\(' OR '\)\}\)`, 'deleted_at IS NULL',/,
    )
  })
  it('searchMessagesByKeyword 过滤软删行', () => {
    expect(dbSource).toContain("WHERE c.type = 'normal' AND c.deleted_at IS NULL AND ${hostedOriginExclusion('c')}")
  })
})

describe('软删除：purge 收敛点', () => {
  it('purge 先删工作区目录再删行（守卫读行内绑定，顺序即契约）', () => {
    expect(workspaceSource).toMatch(/await deleteConversationWorkspace\(row\.id\)\s*\n\s*deleteConversation\(row\.id\)/)
  })

  it('保留期默认 30 天，cutoff 从它计算', () => {
    expect(workspaceSource).toContain('export const SOFT_DELETE_RETENTION_DAYS = 30')
    expect(workspaceSource).toMatch(/retentionDays \* 24 \* 60 \* 60 \* 1000/)
  })

  it('purge 只捞过保留期的软删行', () => {
    expect(workspaceSource).toContain("SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT 200")
  })

  it('启动与 resume 两臂都接线 purge（长驻进程靠 resume 补刀）', () => {
    const hits = indexSource.match(/purgeExpiredDeletedConversations\(\)/g) ?? []
    expect(hits.length).toBeGreaterThanOrEqual(2)
  })
})

describe('软删除：IPC 通道', () => {
  it('CONVERSATION_RESTORE 通道注册', () => {
    expect(channelsSource).toContain("CONVERSATION_RESTORE: 'conversation:restore'")
    expect(handlerSource).toContain('IPC_CHANNELS.CONVERSATION_RESTORE')
  })

  it('用户面删除走软删；硬删只跟在 opts.hard 之后（生命周期清理专用）', () => {
    expect(handlerSource).toMatch(
      /if \(opts\?\.hard\) \{[\s\S]{0,200}deleteConversation\(id\)[\s\S]{0,120}return softDeleteConversation\(id\)/,
    )
  })

  it('渲染端的用户面删除不带 hard（侧栏删除/逐出都走软删）', () => {
    expect(persistenceSource).not.toContain('hard: true')
  })

  it('表单助手丢弃槽位走 hard（槽位 id 会被复用，软删会让复用行隐身再被 purge）', () => {
    const lifecycleSource = read('src/renderer/src/components/form-assist/session-lifecycle.ts')
    expect(lifecycleSource).toContain('deleteConversation(convId, { hard: true, deleteWorkspace: true })')
  })

  it('preload：restoreConversation 接线、deleteConversation 返回 boolean', () => {
    expect(preloadSource).toMatch(
      /deleteConversation: \(id: string, opts\?: \{ hard\?: boolean; deleteWorkspace\?: boolean \}\): Promise<boolean> => ipcRenderer\.invoke\(IPC_CHANNELS\.CONVERSATION_DELETE, id, opts\)/,
    )
    expect(preloadSource).toMatch(/restoreConversation: \(id: string\): Promise<boolean> => ipcRenderer\.invoke\(IPC_CHANNELS\.CONVERSATION_RESTORE, id\)/)
  })

  it('bridge：类型与语义同步（hard 仅限生命周期清理）', () => {
    expect(bridgeSource).toContain('deleteConversation: (id: string, opts?: { hard?: boolean; deleteWorkspace?: boolean }) => Promise<boolean>')
    expect(bridgeSource).toContain('restoreConversation: (id: string) => Promise<boolean>')
    expect(bridgeSource).toMatch(/`opts\.hard` 仅限生命周期清理/)
  })

  it('写即复活：两处 upsert 都清 deleted_at（活着的会话不会被 purge 误硬删）', () => {
    const hits = dbSource.match(/deleted_at = NULL/g) ?? []
    // softDelete 的 UPDATE 与两处 upsert 共三处
    expect(hits.length).toBeGreaterThanOrEqual(3)
    expect(dbSource).toMatch(/history_summary_frontier = excluded\.history_summary_frontier,\s*\n\s*fork_seed_id[\s\S]{0,500}deleted_at = NULL/)
    // 追加写那条同款
    expect(dbSource).toMatch(/updated_at = MAX\(conversations\.updated_at, excluded\.updated_at\),[\s\S]{0,450}-- 写即复活（同 saveConversationInner）[\s\S]{0,80}deleted_at = NULL/)
  })
})

describe('软删除：渲染端撤销接线', () => {
  it('删除先捕获条目再摘列表，删除成功才发撤销 toast', () => {
    expect(persistenceSource).toMatch(
      /const entry = conversationsRef\.current\.find\(\(c\) => String\(c\.key\) === key\)\s*\n\s*removeConversation\(key\)/,
    )
    expect(persistenceSource).toMatch(/if \(!deleted \|\| !entry\) return/)
    expect(persistenceSource).toContain('notifyUndo(')
  })

  it('restore 假值不装成功：purge 过的行如实报已超保留期', () => {
    expect(persistenceSource).toMatch(/if \(!restored\) \{\s*\n\s*notify\.error\(t\('conversationSidebar\.undoExpired'\)\)/)
  })

  it('撤销把条目插回列表并走同一条排序（置顶/时间序恢复）', () => {
    expect(persistenceSource).toContain('setConversations(sortConversations([...conversationsRef.current, entry]))')
  })

  it('逐出路径不再携带 deleteWorkspace 旗标', () => {
    expect(persistenceSource).not.toContain('deleteWorkspace: true')
  })

  it('确认框对运行中的会话点名「删除将中止任务」', () => {
    expect(rowsSource).toMatch(/const running = \(lights \? lights\[conv\.key\] : useConvLightsStore\.getState\(\)\.convLights\[conv\.key\]\) === 'running'/)
    expect(rowsSource).toMatch(/running && <span>\{t\('conversationSidebar\.deleteRunningContent'\)\}/)
  })
})

describe('软删除：undo toast 通道与 i18n', () => {
  it('NotifySink 带 optional undo，NotifyBridge 绑定它，notifyUndo 提供静态回落', () => {
    expect(notifyCoreSource).toMatch(/undo\?\(message: string, actionLabel: string, onAction: \(\) => void\): void/)
    expect(notifySource).toMatch(/undo: \(m, actionLabel, onAction\)/)
    expect(notifySource).toMatch(/export function notifyUndo\(/)
    expect(notifySource).toContain('antdStaticMessage.destroy(key)')
  })

  it('新文案两 locale 同步', () => {
    const keys = ['deleteContent', 'deleteRunningContent', 'deletedToast', 'undo', 'undoExpired', 'undoFailed', 'restored']
    for (const key of keys) {
      expect(zhSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
      expect(enSource).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
    }
  })

  it('删除文案不再谎称不可撤销（撤销窗就是出口）', () => {
    expect(zhSource).toContain('「{{label}}」将被移出列表，保留 30 天后自动清除。')
    expect(enSource).toContain('"{{label}}" will be removed from the list and purged automatically after 30 days.')
  })
})
