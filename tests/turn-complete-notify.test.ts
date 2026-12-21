/**
 * Ordinary turn-completion OS notification pins:
 *  1. pure decision matrix (utils/turn-notify.ts) — watching/focus/popout/
 *     secondary-window/background-notice-turn gates;
 *  2. wiring scans — terminal status hook in useConversationEngine, controller
 *     orchestration, IPC/preload/bridge/handler, settings normalize + toggle,
 *     i18n keys in both locales.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shouldNotifyTurnComplete, type TurnNotifyContext } from '../src/renderer/src/utils/turn-notify'

const REPO = process.cwd()
const src = (rel: string): string => readFileSync(join(REPO, rel), 'utf8')

const base: TurnNotifyContext = {
  watching: false,
  poppedOut: false,
  windowAttentive: false,
  secondaryWindow: false,
  fromBackgroundNotice: false,
}

describe('shouldNotifyTurnComplete — decision matrix', () => {
  it('active + focused/visible window stays silent', () => {
    expect(shouldNotifyTurnComplete({ ...base, watching: true, windowAttentive: true })).toBe(false)
  })

  it('active + blurred/minimized/hidden window notifies', () => {
    expect(shouldNotifyTurnComplete({ ...base, watching: true, windowAttentive: false })).toBe(true)
  })

  it('non-active conversation notifies (even when the window has focus)', () => {
    expect(shouldNotifyTurnComplete({ ...base, watching: false, windowAttentive: true })).toBe(true)
  })

  it('popped-out conversation is deferred by the main window (popout owns it)', () => {
    expect(shouldNotifyTurnComplete({ ...base, poppedOut: true })).toBe(false)
    // the popout window itself still notifies its own active conversation when unfocused
    expect(shouldNotifyTurnComplete({ ...base, secondaryWindow: true, watching: true, windowAttentive: false })).toBe(true)
  })

  it('secondary window never reports other conversations', () => {
    expect(shouldNotifyTurnComplete({ ...base, secondaryWindow: true, watching: false })).toBe(false)
    expect(shouldNotifyTurnComplete({ ...base, secondaryWindow: true, watching: true, windowAttentive: true })).toBe(false)
  })

  it('background-notice delivery turns stay silent (process exit already notified)', () => {
    expect(shouldNotifyTurnComplete({ ...base, fromBackgroundNotice: true })).toBe(false)
    expect(shouldNotifyTurnComplete({ ...base, fromBackgroundNotice: true, watching: true, windowAttentive: false })).toBe(false)
  })
})

describe('terminal turn status wiring', () => {
  it('useConversationEngine detects completed/error transitions and skips background-notice turns', () => {
    const h = src('src/renderer/src/hooks/useConversationEngine.ts')
    expect(h).toContain("import { isBackgroundNoticeText } from '../../../shared/background-notice'")
    expect(h).toContain('onTurnComplete?: (')
    expect(h).toContain('const prevStatus = st.agentStatus.status')
    expect(h).toContain("data.type === 'status' || data.type === 'error'")
    expect(h).toContain("nextStatus !== prevStatus && (nextStatus === 'completed' || nextStatus === 'error')")
    expect(h).toContain('fromBackgroundNotice')
    expect(h).toContain('onTurnCompleteRef.current?.(sessionId, nextStatus')
  })

  it('useChatController orchestrates with the focus/popout/secondary gates', () => {
    const c = src('src/renderer/src/hooks/useChatController.ts')
    expect(c).toContain('shouldNotifyTurnComplete')
    expect(c).toContain('document.hasFocus() && document.visibilityState === \'visible\'')
    expect(c).toContain('secondaryWindow: options.savesEnabled === false')
    expect(c).toContain('agentSessionNotifyTurnComplete?.(')
    expect(c).toContain("t('turnNotify.notifyTitle', { title })")
    expect(c).toContain("t('turnNotify.notifyErrorTitle', { title })")
  })
})

describe('IPC + settings + UI wiring', () => {
  it('channel, preload, bridge and handler exist; handler gates on turnComplete', () => {
    expect(src('src/shared/ipc-channels.ts')).toContain("AGENT_SESSION_NOTIFY_TURN_COMPLETE: 'agent-session:notify-turn-complete'")
    expect(src('src/preload/index.ts')).toContain('AGENT_SESSION_NOTIFY_TURN_COMPLETE')
    expect(src('src/preload/index.ts')).toContain('agentSessionNotifyTurnComplete')
    expect(src('src/shared/types/electron-bridge.ts')).toContain('agentSessionNotifyTurnComplete')
    const h = src('src/main/ipc/agent-session.handler.ts')
    expect(h).toContain('AGENT_SESSION_NOTIFY_TURN_COMPLETE')
    expect(h).toContain('settings.notifications?.turnComplete === false')
  })

  it('settings type + normalize + runtime toggle + both locales carry the keys', () => {
    expect(src('src/shared/types/settings.ts')).toContain('turnComplete?: boolean')
    expect(src('src/main/storage/settings-store.ts')).toContain('turnComplete: group.turnComplete !== false,')
    expect(src('src/renderer/src/components/settings/DataRuntimeSettings.tsx')).toContain("toggle('turnComplete'")
    const zh = src('src/renderer/src/i18n/locales/zh.ts')
    const en = src('src/renderer/src/i18n/locales/en.ts')
    for (const loc of [zh, en]) {
      expect(loc).toContain('turnNotify:')
      expect(loc).toContain('notifyTitle:')
      expect(loc).toContain('notifyErrorTitle:')
      expect(loc).toContain('turnComplete:')
      expect(loc).toContain('turnCompleteHelp:')
    }
  })
})
