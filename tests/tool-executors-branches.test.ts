import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ToolExecutor } from '../src/renderer/src/agent/tool-executors'
import { execStageFinishTool } from '../src/renderer/src/agent/executors/stage-finish-tool'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import type { ToolUseBlock } from '../src/renderer/src/types/agent'
import { MAX_READ_RESULT_TOKENS, READ_DEFAULT_LINE_LIMIT, READ_MAX_LINE_LIMIT } from '../src/renderer/src/agent/engine/engine-constants'

/**
 * ToolExecutor 的分支补齐（AGENTS.md「单测纪律」2026-10-05）：直接实例化
 * ToolExecutor（构造参数即全部依赖，host 从 setHost 注入假实现），覆盖既有
 * 测试走不到的面 —— execWorkspaceTool 的 write/edit/office_edit 家族、
 * execReadOnlyTools 的 read 三通道（markitdown / 旧格式拒绝 / shell）、
 * execPickSkill 的白名单与 intent 选择矩阵、execBrowser/execWebFetch/
 * execMCPTool 的成败信封、createSubPlan 双门。
 */

function t(id: string, name: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): ToolUseBlock {
  return { type: 'tool_use', id, name, input, status: 'pending', ...extra } as unknown as ToolUseBlock
}

function makeHarness(over: { opts?: Record<string, unknown> } = {}) {
  const results: Array<{ id: string, content: string, isError: boolean, maxTokens?: number, image?: string }> = []
  const host = {
    execCommandSync: vi.fn(async () => ({ code: 0, output: 'out' })),
    // Full stat shape (mtime + isDirectory included): the read-before-write
    // gate compares this signature against the ledger, and its isDirectory
    // guard decides whether an overwrite write is gated at all.
    getFileStat: vi.fn(async () => ({ size: 500, mtime: '2026-10-27T00:00:00.000Z', isDirectory: false })),
    // 2026-11-29 去 shell 化：read 文本臂 / search / find 的直连服务面。
    readFilePage: vi.fn(async () => ({ ok: true, content: 'out', totalLines: 1 })),
    searchWorkspace: vi.fn(async () => ({ ok: true, lines: [], truncated: false })),
    findFiles: vi.fn(async () => ({ ok: true, paths: [], truncated: false })),
    // 2026-12-01 list_dir 去 shell 化：目录列举直连服务面。
    listDirectory: vi.fn(async () => ({ ok: true, entries: [], paths: [], truncated: false })),
    convertFileToMarkdown: vi.fn(async () => null),
    writeFile: vi.fn(async () => ({ success: true })),
    editFile: vi.fn(async () => ({ success: true, replacements: 2 })),
    editDocx: vi.fn(async () => ({ success: true, results: [{ index: 0, op: 'replace_text', ok: true, detail: 'ok' }], outline: [], tables: [] })),
    editPptx: vi.fn(async () => ({ success: true, results: [], outline: [], tables: [] })),
    editXlsx: vi.fn(async () => ({ success: true, results: [], outline: [], tables: [] })),
    inspectOffice: vi.fn(async () => ({ success: true, summary: 'inspected' })),
    readOffice: vi.fn(async () => ({ success: true, summary: 'read it' })),
    gitInvoke: vi.fn(async () => ({ ok: true, data: { isRepo: false } })),
    mcpCallTool: vi.fn(async () => ({ success: true, result: 'pong' })),
    installSkill: vi.fn(async () => null),
    browserRunCode: vi.fn(async () => ({ result: 'clicked', console: [] as string[], images: [] as Array<{ base64: string }> })),
    scriptRunCode: vi.fn(async () => ({ result: 'ok', truncated: false, console: [] as string[], images: [] as Array<{ mime: string; base64: string }>, writes: [] as Array<{ path: string; kind: 'created' | 'modified' }>, reads: [] as string[] })),
    apiFetch: vi.fn(async () => 'body text'),
  }
  setHost(host as unknown as PulseHost)
  const executor = new ToolExecutor(
    {
      apiKey: 'k', baseURL: 'https://x', model: 'm', maxTokens: 10,
      adapter: {} as never, conversationId: 'c1',
      skillManager: { getSkill: () => undefined, getEnabledSkills: () => [] },
      ...over.opts,
    } as never,
    new Map([['mcp_free', 'srv_free']]),
    {} as never,
    { execute: vi.fn(async () => 'office') } as never,
    (id: string, content: string, isError: boolean, image?: string, maxTokens?: number) => {
      results.push({ id, content, isError, maxTokens, image })
    },
    () => {},
  )
  return { executor, host, results }
}

beforeEach(() => {
  vi.clearAllMocks()
})

/** Seed the read-before-write ledger for one resolved path so a write/edit
 *  case exercises its own branch mechanics without driving a real read first
 *  (signature must match the harness getFileStat above). */
function prime(executor: ToolExecutor, path: string): void {
  executor.readFilePaths.set(path, { mtime: '2026-10-27T00:00:00.000Z', size: 500 })
}

describe('execWorkspaceTool — write / edit', () => {
  it('write 成功：utf8 字节数 + append 分支 + 相对路径按 workspaceDir 解析', async () => {
    const { executor, host, results } = makeHarness({ opts: { workspaceDir: '/ws' } })
    prime(executor, '/ws/a.txt')
    await executor.execWorkspaceTool(t('t1', 'write', { file_path: 'a.txt', content: '中文' }))
    expect(host.writeFile).toHaveBeenCalledWith({ filePath: '/ws/a.txt', content: '中文', append: false })
    expect(results[0]).toMatchObject({ isError: false })
    expect(results[0].content).toContain(`Written ${new TextEncoder().encode('中文').length} bytes to /ws/a.txt`)
    expect(results[0].content).not.toContain('(appended)')

    await executor.execWorkspaceTool(t('t2', 'write', { file_path: 'a.txt', content: 'x', append: true }))
    expect(results[1].content).toContain('(appended)')
    expect(host.writeFile).toHaveBeenLastCalledWith({ filePath: '/ws/a.txt', content: 'x', append: true })
  })

  it('write：绝对路径原样、Windows 分隔符分支、缺 file_path 拒绝、写盘失败信封', async () => {
    let h = makeHarness({ opts: { workspaceDir: '/ws' } })
    prime(h.executor, '/abs/a.txt')
    await h.executor.execWorkspaceTool(t('t1', 'write', { file_path: '/abs/a.txt', content: 'x' }))
    expect(h.host.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ filePath: '/abs/a.txt' }),)

    h = makeHarness({ opts: { workspaceDir: 'C:\\ws' } })
    prime(h.executor, 'C:\\ws\\a.txt')
    await h.executor.execWorkspaceTool(t('t2', 'write', { file_path: 'a.txt', content: 'x' }))
    expect(h.host.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ filePath: 'C:\\ws\\a.txt' }),)

    h = makeHarness()
    await h.executor.execWorkspaceTool(t('t3', 'write', { content: 'x' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: file_path is required' })

    h = makeHarness()
    prime(h.executor, '/a')
    ;(h.host.writeFile as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: false, error: 'disk full' })
    await h.executor.execWorkspaceTool(t('t4', 'write', { file_path: '/a', content: 'x' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: disk full' })
  })

  it('edit：diff 模式已移除拒绝，old_str 走 editFile，缺参拒绝', async () => {
    let h = makeHarness()
    prime(h.executor, '/a')
    await h.executor.execWorkspaceTool(t('t1', 'edit', { file_path: '/a', diff: '--- x' }))
    expect(h.results[0]).toMatchObject({ isError: true })
    expect(h.results[0].content).toContain('edit no longer supports diff')
    expect(h.host.editFile).not.toHaveBeenCalled()

    h = makeHarness()
    prime(h.executor, '/a')
    await h.executor.execWorkspaceTool(t('t3', 'edit', { file_path: '/a', old_str: 'a', new_str: 'b', multi: true }))
    expect(h.host.editFile).toHaveBeenCalledWith({ filePath: '/a', oldStr: 'a', newStr: 'b', multi: true })
    expect(h.results[0].content).toContain('Replaced 2 occurrence(s)')

    await h.executor.execWorkspaceTool(t('t4', 'edit', { file_path: '/a' }))
    expect(h.results[1]).toMatchObject({ isError: true, content: expect.stringContaining('old_str is required') })
  })

  it('edit 落点回执（2026-11-29）：Now at line N + 编号后的新正文；缺席不追加', async () => {
    let h = makeHarness()
    prime(h.executor, '/a')
    ;(h.host.editFile as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true, replacements: 1, contextAfter: { startLine: 42, text: 'const x = 1\nconst y = 2' },
    })
    const b1 = t('t1', 'edit', { file_path: '/a', old_str: 'x', new_str: 'y' })
    await h.executor.execWorkspaceTool(b1)
    const c = h.results[0].content
    expect(c).toContain('Replaced 1 occurrence(s) in /a')
    expect(c).toContain('Now at line 42:')
    expect(c).toContain('    42\tconst x = 1')
    expect(c).toContain('    43\tconst y = 2')
    // 卡面预览仍是短形态（不带落点正文）
    expect(b1.output).toBe('Replaced 1 occurrence(s) in /a')

    h = makeHarness()
    await h.executor.execWorkspaceTool(t('t2', 'edit', { file_path: '/a', old_str: 'a', new_str: 'b' }))
    expect(h.results[0].content).not.toContain('Now at line')
  })
})

describe('execWorkspaceTool — office_edit 路由与算子校验', () => {
  it('扩展名选服务：docx/pptx/xlsx 各达各家；未知扩展名拒绝', async () => {
    let h = makeHarness()
    prime(h.executor, '/a.docx')
    await h.executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'replace_text' }] }))
    expect(h.host.editDocx).toHaveBeenCalled()
    expect(h.results[0].isError).toBe(false)

    h = makeHarness()
    prime(h.executor, '/a.pptx')
    await h.executor.execWorkspaceTool(t('t2', 'office_edit', { file_path: '/a.pptx', ops: [{ op: 'set_shape_text' }] }))
    expect(h.host.editPptx).toHaveBeenCalled()

    h = makeHarness()
    prime(h.executor, '/a.xlsx')
    await h.executor.execWorkspaceTool(t('t3', 'office_edit', { file_path: '/a.xlsx', ops: [{ op: 'set_cell' }] }))
    expect(h.host.editXlsx).toHaveBeenCalled()

    h = makeHarness()
    await h.executor.execWorkspaceTool(t('t4', 'office_edit', { file_path: '/a.odt', ops: [{ op: 'x' }] }))
    expect(h.results[0]).toMatchObject({ isError: true, content: expect.stringContaining('支持 .docx / .xlsx / .pptx') })
  })

  it('服务调用前的三道校验：空 ops / 读取算子迁移提示 / 未知 op 清单', async () => {
    let h = makeHarness()
    await h.executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.docx', ops: [] }))
    expect(h.results[0]).toMatchObject({ isError: true, content: expect.stringContaining('ops is required') })
    expect(h.host.editDocx).not.toHaveBeenCalled()

    h = makeHarness()
    await h.executor.execWorkspaceTool(t('t2', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'outline' }] }))
    expect(h.results[0].content).toContain('已由 office_read 承担')

    h = makeHarness()
    await h.executor.execWorkspaceTool(t('t3', 'office_edit', { file_path: '/a.xlsx', ops: [{ op: 'nonsense' }] }))
    expect(h.results[0].content).toContain('未知 op「nonsense」')
    expect(h.results[0].content).toContain('set_cell')
    expect(h.host.editXlsx).not.toHaveBeenCalled()
  })

  it('docx 成功信封富化：备份/变更摘要/表格/大纲/diff 预览', async () => {
    const { executor, host, results } = makeHarness()
    prime(executor, '/a.docx')
    const long = Array.from({ length: 90 }, (_, i) => `l${i}`).join('\n')
    ;(host.editDocx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true,
      results: [{ index: 0, op: 'replace_text', ok: true, detail: 'replaced ok' }],
      backup: '/tmp/bak.docx',
      changeSummary: '1 段改写',
      tables: [{ index: 1, rows: 2, cols: 3 }],
      outline: [{ index: 0, style: 'H1', text: '标题' }],
      diff: long,
    })
    await executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'replace_text' }] }))
    const c = results[0].content
    expect(c).toContain('Edited /a.docx: replaced ok')
    expect(c).toContain('(备份: /tmp/bak.docx)')
    expect(c).toContain('变更摘要:')
    expect(c).toContain('表 1：2 行 × 3 列')
    expect(c).toContain('[0] H1: 标题')
    expect(c).toContain('变更预览:')
  })

  it('office_edit 回执渲染 注意/交付检查，dry_run 不改写文件账本', async () => {
    let h = makeHarness()
    prime(h.executor, '/a.docx')
    ;(h.host.editDocx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true,
      results: [{ index: 0, op: 'replace_text', ok: true, detail: '替换 1 处（段落 0）' }],
      warnings: ['版式风险：第 1 页形状 [2]「TextBox」文本预计溢出'],
      checks: [
        { id: 'fidelity', status: 'pass', detail: '保真：3 个未触碰部件字节一致' },
        { id: 'placeholder', status: 'warn', detail: '疑似占位符残留 1 处：{{待填}}' },
      ],
    })
    await h.executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'replace_text' }] }))
    const c = h.results[0].content
    expect(c).toContain('注意:')
    expect(c).toContain('⚠ 版式风险：第 1 页形状 [2]')
    expect(c).toContain('交付检查:')
    expect(c).toContain('✓ 保真：3 个未触碰部件字节一致')
    expect(c).toContain('⚠ 疑似占位符残留 1 处：{{待填}}')

    h = makeHarness()
    prime(h.executor, '/a.docx')
    ;(h.host.editDocx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true,
      dryRun: true,
      results: [{ index: 0, op: 'replace_text', ok: true, detail: '替换 1 处（段落 0）' }],
      checks: [{ id: 'fidelity', status: 'pass', detail: '保真：3 个未触碰部件字节一致' }],
    })
    await h.executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'replace_text' }], dry_run: true }))
    expect(h.host.editDocx).toHaveBeenCalledWith(expect.objectContaining({ filePath: '/a.docx', dryRun: true }))
    const dry = h.results[0].content
    expect(dry).toContain('Dry run (未写入 /a.docx): 替换 1 处（段落 0）')
    expect(dry).toContain('(dry run — 文件未修改，未创建备份)')
    expect(dry).not.toContain('Edited /a.docx')
    expect(dry).not.toContain('(备份:')
  })

  it('xlsx / pptx 大纲分支与失败信封', async () => {
    let h = makeHarness()
    prime(h.executor, '/a.xlsx')
    ;(h.host.editXlsx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true, results: [], outline: [{ sheet: 'S1', usedRange: 'A1:B2' }],
    })
    await h.executor.execWorkspaceTool(t('t1', 'office_edit', { file_path: '/a.xlsx', ops: [{ op: 'set_cell' }] }))
    expect(h.results[0].content).toContain('S1: A1:B2')

    h = makeHarness()
    prime(h.executor, '/a.pptx')
    ;(h.host.editPptx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      success: true, results: [], outline: [{ slide: 2, shapes: [{ shapeId: 5, phType: 'title', text: 'hello' }] }],
    })
    await h.executor.execWorkspaceTool(t('t2', 'office_edit', { file_path: '/a.pptx', ops: [{ op: 'set_shape_text' }] }))
    expect(h.results[0].content).toContain('slide 2: [5](title) hello')

    h = makeHarness()
    prime(h.executor, '/a.docx')
    ;(h.host.editDocx as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: false, error: 'corrupt' })
    await h.executor.execWorkspaceTool(t('t3', 'office_edit', { file_path: '/a.docx', ops: [{ op: 'replace_text' }] }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: corrupt' })
  })
})

describe('execWorkspaceTool — office_inspect / office_read', () => {
  it('inspect 成败两态', async () => {
    let h = makeHarness()
    await h.executor.execWorkspaceTool(t('t1', 'office_inspect', { file_path: '/a.docx' }))
    expect(h.host.inspectOffice).toHaveBeenCalledWith({ filePath: '/a.docx' })
    expect(h.results[0].isError).toBe(false)
    expect(h.results[0].content).toContain('inspected')
    expect(h.results[0].content).toContain('下一步') // formatInspectResult 的 next-step 信封

    h = makeHarness()
    ;(h.host.inspectOffice as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: false, error: 'nope' })
    await h.executor.execWorkspaceTool(t('t2', 'office_inspect', { file_path: '/a.docx' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: nope' })
  })

  it('read 的入参映射直达 host，成败两态', async () => {
    let h = makeHarness()
    await h.executor.execWorkspaceTool(t('t1', 'office_read', {
      file_path: '/a.xlsx', offset: 2, limit: 50, tables: true, sheet: 'S1', range: 'A1:B2',
    }))
    expect(h.host.readOffice).toHaveBeenCalledWith({
      filePath: '/a.xlsx', offset: 2, limit: 50, tables: true, sheet: 'S1', range: 'A1:B2', slide: undefined, outline: false,
    })
    expect(h.results[0].maxTokens).toBe(MAX_READ_RESULT_TOKENS)

    h = makeHarness()
    ;(h.host.readOffice as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: false, summary: 'gone' })
    await h.executor.execWorkspaceTool(t('t2', 'office_read', { file_path: '/a.xlsx' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: gone' })
  })
})

describe('execReadOnlyTools — read 的三个通道', () => {
  it('可转换格式走 markitdown：分页 + 缓存注记 + read 专用预算', async () => {
    const h = makeHarness()
    ;(h.host.convertFileToMarkdown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ content: 'a\nb\nc', cachePath: '/tmp/x.md', hit: true })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.docx' })])
    expect(h.results[0].maxTokens).toBe(MAX_READ_RESULT_TOKENS)
    expect(h.results[0].content).toContain('(3 lines)')
    expect(h.results[0].content).toContain('Full conversion saved at: /tmp/x.md (cached)')

    // 无缓存路径的注记 + offset/limit 分页
    ;(h.host.convertFileToMarkdown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ content: 'a\nb\nc' })
    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.epub', offset: 2, limit: 1 })])
    expect(h.results[1].content).toContain('Range: lines 2-2')
    expect(h.results[1].content).toContain('Content converted from original file to markdown.')
    // 单数形态与转换通道同一条出口：b 之后还有 1 行
    expect(h.results[1].content).toContain('…[truncated: 1 more line — continue with offset=3]')
  })

  it('截断出口不在越界页/行数未知时凭空出现', async () => {
    // offset 越过 EOF：readLen 0，没有可续的行 —— 一句「还有 N 行」纯属捏造
    let h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, content: '', totalLines: 10 })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt', offset: 50 })])
    expect(h.results[0].content).not.toContain('[truncated:')

    // 行数不可知（totalLines 缺席，防御形态）：总行数不可信，不得猜剩余
    h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, content: 'only' })
    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.txt' })])
    expect(h.results[0].content).not.toContain('[truncated:')
  })

  it('size 三档格式化 + 页读缺 size 时显示 ?', async () => {
    // 2026-12-01：文本臂的 size 来自 readFilePage 自己的 stat（不再为元数据头
    // 多跑一次 getFileStat）。
    const h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, content: 'out', totalLines: 1, size: 500 })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt' })])
    expect(h.results[0].content).toContain('Size: 500 B')

    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, content: 'out', totalLines: 1, size: 2048 })
    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.txt' })])
    expect(h.results[1].content).toContain('2.0 KB')

    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, content: 'out', totalLines: 1, size: 3_000_000 })
    await h.executor.execReadOnlyTools([t('t3', 'read', { file_path: '/a.txt' })])
    expect(h.results[2].content).toMatch(/Size: 2\.9 MB/)

    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, content: 'out', totalLines: 1 })
    await h.executor.execReadOnlyTools([t('t4', 'read', { file_path: '/a.txt' })])
    expect(h.results[3].content).toContain('Size: ?')
  })

  it('.doc / .ppt 旧格式拒绝并给迁移指引，不走文本读', async () => {
    const h = makeHarness()
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.doc' }), t('t2', 'read', { file_path: '/a.ppt' })])
    expect(h.host.readFilePage).not.toHaveBeenCalled()
    expect(h.host.execCommandSync).not.toHaveBeenCalled()
    expect(h.results[0].content).toContain('旧版 Word 格式')
    expect(h.results[1].content).toContain('PowerPoint')
    expect(h.results[0].maxTokens).toBe(MAX_READ_RESULT_TOKENS)
  })

  it('原生分页通道：totalLines 进元数据；服务拒绝与抛异常都诚实结算', async () => {
    let h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true, content: Array.from({ length: 42 }, (_, i) => `L${i + 1}`).join('\n'), totalLines: 42,
    })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt' })])
    expect(h.results[0].content).toContain('(42 lines)')
    expect(h.results[0].content).toContain('Range: lines 1-42')
    // 整文件一次读完 —— 不得凭空多出「还有 N 行」的截断出口
    expect(h.results[0].content).not.toContain('[truncated:')
    // 去 shell 负扫：文本读不再 spawn 任何命令
    expect(h.host.execCommandSync).not.toHaveBeenCalled()

    h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: 'not a regular file: /a.txt' })
    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.txt' })])
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: not a regular file: /a.txt' })

    h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('ipc gone'))
    await h.executor.execReadOnlyTools([t('t3', 'read', { file_path: '/a.txt' })])
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: ipc gone' })
  })

  it('read 分页诚实性（2026-10-29 契约在新通道下原样）：Range 只报实际交付的行', async () => {
    // 复现：请求 limit 1000，交付 500 行而全文件 3000 行 —— 元数据头按
    // 交付值算 readLen →「Range: lines 1-500」，模型从 501 续读不丢行。
    const delivered = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n')
    const h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, content: delivered, totalLines: 3000 })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt', limit: 1000 })])
    expect(h.results[0].content).toContain('(3000 lines)')
    expect(h.results[0].content).toContain('Range: lines 1-500')
    expect(h.results[0].content).not.toContain('Range: lines 1-1000')
    // 截断出口（dogfood 2026-11-29）：Range 只说本页覆盖到哪，页尾再给一句
    // 显式出口 + 下一跳 offset —— 模型曾把「读完这页」当「读完文件」。
    expect(h.results[0].content).toContain('…[truncated: 2500 more lines — continue with offset=501]')
  })

  it('read 分页诚实性·行尾换行（2026-10-29）：末尾换行不变成幽灵行', async () => {
    // 服务的 content 无尾换行，但转换/markdown 缓存通道仍可能带 —— 裸
    // split('\n') 会多切出一个空串（600 行被算成 601）。splitReadLines 把
    // 一个尾换行当终止符，这条钉住该口径在 window 出口同样生效。
    const page = Array.from({ length: 600 }, (_, i) => `L${i + 1}`).join('\n') + '\n'
    const h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, content: page, totalLines: 3000 })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt', limit: 1000 })])
    expect(h.results[0].content).toContain('Range: lines 1-600')
    expect(h.results[0].content).not.toContain('Range: lines 1-601')
  })

  it('read pattern 跳读（2026-11-29）：pattern/context 直达服务，回执带命中区间', async () => {
    const h = makeHarness()
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true, totalLines: 30, matchCount: 2,
      segments: [{ start: 3, lines: ['a hit', 'ctx', 'b HIT'] }],
    })
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt', pattern: 'hit', context: 1 })])
    expect(h.host.readFilePage).toHaveBeenCalledWith({ filePath: '/a.txt', offset: 1, limit: 500, pattern: 'hit', context: 1 })
    const c = h.results[0].content
    expect(c).toContain('2 matches in 1 region')
    expect(c).toContain('fixed-string, case-insensitive')
    // 区间行带绝对行号（3 起）；界与界之间空行分隔由 numberReadLines 承担
    expect(c).toContain('     3\ta hit')
    // 台账照记（与 offset 部分页同类：看过这段字节）
    expect(h.executor.readFilePaths.has('/a.txt')).toBe(true)

    // 截断的扫描：头部给一句诚实说明
    ;(h.host.readFilePage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true, matchCount: 10, segments: [{ start: 1, lines: Array.from({ length: 10 }, (_, i) => `hit ${i}`) }], truncated: true,
    })
    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.txt', pattern: 'hit', limit: 10 })])
    expect(h.results[1].content).toContain('scan stopped at the 10-line delivery cap')
  })

  it('execScript：成功的 reads[] 写进 readFilePaths（运行后 stat 签名），失败运行不记', async () => {
    const h = makeHarness()
    h.host.getFileStat.mockResolvedValue({ size: 42, mtime: '2026-12-19T00:00:00.000Z', isDirectory: false })
    h.host.scriptRunCode.mockResolvedValueOnce({
      result: 'ok', truncated: false, console: [], images: [], writes: [],
      reads: ['/ws/a.ts', '/ws/a.ts', '/ws/b.ts'],
    })
    await h.executor.execOtherTool(t('s1', 'script', { code: 'return 1' }))
    expect(h.executor.readFilePaths.get('/ws/a.ts')).toEqual({ mtime: '2026-12-19T00:00:00.000Z', size: 42 })
    expect(h.executor.readFilePaths.get('/ws/b.ts')).toEqual({ mtime: '2026-12-19T00:00:00.000Z', size: 42 })
    expect(h.host.getFileStat).toHaveBeenCalledTimes(2)

    const h2 = makeHarness()
    h2.host.scriptRunCode.mockResolvedValueOnce({
      result: 'null', truncated: false, console: [], images: [], writes: [], reads: ['/ws/bad.ts'], error: 'boom',
    })
    await h2.executor.execOtherTool(t('s2', 'script', { code: 'return boom' }))
    expect(h2.executor.readFilePaths.has('/ws/bad.ts')).toBe(false)
  })

  it('去 shell 单一来源：limit 仍被引擎侧上限收口后传给服务；binary 臂是唯一 shell 残留', async () => {
    // 引擎侧 limit 允许到 READ_MAX_LINE_LIMIT，请求值经同一常量钳制后传给
    // svcReadFilePage（旧命令侧 `head -n` 的那条接缝搬到了这里）。
    const h = makeHarness()
    await h.executor.execReadOnlyTools([t('t1', 'read', { file_path: '/a.txt', limit: 99999 })])
    expect(h.host.readFilePage).toHaveBeenCalledWith(expect.objectContaining({ limit: READ_MAX_LINE_LIMIT }))

    await h.executor.execReadOnlyTools([t('t2', 'read', { file_path: '/a.txt' })])
    expect(h.host.readFilePage).toHaveBeenLastCalledWith(expect.objectContaining({ limit: READ_DEFAULT_LINE_LIMIT }))

    // binary:true 仍走构建器出十六进制命令（documented scope cut）
    const h2 = makeHarness()
    await h2.executor.execReadOnlyTools([t('t3', 'read', { file_path: '/a.txt', binary: true })])
    expect(h2.host.execCommandSync).toHaveBeenCalledTimes(1)
    expect(h2.host.readFilePage).not.toHaveBeenCalled()
    expect(h2.results[0].content).toBe('out')
  })

  it('未知只读工具：诚实失败（不再拼 shell）+ git 只读族委托', async () => {
    const h = makeHarness()
    await h.executor.execReadOnlyTools([t('t1', 'mystery_read', { path: '/x' })])
    expect(h.results[0].isError).toBe(true)
    expect(h.results[0].content).toContain('has no executor branch')
    expect(h.host.execCommandSync).not.toHaveBeenCalled()

    await h.executor.execReadOnlyTools([t('t2', 'git_status', { cwd: '/repo' })])
    expect(h.host.gitInvoke).toHaveBeenCalledWith(expect.objectContaining({ action: 'status', cwd: '/repo' }))
    expect(h.results[1].isError).toBe(false)
  })

  it('list_dir 原生列举（2026-12-01）：元数据列、recursive 全路径、失败与截断', async () => {
    const h = makeHarness()
    ;(h.host.listDirectory as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      entries: [
        { name: 'src', path: '/x/src', isDir: true, size: 4096, mtime: '2026-10-27T10:00:00.000Z', mode: 'drwxr-xr-x' },
        { name: 'a.ts', path: '/x/a.ts', isDir: false, size: 12, mtime: '2026-10-27T09:30:00.000Z', mode: '-rw-r--r--' },
      ],
      truncated: false,
    })
    await h.executor.execReadOnlyTools([t('t1', 'list_dir', { dir_path: '/x' })])
    expect(h.results[0].content).toBe('drwxr-xr-x       4096 2026-10-27 10:00 src\n-rw-r--r--         12 2026-10-27 09:30 a.ts')
    expect(h.host.execCommandSync).not.toHaveBeenCalled()

    // recursive：全路径一行一条（与旧 find 臂同形）+ 截断说明
    ;(h.host.listDirectory as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true, paths: ['/x/src/util.ts', '/x/src/deep/leaf.ts'], truncated: true,
    })
    await h.executor.execReadOnlyTools([t('t2', 'list_dir', { dir_path: '/x', recursive: true })])
    expect(h.results[1].content).toContain('/x/src/util.ts\n/x/src/deep/leaf.ts')
    expect(h.results[1].content).toContain('truncated at the requested limit')

    // 空目录与失败
    ;(h.host.listDirectory as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, entries: [] })
    await h.executor.execReadOnlyTools([t('t3', 'list_dir', { dir_path: '/empty' })])
    expect(h.results[2].content).toBe('No entries.')

    ;(h.host.listDirectory as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: '不是目录或不存在：/nope' })
    await h.executor.execReadOnlyTools([t('t4', 'list_dir', { dir_path: '/nope' })])
    expect(h.results[3].isError).toBe(true)
    expect(h.results[3].content).toContain('不是目录或不存在')
  })
})

describe('execWorkspaceTool — git 写族', () => {
  it('git_commit 组动作并格式化提交结果', async () => {
    const { executor, host, results } = makeHarness({ opts: { workspaceDir: '/repo' } })
    ;(host.gitInvoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, data: { shortHash: 'abc', summary: 'fix', filesChanged: 2 } })
    await executor.execWorkspaceTool(t('t1', 'git_commit', { message: 'fix' }))
    expect(host.gitInvoke).toHaveBeenCalledWith(expect.objectContaining({ action: 'commit', message: 'fix' }))
    expect(results[0].content).toContain('Committed abc: fix (2 file(s) changed)')
  })
})

describe('execMCPTool 信封', () => {
  it('对象结果 JSON 化、字符串结果直出、失败与无主双错误路', async () => {
    let h = makeHarness()
    ;(h.host.mcpCallTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: true, result: { a: 1 } })
    await h.executor.execMCPTool(t('t1', 'mcp_free'))
    expect(h.results[0].content).toBe(JSON.stringify({ a: 1 }, null, 2))

    h = makeHarness()
    ;(h.host.mcpCallTool as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ success: false, error: 'boom' })
    await h.executor.execMCPTool(t('t2', 'mcp_free'))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'MCP error: boom' })

    h = makeHarness()
    await h.executor.execMCPTool(t('t3', 'mcp_unknown'))
    expect(h.results[0].content).toContain('No MCP server provides tool')

    h = makeHarness()
    ;(h.host.mcpCallTool as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('transport dead'))
    await h.executor.execMCPTool(t('t4', 'mcp_free'))
    expect(h.results[0].content).toBe('MCP error: transport dead')
  })
})

describe('execPickSkill 矩阵', () => {
  const skillDef = { name: 'office', description: 'desc', category: 'cat', systemPrompt: 'SP' }

  it('注册表命中：磁盘新读（含失败回落）+ Location 行的有无', async () => {
    let h = makeHarness({ opts: { skillsDir: '/skills', skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t1', 'pick_skill', { name: 'office' }))
    expect(h.host.installSkill).toHaveBeenCalledWith('office')
    expect(h.results[0].content).toContain('**Location:** /skills/office/SKILL.md')
    expect(h.results[0].content).toContain('### Instructions\nSP')

    // installSkill 返回新定义 → 信封用新的；抛错 → 回落注册表
    h = makeHarness({ opts: { skillsDir: '/skills', skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] } } })
    ;(h.host.installSkill as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ...skillDef, systemPrompt: 'FRESH' })
    await h.executor.execPickSkill(t('t2', 'pick_skill', { name: 'office' }))
    expect(h.results[0].content).toContain('FRESH')

    h = makeHarness({ opts: { skillsDir: '/skills', skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] } } })
    ;(h.host.installSkill as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('disk'))
    await h.executor.execPickSkill(t('t3', 'pick_skill', { name: 'office' }))
    expect(h.results[0].content).toContain('SP')

    h = makeHarness({ opts: { skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t4', 'pick_skill', { name: 'office' }))
    expect(h.results[0].content).not.toContain('**Location:**')
  })

  it('白名单外拒绝；经验兜底已退役（经验=记忆页走 memory_search）；未命中明确报错', async () => {
    let h = makeHarness({ opts: { allowedSkills: ['other'], skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t1', 'pick_skill', { name: 'office' }))
    expect(h.results[0]).toMatchObject({ isError: true })
    expect(h.results[0].content).toContain("not in this session's allowed skills")

    // 旧经验兜底分支被整段拆除：经验名不再可经 pick_skill 读到（回归守卫）
    h = makeHarness({ opts: { skillManager: { getSkill: () => undefined, getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t2', 'pick_skill', { name: 'exp1' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Skill "exp1" not found.' })
    expect(h.results[0].content).not.toContain('EXP BODY')

    h = makeHarness({ opts: { skillManager: { getSkill: () => undefined, getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t3', 'pick_skill', { name: 'ghost' }))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Skill "ghost" not found.' })
  })

  it('intent 路径：缺参报错、空库短路、选择失败/越权/落空/命中四态', async () => {
    let h = makeHarness()
    await h.executor.execPickSkill(t('t1', 'pick_skill', {}))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: Either "name" or "intent" must be provided' })

    h = makeHarness({ opts: { skillManager: { getSkill: () => undefined, getEnabledSkills: () => [] } } })
    await h.executor.execPickSkill(t('t2', 'pick_skill', { intent: 'edit docx' }))
    // 空候选池文案覆盖双源（PLAN-experience-sop B1：技能 + 经验页）
    expect(h.results[0].content).toBe('No skills or experiences available.')

    h = makeHarness({ opts: { skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [{ definition: skillDef }] } } })
    ;((h.executor as unknown as { skillSelectionAgent: { execute: ReturnType<typeof vi.fn> } }).skillSelectionAgent.execute).mockResolvedValueOnce('')
    await h.executor.execPickSkill(t('t3', 'pick_skill', { intent: 'x' }))
    expect(h.results[0].content).toBe('No matching skill found.')

    // 受限会话的技能候选被白名单过滤后为空；经验段为空（host 无经验页）时
    // 短路先于选择代理发生，越权分支退化为防御位。文案覆盖双源
    // （PLAN-experience-sop B1：候选表 = 白名单内技能 + 活经验页）。
    h = makeHarness({ opts: {
      allowedSkills: ['other'],
      skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [{ definition: skillDef }] },
    } })
    ;((h.executor as unknown as { skillSelectionAgent: { execute: ReturnType<typeof vi.fn> } }).skillSelectionAgent.execute).mockResolvedValueOnce('office')
    await h.executor.execPickSkill(t('t4', 'pick_skill', { intent: 'x' }))
    expect(h.results[0].content).toBe('No skills or experiences available.')
    expect(h.results[0].isError).toBe(false)

    h = makeHarness({ opts: { skillManager: { getSkill: () => undefined, getEnabledSkills: () => [{ definition: skillDef }] } } })
    ;((h.executor as unknown as { skillSelectionAgent: { execute: ReturnType<typeof vi.fn> } }).skillSelectionAgent.execute).mockResolvedValueOnce('nowhere')
    await h.executor.execPickSkill(t('t5', 'pick_skill', { intent: 'x' }))
    expect(h.results[0].content).toBe('"nowhere" selected but not available.')

    h = makeHarness({ opts: { skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [{ definition: skillDef }] } } })
    await h.executor.execPickSkill(t('t6', 'pick_skill', { intent: 'x' }))
    expect(h.results[0].isError).toBe(false)
    expect(h.results[0].content).toContain('## Selected Skill: office')
  })
})

describe('execBrowser / execWebFetch', () => {
  it('browser：空 code 转发 kernel（回能力清单，A4-r）；富结果分节；错误置 isError', async () => {
    let h = makeHarness()
    // 空 code 不再拒绝——原样转发给 host，kernel 回 capability manifest。
    await h.executor.execBrowser(t('t1', 'browser', {}))
    expect(h.results[0].isError).toBe(false)
    expect(h.host.browserRunCode).toHaveBeenCalledWith('', { timeoutMs: undefined, conversationId: 'c1' })

    h = makeHarness()
    ;(h.host.browserRunCode as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ result: 'a\nb', console: ['c1', 'c2'], images: [{ base64: 'QQ==' }] })
    await h.executor.execBrowser(t('t2', 'browser', { code: 'x', timeoutMs: 5 }))
    expect(h.host.browserRunCode).toHaveBeenCalledWith('x', { timeoutMs: 5, conversationId: 'c1' })
    expect(h.results[0].content).toContain('Result:\na\nb')
    expect(h.results[0].content).toContain('Console:\nc1\nc2')
    expect(h.results[0].content).toContain('[1 张截图已附加]')
    expect(h.results[0].isError).toBe(false)

    h = makeHarness()
    ;(h.host.browserRunCode as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ result: 'flat', error: 'page closed', console: [], images: [] })
    await h.executor.execBrowser(t('t3', 'browser', { code: 'x' }))
    expect(h.results[0]).toMatchObject({ isError: true })
    expect(h.results[0].content).toContain('Error: page closed')
    expect(h.results[0].content).toContain('Result: flat')
  })

  it('webfetch：缺 url / 成功信封 / 被拒 / 抛异常', async () => {
    let h = makeHarness()
    await h.executor.execWebFetch(t('t1', 'webfetch', {}))
    expect(h.results[0]).toMatchObject({ isError: true, content: 'Error: url is required' })

    h = makeHarness()
    ;(h.host.apiFetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce('body here')
    await h.executor.execWebFetch(t('t2', 'webfetch', { url: 'https://x', method: 'post', body: 'data' }))
    expect(h.host.apiFetch).toHaveBeenCalledWith('https://x', { method: 'POST', headers: undefined, body: 'data' })
    expect(h.results[0].content).toContain('Size: 9 chars')
    expect(h.results[0].content).toContain('body here')

    h = makeHarness()
    ;(h.host.apiFetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)
    await h.executor.execWebFetch(t('t3', 'webfetch', { url: 'https://x' }))
    expect(h.results[0].content).toContain('Request failed or was blocked')

    h = makeHarness()
    ;(h.host.apiFetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('dns'))
    await h.executor.execWebFetch(t('t4', 'webfetch', { url: 'https://x' }))
    expect(h.results[0].content).toBe('Error: dns')
  })
})

describe('createSubPlan 双门', () => {
  it('无 spawnPlanSplit 拒；有门无桥拒；有桥透传', () => {
    let h = makeHarness()
    expect(h.executor.createSubPlan([{ title: 'x' }])).toEqual({ ok: false, reason: 'create_sub_plan is only available to a sub-agent executing a splittable plan node.' })

    h = makeHarness({ opts: { sessionRole: 'subagent', spawnPlanSplit: { nodeRef: 'n1', attemptId: 'a', createdIds: [] } } })
    expect(h.executor.createSubPlan([{ title: 'x' }])).toEqual({ ok: false, reason: 'no parent plan channel — the bridge was not wired' })

    const merge = vi.fn(() => ({ ok: true as const, nodeIds: ['n2'] }))
    h = makeHarness({ opts: { sessionRole: 'subagent', spawnPlanSplit: { nodeRef: 'n1', attemptId: 'a', createdIds: [] } } })
    ;(h.executor as unknown as { parentPlanMerge: unknown }).parentPlanMerge = merge
    expect(h.executor.createSubPlan([{ title: 'x' }], 'too heavy')).toEqual({ ok: true, nodeIds: ['n2'] })
    expect(merge).toHaveBeenCalledWith([{ title: 'x' }], 'too heavy')
  })
})

describe('export_document — deck 退役指引可达（review_20261006 中9）', () => {
  it('deck + content：deck 不被静默丢弃，指引入/Error 落地', async () => {
    const h = makeHarness()
    await h.executor.execWorkspaceTool(t('t1', 'office_export', { format: 'pptx', content: '# 走兜底的旧调用', deck: { slides: [] } }))
    expect(h.results[0].isError).toBe(true)
    expect(h.results[0].content).toContain('deck 参数已退役')
    expect(h.results[0].content).toContain('htmlPath')
    // 不该走到 host 的导出通道
    expect((h.host as unknown as Record<string, ReturnType<typeof vi.fn>>).exportDocument).toBeUndefined()
  })

  it('deck 单独出现：拿到退役指引而非通用的「三选一」报错', async () => {
    const h = makeHarness()
    await h.executor.execWorkspaceTool(t('t2', 'office_export', { format: 'pptx', deck: { slides: [] } }))
    expect(h.results[0].isError).toBe(true)
    expect(h.results[0].content).toContain('deck 参数已退役')
    expect(h.results[0].content).not.toContain('三选一')
  })

  it('无 deck 的调用不受影响：仍按原校验链走（对照）', async () => {
    const h = makeHarness()
    await h.executor.execWorkspaceTool(t('t3', 'office_export', { format: 'pptx' }))
    expect(h.results[0].content).toContain('content / sourcePath / htmlPath 三选一')
  })
})

// ── audit 2026-10-10 语义在新通道下原样 + 去 shell 化（2026-11-29）─────────
describe('execReadOnlyTools — search/find 服务直连（#4/#5 语义原样）', () => {
  it('search 无匹配 → No matches found.，非错误（#4 原样）', async () => {
    const { executor, host, results } = makeHarness({ opts: { platformInfo: { platform: 'darwin' } } })
    ;(host.searchWorkspace as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, lines: [], truncated: false })
    await executor.execReadOnlyTools([t('t1', 'search', { query: 'ghost' })])
    expect(results[0]).toMatchObject({ content: 'No matches found.', isError: false })
    expect(results[0].content).not.toContain('[truncated')
    expect(host.execCommandSync).not.toHaveBeenCalled()
  })

  it('search 命中行直出 + 帽截断有一句诚实说明（旧 head -100 是静默的）', async () => {
    const { executor, host, results } = makeHarness({ opts: { platformInfo: { platform: 'darwin' } } })
    ;(host.searchWorkspace as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, lines: ['a.ts:1:hit'], truncated: true })
    await executor.execReadOnlyTools([t('t1', 'search', { query: 'hit' })])
    expect(results[0].content).toContain('a.ts:1:hit')
    expect(results[0].content).toContain('[truncated at 100 lines')
    expect(results[0].isError).toBe(false)
  })

  it('非法 regex：服务报错 → 执行器错误结算（不再伪装成空结果）', async () => {
    const { executor, host, results } = makeHarness({ opts: { platformInfo: { platform: 'darwin' } } })
    ;(host.searchWorkspace as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: 'regex parse error' })
    await executor.execReadOnlyTools([t('t1', 'search', { query: '(' })])
    expect(results[0]).toMatchObject({ isError: true, content: 'Error: regex parse error' })
  })

  it('schema 参数真读：regex 模式 + include/exclude 拆分 + context 钳制 + output_mode 透传', async () => {
    const { executor, host } = makeHarness({ opts: { platformInfo: { platform: 'darwin' }, workspaceDir: '/ws' } })
    await executor.execReadOnlyTools([t('t1', 'search', {
      query: 'x', include: ' *.ts, *.tsx ', exclude: '*.spec.ts', context: 9, output_mode: 'count',
    })])
    expect(host.searchWorkspace).toHaveBeenCalledWith({
      query: 'x', dir: '/ws', regex: true,
      include: ['*.ts', '*.tsx'], exclude: ['*.spec.ts'],
      context: undefined, // 非 content 模式：context 归 0 → 不传（#语义沿用归一）
      outputMode: 'count', maxResults: 100,
    })

    await executor.execReadOnlyTools([t('t2', 'search', { query: 'y', context: 3 })])
    expect(host.searchWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ context: 3, outputMode: 'content', regex: true, dir: '/ws' }))
  })

  it('search 省略 search_dir → 落 workspaceDir；find 相对路径挂 workspace（#5 原样）', async () => {
    const { executor, host } = makeHarness({ opts: { platformInfo: { platform: 'darwin' }, workspaceDir: '/ws' } })
    await executor.execReadOnlyTools([t('t1', 'search', { query: 'x' })])
    expect(host.searchWorkspace).toHaveBeenCalledWith(expect.objectContaining({ dir: '/ws' }))
    await executor.execReadOnlyTools([t('t2', 'find', { pattern: 'y', search_dir: 'src' })])
    expect(host.findFiles).toHaveBeenCalledWith(expect.objectContaining({ dir: '/ws/src', pattern: 'y' }))
  })

  it('find：命中路径直出、无匹配诚实文案、截断说明', async () => {
    const { executor, host, results } = makeHarness({ opts: { platformInfo: { platform: 'darwin' } } })
    ;(host.findFiles as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, paths: ['/ws/a.ts', '/ws/b.ts'], truncated: false })
    await executor.execReadOnlyTools([t('t1', 'find', { pattern: '*.ts' })])
    expect(results[0].content).toBe('/ws/a.ts\n/ws/b.ts')

    ;(host.findFiles as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, paths: ['/ws/a.ts'], truncated: true })
    await executor.execReadOnlyTools([t('t2', 'find', { pattern: '*.ts' })])
    expect(results[1].content).toContain('[truncated at 100 results')

    ;(host.findFiles as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, paths: [], truncated: false })
    await executor.execReadOnlyTools([t('t3', 'find', {})])
    expect(results[2].content).toBe('No files matched.')

    ;(host.findFiles as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, error: '搜索目录不存在' })
    await executor.execReadOnlyTools([t('t4', 'find', { pattern: 'x' })])
    expect(results[3]).toMatchObject({ isError: true, content: 'Error: 搜索目录不存在' })
  })

  it('read 相对 file_path 挂 workspaceDir——服务同一坐标（#6 原样，去 shell）', async () => {
    const { executor, host } = makeHarness({ opts: { platformInfo: { platform: 'darwin' }, workspaceDir: '/ws' } })
    await executor.execReadOnlyTools([t('t1', 'read', { file_path: 'src/a.ts' })])
    // 2026-12-01：文本臂不再单独 stat —— size/mtime 由 readFilePage 一并带回。
    expect(host.getFileStat).not.toHaveBeenCalled()
    expect(host.readFilePage).toHaveBeenCalledWith(expect.objectContaining({ filePath: '/ws/src/a.ts' }))
    expect(host.execCommandSync).not.toHaveBeenCalled()
  })

  it('read 的 ~ 路径原样到达（挂 workspace 会拼出字面量 ~ 目录）', async () => {
    const { executor, host } = makeHarness({ opts: { platformInfo: { platform: 'darwin' }, workspaceDir: '/ws' } })
    await executor.execReadOnlyTools([t('t1', 'read', { file_path: '~/.pulsemind/mem.md' })])
    expect(host.readFilePage).toHaveBeenCalledWith(expect.objectContaining({ filePath: '~/.pulsemind/mem.md' }))
  })

  it('list_dir 相对 dir_path 挂 workspaceDir（原生列举，不再走 shell）', async () => {
    const { executor, host } = makeHarness({ opts: { platformInfo: { platform: 'darwin' }, workspaceDir: '/ws' } })
    await executor.execReadOnlyTools([t('t1', 'list_dir', { dir_path: 'sub', recursive: true, offset: 5, limit: 20 })])
    expect(host.listDirectory).toHaveBeenCalledWith({ dirPath: '/ws/sub', recursive: true, offset: 5, limit: 20 })
    expect(host.execCommandSync).not.toHaveBeenCalled()
  })
})

describe('execBrowser — 多截图信封（#7）', () => {
  it('多张时如实说仅附第 1 张，imageData 仍是第一张', async () => {
    const { executor, host, results } = makeHarness()
    ;(host.browserRunCode as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      result: 'ok', console: [], images: [{ base64: 'AAA' }, { base64: 'BBB' }],
    })
    await executor.execBrowser(t('t1', 'browser', { code: 'x' }))
    expect(results[0].content).toContain('2 张截图')
    expect(results[0].content).toContain('仅第 1 张已附加')
    expect(results[0].image).toBe('AAA')
  })

  it('单张时维持原文案（负控）', async () => {
    const { executor, host, results } = makeHarness()
    ;(host.browserRunCode as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      result: 'ok', console: [], images: [{ base64: 'AAA' }],
    })
    await executor.execBrowser(t('t1', 'browser', { code: 'x' }))
    expect(results[0].content).toContain('[1 张截图已附加]')
    expect(results[0].content).not.toContain('仅第 1 张')
  })
})

describe('execPickSkill — 白名单只拦技能（#9 的经验半边已随池退役）', () => {
  it('受限会话按名读经验：兜底已拆除，明确 not found（PLAN-memory-wiki M2b 回归守卫）', async () => {
    const h = makeHarness({ opts: {
      allowedSkills: ['other'],
      skillManager: { getSkill: () => undefined, getEnabledSkills: () => [] },
    } })
    await h.executor.execPickSkill(t('t1', 'pick_skill', { name: 'exp1' }))
    expect(h.results[0].isError).toBe(true)
    expect(h.results[0].content).toBe('Skill "exp1" not found.')
  })

  it('受限会话按名读白名单外技能仍拒（裁定不变）', async () => {
    const skillDef = { name: 'office', description: 'desc', category: 'cat', systemPrompt: 'SP' }
    const h = makeHarness({ opts: {
      allowedSkills: ['other'],
      skillManager: { getSkill: () => ({ definition: skillDef }), getEnabledSkills: () => [] },
    } })
    await h.executor.execPickSkill(t('t1', 'pick_skill', { name: 'office' }))
    expect(h.results[0].isError).toBe(true)
    expect(h.results[0].content).toContain("not in this session's allowed skills")
  })
})

// ── 阶段完成协议（2026-11-11）──
// finish_stage 是 pipeline 阶段的完成信号：合法调用只写引擎上的结算记录，
// 参数不合法在当回合内回错误（不消耗 maxStageContinues），没有阶段配置时
// 绝不抢占同名用户工具。
describe('execOtherTool — finish_stage 阶段完成协议', () => {
  const config = { verdicts: ['成功', '需修订'], verdictDefs: { 成功: '可以交付' } }

  it('合法调用：记录归一后的契约并返回非错误结果', async () => {
    const { executor, results } = makeHarness({ opts: { stageFinish: config } })
    const record = vi.fn()
    executor.recordStageFinish = record
    const block = t('t1', 'finish_stage', { verdict: ' 成功 ', summary: ' 做完了 ', artifacts: ['out/a.md'] })
    await executor.execOtherTool(block)
    expect(record).toHaveBeenCalledWith({ verdict: '成功', summary: '做完了', artifacts: ['out/a.md'] })
    expect(results[0]).toMatchObject({ id: 't1', isError: false })
    expect(results[0].content).toContain('阶段结果已记录')
    expect(block.exitCode).toBe(0)
  })

  it('verdict 越表：当回合回错误、不记录（不结算）', async () => {
    const { executor, results } = makeHarness({ opts: { stageFinish: config } })
    const record = vi.fn()
    executor.recordStageFinish = record
    const block = t('t1', 'finish_stage', { verdict: '失败', summary: 'x' })
    await executor.execOtherTool(block)
    expect(record).not.toHaveBeenCalled()
    expect(results[0]).toMatchObject({ id: 't1', isError: true })
    expect(results[0].content).toContain('成功')
    expect(block.exitCode).toBe(1)
  })

  it('无阶段配置：不抢占同名调用，交回常规分派', async () => {
    // 用户工具工作室可以自建同名工具；没有阶段配置时执行器必须放手。
    const claimed = await execStageFinishTool(
      { opts: {} } as never,
      t('t1', 'finish_stage', { verdict: '成功', summary: 'x' }),
    )
    expect(claimed).toBe(false)
  })

  it('配置在但引擎未接记录通道：明确报不可用，不假装成功', async () => {
    const { executor, results } = makeHarness({ opts: { stageFinish: config } })
    const block = t('t1', 'finish_stage', { verdict: '成功', summary: 'x' })
    await executor.execOtherTool(block)
    expect(results[0]).toMatchObject({ id: 't1', isError: true })
    expect(results[0].content).toContain('not available')
    expect(block.exitCode).toBe(1)
  })
})

describe('office_export — structured blocks/design (pre-IPC validation + passthrough)', () => {
  it('docx blocks + design cross the host untouched and the exported summary lands', async () => {
    const h = makeHarness({ opts: { workspaceDir: '/ws' } })
    const exportDocument = vi.fn(async () => ({ success: true, path: '/ws/out.docx', bytes: 2048 }))
    ;(h.host as unknown as Record<string, unknown>).exportDocument = exportDocument
    ;(h.host.getFileStat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)
    const blocks = [{ type: 'heading', level: 1, text: '报告' }, { type: 'paragraph', text: '正文' }]
    const design = { title: '年度报告', toc: true }
    await h.executor.execWorkspaceTool(t('t1', 'office_export', { format: 'docx', file_path: 'out.docx', blocks, design }))
    expect(exportDocument).toHaveBeenCalledWith({
      format: 'docx', content: undefined, sourcePath: undefined, htmlPath: undefined,
      fontSize: undefined, filePath: '/ws/out.docx', blocks, design,
    })
    expect(h.results[0].isError).toBe(false)
    expect(h.results[0].content).toContain('Exported /ws/out.docx (2 KB)')
  })

  it('pdf blocks are accepted (docx/pdf only) and reach the host with format pdf', async () => {
    const h = makeHarness()
    const exportDocument = vi.fn(async () => ({ success: true, path: '/ws/out.pdf', bytes: 1024 }))
    ;(h.host as unknown as Record<string, unknown>).exportDocument = exportDocument
    ;(h.host.getFileStat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)
    await h.executor.execWorkspaceTool(t('t2', 'office_export', { format: 'pdf', blocks: [{ type: 'paragraph', text: 'x' }] }))
    expect(exportDocument).toHaveBeenCalledWith(expect.objectContaining({ format: 'pdf', blocks: [{ type: 'paragraph', text: 'x' }] }))
    expect(h.results[0].isError).toBe(false)
  })

  it('pre-IPC validation refusals never reach the host', async () => {
    const mk = () => {
      const h = makeHarness()
      const exportDocument = vi.fn(async () => ({ success: true, path: '/ws/x', bytes: 1 }))
      ;(h.host as unknown as Record<string, unknown>).exportDocument = exportDocument
      return { h, exportDocument }
    }
    {
      const { h, exportDocument } = mk()
      await h.executor.execWorkspaceTool(t('e1', 'office_export', { format: 'xlsx', blocks: [{ type: 'paragraph', text: 'x' }] }))
      expect(h.results[0].isError).toBe(true)
      expect(h.results[0].content).toContain('blocks 仅支持 format docx / pdf')
      expect(exportDocument).not.toHaveBeenCalled()
    }
    {
      const { h, exportDocument } = mk()
      await h.executor.execWorkspaceTool(t('e2', 'office_export', { format: 'docx', design: { title: 'x' } }))
      expect(h.results[0].isError).toBe(true)
      expect(h.results[0].content).toContain('design 仅与 blocks 搭配')
      expect(exportDocument).not.toHaveBeenCalled()
    }
    for (const [i, extra] of [
      { content: '# 冲突' },
      { sourcePath: '/ws/a.md' },
      { htmlPath: '/ws/a.html' },
    ].entries()) {
      const { h, exportDocument } = mk()
      await h.executor.execWorkspaceTool(t(`e3-${i}`, 'office_export', { format: 'docx', blocks: [{ type: 'paragraph', text: 'x' }], ...extra }))
      expect(h.results[0].isError).toBe(true)
      expect(h.results[0].content).toContain('blocks 与 content / sourcePath / htmlPath 四选一')
      expect(exportDocument).not.toHaveBeenCalled()
    }
  })

  it('host failure is surfaced as an error result (not swallowed)', async () => {
    const h = makeHarness()
    const exportDocument = vi.fn(async () => ({ success: false, error: 'blocks 中的图片读取失败' }))
    ;(h.host as unknown as Record<string, unknown>).exportDocument = exportDocument
    ;(h.host.getFileStat as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null)
    await h.executor.execWorkspaceTool(t('t3', 'office_export', { format: 'docx', blocks: [{ type: 'paragraph', text: 'x' }] }))
    expect(h.results[0]).toMatchObject({ isError: true })
    expect(h.results[0].content).toBe('Error: blocks 中的图片读取失败')
  })
})
