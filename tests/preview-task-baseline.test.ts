/**
 * Per-turn preview baselines (2026-12-22): the review diff compares against
 * the file's state at the start of the current user turn, not against the
 * previous edit or the session start. Main captures lazily under the path lock
 * on the first agent-session mutation of a turn, persists one immutable JSON
 * per (conversation, canonical path), and clears the whole conversation scope
 * when the next user message starts a new review round. These tests drive the
 * real module against a temp HOME + real file-ops under sessionSandbox, plus
 * wiring scans for the IPC, turn reset, and hard-delete cleanup chain.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

const homeDir = mkdtempSync(path.join(tmpdir(), 'pulsemind-task-baseline-home-'))
const ws = mkdtempSync(path.join(tmpdir(), 'pulsemind-task-baseline-ws-'))
const prevHome = process.env.HOME
const prevUserProfile = process.env.USERPROFILE
process.env.HOME = homeDir
process.env.USERPROFILE = homeDir

const {
  captureTaskBaseline,
  getTaskBaseline,
  clearConversationTaskBaselines,
  resetConversationTaskBaselines,
  canonicalTaskBaselinePath,
  isTaskBaselineTextPath,
  taskBaselineFilePath,
} = await import('../src/main/preview/task-baseline')
const { taskBaselineText } = await import('../src/shared/preview/task-baseline')
const { MAX_PREVIEW_CHARS, capPreviewText } = await import('../src/shared/preview/view-cap')
const { svcWriteFile, svcEditFile } = await import('../src/main/services/file-ops')
const { sessionSandbox } = await import('../src/main/sandbox/session-context')

function runInSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  return sessionSandbox.run(
    {
      sessionId,
      workspaceDir: ws,
      approvalMode: 'no-sandbox',
      execAllowlist: new Set<string>(),
      backgroundPids: new Set<number>(),
      worktreeDirs: [],
    },
    fn,
  )
}

let auditSpy: ReturnType<typeof vi.spyOn> | undefined
beforeAll(async () => {
  // guardFsTarget records audit entries; DB is unavailable under plain Node.
  const { auditStore } = await import('../src/main/storage/audit-store')
  auditSpy = vi.spyOn(auditStore, 'record').mockImplementation(() => {})
})

afterAll(() => {
  auditSpy?.mockRestore()
  rmSync(homeDir, { recursive: true, force: true })
  rmSync(ws, { recursive: true, force: true })
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = prevUserProfile
})

describe('task-baseline module', () => {
  it('maps baseline kinds to merge-view text (missing = whole-file addition)', () => {
    expect(taskBaselineText(null)).toBeNull()
    expect(taskBaselineText(undefined)).toBeNull()
    expect(taskBaselineText({ kind: 'missing' })).toBe('')
    expect(taskBaselineText({ kind: 'text', content: 'old\n' })).toBe('old\n')
  })
  it('captures the first-touch text and stays immutable across later captures', async () => {
    const file = path.join(ws, 'immutable.ts')
    writeFileSync(file, 'const a = 1\n', 'utf-8')
    await captureTaskBaseline('conv-immutable', file)
    expect(await getTaskBaseline('conv-immutable', file)).toEqual({ kind: 'text', content: 'const a = 1\n' })
    expect(existsSync(taskBaselineFilePath('conv-immutable', file))).toBe(true)
    expect(taskBaselineFilePath('conv-immutable', file).startsWith(path.join(homeDir, '.pulsemind', 'preview-baselines'))).toBe(true)

    // Later mutation + capture must not replace the first snapshot.
    writeFileSync(file, 'const a = 2\n', 'utf-8')
    await captureTaskBaseline('conv-immutable', file)
    expect(await getTaskBaseline('conv-immutable', file)).toEqual({ kind: 'text', content: 'const a = 1\n' })
  })

  it('records missing for a file created during the task', async () => {
    const file = path.join(ws, 'new-file.ts')
    expect(await getTaskBaseline('conv-newfile', file)).toBeNull()
    await captureTaskBaseline('conv-newfile', file)
    expect(await getTaskBaseline('conv-newfile', file)).toEqual({ kind: 'missing' })
    writeFileSync(file, 'created later\n', 'utf-8')
    await captureTaskBaseline('conv-newfile', file)
    expect(await getTaskBaseline('conv-newfile', file)).toEqual({ kind: 'missing' })
  })

  it('caps a captured baseline at MAX_PREVIEW_CHARS', async () => {
    const file = path.join(ws, 'big.txt')
    const big = 'x'.repeat(MAX_PREVIEW_CHARS + 128)
    writeFileSync(file, big, 'utf-8')
    await captureTaskBaseline('conv-big', file)
    const got = await getTaskBaseline('conv-big', file)
    expect(got?.kind).toBe('text')
    const expected = capPreviewText(big).text
    expect(got).toEqual({ kind: 'text', content: expected })
    expect(expected.length).toBeLessThan(big.length)
  })

  it('skips non-text preview kinds and blank conversation ids', async () => {
    await captureTaskBaseline('conv-png', path.join(ws, 'image.png'))
    expect(await getTaskBaseline('conv-png', path.join(ws, 'image.png'))).toBeNull()
    expect(isTaskBaselineTextPath('image.png')).toBe(false)
    expect(isTaskBaselineTextPath('notes.md')).toBe(true)
    const file = path.join(ws, 'blank-id.ts')
    writeFileSync(file, 'x')
    await captureTaskBaseline('   ', file)
    expect(await getTaskBaseline('   ', file)).toBeNull()
  })

  it('isolates conversations, canonicalizes path spellings, and clears one conversation at a time', async () => {
    const file = path.join(ws, 'isolated.ts')
    writeFileSync(file, 'A original\n', 'utf-8')
    const roundabout = path.join(ws, '.', 'isolated.ts')
    await captureTaskBaseline('conv-A', file)
    expect(await getTaskBaseline('conv-A', roundabout)).toEqual({ kind: 'text', content: 'A original\n' })
    expect(await getTaskBaseline('conv-B', file)).toBeNull()

    writeFileSync(file, 'B starts here\n', 'utf-8')
    await captureTaskBaseline('conv-B', file)
    expect(await getTaskBaseline('conv-B', file)).toEqual({ kind: 'text', content: 'B starts here\n' })
    expect(await getTaskBaseline('conv-A', file)).toEqual({ kind: 'text', content: 'A original\n' })

    expect(canonicalTaskBaselinePath('~/x.ts')).toBe(path.join(homeDir, 'x.ts'))

    await clearConversationTaskBaselines('conv-A')
    expect(await getTaskBaseline('conv-A', file)).toBeNull()
    expect(await getTaskBaseline('conv-B', file)).toEqual({ kind: 'text', content: 'B starts here\n' })
  })

  it('reset drops the current turn baselines and lets the next turn capture the new disk state', async () => {
    const file = path.join(ws, 'turn-rebase.ts')
    writeFileSync(file, 'v0\n', 'utf-8')
    await captureTaskBaseline('conv-turn', file)
    expect(await getTaskBaseline('conv-turn', file)).toEqual({ kind: 'text', content: 'v0\n' })

    writeFileSync(file, 'v1 accepted\n', 'utf-8')
    await resetConversationTaskBaselines('conv-turn')
    expect(await getTaskBaseline('conv-turn', file)).toBeNull()
    expect(existsSync(path.dirname(taskBaselineFilePath('conv-turn', file)))).toBe(false)

    await captureTaskBaseline('conv-turn', file)
    expect(await getTaskBaseline('conv-turn', file)).toEqual({ kind: 'text', content: 'v1 accepted\n' })

    // A reset of another conversation leaves this turn's baseline intact.
    await resetConversationTaskBaselines('conv-other')
    expect(await getTaskBaseline('conv-turn', file)).toEqual({ kind: 'text', content: 'v1 accepted\n' })
  })

  it('returns null for corrupt or mismatched stored JSON instead of throwing', async () => {
    const file = path.join(ws, 'corrupt.ts')
    const dest = taskBaselineFilePath('conv-corrupt', file)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, '{not-json', 'utf-8')
    expect(await getTaskBaseline('conv-corrupt', file)).toBeNull()

    writeFileSync(
      dest,
      JSON.stringify({ version: 1, conversationId: 'conv-corrupt', path: '/some/other/path.ts', kind: 'text', content: 'x' }),
      'utf-8',
    )
    expect(await getTaskBaseline('conv-corrupt', file)).toBeNull()
  })
})

describe('file-ops capture hooks (agent session only)', () => {
  it('write existing file: captures pre-write text once and keeps it across later writes', async () => {
    const file = path.join(ws, 'agent-write.ts')
    writeFileSync(file, 'before\n', 'utf-8')
    const r1 = await runInSession('conv-write', () => svcWriteFile({ filePath: file, content: 'after 1\n' }))
    expect(r1.success).toBe(true)
    expect(await getTaskBaseline('conv-write', file)).toEqual({ kind: 'text', content: 'before\n' })
    const r2 = await runInSession('conv-write', () => svcWriteFile({ filePath: file, content: 'after 2\n' }))
    expect(r2.success).toBe(true)
    expect(await getTaskBaseline('conv-write', file)).toEqual({ kind: 'text', content: 'before\n' })
  })

  it('write new file: records missing baseline; append onto missing file still missing', async () => {
    const file = path.join(ws, 'agent-created.ts')
    const r1 = await runInSession('conv-created', () => svcWriteFile({ filePath: file, content: 'first\n' }))
    expect(r1.success).toBe(true)
    expect(await getTaskBaseline('conv-created', file)).toEqual({ kind: 'missing' })
    const r2 = await runInSession('conv-created', () => svcWriteFile({ filePath: file, content: 'more\n', append: true }))
    expect(r2.success).toBe(true)
    expect(await getTaskBaseline('conv-created', file)).toEqual({ kind: 'missing' })
  })

  it('edit file: captures pre-edit text once even across multiple edits', async () => {
    const file = path.join(ws, 'agent-edit.ts')
    writeFileSync(file, 'hello world\n', 'utf-8')
    const r1 = await runInSession('conv-edit', () => svcEditFile({ filePath: file, oldStr: 'hello', newStr: 'HI', multi: false }))
    expect(r1.success).toBe(true)
    expect(await getTaskBaseline('conv-edit', file)).toEqual({ kind: 'text', content: 'hello world\n' })
    const r2 = await runInSession('conv-edit', () => svcEditFile({ filePath: file, oldStr: 'world', newStr: 'there', multi: false }))
    expect(r2.success).toBe(true)
    expect(await getTaskBaseline('conv-edit', file)).toEqual({ kind: 'text', content: 'hello world\n' })
    expect(readFileSync(file, 'utf-8')).toBe('HI there\n')
  })

  it('failed edit records no baseline (miss/ambiguous)', async () => {
    const file = path.join(ws, 'agent-miss.ts')
    writeFileSync(file, 'abc abc\n', 'utf-8')
    const miss = await runInSession('conv-miss', () => svcEditFile({ filePath: file, oldStr: 'NOPE', newStr: 'x', multi: false }))
    expect(miss.success).toBe(false)
    expect(await getTaskBaseline('conv-miss', file)).toBeNull()
    const ambiguous = await runInSession('conv-miss', () => svcEditFile({ filePath: file, oldStr: 'abc', newStr: 'x', multi: false }))
    expect(ambiguous.success).toBe(false)
    expect(await getTaskBaseline('conv-miss', file)).toBeNull()
  })

  it('renderer/utility writes without a session context seed no baseline', async () => {
    const file = path.join(ws, 'user-save.ts')
    writeFileSync(file, 'user before\n', 'utf-8')
    const r = await svcWriteFile({ filePath: file, content: 'user after\n' })
    expect(r.success).toBe(true)
    expect(await getTaskBaseline('conv-user', file)).toBeNull()
    expect(readFileSync(file, 'utf-8')).toBe('user after\n')
  })

  it('a new user turn rebases file-ops capture onto the previously accepted file state', async () => {
    const file = path.join(ws, 'agent-turn-rebase.ts')
    writeFileSync(file, 'round 0\n', 'utf-8')
    const r1 = await runInSession('conv-rounds', () => svcWriteFile({ filePath: file, content: 'round 1\n' }))
    expect(r1.success).toBe(true)
    expect(await getTaskBaseline('conv-rounds', file)).toEqual({ kind: 'text', content: 'round 0\n' })

    // Next user message starts a new review round before the agent edits.
    await resetConversationTaskBaselines('conv-rounds')
    const r2 = await runInSession('conv-rounds', () => svcEditFile({ filePath: file, oldStr: 'round 1', newStr: 'round 2', multi: false }))
    expect(r2.success).toBe(true)
    expect(await getTaskBaseline('conv-rounds', file)).toEqual({ kind: 'text', content: 'round 1\n' })
    expect(readFileSync(file, 'utf-8')).toBe('round 2\n')

    // A second edit in the SAME turn keeps the round's starting point.
    const r3 = await runInSession('conv-rounds', () => svcEditFile({ filePath: file, oldStr: 'round 2', newStr: 'round 3', multi: false }))
    expect(r3.success).toBe(true)
    expect(await getTaskBaseline('conv-rounds', file)).toEqual({ kind: 'text', content: 'round 1\n' })
  })

  it('two sessions touching the same file get their own turn baseline', async () => {
    const file = path.join(ws, 'shared-sessions.ts')
    writeFileSync(file, 'original\n', 'utf-8')
    const a = await runInSession('conv-first', () => svcWriteFile({ filePath: file, content: 'after first\n' }))
    expect(a.success).toBe(true)
    const b = await runInSession('conv-second', () => svcEditFile({ filePath: file, oldStr: 'first', newStr: 'second', multi: false }))
    expect(b.success).toBe(true)
    expect(await getTaskBaseline('conv-first', file)).toEqual({ kind: 'text', content: 'original\n' })
    expect(await getTaskBaseline('conv-second', file)).toEqual({ kind: 'text', content: 'after first\n' })
  })
})

describe('wiring scans: capture hooks, IPC chain, hard-delete cleanup', () => {
  const root = path.join(__dirname, '..')
  const read = (p: string): string => readFileSync(path.join(root, p), 'utf8')

  it('file-ops captures inside the path lock before write, only with a session id', () => {
    const ops = read('src/main/services/file-ops.ts')
    expect(ops).toContain("import { captureTaskBaseline } from '../preview/task-baseline'")
    const editFn = ops.slice(ops.indexOf('export async function svcEditFile'), ops.indexOf('export async function svcWriteFile'))
    expect(editFn).toContain('const sessionId = currentSessionSandbox()?.sessionId')
    expect(editFn).toContain('if (sessionId) await captureTaskBaseline(sessionId, safePath)')
    expect(editFn.indexOf('await captureTaskBaseline')).toBeLessThan(editFn.indexOf("await writeFile(safePath, newContent, 'utf-8')"))
    const writeFn = ops.slice(ops.indexOf('export async function svcWriteFile'), ops.indexOf('export async function svcConvertToMarkdown'))
    expect(writeFn).toContain('const sessionId = currentSessionSandbox()?.sessionId')
    expect(writeFn).toContain('if (sessionId) await captureTaskBaseline(sessionId, safePath)')
    expect(writeFn.indexOf('await captureTaskBaseline')).toBeLessThan(writeFn.indexOf("await writeFile(safePath, content, 'utf-8')"))
  })

  it('IPC channel + handler + preload + bridge expose getTaskBaseline', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("PREVIEW_GET_TASK_BASELINE: 'preview:get-task-baseline'")
    const handler = read('src/main/ipc/file-ops.handler.ts')
    expect(handler).toContain("import { getTaskBaseline } from '../preview/task-baseline'")
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.PREVIEW_GET_TASK_BASELINE')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_GET_TASK_BASELINE, conversationId, filePath)')
    expect(preload).toContain('getTaskBaseline:')
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain("getTaskBaseline: (conversationId: string, filePath: string) => Promise<import('../preview/task-baseline').TaskBaseline | null>")
  })

  it('session-manager resets baselines per user turn and emits the paired reset event; synthetic continuations preserve', () => {
    const sm = read('src/main/agent/session-manager.ts')
    expect(sm).toContain("import { resetConversationTaskBaselines } from '../preview/task-baseline'")
    expect(sm).toContain("turnOptions?: { preservePreviewBaseline?: boolean }")
    expect(sm).toContain("if (!turnOptions?.preservePreviewBaseline) {")
    expect(sm).toContain('await resetConversationTaskBaselines(sessionId)')
    expect(sm).toContain("this.emit(sessionId, { type: 'preview_baseline_reset' })")
    const askFn = sm.slice(sm.indexOf('async ask('), sm.indexOf('async ask(') + 9000)
    expect(askFn.indexOf('await resetConversationTaskBaselines')).toBeLessThan(askFn.indexOf('const startTurn'))
    expect(sm).toContain("this.ask(sessionId, content, undefined, undefined, undefined, undefined, { preservePreviewBaseline: true })")
    const pipeline = read('src/main/pipeline/pipeline-engine.ts')
    expect(pipeline).toContain('{ preservePreviewBaseline: true }')
    const payloads = read('src/shared/agent-protocol/payloads.ts')
    expect(payloads).toContain("| { type: 'preview_baseline_reset' }")
  })

  it('hard delete clears the conversation baseline directory (soft delete keeps it)', () => {
    const db = read('src/main/storage/conversation.db.ts')
    expect(db).toContain("import { clearConversationTaskBaselines } from '../preview/task-baseline'")
    const del = db.slice(db.indexOf('export function deleteConversation'), db.indexOf('/** Soft delete'))
    expect(del).toContain('void clearConversationTaskBaselines(id)')
    // Soft delete is just the timestamp; it must not clear baselines inside the undo window.
    const soft = db.slice(db.indexOf('export function softDeleteConversation'), db.indexOf('export function softDeleteConversation') + 600)
    expect(soft).not.toContain('clearConversationTaskBaselines')
  })
})
