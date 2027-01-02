import { describe, it, expect } from 'vitest'
import {
  FILE_WRITER_TOOLS,
  collectDeliverables,
  collectTurnDeliverables,
  isWorkspaceScratchPath,
  mergeDeliverables,
  opLineDelta,
  rowLineDelta,
  segmentTurnPlacement
} from '../src/renderer/src/components/chat/deliverables'
import { groupMessages } from '../src/renderer/src/components/chat/message-segments'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const T0 = '2026-09-18T10:00:00.000Z'
const T1 = '2026-09-18T10:01:00.000Z'
const T2 = '2026-09-18T10:02:00.000Z'

// Synthetic workspace path (the repo's /Users/u convention, same as
// external-url.test.ts): these assertions are pure string joins and nothing here
// touches the filesystem, so a real home path in a fixture only leaks the dev
// machine's user name.
const WORKSPACE_DIR = '/Users/u/.pulsemind/workspace/20260925211304'
const DELIVERABLE = `${WORKSPACE_DIR}/成都旅游攻略-3天2晚.docx`

const use = (id: string, name: string, input: Record<string, unknown>): ContentBlock =>
  ({ type: 'tool_use', id, name, input })

const result = (toolUseId: string, isError = false): ContentBlock =>
  ({ type: 'tool_result', tool_use_id: toolUseId, content: 'ok', ...(isError ? { is_error: true } : {}) })

const text = (s: string): ContentBlock => ({ type: 'text', text: s })

const msg = (id: string, role: 'user' | 'assistant', createdAt: string, blocks: ContentBlock[]): AgentMessage =>
  ({ id, role, contentBlocks: blocks, createdAt })

describe('FILE_WRITER_TOOLS', () => {
  // Pins the set: the deliverables card's honesty boundary is "the tools whose
  // target path we can name" — exec is deliberately absent, and a future
  // export_document joins here as one line (PLAN-office-export §五).
  it('is exactly the path-naming writer tools, exec excluded', () => {
    // export_document joined when PLAN-office-export landed (its tool result
    // names the path it wrote, just like write/edit do); office_edit joined
    // as the three retired edit tools merged (2026-10-04) — the old names
    // STAY, persisted transcripts carry them forever and hydration counts on.
    expect([...FILE_WRITER_TOOLS].sort()).toEqual(['docx_edit', 'edit', 'export_document', 'office_edit', 'office_export', 'pptx_edit', 'write', 'xlsx_edit'])
    expect(FILE_WRITER_TOOLS.has('exec')).toBe(false)
    expect(FILE_WRITER_TOOLS.has('read')).toBe(false)
    expect(FILE_WRITER_TOOLS.has('office_read')).toBe(false) // a read is not a deliverable
  })
})

describe('rowLineDelta / opLineDelta — ±行数（台账同口径，2026-12-27 user「不关心编辑几次，关心增删多少行」）', () => {
  it('edit old_str/new_str 走 unified diff 计数（与台账 replaceSegment 同一 buildUnifiedDiff）', () => {
    const op = { tool: 'edit', at: 't', ok: true, input: { file_path: '/ws/a.md', old_str: 'a\nb\nc', new_str: 'a\nx\nc\nd' } }
    expect(opLineDelta(op)).toEqual({ added: 2, removed: 1 })
    expect(rowLineDelta({ path: '/ws/a.md', ops: [op], lastAt: 't', fromConvIds: [] })).toEqual({ added: 2, removed: 1 })
  })

  it('write append 计全加行（尾换行不算一行，countTextLines 同口径）；裸整文件写不可计', () => {
    expect(opLineDelta({ tool: 'write', at: 't', ok: true, input: { file_path: '/ws/a.md', content: 'l1\nl2\n', append: true } })).toEqual({ added: 2, removed: 0 })
    expect(opLineDelta({ tool: 'write', at: 't', ok: true, input: { file_path: '/ws/a.md', content: 'l1\nl2' } })).toBeNull()
  })

  it('整文件写 + createdLines（派生层证明的新建）计 +N——与台账对 create 的计数一致', () => {
    // conv_20261227214847：hello.js 整文件新建曾被误报「另 1 个未计行数」，
    // 而台账精确计数——渲染端比台账更保守是没有理由的。
    expect(opLineDelta({ tool: 'write', at: 't', ok: true, input: { file_path: '/ws/hello.js', content: 'l1\nl2\nl3' }, createdLines: 3 }))
      .toEqual({ added: 3, removed: 0 })
    // 空内容的新建 = {0,0}（可计但徽章隐藏）
    expect(opLineDelta({ tool: 'write', at: 't', ok: true, input: { file_path: '/ws/e.md', content: '' }, createdLines: 0 }))
      .toEqual({ added: 0, removed: 0 })
  })

  it('office/导出/script 无 input 即不可计；一个不可计 op 使整行不可计（粘性）', () => {
    expect(opLineDelta({ tool: 'office_export', at: 't', ok: true })).toBeNull()
    expect(opLineDelta({ tool: 'office_edit', at: 't', ok: true })).toBeNull()
    expect(opLineDelta({ tool: 'script', at: 't', ok: true })).toBeNull()
    expect(
      rowLineDelta({
        path: '/ws/a.md',
        ops: [
          { tool: 'edit', at: 't1', ok: true, input: { old_str: 'a', new_str: 'b' } },
          { tool: 'office_export', at: 't2', ok: true }
        ],
        lastAt: 't2',
        fromConvIds: []
      })
    ).toBeNull()
  })

  it('input 对象身份缓存：同一 input 只算一次，换新对象重算', () => {
    const input = { old_str: 'a\nb', new_str: 'a\nc\nd' }
    const op = { tool: 'edit', at: 't', ok: true, input }
    expect(opLineDelta(op)).toEqual({ added: 2, removed: 1 })
    // 同一 input 引用（渲染期重建 op 对象的常态）走缓存
    expect(opLineDelta({ ...op })).toEqual({ added: 2, removed: 1 })
    // 换 input 对象 → 重算
    expect(opLineDelta({ tool: 'edit', at: 't', ok: true, input: { old_str: 'a', new_str: 'b' } })).toEqual({ added: 1, removed: 1 })
  })
})

describe('row shape — 新建/写入/追加/导出/脚本（首 op 定徽章）', () => {
  it('非追加 write 且此前无成功 read = 新建；此前有成功 read = 写入（read-before-write 门与转写同源）', () => {
    // 无 read：新建
    const fresh = collectDeliverables([
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/new.md', content: 'x' })]),
      msg('u1', 'user', T1, [result('u1')])
    ])
    expect(fresh.rows[0].shape).toBe('created')
    // 同一文件先 read 后整写：写入
    const rewritten = collectDeliverables([
      msg('a1', 'assistant', T0, [use('r1', 'read', { file_path: '/ws/a.md' })]),
      msg('u1', 'user', T1, [result('r1')]),
      msg('a2', 'assistant', T2, [use('u2', 'write', { file_path: '/ws/a.md', content: 'y' })]),
      msg('u2', 'user', T2, [result('u2')])
    ])
    expect(rewritten.rows[0].shape).toBe('written')
  })

  it('位置化读取证据：turn1 新建 + turn3 读后重写 → turn1 保持 新建/+N、turn3 才是 重写/不可计', () => {
    // 全局 read 集会把 turn3 的 read 追溯到 turn1 的写上，把「新建」错读成
    // 「重写」——判据必须是 read 落在该写**之前**（op.at 对比）。
    const messages = [
      msg('u0', 'user', T0, [text('一')]),
      msg('a1', 'assistant', T0, [use('w1', 'write', { file_path: '/ws/a.md', content: 'l1\nl2' })]),
      msg('r1', 'user', T1, [result('w1')]),
      msg('u1b', 'user', T2, [text('二')]),
      msg('a2', 'assistant', T2, [
        use('rd1', 'read', { file_path: '/ws/a.md' }),
        use('w2', 'write', { file_path: '/ws/a.md', content: 'x\ny\nz' })
      ]),
      msg('r2', 'user', '2026-09-18T10:03:00.000Z', [result('rd1'), result('w2')])
    ]
    const turns = collectTurnDeliverables(messages)
    expect(turns[0].rows[0].shape).toBe('created')
    expect(rowLineDelta(turns[0].rows[0])).toEqual({ added: 2, removed: 0 })
    expect(turns[1].rows[0].shape).toBe('written')
    expect(rowLineDelta(turns[1].rows[0])).toBeNull()
  })

  it('回合切片下，先前回合的 read 也算数（collectTurnDeliverables 传全篇 read 证据）', () => {
    const messages = [
      msg('u0', 'user', T0, [text('一')]),
      msg('a1', 'assistant', T0, [use('r1', 'read', { file_path: '/ws/a.md' })]),
      msg('r1m', 'user', T1, [result('r1')]),
      msg('u1b', 'user', T1, [text('二')]),
      msg('a2', 'assistant', T2, [use('u2', 'write', { file_path: '/ws/a.md', content: 'z' })]),
      msg('r2', 'user', T2, [result('u2')])
    ]
    const turns = collectTurnDeliverables(messages)
    expect(turns[1].rows[0].shape).toBe('written')
  })

  it('append = 追加、edit-only 无徽章、导出 = 导出', () => {
    const mk = (name: string, input: Record<string, unknown>, content = 'ok') =>
      collectDeliverables([
        msg('a1', 'assistant', T0, [use('u1', name, input)]),
        msg('u1', 'user', T1, [{ type: 'tool_result', tool_use_id: 'u1', content }])
      ])
    expect(mk('write', { file_path: '/ws/a.md', content: 'x', append: true }).rows[0].shape).toBe('appended')
    expect(mk('edit', { file_path: '/ws/a.md', old_str: 'a', new_str: 'b' }).rows[0].shape).toBeUndefined()
    expect(mk('office_export', { file_path: '/ws/a.docx' }, 'Exported /ws/a.pdf (1 KB)').rows[0].shape).toBe('exported')
    expect(mk('office_edit', { file_path: '/ws/a.docx', ops: [] }).rows[0].shape).toBe('docEdited')
  })

  it('script 批量写进产物行（Writes (N) 段解析），shape=script，不可计', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('s1', 'script', { code: '…' }),
        use('u1', 'write', { file_path: '/ws/plain.md', content: 'x', append: true })
      ]),
      msg('u1', 'user', T1, [
        { type: 'tool_result', tool_use_id: 's1', content: 'Result: done\n\nWrites (2):\n- [created] /ws/gen/a.json\n- [modified] notes/b.md' },
        result('u1')
      ])
    ]
    const d = collectDeliverables(messages, { workspaceDir: '/ws' })
    const paths = d.rows.map((r) => r.path).sort()
    expect(paths).toEqual(['/ws/gen/a.json', '/ws/notes/b.md', '/ws/plain.md'])
    const scriptRow = d.rows.find((r) => r.path === '/ws/gen/a.json')!
    expect(scriptRow.ops.map((o) => o.tool)).toEqual(['script'])
    expect(scriptRow.shape).toBe('script')
    expect(rowLineDelta(scriptRow)).toBeNull()
  })

  it('script Writes 带 ± 尾注时可计；direct write + script edit 不再整行未知', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('s1', 'script', { code: '…' }),
        use('u1', 'write', { file_path: '/ws/page.html', content: 'a\nb\nc\n' }),
        use('u2', 'write', { file_path: '/ws/legacy.md', content: 'x', append: true })
      ]),
      msg('u1', 'user', T1, [
        {
          type: 'tool_result',
          tool_use_id: 's1',
          content: 'Result: done\n\nWrites (3):\n- [modified] /ws/page.html (+1 −1)\n- [created] /ws/fresh.json (+12 −0)\n- [modified] /ws/old.md'
        },
        result('u1'),
        result('u2')
      ])
    ]
    const d = collectDeliverables(messages, { workspaceDir: '/ws' })
    const page = d.rows.find((r) => r.path === '/ws/page.html')!
    // 新建 write +3 行, script edit +1 −1 → 整行可计（此前 script 无 delta 会毒成未知）
    expect(rowLineDelta(page)).toEqual({ added: 4, removed: 1 })
    expect(rowLineDelta(d.rows.find((r) => r.path === '/ws/fresh.json')!)).toEqual({ added: 12, removed: 0 })
    // 旧转写 / 覆盖型无尾注：依旧不可计（粘性）
    expect(rowLineDelta(d.rows.find((r) => r.path === '/ws/old.md')!)).toBeNull()
    expect(rowLineDelta(d.rows.find((r) => r.path === '/ws/legacy.md')!)).toEqual({ added: 1, removed: 0 })
  })
})

describe('collectDeliverables', () => {
  it('collects a successful write into one row with its op', () => {
    const messages = [
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/report.md', content: 'x' })]),
      msg('u1', 'user', T1, [result('u1')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0].path).toBe('/ws/report.md')
    // op time = when the paired tool_result landed (the write completed), not
    // when the call was minted; the input rides by reference for the ±
    // derivation, and a no-prior-read whole-file write is a PROVEN create
    // (createdLines minted → +1 exact, same as the ledger).
    expect(d.rows[0].ops).toEqual([{ tool: 'write', at: T1, ok: true, input: { file_path: '/ws/report.md', content: 'x' }, createdLines: 1 }])
    expect(rowLineDelta(d.rows[0])).toEqual({ added: 1, removed: 0 })
    expect(d.rows[0].lastAt).toBe(T1)
    expect(d.rows[0].fromConvIds).toEqual([])
    expect(d.sources).toEqual([])
  })

  it('dedupes by exact path — chunked writes of one file are ONE row', () => {
    // write >10KB auto-chunks into several calls on the same path (§2.1);
    // the path is the dedup key, so the card shows one row, ops counted.
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '/ws/big.md', content: 'chunk1' }),
        use('u2', 'write', { file_path: '/ws/big.md', content: 'chunk2' })
      ]),
      msg('u1', 'user', T1, [result('u1'), result('u2')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0].ops).toHaveLength(2)
    expect(d.rows[0].ops.every((op) => op.tool === 'write')).toBe(true)
  })

  it('summarizes mixed verbs per file — 写入 ×2 · 编辑 ×1 shape', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '/ws/a.md' }),
        use('u2', 'write', { file_path: '/ws/a.md' }),
        use('u3', 'edit', { file_path: '/ws/a.md' }),
        use('u4', 'docx_edit', { file_path: '/ws/report.docx', ops: [] })
      ]),
      msg('u1', 'user', T1, [result('u1'), result('u2'), result('u3'), result('u4')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows).toHaveLength(2)
    const a = d.rows.find((r) => r.path === '/ws/a.md')!
    const counts = a.ops.reduce<Record<string, number>>((acc, op) => {
      acc[op.tool] = (acc[op.tool] || 0) + 1
      return acc
    }, {})
    expect(counts).toEqual({ write: 2, edit: 1 })
  })

  it('sorts rows by lastAt descending and ops within a row ascending', () => {
    const T3 = '2026-09-18T10:03:00.000Z'
    const messages = [
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/old.md' })]),
      msg('u1', 'user', T1, [result('u1')]),
      msg('a2', 'assistant', T2, [use('u2', 'write', { file_path: '/ws/new.md' })]),
      msg('u2', 'user', T3, [result('u2')]),
      // an edit on the older file, its result landing between the two writes
      msg('a3', 'assistant', T1, [use('u3', 'edit', { file_path: '/ws/old.md' })]),
      msg('u3', 'user', T2, [result('u3')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows.map((r) => r.path)).toEqual(['/ws/new.md', '/ws/old.md'])
    const old = d.rows.find((r) => r.path === '/ws/old.md')!
    expect(old.ops.map((op) => op.tool)).toEqual(['write', 'edit'])
    expect(old.lastAt).toBe(T2)
  })

  it('excludes failed ops (is_error) — a rejected write is not a deliverable', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '/ws/failed.md' }),
        use('u2', 'write', { file_path: '/ws/ok.md' })
      ]),
      msg('u1', 'user', T1, [result('u1', true), result('u2')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows.map((r) => r.path)).toEqual(['/ws/ok.md'])
  })

  it('excludes calls with no paired tool_result yet (pending / rejected / mid-stream)', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        { type: 'tool_use', id: 'u1', name: 'write', input: { file_path: '/ws/pending.md' }, status: 'running' },
        use('u2', 'edit', { file_path: '/ws/done.md' })
      ]),
      msg('u1', 'user', T1, [result('u2')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows.map((r) => r.path)).toEqual(['/ws/done.md'])
  })

  it('derives the SAME result from sanitized storage shape — no status on blocks', () => {
    // The archive contract (§2.1): sanitizeContentBlocks strips ONLY
    // tool_use.status; input/subConvId survive. A derivation keyed on status
    // would blank the card after a restart — this fixture is the sanitized
    // shape and must yield the identical rows.
    const live = [
      msg('a1', 'assistant', T0, [
        { type: 'tool_use', id: 'u1', name: 'write', input: { file_path: '/ws/r.md' }, status: 'completed' },
        use('u2', 'edit', { file_path: '/ws/r.md' })
      ]),
      msg('u1', 'user', T1, [result('u1'), result('u2')])
    ]
    const stored = JSON.parse(JSON.stringify(live)) as AgentMessage[]
    for (const m of stored) {
      for (const b of m.contentBlocks) {
        if (b.type === 'tool_use') delete (b as { status?: string }).status
      }
    }
    expect(JSON.stringify(collectDeliverables(stored))).toEqual(JSON.stringify(collectDeliverables(live)))
  })

  it('skips malformed inputs — missing / non-string / empty file_path', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'write', {}),
        use('u2', 'write', { file_path: 42 }),
        use('u3', 'edit', { file_path: '   ' }),
        use('u4', 'xlsx_edit', { file_path: '/ws/real.xlsx', ops: [] })
      ]),
      msg('u1', 'user', T1, [result('u1'), result('u2'), result('u3'), result('u4')])
    ]
    const d = collectDeliverables(messages)
    expect(d.rows.map((r) => r.path)).toEqual(['/ws/real.xlsx'])
  })

  it('ignores non-writer tools and survives messages without contentBlocks', () => {
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'exec', { command: 'echo hi > /ws/leak.md' }),
        use('u2', 'read', { file_path: '/ws/read-only.md' })
      ]),
      msg('u1', 'user', T1, [result('u1'), result('u2')]),
      { id: 'm3', role: 'user', contentBlocks: [], createdAt: T2 } as unknown as AgentMessage
    ]
    const d = collectDeliverables(messages)
    expect(d.rows).toHaveLength(0)
  })

  it('attributes rows to the given convId (child aggregation)', () => {
    const messages = [
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/kid.md' })]),
      msg('u1', 'user', T1, [result('u1')])
    ]
    const d = collectDeliverables(messages, { convId: 'sub_1' })
    expect(d.rows[0].fromConvIds).toEqual(['sub_1'])
    expect(d.sources).toEqual([{ convId: 'sub_1' }])
  })

  it('ONE row for a file the turn exported (absolute result path) AND edited (relative input)', () => {
    // conv_20260925211304 regression: export_document keyed its row on the
    // result's ABSOLUTE path while docx_edit keyed on the RELATIVE input —
    // two rows, both displaying the same name. Relative inputs resolve
    // against the workspace (the same resolution the click-preview uses),
    // so the spellings collapse and the ops count in one row.
    const exported = (path: string): ContentBlock =>
      ({ type: 'tool_result', tool_use_id: 'u1', content: `Exported ${path} (12 KB)` })
    const messages = [
      msg('a1', 'assistant', T0, [
        use('u1', 'office_export', { source: { format: 'docx' }, file_path: '成都旅游攻略-3天2晚.docx' }),
        use('u2', 'docx_edit', { file_path: '成都旅游攻略-3天2晚.docx', ops: [] })
      ]),
      msg('u1', 'user', T1, [
        exported(DELIVERABLE),
        result('u2')
      ])
    ]
    const d = collectDeliverables(messages, {
      workspaceDir: WORKSPACE_DIR
    })
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0].path).toBe(DELIVERABLE)
    expect(d.rows[0].ops.map((o) => o.tool)).toEqual(['office_export', 'docx_edit'])
  })

  it('resolves relative inputs against workspaceDir; without it they pass through raw', () => {
    const messages = [
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: 'notes/a.md' })]),
      msg('u1', 'user', T1, [result('u1')])
    ]
    const resolved = collectDeliverables(messages, { workspaceDir: '/home/u/.pulsemind/workspace/c1' })
    expect(resolved.rows[0].path).toBe('/home/u/.pulsemind/workspace/c1/notes/a.md')
    // Callers without a workspace (child hydration) keep the raw string.
    expect(collectDeliverables(messages).rows[0].path).toBe('notes/a.md')
  })
})

describe('mergeDeliverables', () => {
  it('merges child rows into main rows by path and unions attribution', () => {
    const main = collectDeliverables([
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/shared.md' })]),
      msg('u1', 'user', T1, [result('u1')])
    ])
    const child = collectDeliverables(
      [
        msg('a2', 'assistant', T2, [
          use('u3', 'write', { file_path: '/ws/shared.md' }),
          use('u4', 'write', { file_path: '/ws/kid-only.md' })
        ]),
        msg('u2', 'user', T2, [result('u3'), result('u4')])
      ],
      { convId: 'sub_1' }
    )
    const merged = mergeDeliverables([main, child])
    expect(merged.rows).toHaveLength(2)
    const shared = merged.rows.find((r) => r.path === '/ws/shared.md')!
    expect(shared.ops).toHaveLength(2)
    expect(shared.lastAt).toBe(T2)
    expect(shared.fromConvIds).toEqual(['sub_1'])
    expect(merged.sources).toEqual([{ convId: 'sub_1' }])
  })

  it('keeps main-session rows un-attributed and dedupes sources', () => {
    const mk = (convId: string | undefined, path: string) =>
      collectDeliverables(
        [msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: path })]), msg('u1', 'user', T1, [result('u1')])],
        convId ? { convId } : undefined
      )
    const merged = mergeDeliverables([mk(undefined, '/ws/a.md'), mk('sub_1', '/ws/b.md'), mk('sub_1', '/ws/c.md')])
    expect(merged.sources).toEqual([{ convId: 'sub_1' }])
    expect(merged.rows.find((r) => r.path === '/ws/a.md')!.fromConvIds).toEqual([])
    expect(merged.rows.find((r) => r.path === '/ws/b.md')!.fromConvIds).toEqual(['sub_1'])
  })
})

describe('collectTurnDeliverables', () => {
  it('slices turns at user messages WITHOUT tool_result; result-carrier user messages stay in-turn', () => {
    // The engine folds a whole round's results into one user message — that
    // message must never read as a turn boundary, or the slice would split a
    // tool_use/tool_result pair and the per-turn pairing would lose the row.
    const messages = [
      msg('u0', 'user', T0, [text('第一轮')]),
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/a.md' })]),
      msg('r1', 'user', T1, [result('u1')]),
      msg('u1b', 'user', T1, [text('第二轮')]),
      msg('a2', 'assistant', T2, [use('u2', 'write', { file_path: '/ws/b.md' })]),
      msg('r2', 'user', T2, [result('u2')])
    ]
    const turns = collectTurnDeliverables(messages)
    expect(turns).toHaveLength(2)
    expect(turns[0].rows.map((r) => r.path)).toEqual(['/ws/a.md'])
    expect(turns[1].rows.map((r) => r.path)).toEqual(['/ws/b.md'])
  })

  it('leading messages before the first user message form turn 0', () => {
    const messages = [
      msg('g', 'assistant', T0, [text('你好')]),
      msg('u0', 'user', T1, [text('写文件')]),
      msg('a1', 'assistant', T1, [use('u1', 'write', { file_path: '/ws/a.md' })]),
      msg('r1', 'user', T2, [result('u1')])
    ]
    const turns = collectTurnDeliverables(messages)
    expect(turns).toHaveLength(2)
    expect(turns[0].rows).toEqual([])
    expect(turns[1].rows.map((r) => r.path)).toEqual(['/ws/a.md'])
  })

  it('merges the settled child parts of THAT turn\'s spawns — grandchildren stay aggregate-only', () => {
    // The turn spawns sub_1; childParts carries sub_1 AND a grandchild the
    // MAIN messages never spawned. Only the looked-up id joins the turn card;
    // the grandchild's rows ride the workbench aggregate alone.
    const messages = [
      msg('u0', 'user', T0, [text('调研')]),
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '/ws/main.md' }),
        { type: 'tool_use', id: 's1', name: 'spawn_agent', input: {}, subConvId: 'sub_1' }
      ]),
      msg('r1', 'user', T1, [result('u1'), result('s1')])
    ]
    const childParts = new Map([
      ['sub_1', {
        rows: [{ path: '/ws/kid.md', ops: [{ tool: 'write', at: T1, ok: true }], lastAt: T1, fromConvIds: ['sub_1'] }],
        sources: [{ convId: 'sub_1', title: '调研专家' }]
      }],
      ['sub_grand', {
        rows: [{ path: '/ws/grand.md', ops: [{ tool: 'write', at: T1, ok: true }], lastAt: T1, fromConvIds: ['sub_grand'] }],
        sources: [{ convId: 'sub_grand', title: '汇总专家' }]
      }]
    ])
    const turns = collectTurnDeliverables(messages, childParts)
    expect(turns[0].rows.map((r) => r.path).sort()).toEqual(['/ws/kid.md', '/ws/main.md'])
    expect(turns[0].rows.find((r) => r.path === '/ws/kid.md')!.fromConvIds).toEqual(['sub_1'])
    expect(turns[0].sources).toEqual([{ convId: 'sub_1', title: '调研专家' }])
    expect(turns[0].rows.some((r) => r.path === '/ws/grand.md')).toBe(false)
  })

  it('a turn with only failed / pending writes has no rows', () => {
    const messages = [
      msg('u0', 'user', T0, [text('写')]),
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '/ws/failed.md' }),
        { type: 'tool_use', id: 'u2', name: 'write', input: { file_path: '/ws/pending.md' }, status: 'running' }
      ]),
      msg('r1', 'user', T1, [result('u1', true)])
    ]
    expect(collectTurnDeliverables(messages)[0].rows).toEqual([])
  })

  it('the same path written in two turns is two per-turn rows (the aggregate merges them)', () => {
    const messages = [
      msg('u0', 'user', T0, [text('一')]),
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/x.md' })]),
      msg('r1', 'user', T1, [result('u1')]),
      msg('u1b', 'user', T1, [text('二')]),
      msg('a2', 'assistant', T2, [use('u2', 'edit', { file_path: '/ws/x.md' })]),
      msg('r2', 'user', T2, [result('u2')])
    ]
    const turns = collectTurnDeliverables(messages)
    expect(turns[0].rows.map((r) => r.path)).toEqual(['/ws/x.md'])
    expect(turns[1].rows.map((r) => r.path)).toEqual(['/ws/x.md'])
    // …while the whole-conversation derivation (the workbench panel's feed)
    // keeps them as ONE row with both ops.
    const all = collectDeliverables(messages)
    expect(all.rows).toHaveLength(1)
    expect(all.rows[0].ops.map((o) => o.tool)).toEqual(['write', 'edit'])
  })
})

describe('工作区 .pulsemind/ scratch 不进本轮改动卡（2026-12-31 user ruling「工作区的 .pulsemind 目录下的都是临时文件」）', () => {
  // 项目工作区形态：<workspace>/.pulsemind/ 是应用自己的命名空间（plans/
  // workflows/commands/tmp——提示词就在教模型把抛弃型文件写进 .pulsemind/tmp），
  // 写进那里的是过程不是交付物。缺省会话工作区本身住在 ~/.pulsemind/workspace/
  // 下，所以判定必须工作区作用域——绝不能对绝对路径做 .pulsemind 段匹配。
  const PROJ = '/Users/u/proj'

  it('相对与绝对两种拼写的 .pulsemind/tmp 写入都滤掉，同轮真交付物保留', () => {
    const messages = [
      msg('u0', 'user', T0, [text('做点事')]),
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: `${PROJ}/report.md` }),
        use('u2', 'write', { file_path: `${PROJ}/.pulsemind/tmp/scratch.md` })
      ]),
      msg('r1', 'user', T1, [result('u1'), result('u2')])
    ]
    const turns = collectTurnDeliverables(messages, undefined, { workspaceDir: PROJ })
    expect(turns[0].rows.map((r) => r.path)).toEqual([`${PROJ}/report.md`])
  })

  it('根级之外与近名目录不误杀（判定只认工作区根的 .pulsemind 段）', () => {
    const messages = [
      msg('u0', 'user', T0, [text('做点事')]),
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: '.pulsemind/tmp/x.md' }),
        use('u2', 'write', { file_path: 'src/.pulsemind/kept.md' }),
        use('u3', 'write', { file_path: '.pulsemind-notes/kept.md' }),
        use('u4', 'write', { file_path: 'real.md' })
      ]),
      msg('r1', 'user', T1, [result('u1'), result('u2'), result('u3'), result('u4')])
    ]
    const turns = collectTurnDeliverables(messages, undefined, { workspaceDir: PROJ })
    expect(turns[0].rows.map((r) => r.path).sort()).toEqual([
      `${PROJ}/.pulsemind-notes/kept.md`,
      `${PROJ}/real.md`,
      `${PROJ}/src/.pulsemind/kept.md`
    ])
  })

  it('缺省会话工作区（~/.pulsemind/workspace/…）的真交付物不误杀', () => {
    // 它的绝对路径本身就带 .pulsemind 段——工作区作用域判定在这里必须说「不是 scratch」。
    const messages = [
      msg('u0', 'user', T0, [text('写报告')]),
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: `${WORKSPACE_DIR}/report.md` })]),
      msg('r1', 'user', T1, [result('u1')])
    ]
    const turns = collectTurnDeliverables(messages, undefined, { workspaceDir: WORKSPACE_DIR })
    expect(turns[0].rows.map((r) => r.path)).toEqual([`${WORKSPACE_DIR}/report.md`])
  })

  it('无 workspaceDir（子派生形态）：相对 .pulsemind/ 首段滤，绝对路径诚实不判', () => {
    expect(isWorkspaceScratchPath('.pulsemind/tmp/x.md')).toBe(true)
    expect(isWorkspaceScratchPath('report.md')).toBe(false)
    // 绝对路径带 .pulsemind 段不可判——没有工作区锚点，宁保留不误杀。
    expect(isWorkspaceScratchPath(`${WORKSPACE_DIR}/report.md`)).toBe(false)
    expect(isWorkspaceScratchPath(`${PROJ}/.pulsemind/tmp/x.md`, PROJ)).toBe(true)
    expect(isWorkspaceScratchPath('src/.pulsemind/x.md', PROJ)).toBe(false)
    // 尾随分隔符的工作区拼写同判。
    expect(isWorkspaceScratchPath(`${PROJ}/.pulsemind/tmp/x.md`, `${PROJ}/`)).toBe(true)
  })

  it('script 结果 Writes 段里的 .pulsemind 写入同样滤掉', () => {
    const messages = [
      msg('u0', 'user', T0, [text('跑脚本')]),
      msg('a1', 'assistant', T0, [{ type: 'tool_use', id: 'u1', name: 'script', input: {} }]),
      msg('r1', 'user', T1, [
        {
          type: 'tool_result',
          tool_use_id: 'u1',
          content: `done\nWrites (2):\n- [text] ${PROJ}/out.md\n- [json] ${PROJ}/.pulsemind/tmp/data.json\n`
        }
      ])
    ]
    const turns = collectTurnDeliverables(messages, undefined, { workspaceDir: PROJ })
    expect(turns[0].rows.map((r) => r.path)).toEqual([`${PROJ}/out.md`])
  })

  it('子会话合并进来的 scratch 行同样滤掉（childParts 形态端到端）', () => {
    const messages = [
      msg('u0', 'user', T0, [text('调研')]),
      msg('a1', 'assistant', T0, [
        use('u1', 'write', { file_path: `${PROJ}/main.md` }),
        { type: 'tool_use', id: 's1', name: 'spawn_agent', input: {}, subConvId: 'sub_1' }
      ]),
      msg('r1', 'user', T1, [result('u1'), result('s1')])
    ]
    const childParts = new Map([
      ['sub_1', {
        rows: [
          { path: `${PROJ}/kid.md`, ops: [{ tool: 'write', at: T1, ok: true }], lastAt: T1, fromConvIds: ['sub_1'] },
          { path: `${PROJ}/.pulsemind/tmp/scratch.md`, ops: [{ tool: 'write', at: T1, ok: true }], lastAt: T1, fromConvIds: ['sub_1'] }
        ],
        sources: [{ convId: 'sub_1', title: '调研专家' }]
      }]
    ])
    const turns = collectTurnDeliverables(messages, childParts, { workspaceDir: PROJ })
    expect(turns[0].rows.map((r) => r.path).sort()).toEqual([`${PROJ}/kid.md`, `${PROJ}/main.md`])
    // 整轮只写了 scratch ⇒ 无行 ⇒ 卡不挂（rows.length === 0 的卡返回 null）。
    const onlyScratch = [
      msg('u0', 'user', T0, [text('缓存一下')]),
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: `${PROJ}/.pulsemind/tmp/note.md` })]),
      msg('r1', 'user', T1, [result('u1')])
    ]
    expect(collectTurnDeliverables(onlyScratch, undefined, { workspaceDir: PROJ })[0].rows).toEqual([])
  })

  it('Windows 盘符工作区的反斜杠 scratch 路径同样滤掉', () => {
    expect(isWorkspaceScratchPath('C:\\proj\\.pulsemind\\tmp\\x.md', 'C:\\proj')).toBe(true)
    expect(isWorkspaceScratchPath('C:\\proj\\report.md', 'C:\\proj')).toBe(false)
    expect(isWorkspaceScratchPath('C:\\proj\\.pulsemind\\tmp\\x.md', 'C:\\proj\\')).toBe(true)
  })
})

describe('segmentTurnPlacement', () => {
  it('numbering agrees with collectTurnDeliverables; each card renders after its turn\'s last segment', () => {
    const messages = [
      msg('u0', 'user', T0, [text('第一轮')]),
      msg('a1', 'assistant', T0, [use('u1', 'write', { file_path: '/ws/a.md' })]),
      msg('r1', 'user', T1, [result('u1')]),
      msg('a2', 'assistant', T1, [text('第一轮完成')]),
      msg('u1b', 'user', T2, [text('第二轮')]),
      msg('a3', 'assistant', T2, [use('u2', 'write', { file_path: '/ws/b.md' })]),
      msg('r2', 'user', T2, [result('u2')])
    ]
    const segments = groupMessages(messages)
    const placement = segmentTurnPlacement(segments)
    const turns = collectTurnDeliverables(messages)
    // One turn index per segment, and the turn count matches the message-side
    // derivation — the boundary rule is the same, so the two can never drift.
    expect(placement.turnOf).toHaveLength(segments.length)
    expect(new Set(placement.turnOf).size).toBe(turns.length)
    expect(turns).toHaveLength(2)
    // Turn 0 = [u0 single, exec(a1+r1), a2 text single] → card after index 2.
    expect(placement.lastSegmentOfTurn[0]).toBe(2)
    // Turn 1 ends at the list's last segment (the exec holding a3+r2).
    expect(placement.lastSegmentOfTurn[1]).toBe(segments.length - 1)
    expect(placement.turnOf[0]).toBe(0)
    expect(placement.turnOf[3]).toBe(1)
  })

  it('empty input yields empty placement', () => {
    expect(segmentTurnPlacement([])).toEqual({ turnOf: [], lastSegmentOfTurn: [] })
  })
})
