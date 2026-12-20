/**
 * WS9 渲染进程崩溃/重载恢复：重建后的渲染端必须从主进程 snapshot 重新附着
 * 到活会话（而非用 DB hydrate 覆盖主侧活引擎），并且普通 reload（HMR 全量
 * 刷新、手动刷新）与 crash reload 共用同一条 one-shot 恢复通道。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isLiveSessionSnapshot } from '../src/shared/agent-session/mirror'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

function sliceBetween(text: string, start: string, end: string): string {
  const a = text.indexOf(start)
  expect(a).toBeGreaterThan(-1)
  const b = text.indexOf(end, a + start.length)
  expect(b).toBeGreaterThan(a)
  return text.slice(a, b)
}

describe('isLiveSessionSnapshot', () => {
  const snap = (status: string, messages: unknown[] = []) => ({
    messages,
    status: { status } as { status: string },
  })

  it('treats content as live even for an idle session', () => {
    expect(isLiveSessionSnapshot(snap('idle', [{ id: 'm1' }]))).toBe(true)
  })

  it('treats active statuses as live even before the first message lands', () => {
    for (const status of ['queued', 'streaming', 'executing', 'awaiting_approval', 'awaiting_user_input', 'retrying']) {
      expect(isLiveSessionSnapshot(snap(status))).toBe(true)
    }
  })

  it('leaves empty idle/error/completed snapshots and null to the DB path', () => {
    expect(isLiveSessionSnapshot(null)).toBe(false)
    expect(isLiveSessionSnapshot(undefined)).toBe(false)
    expect(isLiveSessionSnapshot(snap('idle'))).toBe(false)
    expect(isLiveSessionSnapshot(snap('error'))).toBe(false)
    expect(isLiveSessionSnapshot(snap('completed'))).toBe(false)
  })
})

describe('renderer reload recovery wiring', () => {
  it('arms one-shot recovery on main-frame reloads as well as crashes', () => {
    const main = read('src/main/index.ts')
    const nav = sliceBetween(main, "mainWindow.webContents.on('did-start-navigation'", '// `did-frame-navigate`')
    expect(nav).toContain('details.isMainFrame && !details.isSameDocument')
    expect(nav).toContain('armCrashRecovery(mainWc.id)')
    // The crash path keeps its own arming + reload.
    const crash = sliceBetween(main, "app.on('render-process-gone'", "app.on('child-process-gone'")
    expect(crash).toContain('armCrashRecovery(wc.id)')
    expect(crash).toContain('wc.reload()')
  })

  it('reattaches the restored conversation via snapshot before hydrating DB', () => {
    const persistence = read('src/renderer/src/hooks/useConversationPersistence.ts')
    const select = sliceBetween(
      persistence,
      'const handleSelectConversation = useCallback',
      '// ── Popout adoption',
    )
    const snapAt = select.indexOf('window.electronAPI.agentSessionSnapshot(key)')
    const hydrateAt = select.indexOf('window.electronAPI.hydrateConversation(key, 4000).then(async conv =>')
    expect(snapAt).toBeGreaterThan(-1)
    expect(hydrateAt).toBeGreaterThan(-1)
    expect(snapAt).toBeLessThan(hydrateAt)

    const liveAt = select.indexOf('if (isLiveSessionSnapshot(snap))')
    const coldAt = select.indexOf('engine.loadConversation(agentMsgs)')
    expect(liveAt).toBeGreaterThan(-1)
    expect(coldAt).toBeGreaterThan(liveAt)

    // The live arm seeds the mirror from the snapshot and returns before the
    // DB hydrate can write the main-hosted engine.
    const liveArm = select.slice(liveAt, coldAt)
    expect(liveArm).toContain('seedSessionSnapshot(key, snap!)')
    expect(liveArm).toContain('setStreamingBlocks([...engine.streamingBlocks])')
    expect(liveArm).toContain('saveQueueRef.current.seed(key, baseline)')
    expect(liveArm).toContain('return')
    expect(liveArm).not.toContain('engine.loadConversation')
  })

  it('App consumes the one-shot target and switches the rebuilt view onto it', () => {
    const app = read('src/renderer/src/App.tsx')
    expect(app).toContain('consumeCrashRecoveryConversation')
    expect(app).toContain('setActiveConversationKey(restoreConvId)')
    expect(app).toContain('setActiveConversation')
  })
})
