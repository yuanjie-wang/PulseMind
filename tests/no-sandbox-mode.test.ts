/** The 'no-sandbox' approval level (2026-12-04, user: 「再加一档，就是忽略
 *  沙箱限制」). Product scope ruled by the user: lift the WORKSPACE write jail
 *  only — the deny roots (~/.ssh, ~/.aws, ~/.gnupg, ~/.pulsemind, keychain)
 *  stay, and the exec shell-write scan stays. These pins cover the wiring the
 *  pure-jail tests cannot see:
 *
 *   1. the ladder holds nothing back (the jail lives in the services layer,
 *      not in requiresApproval);
 *   2. the guard glue reads the level off the session context and passes the
 *      lift flag for nothing else;
 *   3. the lift happens AFTER the deny-root check (a refactor that moves the
 *      early return above it would hand out ~/.ssh);
 *   4. every enumerator of the ladder gained the new level — a dropdown
 *      missing it would make the mode reachable only from the DB/ws.
 *
 *  The jail semantics themselves are driven for real in path-jail.test.ts. */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_APPROVAL_MODE, requiresApproval, toSandboxApprovalMode } from '../src/shared/sandbox/policy'

const source = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf-8')

describe('no-sandbox — the approval ladder', () => {
  it('holds nothing back at any tier', () => {
    expect(requiresApproval('no-sandbox', 'read')).toBe(false)
    expect(requiresApproval('no-sandbox', 'write')).toBe(false)
    expect(requiresApproval('no-sandbox', 'exec')).toBe(false)
  })

  it('parses from a stored column / ws payload like any other level', () => {
    expect(toSandboxApprovalMode('no-sandbox')).toBe('no-sandbox')
  })

  it('is never what a fresh conversation silently starts at', () => {
    expect(DEFAULT_APPROVAL_MODE).not.toBe('no-sandbox')
  })
})

describe('no-sandbox — the guard glue', () => {
  it('reads the level off the ALS context; only no-sandbox lifts the jail', () => {
    const guard = source('src/main/sandbox/guard.ts')
    expect(guard).toContain("allowWritesOutsideWorkspace: ctx?.approvalMode === 'no-sandbox'")
  })

  it('lifts AFTER the deny-root check (secrets stay unreachable)', () => {
    const jail = source('src/shared/sandbox/path-jail.ts')
    const denyIndex = jail.indexOf('hitsDenyRoots({ denyRoots: input.denyRoots, resolved, ...extra })')
    const liftIndex = jail.indexOf('if (input.allowWritesOutsideWorkspace) return { ok: true, resolved }')
    expect(denyIndex).toBeGreaterThan(-1)
    expect(liftIndex).toBeGreaterThan(denyIndex)
  })

  it('keeps the exec shell-write scan in place (approval is not a bypass)', () => {
    // Both dispatch paths still scan unconditionally; no mode comparison may
    // appear in front of detectShellFileWrite.
    for (const rel of ['src/renderer/src/agent/engine/execution-flow.ts', 'src/renderer/src/agent/executors/domain-tools.ts']) {
      const src = source(rel)
      expect(src).toContain('detectShellFileWrite(')
      const call = src.indexOf('const trip = detectShellFileWrite(')
      expect(call).toBeGreaterThan(-1)
      expect(src.slice(Math.max(0, call - 200), call)).not.toContain("no-sandbox")
    }
  })
})

describe('no-sandbox — the live session context mirror', () => {
  const mgr = source('src/main/agent/session-manager.ts')

  it('seeds the level when the context is created', () => {
    expect(mgr).toContain('{ sessionId, workspaceDir, approvalMode, execAllowlist')
  })

  it('re-mirrors on option refresh, 授权 switch, and pin release', () => {
    const calls = mgr.match(/syncSandboxApprovalMode\(sessionId, entry\)/g) ?? []
    // refreshConversationApproval + refreshOptions + setApprovalMode + releaseRunPins
    expect(calls.length).toBeGreaterThanOrEqual(4)
  })
})

describe('no-sandbox — every enumerator carries the level', () => {
  it('desktop composer dropdown', () => {
    expect(source('src/renderer/src/components/chat/InputArea.tsx')).toContain("mode: 'no-sandbox'")
  })

  it('both locales', () => {
    expect(source('src/renderer/src/i18n/locales/zh.ts')).toContain("'no-sandbox': '完全访问'")
    expect(source('src/renderer/src/i18n/locales/en.ts')).toContain("'no-sandbox': 'Full access'")
  })

  it('extension panel dropdown', () => {
    expect(source('src/extension/ui/Composer.tsx')).toContain(
      "mode: 'no-sandbox', label: '完全访问', desc: '写入不限工作区，敏感目录仍拦截', icon: 'unlock'",
    )
    expect(source('src/extension/ui/styles.css')).toContain('.pm-approval-nosandbox')
  })

  it('routine and workflow run forms', () => {
    expect(source('src/renderer/src/components/routine/RoutineForm.tsx')).toContain(
      "{ value: 'no-sandbox', labelKey: 'routineForm.approvalNoSandbox' }",
    )
    expect(source('src/renderer/src/components/routine/WorkflowRunModal.tsx')).toContain(
      "{ value: 'no-sandbox', labelKey: 'routineForm.approvalNoSandbox' }",
    )
  })

  it('main-side whitelist gates', () => {
    expect(source('src/main/task/run-context.ts')).toContain("value !== 'no-sandbox'")
    expect(source('src/main/ipc/routine.handler.ts')).toContain("'no-sandbox'")
  })
})

/** The three names are one ladder, not three unrelated switches (user 2026-12-04:
 *  「档位看上去要呈递进关系」): 全部确认 → 自主模式 → 完全访问. Every surface
 *  that lists them must keep THAT order, and the dropdown owes the user one line
 *  per level saying what the step changes. The middle 'outside-ask' rung was
 *  removed the same day (user: 「去掉仅命令确认」); its stored rows must fall to
 *  the strict end, never to a wider guess. */
describe('no-sandbox — the three-step ladder and its one-line explanations', () => {
  const LADDER = ['always-ask', 'auto', 'no-sandbox']

  const orderIn = (src: string, needles: string[]): number[] => needles.map((n) => {
    const at = src.indexOf(n)
    expect(at, `missing: ${n}`).toBeGreaterThan(-1)
    return at
  })

  it('the ladder types are exactly the three rungs', () => {
    expect(toSandboxApprovalMode('always-ask')).toBe('always-ask')
    expect(toSandboxApprovalMode('auto')).toBe('auto')
    expect(toSandboxApprovalMode('no-sandbox')).toBe('no-sandbox')
    for (const retired of ['outside-ask', 'yolo', '']) {
      expect(toSandboxApprovalMode(retired), retired).toBeUndefined()
    }
  })

  it('a fresh conversation (and a retired stored level) starts at 全部确认', () => {
    expect(DEFAULT_APPROVAL_MODE).toBe('always-ask')
    expect(requiresApproval(DEFAULT_APPROVAL_MODE, 'write')).toBe(true)
    expect(requiresApproval(DEFAULT_APPROVAL_MODE, 'exec')).toBe(true)
    expect(requiresApproval(DEFAULT_APPROVAL_MODE, 'read')).toBe(false)
  })

  it('zh/en label blocks list the levels in ladder order', () => {
    for (const rel of ['src/renderer/src/i18n/locales/zh.ts', 'src/renderer/src/i18n/locales/en.ts']) {
      const src = source(rel)
      // `auto` is the one unquoted key in the label block — every needle carries
      // the full `: '` suffix so no sibling key can satisfy it.
      const positions = orderIn(src, ["'always-ask': '", "auto: '", "'no-sandbox': '"])
      expect(positions, rel).toEqual([...positions].sort((a, b) => a - b))
    }
  })

  it('every level carries a one-line description in both locales', () => {
    for (const rel of ['src/renderer/src/i18n/locales/zh.ts', 'src/renderer/src/i18n/locales/en.ts']) {
      const block = /desc: \{([\s\S]*?)\n\s*\},/.exec(source(rel).split('approval: {')[1] ?? '')?.[1] ?? ''
      const seen: string[] = []
      for (const mode of LADDER) {
        expect(block, `${rel} desc ${mode}`).toMatch(new RegExp(`\\n\\s*(?:'${mode}'|${mode}): '`))
        const line = new RegExp(`\\n\\s*(?:'${mode}'|${mode}): '([^']*)'`).exec(block)?.[1] ?? ''
        seen.push(line)
      }
      // Each neighbouring pair differs by exactly one clause; three identical-ish
      // sentences is the bug this pins against.
      expect(new Set(seen).size, `${rel} desc lines: ${seen.join(' / ')}`).toBe(3)
    }
  })

  it('the three descriptions say what each step changes', () => {
    const zh = source('src/renderer/src/i18n/locales/zh.ts')
    expect(zh).toContain("'always-ask': '每次写入和执行都要确认'")
    expect(zh).toContain("auto: '工具自动执行，写入仍限工作区'")
    expect(zh).toContain("'no-sandbox': '写入不限工作区，敏感目录仍拦截'")
    const composer = source('src/extension/ui/Composer.tsx')
    expect(composer).toContain("label: '全部确认', desc: '每次写入和执行都要确认'")
    expect(composer).toContain("label: '自主模式', desc: '工具自动执行，写入仍限工作区'")
    expect(composer).toContain("label: '完全访问', desc: '写入不限工作区，敏感目录仍拦截'")
  })

  it('the retired 仅命令确认 / 无需确认 names are gone from the user-facing surfaces', () => {
    // Source comments still name the retired level on purpose (they explain the
    // legacy coercion); the ladder's own arrays/labels are pinned positive above.
    for (const rel of [
      'src/renderer/src/i18n/locales/zh.ts',
      'src/renderer/src/i18n/locales/en.ts',
      'src/renderer/src/components/routine/RoutineForm.tsx',
      'src/renderer/src/components/routine/WorkflowRunModal.tsx',
      'src/renderer/src/components/settings/AboutPage.tsx',
    ]) {
      const src = source(rel)
      expect(src, rel).not.toContain('仅命令确认')
      expect(src, rel).not.toContain('无需确认')
      expect(src, rel).not.toContain('outside-ask')
    }
  })

  it('the composer dropdown renders the second line from chatView.approval.desc', () => {
    expect(source('src/renderer/src/components/chat/InputArea.tsx')).toContain(
      't(`chatView.approval.desc.${mode}`)',
    )
  })

  it('the extension panel renders label + desc rows', () => {
    const composer = source('src/extension/ui/Composer.tsx')
    expect(composer).toContain('pm-approval-item-label')
    expect(composer).toContain('pm-approval-item-desc')
    expect(source('src/extension/ui/styles.css')).toContain('.pm-approval-item-desc')
  })

  it('the routine/workflow selects and the About page use the same names', () => {
    for (const rel of [
      'src/renderer/src/components/routine/RoutineForm.tsx',
      'src/renderer/src/components/routine/WorkflowRunModal.tsx',
    ]) {
      const src = source(rel)
      const positions = orderIn(src, ["'routineForm.approvalAlwaysAsk'", "'routineForm.approvalAuto'", "'routineForm.approvalNoSandbox'"])
      expect(positions, rel).toEqual([...positions].sort((a, b) => a - b))
    }
    expect(source('src/renderer/src/components/settings/AboutPage.tsx')).toContain(
      '全部确认 / 自主模式 / 完全访问',
    )
  })

  it('an unattended run defaults to 自主模式, not the UI default (a run nobody watches must not skip every write)', () => {
    expect(source('src/main/routine/routine-runner.ts')).toMatch(/'auto',/)
    expect(source('src/main/task/run-context.ts')).toContain("value !== 'always-ask'")
  })
})

