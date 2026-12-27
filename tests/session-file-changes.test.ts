/**
 * 工作区树会话改动着色（2026-10-28，用户：侧边窗口工作区文件列表用不同颜色区分由
 * 本轮会话新增或改变的文件）。
 *
 * 数据链：ToolExecutor 的 SessionFileLedger（write/edit/patch/office_edit/
 * export_document 成功即记账，kind 在首次触碰时定死）→ 父子引擎共享同一份实例
 * （spawn-manager 引用共享）→ 根引擎 onFileChangesChanged → session-manager 的
 * `file_changes` 事件 / snapshot / engineCall getFileChanges → mirror fold +
 * sessionFileChangesStore → WorkspaceTree 的 fileChangeMarks 画行。
 *
 * 这里钉：台账语义（计数 + diff 段）、paint map 的目录上卷规则、
 * 树的「最近已加载祖先」选择、mirror fold、真 executor 的五处记账点、
 * 以及各连接处的 wiring。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same HOME sandbox as read-before-write-gate.test.ts — the executor's import
// chain touches real stores and must never write into the live ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-session-file-changes-'))

const { ToolExecutor } = await import('../src/renderer/src/agent/tool-executors')
const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
const { setHost } = await import('../src/renderer/src/agent/host')
import { SessionFileLedger, fileChangeMarks, normalizeChangePath, sessionChangeTotals, turnChangeDelta, SESSION_FILE_CHANGES_SCHEMA_VERSION } from '../src/shared/agent-session/file-changes'
const { saveSessionFileChanges, loadSessionFileChanges, clearSessionFileChanges, sessionFileChangesFilePath } = await import('../src/main/agent/session-file-changes-store')
import { applySessionEvent, freshSessionState, seedSessionState } from '../src/shared/agent-session/mirror'
import { loadedAncestor, parentDir } from '../src/renderer/src/stores/workspace-tree'
import type { SessionFileChange } from '../src/shared/agent-protocol'
import type { ToolUseBlock } from '../src/renderer/src/types/agent'

// ── 台账 ──────────────────────────────────────────────────────────────────────

describe('SessionFileLedger', () => {
  it('records the FIRST kind and ignores later touches of the same path', () => {
    const ledger = new SessionFileLedger()
    expect(ledger.note('/ws/a.md', 'created')).toBe(true)
    expect(ledger.note('/ws/a.md', 'modified')).toBe(false)
    expect(ledger.note('/ws/b.md', 'modified')).toBe(true)
    expect(ledger.note('/ws/b.md', 'created')).toBe(false)
    expect(ledger.list()).toEqual([{ path: '/ws/a.md', kind: 'created' }, { path: '/ws/b.md', kind: 'modified' }])
    expect(ledger.size).toBe(2)
  })

  it('fires onChange with the full list only when the ledger actually moved', () => {
    const ledger = new SessionFileLedger()
    const fired: SessionFileChange[][] = []
    ledger.onChange = (c) => fired.push(c)
    ledger.note('/ws/a.md', 'created')
    ledger.note('/ws/a.md', 'modified')
    ledger.note('', 'created')
    ledger.note('/ws/b.md', 'modified')
    expect(fired).toEqual([
      [{ path: '/ws/a.md', kind: 'created' }],
      [{ path: '/ws/a.md', kind: 'created' }, { path: '/ws/b.md', kind: 'modified' }],
    ])
  })

  it('clear empties and emits [] — but only if there was something to clear', () => {
    const ledger = new SessionFileLedger()
    const fired: SessionFileChange[][] = []
    ledger.onChange = (c) => fired.push(c)
    ledger.clear()
    expect(fired).toEqual([])
    ledger.note('/ws/a.md', 'created')
    ledger.clear()
    expect(ledger.list()).toEqual([])
    expect(fired).toEqual([[{ path: '/ws/a.md', kind: 'created' }], []])
  })

  it('accumulates deltas; one uncountable touch drops the counts, and the unknown is STICKY', () => {
    const ledger = new SessionFileLedger()
    const fired: SessionFileChange[][] = []
    ledger.onChange = (c) => fired.push(c)
    ledger.note('/ws/a.ts', 'modified', { added: 3, removed: 1 })
    ledger.note('/ws/a.ts', 'modified', { added: 2, removed: 4 })
    expect(ledger.list()).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 5, removed: 5 }])
    // A whole-file overwrite arrives without a delta: the running total no
    // longer describes the file, so it goes away rather than lying.
    expect(ledger.note('/ws/a.ts', 'modified')).toBe(true)
    expect(ledger.list()).toEqual([{ path: '/ws/a.ts', kind: 'modified' }])
    // Sticky: a later countable edit is real but PARTIAL — adding it to a fresh
    // zero would print a precise figure that is not the session's total.
    expect(ledger.note('/ws/a.ts', 'modified', { added: 9, removed: 0 })).toBe(false)
    expect(ledger.list()).toEqual([{ path: '/ws/a.ts', kind: 'modified' }])
    expect(fired.length).toBe(3)
  })

  it('a path born uncountable never gains counts; clear drops the sticky set', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.docx', 'created')
    expect(ledger.note('/ws/a.docx', 'modified', { added: 4, removed: 4 })).toBe(false)
    expect(ledger.list()).toEqual([{ path: '/ws/a.docx', kind: 'created' }])
    ledger.clear()
    // A new conversation starts clean: the same path can be countable again.
    ledger.note('/ws/a.docx', 'modified', { added: 4, removed: 4 })
    expect(ledger.list()).toEqual([{ path: '/ws/a.docx', kind: 'modified', added: 4, removed: 4 }])
  })

  it('diffFor joins the segments a counted write left, in touch order; uncountable shapes record none', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.ts', 'created', { added: 2, removed: 0 }, '@@ -0,0 +1,2 @@\n+one\n+two')
    ledger.note('/ws/a.ts', 'modified', { added: 1, removed: 1 }, '@@ -1,1 +1,1 @@\n-one\n+ONE')
    const both = '@@ -0,0 +1,2 @@\n+one\n+two\n@@ -1,1 +1,1 @@\n-one\n+ONE'
    expect(ledger.diffFor('/ws/a.ts')).toBe(both)
    // A no-delta touch on a counted file drops the counts but keeps the old
    // segments — true statements; the unknown counts just hide the row's button.
    ledger.note('/ws/a.ts', 'modified')
    expect(ledger.diffFor('/ws/a.ts')).toBe(both)
    // Sticky uncountable: the rejected note records nothing new.
    expect(ledger.note('/ws/a.ts', 'modified', { added: 5, removed: 0 }, '@@ -1,1 +1,1 @@\n-x\n+y')).toBe(false)
    expect(ledger.diffFor('/ws/a.ts')).toBe(both)
    // A delta without a diff text records counts only; unknown path → null.
    ledger.note('/ws/b.md', 'created', { added: 1, removed: 0 })
    expect(ledger.diffFor('/ws/b.md')).toBeNull()
    expect(ledger.diffFor('/ws/never.md')).toBeNull()
    // Spelling normalization: the tree's row key finds segments noted oddly.
    ledger.note('/ws/./c//d.md', 'created', { added: 1, removed: 0 }, '+seg')
    expect(ledger.diffFor('/ws/c/d.md')).toBe('+seg')
  })

  it('list() stays counts-only even when a diff rode along (protocol ruling); clear drops the segments', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.ts', 'created', { added: 1, removed: 0 }, '+x')
    expect(ledger.list()).toEqual([{ path: '/ws/a.ts', kind: 'created', added: 1, removed: 0 }])
    expect(ledger.diffFor('/ws/a.ts')).toBe('+x')
    ledger.clear()
    expect(ledger.diffFor('/ws/a.ts')).toBeNull()
  })

  it('snapshot + hydrate round-trips counts, sticky unknown and diff segments without firing onChange', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.ts', 'modified', { added: 2, removed: 1 }, '-a\n+b')
    ledger.note('/ws/b.md', 'created')
    // a.md was born countable; b.md is sticky unknown and rejects later counts
    expect(ledger.note('/ws/b.md', 'created', { added: 9, removed: 0 })).toBe(false)
    const snap = ledger.snapshot()

    const restored = new SessionFileLedger()
    const fired: SessionFileChange[][] = []
    restored.onChange = (c) => fired.push(c)
    restored.hydrate(snap)
    expect(fired).toEqual([])
    expect(restored.list()).toEqual(ledger.list())
    expect(restored.diffFor('/ws/a.ts')).toBe('-a\n+b')
    expect(restored.diffFor('/ws/b.md')).toBeNull()
    // Sticky unknown survives: later countable writes remain ignored.
    expect(restored.note('/ws/b.md', 'modified', { added: 1, removed: 0 })).toBe(false)
    restored.clear()
    expect(restored.list()).toEqual([])
    expect(restored.diffFor('/ws/a.ts')).toBeNull()
    expect(fired).toEqual([[]])
  })

  it('hydrate tolerates malformed disk data without throwing', () => {
    const ledger = new SessionFileLedger()
    ledger.hydrate({
      version: 1,
      entries: [
        { path: '/ws/ok.md', kind: 'created' },
        { path: '', kind: 'modified' },
        { path: '/ws/bad.md', kind: 'deleted' as never },
      ],
      uncountable: ['/ws/ok.md', 42 as never],
      segments: [['/ws/ok.md', ['+ok']], ['', ['x']], ['/ws/empty.md', []]],
    } as never)
    expect(ledger.list()).toEqual([{ path: '/ws/ok.md', kind: 'created' }])
    expect(ledger.diffFor('/ws/ok.md')).toBe('+ok')
    expect(ledger.diffFor('/ws/empty.md')).toBeNull()
  })
})

// ── 回合分桶（2026-12-27）：markTurnStart / snapshot v2 / turnChangeDelta ──

describe('SessionFileLedger 回合起点', () => {
  it('markTurnStart 快照当前 entries；turnStart() 在未打标时回落当前 entries', () => {
    const ledger = new SessionFileLedger()
    // 未打标（新引擎）：回落 entries（空）
    expect(ledger.turnStart()).toEqual([])
    ledger.note('/ws/a.ts', 'modified', { added: 3, removed: 1 })
    expect(ledger.turnStart()).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
    const baseline = ledger.markTurnStart()
    expect(baseline).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
    // 打标后的新写入不改变基线
    ledger.note('/ws/b.md', 'created', { added: 9, removed: 0 })
    expect(ledger.turnStart()).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
    expect(baseline).not.toBe(ledger.list())
  })

  it('snapshot v2 带 turnStart；hydrate v1（无 turnStart）把基线初始化为 entries', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.ts', 'modified', { added: 3, removed: 1 })
    ledger.markTurnStart()
    ledger.note('/ws/b.md', 'created', { added: 9, removed: 0 })
    const snap = ledger.snapshot()
    expect(snap.version).toBe(SESSION_FILE_CHANGES_SCHEMA_VERSION)
    expect(SESSION_FILE_CHANGES_SCHEMA_VERSION).toBe(2)
    expect(snap.turnStart).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
    // 往返：v2 快照 hydrate 后基线保留
    const restored = new SessionFileLedger()
    restored.hydrate(snap)
    expect(restored.turnStart()).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
    // v1 文件（无 turnStart）：基线 = entries → 本轮 delta 为空（不谎报）
    const legacy = new SessionFileLedger()
    legacy.hydrate({ version: 1, entries: [{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }], uncountable: [], segments: [] } as never)
    expect(legacy.turnStart()).toEqual([{ path: '/ws/a.ts', kind: 'modified', added: 3, removed: 1 }])
  })

  it('clear 连基线一起清（会话重置后未打标前回落空 entries）', () => {
    const ledger = new SessionFileLedger()
    ledger.note('/ws/a.ts', 'created', { added: 1, removed: 0 })
    ledger.markTurnStart()
    ledger.clear()
    expect(ledger.turnStart()).toEqual([])
    expect(ledger.snapshot().turnStart).toEqual([])
  })
})

describe('turnChangeDelta', () => {
  it('起点缺席（null/undefined）→ 空：宁可空着也不把会话累计谎报成本轮', () => {
    expect(turnChangeDelta([{ path: '/ws/a.ts', kind: 'created', added: 5, removed: 0 }], null)).toEqual([])
    expect(turnChangeDelta([{ path: '/ws/a.ts', kind: 'created' }], undefined)).toEqual([])
  })

  it('起点没有的路径 = 本轮新出现（kind 原样）；有起点的按计数差派生', () => {
    const turnStart = [{ path: '/ws/a.ts', kind: 'created', added: 10, removed: 2 }]
    const current = [
      { path: '/ws/a.ts', kind: 'created', added: 15, removed: 3 },
      { path: '/ws/new.md', kind: 'created', added: 4, removed: 0 },
    ]
    expect(turnChangeDelta(current, turnStart)).toEqual([
      { path: '/ws/a.ts', kind: 'modified', added: 5, removed: 1 },
      { path: '/ws/new.md', kind: 'created', added: 4, removed: 0 },
    ])
  })

  it('计数归零（本轮没动）不出现；本轮发生不可计写（计数消失）保留行且不带数字', () => {
    const turnStart = [{ path: '/ws/a.ts', kind: 'modified', added: 10, removed: 2 }]
    expect(turnChangeDelta([{ path: '/ws/a.ts', kind: 'modified', added: 10, removed: 2 }], turnStart)).toEqual([])
    expect(turnChangeDelta([{ path: '/ws/a.ts', kind: 'modified' }], turnStart)).toEqual([{ path: '/ws/a.ts', kind: 'modified' }])
    // 起点本来就不可计：本轮仍不可计 → 无从谈起，跳过
    const startUnknown = [{ path: '/ws/b.ts', kind: 'modified' }]
    expect(turnChangeDelta([{ path: '/ws/b.ts', kind: 'modified' }], startUnknown)).toEqual([])
  })
})

// ── paint map ─────────────────────────────────────────────────────────────────

describe('fileChangeMarks', () => {
  it('paints the file and every folder between the root and it; the root itself never', () => {
    const marks = fileChangeMarks([{ path: '/ws/src/feat/new.ts', kind: 'created' }], '/ws')
    expect(marks.get('/ws/src/feat/new.ts')).toBe('created')
    expect(marks.get('/ws/src/feat')).toBe('created')
    expect(marks.get('/ws/src')).toBe('created')
    expect(marks.has('/ws')).toBe(false)
    expect(marks.size).toBe(3)
  })

  it('a folder follows its subtree: any rewrite inside → modified, created-only → created', () => {
    const marks = fileChangeMarks([
      { path: '/ws/src/a.ts', kind: 'created' },
      { path: '/ws/src/b.ts', kind: 'modified' },
      { path: '/ws/docs/new.md', kind: 'created' },
    ], '/ws')
    expect(marks.get('/ws/src')).toBe('modified')
    expect(marks.get('/ws/src/a.ts')).toBe('created')
    expect(marks.get('/ws/docs')).toBe('created')
    // Order independence: the modified file seen first still yields modified.
    const reversed = fileChangeMarks([
      { path: '/ws/src/b.ts', kind: 'modified' },
      { path: '/ws/src/a.ts', kind: 'created' },
    ], '/ws')
    expect(reversed.get('/ws/src')).toBe('modified')
  })

  it('skips entries outside the workspace and paints nothing without one', () => {
    const marks = fileChangeMarks([
      { path: '/elsewhere/x.md', kind: 'created' },
      { path: '/wsx/sibling.md', kind: 'created' },
      { path: '/ws/in.md', kind: 'modified' },
    ], '/ws')
    expect([...marks.keys()]).toEqual(['/ws/in.md'])
    expect(fileChangeMarks([{ path: '/ws/in.md', kind: 'modified' }], null).size).toBe(0)
    expect(fileChangeMarks([], '/ws').size).toBe(0)
  })

  it('normalizes the model\'s own segments onto the tree\'s path.join keys', () => {
    const marks = fileChangeMarks([{ path: '/ws/./notes//today/../a.md', kind: 'created' }], '/ws/')
    expect(marks.get('/ws/notes/a.md')).toBe('created')
    expect(marks.get('/ws/notes')).toBe('created')
    expect(marks.size).toBe(2)
    expect(normalizeChangePath('/ws/./x//y/../z.md')).toBe('/ws/x/z.md')
    expect(normalizeChangePath('C:\\ws\\.\\a\\b.md')).toBe('C:\\ws\\a\\b.md')
  })

  it('walks backslash paths the same way', () => {
    const marks = fileChangeMarks([{ path: 'C:\\ws\\src\\a.ts', kind: 'modified' }], 'C:\\ws')
    expect(marks.get('C:\\ws\\src\\a.ts')).toBe('modified')
    expect(marks.get('C:\\ws\\src')).toBe('modified')
    expect(marks.has('C:\\ws')).toBe(false)
  })
})

// ── 树的重列目标 ──────────────────────────────────────────────────────────────

describe('sessionChangeTotals', () => {
  it('sums only countable files inside the workspace and reports the rest separately', () => {
    const totals = sessionChangeTotals([
      { path: '/ws/a.ts', kind: 'modified', added: 10, removed: 2 },
      { path: '/ws/src/b.ts', kind: 'created', added: 5, removed: 0 },
      { path: '/ws/doc.docx', kind: 'modified' },
      { path: '/elsewhere/x.ts', kind: 'modified', added: 99, removed: 99 },
    ], '/ws')
    // The out-of-workspace entry is nobody's to sum; the docx has no counts.
    expect(totals).toEqual({ files: 3, added: 15, removed: 2, counted: 2, unknown: 1 })
  })

  it('says nothing without a workspace or changes', () => {
    const empty = { files: 0, added: 0, removed: 0, counted: 0, unknown: 0 }
    expect(sessionChangeTotals([{ path: '/ws/a.ts', kind: 'modified', added: 1, removed: 1 }], null)).toEqual(empty)
    expect(sessionChangeTotals([], '/ws')).toEqual(empty)
  })
})

describe('loadedAncestor / parentDir', () => {
  const tree = [
    { key: '/ws/src', children: [{ key: '/ws/src/lib' }, { key: '/ws/src/a.ts' }] },
    { key: '/ws/docs' },
  ]

  it('parentDir strips the last segment on either separator', () => {
    expect(parentDir('/ws/src/a.ts')).toBe('/ws/src')
    expect(parentDir('C:\\ws\\a.ts')).toBe('C:\\ws')
    expect(parentDir('a.ts')).toBe('')
  })

  it('the root, a loaded dir, and the nearest loaded dir above an unloaded one', () => {
    expect(loadedAncestor(tree, '/ws', '/ws')).toBe('/ws')
    expect(loadedAncestor(tree, '/ws', '/ws/src')).toBe('/ws/src')
    // /ws/src/lib is present but never listed (no children) → its parent.
    expect(loadedAncestor(tree, '/ws', '/ws/src/lib')).toBe('/ws/src')
    expect(loadedAncestor(tree, '/ws', '/ws/src/lib/deep/er')).toBe('/ws/src')
    // /ws/docs is present but unloaded, and the root is the only level above.
    expect(loadedAncestor(tree, '/ws', '/ws/docs/sub')).toBe('/ws')
    // A folder chain the tree never heard of → root.
    expect(loadedAncestor(tree, '/ws', '/ws/brand/new')).toBe('/ws')
  })

  it('a dir outside the workspace is nobody\'s to re-list', () => {
    expect(loadedAncestor(tree, '/ws', '/other/dir')).toBeNull()
    expect(loadedAncestor(tree, '/ws', '/wsx')).toBeNull()
  })
})

// ── mirror fold ───────────────────────────────────────────────────────────────

describe('session mirror: file_changes', () => {
  it('starts empty, folds the event, and seeds from a snapshot with or without the field', () => {
    const st = freshSessionState()
    expect(st.fileChanges).toEqual([])
    const changes: SessionFileChange[] = [{ path: '/ws/a.md', kind: 'created' }]
    expect(applySessionEvent(st, { type: 'file_changes', changes })).toBe(true)
    expect(st.fileChanges).toEqual(changes)
    seedSessionState(st, { messages: [], status: { status: 'idle' }, streamingBlocks: [], plan: null })
    expect(st.fileChanges).toEqual([])
    seedSessionState(st, { messages: [], status: { status: 'idle' }, streamingBlocks: [], plan: null, fileChanges: changes })
    expect(st.fileChanges).toEqual(changes)
  })
})

// ── 真 executor：五处记账点 ──────────────────────────────────────────────────

type Stat = { size: number; birthtime: string; mtime: string; isDirectory: boolean }
const disk = new Map<string, Stat>()
let tick = 0
let writeOk = true
const sig = (): Stat => ({ size: 10, birthtime: '2026-10-28T00:00:00.000Z', mtime: new Date(1_700_000_000_000 + ++tick * 1_000).toISOString(), isDirectory: false })
const touch = (p: string): void => disk.set(p, sig())

setHost({
  getFileStat: async (p: string) => disk.get(p) ?? null,
  readFilePage: async (i: { filePath: string }) => {
    const s = disk.get(i.filePath)
    return { ok: true, content: 'line1\nline2', totalLines: 2, size: s?.size, mtime: s?.mtime }
  },
  editFile: async (i: { filePath: string }) => { touch(i.filePath); return { success: true, replacements: 1 } },
  writeFile: async (i: { filePath: string }) => { if (!writeOk) return { success: false, error: 'disk full' }; touch(i.filePath); return { success: true } },
  editDocx: async (i: { filePath: string }) => { touch(i.filePath); return { success: true, results: [{ index: 0, op: 'replace_text', ok: true, detail: 'ok' }] } },
  exportDocument: async (i: { filePath: string }) => { touch(i.filePath); return { success: true, path: i.filePath, bytes: 2048 } },
  convertFileToMarkdown: async (p: string) => ({ content: 'converted', cachePath: null, hit: false, sourcePath: p }),
  // The engine fixture below: settings + the change listeners it subscribes to.
  getSettings: () => Promise.resolve({ locale: 'zh' }),
  onMcpServersChanged: () => Promise.resolve([]), onSkillsChanged: () => Promise.resolve([]), mcpListServers: () => Promise.resolve([]),
  expertList: () => Promise.resolve([]), getSkillPreferences: () => Promise.resolve([]),
} as never)

const WS = '/ws'
let ex: InstanceType<typeof ToolExecutor>

beforeEach(() => {
  disk.clear()
  tick = 0
  writeOk = true
  ex = new ToolExecutor(
    { workspaceDir: WS, platformInfo: { platform: 'darwin' } } as never,
    new Map(), {} as never, {} as never, () => {}, () => {},
  )
})

const block = (name: string, input: Record<string, unknown>): ToolUseBlock =>
  ({ type: 'tool_use', id: `t_${name}_${Math.random().toString(36).slice(2, 8)}`, name, input, status: 'queued' })
const run = async (name: string, input: Record<string, unknown>): Promise<ToolUseBlock> => {
  const t = block(name, input)
  if (name === 'read') await ex.execReadOnlyTools([t])
  else await ex.execWorkspaceTool(t)
  return t
}
const kinds = (): Record<string, string> => Object.fromEntries(ex.fileChanges.list().map((c) => [c.path, c.kind]))
const byPath = (p: string): SessionFileChange | undefined => ex.fileChanges.list().find((c) => c.path === p)

describe('ToolExecutor records into the session ledger', () => {
  it('write: a new file is created, a re-read existing one modified, and created stays created', async () => {
    await run('write', { file_path: 'new.md', content: 'hi' })
    expect(kinds()).toEqual({ [`${WS}/new.md`]: 'created' })
    touch(`${WS}/old.md`)
    await run('read', { file_path: 'old.md' })
    await run('write', { file_path: 'old.md', content: 'replaced' })
    expect(kinds()[`${WS}/old.md`]).toBe('modified')
    // The created file edited afterwards keeps its first kind.
    await run('edit', { file_path: 'new.md', old_str: 'hi', new_str: 'ho' })
    expect(kinds()[`${WS}/new.md`]).toBe('created')
  })

  it('append: created when the file did not exist, modified when it did', async () => {
    await run('write', { file_path: 'log.txt', content: 'a', append: true })
    touch(`${WS}/have.txt`)
    await run('write', { file_path: 'have.txt', content: 'b', append: true })
    expect(kinds()).toEqual({ [`${WS}/log.txt`]: 'created', [`${WS}/have.txt`]: 'modified' })
  })

  it('edit (old_str/new_str) records modified on the gated, read file', async () => {
    touch(`${WS}/a.ts`)
    await run('read', { file_path: 'a.ts' })
    await run('edit', { file_path: 'a.ts', old_str: 'line1', new_str: 'LINE1' })
    expect(kinds()).toEqual({ [`${WS}/a.ts`]: 'modified' })
  })

  it('office_edit records modified; export_document created-or-modified by prior existence', async () => {
    touch(`${WS}/doc.docx`)
    await run('read', { file_path: 'doc.docx' })
    await run('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text', find: 'a', replace: 'b' }] })
    await run('office_export', { format: 'docx', content: '# hi', file_path: 'out.docx' })
    touch(`${WS}/again.docx`)
    await run('read', { file_path: 'again.docx' })
    await run('office_export', { format: 'docx', content: '# hi', file_path: 'again.docx' })
    expect(kinds()).toEqual({ [`${WS}/doc.docx`]: 'modified', [`${WS}/out.docx`]: 'created', [`${WS}/again.docx`]: 'modified' })
  })

  it('a failed write and a gate rejection leave no entry', async () => {
    writeOk = false
    const failed = await run('write', { file_path: 'nope.md', content: 'x' })
    expect(failed.exitCode).toBe(1)
    writeOk = true
    touch(`${WS}/unread.md`)
    const rejected = await run('write', { file_path: 'unread.md', content: 'x' })
    expect(rejected.exitCode).toBe(-1)
    expect(ex.fileChanges.size).toBe(0)
  })

  it('onChange fires when a path lands or a counted file moves — a silent touch stays quiet', async () => {
    const fired: number[] = []
    ex.fileChanges.onChange = (c) => fired.push(c.length)
    await run('write', { file_path: 'a.md', content: '1' })
    // An append is measurable, so a.md's counts moved: this IS a ledger change.
    await run('write', { file_path: 'a.md', content: '2', append: true })
    await run('write', { file_path: 'b.md', content: '3' })
    expect(fired).toEqual([1, 1, 2])
  })

  it('counts lines where the write shape is measurable: edit search/replace, fresh/append write', async () => {
    touch(`${WS}/a.ts`)
    await run('read', { file_path: 'a.ts' })
    await run('edit', { file_path: 'a.ts', old_str: 'line1', new_str: 'L1\nL2' })
    // old 1 line → new 2 lines, one replacement.
    expect(byPath(`${WS}/a.ts`)).toEqual({ path: `${WS}/a.ts`, kind: 'modified', added: 2, removed: 1 })

    await run('write', { file_path: 'new.md', content: 'x\ny\n' })
    // The trailing newline does not mint an empty line.
    expect(byPath(`${WS}/new.md`)).toEqual({ path: `${WS}/new.md`, kind: 'created', added: 2, removed: 0 })
  })

  it('the session diff rides the same paths: write/edit leave segments, office/export do not', async () => {
    await run('write', { file_path: 'new.md', content: 'x\ny\n' })
    // Fresh write: a true all-added hunk (the trailing-newline rule matches countTextLines).
    expect(ex.fileChanges.diffFor(`${WS}/new.md`)).toContain('@@ -0,0 +1,2 @@')
    expect(ex.fileChanges.diffFor(`${WS}/new.md`)).toContain('+x')
    // An append joins as a bare added-lines segment — no fabricated base position.
    await run('write', { file_path: 'new.md', content: 'z', append: true })
    expect(ex.fileChanges.diffFor(`${WS}/new.md`)).toContain('+z')
    // edit old/new: the same buildUnifiedDiff the card's model builds from.
    touch(`${WS}/a.ts`)
    await run('read', { file_path: 'a.ts' })
    await run('edit', { file_path: 'a.ts', old_str: 'line1', new_str: 'LINE1' })
    const aDiff = ex.fileChanges.diffFor(`${WS}/a.ts`)
    expect(aDiff).toContain('-line1')
    expect(aDiff).toContain('+LINE1')
    // Office edits produce no text segment (and no counts) — nothing to fake.
    touch(`${WS}/doc.docx`)
    await run('read', { file_path: 'doc.docx' })
    await run('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text', find: 'a', replace: 'b' }] })
    expect(ex.fileChanges.diffFor(`${WS}/doc.docx`)).toBeNull()
  })

  it('an unmeasurable write drops the file to unknown instead of guessing a delta', async () => {
    await run('write', { file_path: 'n.md', content: 'x' })
    expect(byPath(`${WS}/n.md`)).toEqual({ path: `${WS}/n.md`, kind: 'created', added: 1, removed: 0 })
    await run('read', { file_path: 'n.md' })
    await run('write', { file_path: 'n.md', content: 'y\nz' })
    // Whole-file overwrite: the old bytes were never read, so `size` cannot be
    // turned into a line count — no +2 / −1 guess.
    expect(byPath(`${WS}/n.md`)).toEqual({ path: `${WS}/n.md`, kind: 'created' })
  })
})

// ── 真引擎：回调接线 + reset 清空 + 读取面 ───────────────────────────────────

describe('AgentEngine: ledger → onFileChangesChanged', () => {
  it('a ledger move reaches the callback; reset clears and emits []; getFileChanges reads the ledger', () => {
    const fired: SessionFileChange[][] = []
    const engine = new AgentEngine({
      apiKey: '', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 512,
      myName: '', soul: '', yourName: '', adapter: {} as never,
      toolManager: new ToolManager(), skillManager: new SkillManager(),
      conversationId: 'conv_file_changes',
    }, { onFileChangesChanged: (c) => fired.push(c) })
    engine.toolExecutor.fileChanges.note('/ws/a.md', 'created')
    expect(fired).toEqual([[{ path: '/ws/a.md', kind: 'created' }]])
    expect(engine.getFileChanges()).toEqual([{ path: '/ws/a.md', kind: 'created' }])
    // getFileDiff reads the same ledger's segments (0.5.3 阶段 C 另一半).
    engine.toolExecutor.fileChanges.note('/ws/b.md', 'modified', { added: 1, removed: 1 }, '-old\n+new')
    expect(engine.getFileDiff('/ws/b.md')).toBe('-old\n+new')
    expect(engine.getFileDiff('/ws/none.md')).toBeNull()
    // A freshly constructed engine (simulated restart) gets the whole ledger
    // back — counts, created/modified kinds and diff segments — silently.
    const restartedFired: SessionFileChange[][] = []
    const restarted = new AgentEngine({
      apiKey: '', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 512,
      myName: '', soul: '', yourName: '', adapter: {} as never,
      toolManager: new ToolManager(), skillManager: new SkillManager(),
      conversationId: 'conv_file_changes_restart',
    }, { onFileChangesChanged: (c) => restartedFired.push(c) })
    restarted.hydrateFileChanges(engine.getFileChangesSnapshot())
    expect(restartedFired).toEqual([])
    expect(restarted.getFileChanges()).toHaveLength(2)
    expect(restarted.getFileChanges()).toEqual(engine.getFileChanges())
    expect(restarted.getFileDiff('/ws/b.md')).toBe('-old\n+new')
    restarted.dispose()
    engine.reset()
    expect(engine.getFileChanges()).toEqual([])
    expect(engine.getFileDiff('/ws/b.md')).toBeNull()
    expect(fired[fired.length - 1]).toEqual([])
    engine.dispose()
  })
})

// ── persistence: snapshot survives restart, empty clears, hard delete cleans ──

describe('session file-change persistence', () => {
  it('writes, reads and clears one conversation snapshot under the data dir', async () => {
    const snap = {
      version: 2,
      entries: [
        { path: '/ws/a.ts', kind: 'modified' as const, added: 3, removed: 1 },
        { path: '/ws/new.md', kind: 'created' as const },
      ],
      uncountable: ['/ws/new.md'],
      segments: [['/ws/a.ts', ['-a', '+b']]] as Array<[string, string[]]>,
      // v2 (2026-12-27 回合分桶)：回合基线随快照往返
      turnStart: [{ path: '/ws/a.ts', kind: 'modified' as const, added: 3, removed: 1 }],
    }
    await saveSessionFileChanges('conv-persist', snap)
    const file = sessionFileChangesFilePath('conv-persist')
    expect(file.startsWith(join(process.env.HOME!, '.pulsemind', 'session-file-changes'))).toBe(true)
    expect(existsSync(file)).toBe(true)
    expect(await loadSessionFileChanges('conv-persist')).toEqual(snap)
    // Different conversation has its own file; blank id never writes.
    expect(await loadSessionFileChanges('conv-other')).toBeNull()
    await saveSessionFileChanges('   ', snap)
    expect(await loadSessionFileChanges('   ')).toBeNull()
    await clearSessionFileChanges('conv-persist')
    expect(existsSync(file)).toBe(false)
    expect(await loadSessionFileChanges('conv-persist')).toBeNull()
  })

  it('serializes writes per session so the latest snapshot wins', async () => {
    const first = {
      version: 2,
      entries: [{ path: '/ws/a.ts', kind: 'created' as const }],
      uncountable: [],
      segments: [],
    }
    const second = {
      version: 2,
      entries: [{ path: '/ws/a.ts', kind: 'created' as const }, { path: '/ws/b.ts', kind: 'modified' as const, added: 1, removed: 2 }],
      uncountable: [],
      segments: [['/ws/b.ts', ['-x', '+y']]] as Array<[string, string[]]>,
    }
    await Promise.all([saveSessionFileChanges('conv-order', first), saveSessionFileChanges('conv-order', second)])
    expect(await loadSessionFileChanges('conv-order')).toEqual(second)
    // An empty snapshot removes the file (session reset).
    await saveSessionFileChanges('conv-order', { version: 2, entries: [], uncountable: [], segments: [] })
    expect(existsSync(sessionFileChangesFilePath('conv-order'))).toBe(false)
    await clearSessionFileChanges('conv-order')
  })

  it('rejects corrupt, wrong-version and wrong-session files instead of hydrating junk', async () => {
    const file = sessionFileChangesFilePath('conv-corrupt')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(join(process.env.HOME!, '.pulsemind', 'session-file-changes'), { recursive: true })
    writeFileSync(file, '{not json', 'utf-8')
    expect(await loadSessionFileChanges('conv-corrupt')).toBeNull()
    writeFileSync(file, JSON.stringify({ version: 999, sessionId: 'conv-corrupt', entries: [], uncountable: [], segments: [] }), 'utf-8')
    expect(await loadSessionFileChanges('conv-corrupt')).toBeNull()
    writeFileSync(file, JSON.stringify({ version: 1, sessionId: 'conv-other', entries: [], uncountable: [], segments: [] }), 'utf-8')
    expect(await loadSessionFileChanges('conv-corrupt')).toBeNull()
    writeFileSync(file, JSON.stringify({ version: 1, sessionId: 'conv-corrupt', entries: [{ path: '/ws/a', kind: 'bogus' }], uncountable: [], segments: [] }), 'utf-8')
    expect(await loadSessionFileChanges('conv-corrupt')).toBeNull()
    rmSync(file, { force: true })
  })
})

// ── wiring 扫描 ───────────────────────────────────────────────────────────────

const ROOT = join(process.cwd(), 'src')

describe('session file-change wiring', () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

  it('protocol: the event member and the ledger entry type exist', () => {
    const p = read('shared/agent-protocol/payloads.ts')
    expect(p).toContain("| { type: 'file_changes'; changes: SessionFileChange[] }")
    expect(p).toContain("export type SessionFileChangeKind = 'created' | 'modified'")
  })

  it('spawn-manager hands every sub-engine its parent\'s ledger instance', () => {
    expect(read('renderer/src/agent/engine/spawn-manager.ts')).toContain('engine.toolExecutor.fileChanges = this.engine.toolExecutor.fileChanges')
  })

  it('main: the callback becomes the event, the snapshot and engineCall expose the ledger', () => {
    const sm = read('main/agent/session-manager.ts')
    expect(sm).toContain("this.emit(sessionId, { type: 'file_changes', changes })")
    expect(sm).toContain('void saveSessionFileChanges(sessionId, live.engine.getFileChangesSnapshot())')
    expect(sm).toContain('engine.hydrateFileChanges(await loadSessionFileChanges(sessionId))')
    expect(sm).toContain('fileChanges: entry.engine.getFileChanges()')
    expect(sm).toContain("case 'getFileChanges': return entry.engine.getFileChanges()")
    expect(sm).toContain("case 'getFileDiff': return entry.engine.getFileDiff(args[0] as string)")
    expect(read('renderer/src/agent/AgentEngine.ts')).toContain('getFileDiff(path: string): string | null')
    expect(read('renderer/src/agent/AgentEngine.ts')).toContain('getFileChangesSnapshot(): SessionFileChangesSnapshot')
    expect(read('renderer/src/agent/AgentEngine.ts')).toContain('hydrateFileChanges(snapshot: SessionFileChangesSnapshot | null | undefined)')
    expect(read('shared/types/electron-bridge.ts')).toContain('fileChanges: unknown[]; fileTurnStart?: unknown[] } | null>')
    expect(read('preload/index.ts')).toContain('fileChanges: unknown[]; fileTurnStart?: unknown[] } | null> =>')
    // 回合基线（2026-12-27 回合分桶）：事件、engineCall、快照三条路都有接线
    expect(read('shared/agent-protocol/payloads.ts')).toContain("type: 'file_turn_start'")
    expect(read('main/agent/session-manager.ts')).toContain("case 'getFileTurnStart':")
    expect(read('renderer/src/agent/AgentEngine.ts')).toContain('onFileChangesTurnStart?.(this.toolExecutor.fileChanges.markTurnStart())')
  })

  it('hard delete clears the persisted ledger alongside task baselines', () => {
    const db = read('main/storage/conversation.db.ts')
    expect(db).toContain('void clearSessionFileChanges(id)')
    expect(db).toContain('void clearConversationTaskBaselines(id)')
  })

  it('renderer: the fold mirrors the event into the store; eviction and reset drop it', () => {
    const hook = read('renderer/src/hooks/useConversationEngine.ts')
    expect(hook).toContain("if (data.type === 'file_changes') useSessionFileChangesStore.getState().set(sessionId, st.fileChanges)")
    expect(hook.match(/useSessionFileChangesStore\.getState\(\)\.drop\(convId\)/g)?.length).toBe(2)
    // 回合基线（2026-12-27）：file_turn_start 预门（镜像门前）+ 快照种子消费
    expect(hook).toContain("if (data.type === 'file_turn_start') {")
    expect(hook).toContain('useSessionFileChangesStore.getState().setTurnStart(sessionId, data.turnStart ?? [])')
    expect(hook).toContain('useSessionFileChangesStore.getState().setTurnStart(key, snapshot.fileTurnStart as SessionFileChange[])')
  })

  it('tree: paints from fileChangeMarks, pulls the ledger on mount, re-lists the loaded ancestor', () => {
    const tree = read('renderer/src/components/workbench/WorkspaceTree.tsx')
    // 默认着色 = 本轮 delta（2026-12-27，user「树是会话级而预览 diff 是轮次级，
    // 不一致」）：树与预览审阅同一轮次口径；会话累计只活在「只看本会话改动」。
    expect(tree).toContain('fileChangeMarks(turnDelta, workspaceDir)')
    expect(tree).toContain('mark={marks.get(entry.path)}')
    expect(tree).toContain('.pm-ws-name.pm-ws-created { color: var(--pm-ws-created); }')
    expect(tree).toContain('.pm-ws-name.pm-ws-modified { color: var(--pm-ws-modified); }')
    expect(tree).toContain("agentSessionEngineCall(conversationId, 'getFileChanges', [])")
    expect(tree).toContain('loadedAncestor(cur.entries, workspaceDir, parentDir(normalizeChangePath(c.path)))')
    // Re-listing goes through setRoot, never through the remounting `tick`.
    expect(tree).toContain('replaceLevel(prev.entries, workspaceDir, dir, level.entries)')
  })

  it('panel: the change header derives from the ledger totals, not the top-level node count', () => {
    const tree = read('renderer/src/components/workbench/WorkspaceTree.tsx')
    expect(tree).toContain('sessionChangeTotals(activeChanges, workspaceDir)')
    // 只看本轮（2026-12-27 回合分桶）：与只看本会话同一套合成树，互斥切换
    expect(tree).toContain('turnChangeDelta(changes, turnStartRaw ?? null)')
    expect(tree).toContain("agentSessionEngineCall(conversationId, 'getFileTurnStart', [])")
    expect(tree).toContain('data-pm-change-totals')
    // The old header printed the synthetic tree's TOP-LEVEL node count under a
    // 「N 个文件」 label — a directory collapsed a whole subtree into 1.
    expect(tree).not.toContain('${changed.nodes.length} 个文件')
  })

  it('palette: both columns define the two inks', () => {
    const palette = read('renderer/src/theme/palette.ts')
    expect(palette.match(/'--pm-ws-created':/g)?.length).toBe(2)
    expect(palette.match(/'--pm-ws-modified':/g)?.length).toBe(2)
  })
})
