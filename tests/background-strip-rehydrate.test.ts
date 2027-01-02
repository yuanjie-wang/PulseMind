/**
 * 后台任务面三刀（2026-12-29，Windows 实报「exec 后台任务：卡片回执在、进程
 * 在跑、悬浮条永远不出现」）：
 *
 * ① 死 pid 不上屏——session-manager 的整卷消息载荷（messages_append /
 *    messages / messages_update / snapshot）原样携带块对象，持久化的
 *    backgroundPid 让重开/重载的镜像永远给 CommandCard 供养「后台运行中」
 *    行与 kill 钮。withoutDeadBackgroundPids 在出线时摘死 pid（判活与
 *    emitToolStatusDiff 同一扇门 svcIsBackgroundPidAlive）。
 * ② 粘性回执翻转——mirror fold 的 background_task exit case：被追踪的包装
 *    进程先于负载退出时，exit 事件到达即摘 pid、落真实退出码（Windows 上
 *    powershell 包装壳的死活就是 main 能看见的全部真相）。
 * ③ 悬浮条重载播种——条子行原本只活在窗口内存 + 实时事件里（tool_status
 *    diff 对每块只发一次），重开/重载后的窗口永远等不到补发。挂载/换会话
 *    拉 ownership 表（engineCall getBackgroundTasks → svcListBackground），
 *    alive 行 upsert 回 store。
 *
 * 另钉 terminal.ts 的 logMain spawn/exit 诊断行（main.log 是 GUI 启动下
 * 包装壳死活的唯一取证通道）。
 *
 * session-manager 拖 DB 图（better-sqlite3 Electron-ABI），vitest 导不进来
 * ——接线一律源码扫描（房规同款），语义由 session-mirror（fold）与
 * background-tasks-store（store）两处真单测钉住。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')

const sessionManager = read('src/main/agent/session-manager.ts')
const mirror = read('src/shared/agent-session/mirror.ts')
const useConversationEngine = read('src/renderer/src/hooks/useConversationEngine.ts')
const strip = read('src/renderer/src/components/chat/BackgroundTasksStrip.tsx')
const terminal = read('src/main/services/terminal.ts')
const store = read('src/renderer/src/stores/backgroundTasksStore.ts')

describe('① 死 pid 不上屏（session-manager 出线清洗）', () => {
  it('helper exists and gates on svcIsBackgroundPidAlive — the same door as the diff', () => {
    expect(sessionManager).toMatch(/export function withoutDeadBackgroundPids\(/)
    // 判活只准走 svcIsBackgroundPidAlive（与 tool_status diff 同源），不准另起
    // 进程探活之类的第二事实源。
    expect(sessionManager).toMatch(/withoutDeadBackgroundPids[\s\S]{0,2000}?svcIsBackgroundPidAlive\(pid\)/)
  })

  it('scrubs all four outbound payload sites', () => {
    expect(sessionManager).toMatch(/messages_append.*items: withoutDeadBackgroundPids\(items\)/)
    expect(sessionManager).toMatch(/type: 'messages', messages: withoutDeadBackgroundPids\(messages\)/)
    expect(sessionManager).toMatch(/const updates = withoutDeadBackgroundPids\(messages\.slice\(0, lastLen\)\.filter/)
    expect(sessionManager).toMatch(/messages: withoutDeadBackgroundPids\(entry\.engine\.messages\)/)
  })

  it('keeps the engine-side block intact — scrub replaces, never mutates', () => {
    // 纯替换的契约：引擎块上的 pid 是 exec_kill 鉴权与 killTool 的路由依据，
    // 出线清洗动了原对象就是把 kill 通道一起洗掉。
    expect(sessionManager).toMatch(/const cleaned = \{ \.\.\.block \} as typeof block/)
    expect(sessionManager).toMatch(/delete \(cleaned as \{ backgroundPid\?: number \}\)\.backgroundPid/)
  })
})

describe('② mirror fold — background_task exit 翻转', () => {
  it('the fold handles background_task by flipping the sticky envelope', () => {
    expect(mirror).toMatch(/case 'background_task': \{[\s\S]{0,1600}?data\.phase !== 'exit'[\s\S]{0,1600}?backgroundPid !== data\.pid[\s\S]{0,1600}?exitCode: data\.code \?\? -1/)
  })

  it('the flip deletes the pid key and preserves block identity discipline', () => {
    expect(mirror).toMatch(/const flipped = \{ \.\.\.block, exitCode: data\.code \?\? -1 \} as ToolUseBlock/)
    expect(mirror).toMatch(/delete \(flipped as \{ backgroundPid\?: number \}\)\.backgroundPid/)
    // React.memo 契约：触碰的消息/块必须换对象，不就地图改。
    expect(mirror).toMatch(/msgTouched \? \{ \.\.\.msg, contentBlocks: blocks \} : msg/)
  })

  it('the desktop exit branch runs the fold before its pre-gate return', () => {
    // useConversationEngine 在镜像门前消费 exit（灯/投递早于 fold）——翻转
    // 必须在同一分支补跑，否则桌面窗的卡片永远不翻。
    expect(useConversationEngine).toMatch(/const stBg = statesRef\.current\.get\(sessionId\)/)
    expect(useConversationEngine).toMatch(/stBg && applySessionEvent\(stBg, data\)/)
    expect(useConversationEngine).toMatch(/pendingSyncRef\.current = \{ sessionId, st: stBg \}/)
  })
})

describe('③ 悬浮条重载播种', () => {
  it('the engine-call surface exposes the ownership list', () => {
    expect(sessionManager).toMatch(/case 'getBackgroundTasks': return svcListBackground\(sessionId\)/)
    expect(sessionManager).toMatch(/svcIsBackgroundPidAlive, svcListBackground \} from '\.\.\/services\/terminal'/)
  })

  it('the strip pulls the list on mount / conversation switch and seeds alive rows only', () => {
    expect(strip).toMatch(/agentSessionEngineCall\(conversationId, 'getBackgroundTasks', \[\]\)/)
    expect(strip).toMatch(/if \(!r\.alive \|\| typeof r\.pid !== 'number' \|\| r\.pid <= 0\) continue/)
    expect(strip).toMatch(/backgroundTaskLabelFromList\(String\(r\.name \|\| `pid=\$\{r\.pid\}`\)\)/)
    // 只播种不清理：事件先到的同 pid 行靠 upsert 幂等吸收。
    expect(strip).toMatch(/useBackgroundTasksStore\.getState\(\)\.upsert\(conversationId/)
  })

  it('the store ships the seeding label helper with the command-shaped cap', () => {
    expect(store).toMatch(/export function backgroundTaskLabelFromList\(text: string\): string \{[\s\S]{0,120}?return truncate\(text, 64\)/)
  })
})

describe('main.log 诊断（包装壳死活取证）', () => {
  it('background spawn/exit/error land in logs/main.log', () => {
    expect(terminal).toMatch(/import \{ logMain \} from '\.\.\/main-log'/)
    expect(terminal).toMatch(/logMain\('INFO', 'background-exec', `spawn pid=\$\{pid\} shell=\$\{shell\} cwd=\$\{effectiveCwd\} cmd=\$\{command\.slice\(0, 160\)\}`\)/)
    expect(terminal).toMatch(/logMain\('WARN', 'background-exec', `spawn error pid=\$\{pid\}: \$\{err\.message\}`\)/)
    expect(terminal).toMatch(/logMain\('INFO', 'background-exec', `exit pid=\$\{pid\} code=\$\{code\} elapsedMs=\$\{Date\.now\(\) - entry\.createdAt\}`\)/)
  })
})

describe('回执翻转的引擎半边（防回合终态 sweep 踩回）', () => {
  it('enqueueBackgroundNotice flips the engine block itself', () => {
    // 引擎块是 diff 的事实源：只翻镜像的话，sweep 清 registry 后的全量重发
    // 会把 fold 翻好的 exitCode 踩回 spawn 拍的 0、持久化把「运行中 pid」
    // 写回 DB。行为钉在 background-wakeup（真引擎），这里钉接线存在。
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toMatch(/enqueueBackgroundNotice = \(pid: number, code: number \| null\): void => \{[\s\S]{0,1800}?backgroundPid !== pid[\s\S]{0,600}?tu\.exitCode = code \?\? -1/)
    expect(engine).toMatch(/delete tu\.backgroundPid/)
  })
})
