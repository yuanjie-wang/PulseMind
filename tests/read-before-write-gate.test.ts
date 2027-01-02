import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same HOME sandbox as auto-mode-phantom-approval.test.ts — the executor's
// import chain touches real stores and must never write into the live
// ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-read-before-write-'))

const { ToolExecutor } = await import('../src/renderer/src/agent/tool-executors')
const { setHost } = await import('../src/renderer/src/agent/host')
import type { ToolUseBlock } from '../src/renderer/src/types/agent'

// ── The mock host is a minimal disk simulation keyed by resolved path:
//  `touch` bumps the mtime every write, which is exactly the dimension the
//  freshness gate compares. `read`'s shell path is opaque (a command string),
//  so its outcome is driven by the mutable `readResult`. ────────────────────

type Stat = { size: number; birthtime: string; mtime: string; isDirectory: boolean }

const disk = new Map<string, Stat>()
const diskContent = new Map<string, string>()
let tick = 0
let editCalls = 0
let writeCalls = 0
let officeEditCalls = 0
let officeExportCalls = 0
let readResult = { code: 0, output: 'line1\nline2' }
let codeGraphResult: unknown = null
let pageResponder: ((i: { filePath: string; offset?: number; limit?: number; pattern?: string }) => unknown) | null = null
let officeReadResult: Record<string, unknown> = {
  success: true,
  format: 'docx',
  summary: 'read',
  details: { paragraphs: [{ index: 0, style: null, text: 'hello' }], paragraphCount: 1 },
}

const sig = (): Stat => ({
  size: 10,
  birthtime: '2026-10-27T00:00:00.000Z',
  mtime: new Date(1_700_000_000_000 + ++tick * 1_000).toISOString(),
  isDirectory: false,
})
const touch = (p: string): void => disk.set(p, sig())

setHost({
  getFileStat: async (p: string) => disk.get(p) ?? null,
  // 2026-12-19：stale 错误回显当前磁盘行号/片段时用（缺失时退 base 句）。
  readFile: async (p: string) => diskContent.get(p) ?? null,
  // code_index explore source blocks ledger reconciliation (2027-01-02 第四刀)
  codeIndexGraph: async () => codeGraphResult,
  // 2026-11-29 去 shell 化：read 文本臂走 readFilePage（output 为空 = 读失败，
  // 台账不记——旧 execCommandSync code/output 桩的同一语义）。2026-12-01 起
  // size/mtime 由页读自己带回（台账不再单独 getFileStat），这里从同一份 disk 取。
  readFilePage: async (i: { filePath: string; pattern?: string; offset?: number; limit?: number }) => {
    if (pageResponder) return pageResponder(i) as never
    if (!readResult.output) return { ok: false, error: 'read failed' }
    const s = disk.get(i.filePath)
    if (i.pattern) {
      return { ok: true, segments: [{ start: 1, lines: ['line1'] }], matchCount: 1, totalLines: 2, size: s?.size, mtime: s?.mtime, truncated: false }
    }
    return { ok: true, content: readResult.output, totalLines: 2, size: s?.size, mtime: s?.mtime }
  },
  readOffice: async () => officeReadResult,
  editDocx: async (i: { filePath: string }) => { officeEditCalls++; touch(i.filePath); return { success: true, results: [] } },
  editPptx: async (i: { filePath: string }) => { officeEditCalls++; touch(i.filePath); return { success: true, results: [] } },
  editXlsx: async (i: { filePath: string }) => { officeEditCalls++; touch(i.filePath); return { success: true, results: [] } },
  exportDocument: async (i: { filePath: string }) => { officeExportCalls++; touch(i.filePath); return { success: true, path: i.filePath, bytes: 10 } },
  editFile: async (i: { filePath: string }) => { editCalls++; touch(i.filePath); return { success: true, replacements: 1 } },
  writeFile: async (i: { filePath: string }) => { writeCalls++; touch(i.filePath); return { success: true } },
  convertFileToMarkdown: async (p: string) => ({ content: 'converted', cachePath: null, hit: false, sourcePath: p }),
} as never)

const WS = '/ws'
const NOTES = `${WS}/notes.md`
let ex: InstanceType<typeof ToolExecutor>

beforeEach(() => {
  disk.clear()
  diskContent.clear()
  tick = 0
  editCalls = 0; writeCalls = 0
  officeEditCalls = 0; officeExportCalls = 0
  readResult = { code: 0, output: 'line1\nline2' }
  codeGraphResult = null
  pageResponder = null
  officeReadResult = {
    success: true,
    format: 'docx',
    summary: 'read',
    details: { paragraphs: [{ index: 0, style: null, text: 'hello' }], paragraphCount: 1 },
  }
  ex = new ToolExecutor(
    { workspaceDir: WS, platformInfo: { platform: 'darwin' } } as never,
    new Map(), {} as never, {} as never, () => {}, () => {},
  )
})

const block = (name: string, input: Record<string, unknown>): ToolUseBlock =>
  ({ type: 'tool_use', id: `t_${name}_${Math.random().toString(36).slice(2, 8)}`, name, input, status: 'queued' })

const doRead = async (path: string) => {
  const t = block('read', { file_path: path })
  await ex.execReadOnlyTools([t])
  return t
}
const doExplore = async (symbol = 'notes') => {
  const t = block('code_index', { action: 'explore', symbol })
  await ex.execReadOnlyTools([t])
  return t
}
const exploreResult = (
  files: Array<{ path?: string; totalLines: number; blocks: Array<{ startLine: number; endLine: number; text?: string }> }>,
) => ({
  action: 'explore', symbol: 'notes', total: files.length, rows: [], indexState: 'ready',
  explore: {
    files: files.map((f) => ({
      path: f.path ?? NOTES,
      lang: 'typescript',
      symbols: ['note'],
      totalLines: f.totalLines,
      blocks: f.blocks.map((b) => ({ startLine: b.startLine, endLine: b.endLine, text: b.text ?? '' })),
    })),
    links: [],
    dependents: [],
  },
})
const doEdit = async (input: Record<string, unknown>) => {
  const t = block('edit', input)
  await ex.execWorkspaceTool(t)
  return t
}
const doWrite = async (input: Record<string, unknown>) => {
  const t = block('write', input)
  await ex.execWorkspaceTool(t)
  return t
}

// ── Behavior ──────────────────────────────────────────────────────────────

describe('read-before-write gate: edit', () => {
  it('rejects an edit to a path this session never read, before reaching the host', async () => {
    disk.set(NOTES, sig())
    const t = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(t.output).toContain('edit requires a prior read of /ws/notes.md')
    expect(t.exitCode).toBe(-1)
    expect(editCalls).toBe(0)
  })

  it('lets an edit through after a read of the same path', async () => {
    disk.set(NOTES, sig())
    const r = await doRead('notes.md')
    expect(r.exitCode).toBe(0)
    const t = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(t.exitCode).toBe(0)
    expect(editCalls).toBe(1)
  })

  it('licenses an edit spelled as an absolute path after a relative read (same resolveWorkspacePath spelling)', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    const t = await doEdit({ file_path: '/ws/notes.md', old_str: 'a', new_str: 'b' })
    expect(t.exitCode).toBe(0)
  })

  it('rejects an edit after the file changed on disk since the read — with current line + snippet', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    touch(NOTES) // external writer between read and edit
    diskContent.set(NOTES, 'line1\ntarget a\nline3')
    const t = await doEdit({ file_path: 'notes.md', old_str: 'target a', new_str: 'b' })
    expect(t.output).toContain('file changed on disk since it was read')
    expect(t.output).toContain('old_str still matches at lines 2–2')
    expect(t.output).toContain('2 | target a')
    expect(t.exitCode).toBe(-1)
    expect(editCalls).toBe(0)
  })

  it('rejects an edit when the file vanished since the read', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    disk.delete(NOTES)
    const t = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(t.output).toContain('file changed on disk since it was read')
    expect(editCalls).toBe(0)
  })

  it('does not stale-reject the second edit after its own successful edit (post-success refresh)', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    const first = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(first.exitCode).toBe(0)
    const second = await doEdit({ file_path: 'notes.md', old_str: 'b', new_str: 'c' })
    expect(second.exitCode).toBe(0)
    expect(editCalls).toBe(2)
  })

  it('rejects diff input — diff mode is removed, only old_str/new_str runs', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    const after = await doEdit({ file_path: 'notes.md', diff: '@@ -1,1 +1,1 @@\n-a\n+b' })
    expect(after.output).toContain('edit no longer supports diff')
    expect(after.output).toContain('old_str/new_str')
    expect(editCalls).toBe(0)
  })

  it('exact-match pass: an unread file with a unique old_str is auto-read, ledgered and edited', async () => {
    disk.set(NOTES, sig())
    diskContent.set(NOTES, 'alpha\nbeta\ngamma\n')
    const t = await doEdit({ file_path: 'notes.md', old_str: 'beta', new_str: 'BETA' })
    expect(t.exitCode).toBe(0)
    expect(editCalls).toBe(1)
    expect(t.output).toContain('auto-read to confirm old_str matched exactly once')
    // The ledger entry is live: a follow-up edit on the same file passes as read.
    const t2 = await doEdit({ file_path: 'notes.md', old_str: 'gamma', new_str: 'GAMMA' })
    expect(t2.exitCode).toBe(0)
    expect(t2.output).not.toContain('auto-read')
  })

  it('exact-match pass refuses when old_str matches zero or several times on disk', async () => {
    disk.set(NOTES, sig())
    diskContent.set(NOTES, 'alpha\nalpha\n')
    const multi = await doEdit({ file_path: 'notes.md', old_str: 'alpha', new_str: 'A' })
    expect(multi.output).toContain('edit requires a prior read of /ws/notes.md')
    expect(multi.output).toContain('2 occurrences')
    const miss = await doEdit({ file_path: 'notes.md', old_str: 'zzz', new_str: 'A' })
    expect(miss.output).toContain('edit requires a prior read of /ws/notes.md')
    expect(miss.output).toContain('no occurrence')
    expect(editCalls).toBe(0)
  })

  it('exact-match pass tolerates CRLF files (same normalization as svcEditFile)', async () => {
    disk.set(NOTES, sig())
    diskContent.set(NOTES, 'one\r\ntwo\r\nthree\r\n')
    const t = await doEdit({ file_path: 'notes.md', old_str: 'one\ntwo', new_str: 'ONE\nTWO' })
    expect(t.exitCode).toBe(0)
    expect(editCalls).toBe(1)
  })

  it('exact-match pass never licenses write overwrites', async () => {
    disk.set(NOTES, sig())
    diskContent.set(NOTES, 'alpha\n')
    const t = await doWrite({ file_path: 'notes.md', content: 'replacement' })
    expect(t.output).toContain('already exists and has not been read in this session')
    expect(writeCalls).toBe(0)
  })

  it('does not record a failed read (non-zero exit, no output)', async () => {
    readResult = { code: 1, output: '' }
    await doRead('notes.md')
    const t = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(t.output).toContain('edit requires a prior read')
  })

  it('records convertible-format reads so office files reach the accurate office rejection, not a read loop', async () => {
    // A convert-path read must carry a ledger entry: without one, the gate
    // would ping-pong read(convert) ↔ 「read it first」 on formats text
    // write/edit can never touch. With one, the call passes OUR gate and the
    // main-side officeBinaryReject delivers its 「用 office_edit」 message.
    disk.set(`${WS}/doc.pdf`, sig())
    const r = await doRead('doc.pdf')
    expect(r.exitCode).toBe(0)
    const t = await doEdit({ file_path: 'doc.pdf', old_str: 'a', new_str: 'b' })
    expect(t.exitCode).toBe(0)
    expect(editCalls).toBe(1)
  })
})

describe('read-before-write gate: write', () => {
  it('rejects overwriting an existing file this session never read', async () => {
    disk.set(NOTES, sig())
    const t = await doWrite({ file_path: 'notes.md', content: 'replacement body' })
    expect(t.output).toContain('already exists and has not been read in this session')
    expect(t.exitCode).toBe(-1)
    expect(writeCalls).toBe(0)
  })

  it('lets a new-file write through and licenses a follow-up edit', async () => {
    const w = await doWrite({ file_path: 'new.md', content: 'hi' })
    expect(w.exitCode).toBe(0)
    expect(writeCalls).toBe(1)
    const e = await doEdit({ file_path: 'new.md', old_str: 'h', new_str: 'H' })
    expect(e.exitCode).toBe(0)
  })

  it('rejects an overwrite after the file changed on disk since the read (silent-loss case)', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    touch(NOTES) // external writer
    const t = await doWrite({ file_path: 'notes.md', content: 'replacement body' })
    expect(t.output).toContain('file changed on disk since it was read')
    expect(writeCalls).toBe(0)
  })

  it('lets an overwrite through when the read is still current', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md')
    const t = await doWrite({ file_path: 'notes.md', content: 'replacement body' })
    expect(t.exitCode).toBe(0)
    expect(writeCalls).toBe(1)
  })

  it('never gates append: true — it does not destroy existing bytes', async () => {
    disk.set(NOTES, sig())
    const t = await doWrite({ file_path: 'notes.md', content: 'more', append: true })
    expect(t.exitCode).toBe(0)
    expect(writeCalls).toBe(1)
  })

  it('refreshes the ledger on write success so a follow-up edit is not stale-rejected', async () => {
    const w = await doWrite({ file_path: 'new.md', content: 'hi' })
    expect(w.exitCode).toBe(0)
    const w2 = await doWrite({ file_path: 'new.md', content: 'hi again' })
    expect(w2.exitCode).toBe(0)
    expect(writeCalls).toBe(2)
  })
})

describe('read-before-write gate: session isolation', () => {
  it('a sub-agent executor does not inherit the parent session\'s reads', async () => {
    disk.set(NOTES, sig())
    await doRead('notes.md') // the PARENT executor's ledger
    const child = new ToolExecutor(
      { workspaceDir: WS, platformInfo: { platform: 'darwin' } } as never,
      new Map(), {} as never, {} as never, () => {}, () => {},
    )
    const t = block('edit', { file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    await child.execWorkspaceTool(t)
    expect(t.output).toContain('edit requires a prior read')
    expect(editCalls).toBe(0)
  })
})

describe('read-before-write gate: partial reads do not license writes', () => {
  it('a paged read (offset > 1) licenses nothing; a full read afterwards does', async () => {
    disk.set(NOTES, sig())
    const partial = block('read', { file_path: 'notes.md', offset: 2 })
    await ex.execReadOnlyTools([partial])
    expect(partial.exitCode).toBe(0)
    const blocked = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(blocked.output).toContain('only partially read')
    expect(editCalls).toBe(0)
    await doRead('notes.md')
    const allowed = await doEdit({ file_path: 'notes.md', old_str: 'a', new_str: 'b' })
    expect(allowed.exitCode).toBe(0)
    expect(editCalls).toBe(1)
  })

  it('consecutive pages of a >1000-line file accumulate coverage, clear partial, and unblock edit/write', async () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`)
    diskContent.set(NOTES, `${lines.join('\n')}\n`)
    disk.set(NOTES, sig())
    pageResponder = (i) => {
      const offset = i.offset ?? 1
      const limit = i.limit ?? 1000
      const page = lines.slice(offset - 1, offset - 1 + limit)
      const s = disk.get(i.filePath)
      return { ok: true, content: page.join('\n'), totalLines: lines.length, size: s?.size, mtime: s?.mtime }
    }
    const first = block('read', { file_path: 'notes.md', offset: 1, limit: 1000 })
    await ex.execReadOnlyTools([first])
    expect(first.exitCode).toBe(0)
    const outside = await doEdit({ file_path: 'notes.md', old_str: 'line 1100', new_str: 'LINE 1100' })
    expect(outside.exitCode).toBe(-1)
    expect(outside.output).toContain('Read so far: lines 1-1000 of 1200')
    expect(outside.output).toContain('old_str matches at line 1100')
    expect(outside.output).toContain('outside the read ranges')
    expect(editCalls).toBe(0)

    const second = block('read', { file_path: 'notes.md', offset: 1001, limit: 1000 })
    await ex.execReadOnlyTools([second])
    expect(second.exitCode).toBe(0)
    const allowed = await doEdit({ file_path: 'notes.md', old_str: 'line 1100', new_str: 'LINE 1100' })
    expect(allowed.exitCode).toBe(0)
    expect(editCalls).toBe(1)
    const overwrite = await doWrite({ file_path: 'notes.md', content: 'x' })
    expect(overwrite.exitCode).toBe(0)
    expect(writeCalls).toBe(1)
  })

  it('a partial read licenses a unique old_str inside the read range but never launders a partial into a full read', async () => {
    const lines = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
    diskContent.set(NOTES, `${lines.join('\n')}\n`)
    disk.set(NOTES, sig())
    pageResponder = (i) => {
      const offset = i.offset ?? 1
      const limit = i.limit ?? 1000
      const page = lines.slice(offset - 1, offset - 1 + limit)
      const s = disk.get(i.filePath)
      return { ok: true, content: page.join('\n'), totalLines: lines.length, size: s?.size, mtime: s?.mtime }
    }
    const partial = block('read', { file_path: 'notes.md', offset: 2, limit: 2 })
    await ex.execReadOnlyTools([partial])
    expect(partial.exitCode).toBe(0)
    const licensed = await doEdit({ file_path: 'notes.md', old_str: 'beta', new_str: 'BETA' })
    expect(licensed.exitCode).toBe(0)
    expect(editCalls).toBe(1)
    const overwrite = await doWrite({ file_path: 'notes.md', content: 'x' })
    expect(overwrite.exitCode).toBe(-1)
    expect(overwrite.output).toContain('only partially read')
    expect(overwrite.output).toContain('Read so far: lines 2-3 of 5')
    expect(writeCalls).toBe(0)
  })

  it('partial edit refusals carry read ranges, candidate line spans, ambiguity detail and miss hints', async () => {
    const lines = ['alpha', 'dup', 'dup', 'delta', 'epsilon']
    diskContent.set(NOTES, `${lines.join('\n')}\n`)
    disk.set(NOTES, sig())
    pageResponder = (i) => {
      const offset = i.offset ?? 1
      const limit = i.limit ?? 1000
      const page = lines.slice(offset - 1, offset - 1 + limit)
      const s = disk.get(i.filePath)
      return { ok: true, content: page.join('\n'), totalLines: lines.length, size: s?.size, mtime: s?.mtime }
    }
    const partial = block('read', { file_path: 'notes.md', offset: 2, limit: 2 })
    await ex.execReadOnlyTools([partial])
    expect(partial.exitCode).toBe(0)
    const ambiguous = await doEdit({ file_path: 'notes.md', old_str: 'dup', new_str: 'x' })
    expect(ambiguous.output).toContain('Read so far: lines 2-3 of 5')
    expect(ambiguous.output).toContain('old_str matches 2 places')
    expect(ambiguous.output).toContain('Occurrences start at lines: 2, 3')
    const outside = await doEdit({ file_path: 'notes.md', old_str: 'epsilon', new_str: 'x' })
    expect(outside.output).toContain('old_str matches at line 5')
    expect(outside.output).toContain('outside the read ranges')
    const missing = await doEdit({ file_path: 'notes.md', old_str: 'nowhere', new_str: 'x' })
    expect(missing.output).toContain('old_str does not currently match the file')
    expect(missing.output).toContain('old_str not found in')
    const multi = await doEdit({ file_path: 'notes.md', old_str: 'alpha', new_str: 'x', multi: true })
    expect(multi.output).toContain('multi:true requires the whole file to be read')
    expect(editCalls).toBe(0)
  })

  it('a pattern read does not license an overwrite', async () => {
    disk.set(NOTES, sig())
    const partial = block('read', { file_path: 'notes.md', pattern: 'line1' })
    await ex.execReadOnlyTools([partial])
    expect(partial.exitCode).toBe(0)
    const blocked = await doWrite({ file_path: 'notes.md', content: 'x' })
    expect(blocked.output).toContain('only partially read')
    expect(writeCalls).toBe(0)
  })

  it('office_read records a complete read; office_edit refuses an unread or partial file', async () => {
    disk.set(`${WS}/doc.docx`, sig())
    const unread = block('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text' }] })
    await ex.execWorkspaceTool(unread)
    expect(unread.output).toContain('office_edit requires a prior read')
    expect(officeEditCalls).toBe(0)

    officeReadResult = {
      success: true, format: 'docx', summary: 'read',
      details: { paragraphs: [{ index: 0, style: null, text: 'hello' }], paragraphCount: 3, nextOffset: 2 },
    }
    await ex.execWorkspaceTool(block('office_read', { file_path: 'doc.docx' }))
    const partialEdit = block('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text' }] })
    await ex.execWorkspaceTool(partialEdit)
    expect(partialEdit.output).toContain('only partially read')
    expect(officeEditCalls).toBe(0)

    officeReadResult = {
      success: true, format: 'docx', summary: 'read',
      details: { paragraphs: [
        { index: 0, style: null, text: 'a' },
        { index: 1, style: null, text: 'b' },
        { index: 2, style: null, text: 'c' },
      ], paragraphCount: 3 },
    }
    await ex.execWorkspaceTool(block('office_read', { file_path: 'doc.docx' }))
    const allowed = block('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text' }] })
    await ex.execWorkspaceTool(allowed)
    expect(allowed.exitCode).toBe(0)
    expect(officeEditCalls).toBe(1)
    // post-edit refresh: a second edit is not stale-rejected by the first's write
    const second = block('office_edit', { file_path: 'doc.docx', ops: [{ op: 'replace_text' }] })
    await ex.execWorkspaceTool(second)
    expect(second.exitCode).toBe(0)
    expect(officeEditCalls).toBe(2)
  })

  it('office_export gates replacing an existing export and refreshes on success', async () => {
    disk.set(`${WS}/out.docx`, sig())
    const blocked = block('office_export', { format: 'docx', content: '# hi', file_path: 'out.docx' })
    await ex.execWorkspaceTool(blocked)
    expect(blocked.output).toContain('already exists and has not been read')
    expect(officeExportCalls).toBe(0)

    await doRead('out.docx')
    const allowed = block('office_export', { format: 'docx', content: '# hi', file_path: 'out.docx' })
    await ex.execWorkspaceTool(allowed)
    expect(allowed.exitCode).toBe(0)
    expect(officeExportCalls).toBe(1)
    const again = block('office_export', { format: 'docx', content: '# hi2', file_path: 'out.docx' })
    await ex.execWorkspaceTool(again)
    expect(again.exitCode).toBe(0)
    expect(officeExportCalls).toBe(2)
  })
})

// ── Wiring scans: the ledger must stay attached to all three branches — a
//  silent removal of any record/gate/refresh point reverts the ruling without
//  a single test above necessarily noticing (they drive one path each). ─────

describe('read-before-write gate: wiring', () => {
  const src = () => readFileSync(join(__dirname, '..', 'src/renderer/src/agent/tool-executors.ts'), 'utf8')

  it('read branch records on BOTH paths (text + convert)', () => {
    const branch = src().slice(
      src().indexOf("if (t.name === 'read')"),
      src().indexOf('── git read-only tools'),
    )
    expect(branch.split('readFilePaths.set').length - 1).toBe(2)
  })

  it('write branch gates overwrite entries and refreshes on success', () => {
    const branch = src().slice(
      src().indexOf("if (t.name === 'write')"),
      src().indexOf("} else if (t.name === 'office_edit')"),
    )
    expect(branch).toContain('readFilePaths.get')
    expect(branch).toContain('assertUnchangedOnDisk')
    expect(branch).toContain('refreshReadSignature')
    expect(branch).toContain('already exists and has not been read')
  })

  it('edit branch gates ahead of BOTH forms and refreshes on each success', () => {
    const branch = src().slice(
      src().indexOf("} else if (t.name === 'edit')"),
      src().indexOf('} catch (err) { const em'),
    )
    expect(branch).toContain('edit requires a prior read')
    expect(branch).toContain('assertUnchangedOnDisk')
    expect(branch.split('refreshReadSignature').length - 1).toBe(2)
  })
})

describe('read-before-write gate: code_index explore source blocks',
  () => {
    it('partial explore blocks license unique edits inside shown lines, not outside / multi / overwrite', async () => {
      disk.set(NOTES, sig())
      diskContent.set(NOTES, 'alpha\nbeta\ngamma\ndelta\n')
      codeGraphResult = exploreResult([{ totalLines: 4, blocks: [{ startLine: 2, endLine: 3, text: 'beta\ngamma' }] }])
      const ex1 = await doExplore()
      expect(ex1.exitCode).toBe(0)
      const rec = ex.readFilePaths.get(NOTES)
      expect(rec?.partial).toBe(true)
      expect(rec?.ranges).toEqual([{ start: 2, end: 3 }])
      expect(rec?.totalLines).toBe(4)

      const outside = await doEdit({ file_path: 'notes.md', old_str: 'alpha', new_str: 'ALPHA' })
      expect(outside.output).toContain('only partially read')
      expect(outside.output).toContain('outside the read ranges')
      const multi = await doEdit({ file_path: 'notes.md', old_str: 'beta', new_str: 'BETA', multi: true })
      expect(multi.output).toContain('only partially read')
      expect(multi.output).toContain('multi:true requires the whole file')
      const overwrite = await doWrite({ file_path: 'notes.md', content: 'replacement' })
      expect(overwrite.output).toContain('only partially read')
      expect(editCalls).toBe(0)
      expect(writeCalls).toBe(0)

      const inside = await doEdit({ file_path: 'notes.md', old_str: 'beta', new_str: 'BETA' })
      expect(inside.exitCode).toBe(0)
      expect(editCalls).toBe(1)
    })

    it('explore blocks covering the whole file clear partial and license overwrite + multi edits', async () => {
      disk.set(NOTES, sig())
      diskContent.set(NOTES, 'alpha\nbeta\ngamma\ndelta\n')
      codeGraphResult = exploreResult([{ totalLines: 4, blocks: [{ startLine: 1, endLine: 4, text: 'alpha\nbeta\ngamma\ndelta' }] }])
      await doExplore()
      const rec = ex.readFilePaths.get(NOTES)
      expect(rec?.partial).toBeUndefined()
      expect(rec?.ranges).toBeUndefined()

      const overwrite = await doWrite({ file_path: 'notes.md', content: 'replacement\n' })
      expect(overwrite.exitCode).toBe(0)
      expect(writeCalls).toBe(1)

      diskContent.set(NOTES, 'one\none\n')
      codeGraphResult = exploreResult([{ totalLines: 2, blocks: [{ startLine: 1, endLine: 2, text: 'one\none' }] }])
      await doExplore()
      const multi = await doEdit({ file_path: 'notes.md', old_str: 'one', new_str: 'ONE', multi: true })
      expect(multi.exitCode).toBe(0)
      expect(editCalls).toBe(1)
    })

    it('explore ranges accumulate with earlier partial reads into full coverage', async () => {
      disk.set(NOTES, sig())
      diskContent.set(NOTES, 'alpha\nbeta\ngamma\ndelta\n')
      pageResponder = () => ({ ok: true, content: 'alpha', totalLines: 4, size: disk.get(NOTES)?.size, mtime: disk.get(NOTES)?.mtime })
      const first = block('read', { file_path: 'notes.md', offset: 1, limit: 1 })
      await ex.execReadOnlyTools([first])
      expect(first.exitCode).toBe(0)
      expect(ex.readFilePaths.get(NOTES)?.partial).toBe(true)
      codeGraphResult = exploreResult([{ totalLines: 4, blocks: [{ startLine: 2, endLine: 4, text: 'beta\ngamma\ndelta' }] }])
      await doExplore()
      const rec = ex.readFilePaths.get(NOTES)
      expect(rec?.partial).toBeUndefined()
      const overwrite = await doWrite({ file_path: 'notes.md', content: 'ok\n' })
      expect(overwrite.exitCode).toBe(0)
    })

    it('a stale file after explore is still rejected until re-read', async () => {
      disk.set(NOTES, sig())
      diskContent.set(NOTES, 'alpha\nbeta\ngamma\ndelta\n')
      codeGraphResult = exploreResult([{ totalLines: 4, blocks: [{ startLine: 2, endLine: 3, text: 'beta\ngamma' }] }])
      await doExplore()
      touch(NOTES)
      const stale = await doEdit({ file_path: 'notes.md', old_str: 'beta', new_str: 'BETA' })
      expect(stale.output).toContain('file changed on disk since it was read')
      expect(editCalls).toBe(0)
    })
  })

