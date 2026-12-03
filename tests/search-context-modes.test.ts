/**
 * search 的 context / output_mode（P0-2，2026-10-28；2026-11-29 去 shell 化重写）。
 *
 * 旧钉子钉的是 command-builder 的四条 shell 臂；执行器已改走 svcSearchWorkspace
 * （固定 argv），builder 的 search 臂退役。本文件的三层钉子随道迁移：
 *  1. 归一化语义——帽/取整/未知模式回落/非 content 模式 context 归零，现在由
 *     执行器（tool-executors 的 search 臂）落实，钉在「host 收到什么参数」上。
 *  2. 真执行（随包 rg）：一次 search 返回命中行 ±N 行（path-line-text / 命中
 *     path:line:text）、路径态、计数态、100 行帽把上下文行也算进去、非法 regex
 *     诚实报错。
 *  3. wiring：schema 承诺的每个属性都被执行器真读（webfetch 教训的反向钉），
 *     手册口径同步。
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

// Temp HOME BEFORE the first import — file-ops→settings-store reads it at module load.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-search-ctx-'))

const { svcSearchWorkspace } = await import('../src/main/services/file-ops')
const { ToolExecutor } = await import('../src/renderer/src/agent/tool-executors')
const { setHost } = await import('../src/renderer/src/agent/host')
const { BUILT_IN_TOOLS } = await import('../src/renderer/src/tools/built-in-tools')
const { toolInstructions } = await import('../src/renderer/src/tools/tool-instructions')

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const rgBin = join(ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg')

// ── 1. 归一化语义（执行器 → host 参数） ─────────────────────────────────────

function makeExecutor(): { executor: InstanceType<typeof ToolExecutor>; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = []
  setHost({
    searchWorkspace: vi.fn(async (input: Record<string, unknown>) => {
      calls.push(input)
      return { ok: true, lines: [], truncated: false }
    }),
  } as never)
  const executor = new ToolExecutor(
    { workspaceDir: '/ws', platformInfo: { platform: 'darwin' } } as never,
    new Map(), {} as never, {} as never, () => {}, () => {},
  )
  return { executor, calls }
}

const doSearch = async (input: Record<string, unknown>): Promise<Array<Record<string, unknown>>> => {
  const { executor, calls } = makeExecutor()
  const t = { type: 'tool_use', id: 't_s', name: 'search', input, status: 'queued' } as never
  await executor.execReadOnlyTools([t])
  return calls
}

describe('归一化语义（执行器 → svcSearchWorkspace 的参数）', () => {
  it('默认 content + 无 context；regex 模式恒开；帽 100', async () => {
    const calls = await doSearch({ query: 'x' })
    expect(calls[0]).toEqual({ query: 'x', dir: '/ws', regex: true, include: undefined, exclude: undefined, context: undefined, outputMode: 'content', maxResults: 100 })
  })

  it('context 取整、下限 0、上限 SEARCH_CONTEXT_MAX，字符串数字也认', async () => {
    const { SEARCH_CONTEXT_MAX } = await import('../src/renderer/src/agent/command-builder')
    expect(SEARCH_CONTEXT_MAX).toBe(5)
    expect((await doSearch({ query: 'x', context: 3 }))[0]).toMatchObject({ context: 3 })
    expect((await doSearch({ query: 'x', context: 99 }))[0]).toMatchObject({ context: 5 })
    expect((await doSearch({ query: 'x', context: 2.9 }))[0]).toMatchObject({ context: 2 })
    expect((await doSearch({ query: 'x', context: -4 }))[0]).toMatchObject({ context: undefined })
    expect((await doSearch({ query: 'x', context: 'abc' }))[0]).toMatchObject({ context: undefined })
    expect((await doSearch({ query: 'x', context: '4' }))[0]).toMatchObject({ context: 4 })
  })

  it('未知 output_mode 回落 content（fail-closed）；非 content 模式 context 归零', async () => {
    expect((await doSearch({ query: 'x', output_mode: 'files' }))[0]).toMatchObject({ outputMode: 'content' })
    expect((await doSearch({ query: 'x', output_mode: 'CONTENT' }))[0]).toMatchObject({ outputMode: 'content' })
    expect((await doSearch({ query: 'x', output_mode: 42 }))[0]).toMatchObject({ outputMode: 'content' })
    expect((await doSearch({ query: 'x', output_mode: 'files_with_matches', context: 3 }))[0]).toMatchObject({ outputMode: 'files_with_matches', context: undefined })
    expect((await doSearch({ query: 'x', output_mode: 'count', context: 5 }))[0]).toMatchObject({ outputMode: 'count', context: undefined })
  })

  it('include/exclude 逗号串拆分并去空白', async () => {
    expect((await doSearch({ query: 'x', include: ' *.ts , *.tsx ' }))[0]).toMatchObject({ include: ['*.ts', '*.tsx'] })
    expect((await doSearch({ query: 'x', exclude: '*.spec.ts, generated' }))[0]).toMatchObject({ exclude: ['*.spec.ts', 'generated'] })
  })
})

// ── 2. 真执行（随包 rg 直驱 svcSearchWorkspace） ────────────────────────────

async function withFixture<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  // async 语义是承重的：旧文件的 run() 是 spawnSync（同步跑完才返回），
  // finally 删目录无事；svc 是异步流式收集——finally 若在 promise 落定前执行，
  // 夹具会在 rg 还没跑时就被删掉（首轮实测 0 行假红）。
  const dir = mkdtempSync(join(tmpdir(), 'pm-search-ctx-'))
  try {
    writeFileSync(join(dir, 'a.txt'), 'alpha\nbeta\nNEEDLE one\ndelta\nepsilon\n')
    writeFileSync(join(dir, 'b.txt'), 'nothing here\nstill nothing\n')
    writeFileSync(join(dir, 'c.txt'), 'NEEDLE two\nfiller\nfiller\nfiller\nNEEDLE three\n')
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('真执行：svcSearchWorkspace（随包 rg）', () => {
  it('context=1 → 命中行 ±1 行：命中用 :、上下文用 - 分隔', () => withFixture((dir) => svcSearchWorkspace({ query: 'NEEDLE one', dir, context: 1, rgPath: rgBin }).then((res) => {
    const lines = res.lines ?? []
    expect(lines.some((l) => l.endsWith('a.txt-2-beta'))).toBe(true)
    expect(lines.some((l) => l.endsWith('a.txt:3:NEEDLE one'))).toBe(true)
    expect(lines.some((l) => l.endsWith('a.txt-4-delta'))).toBe(true)
    expect(lines.some((l) => l.includes('alpha'))).toBe(false)
    expect(lines.some((l) => l.includes('epsilon'))).toBe(false)
  })))

  it('context=0（默认）→ 只有命中行', () => withFixture((dir) => svcSearchWorkspace({ query: 'NEEDLE one', dir, rgPath: rgBin }).then((res) => {
    const lines = res.lines ?? []
    expect(lines).toHaveLength(1)
    expect(lines[0].endsWith('a.txt:3:NEEDLE one')).toBe(true)
  })))

  it('files_with_matches → 只回匹配文件的路径；count → path:N，零命中文件不出现', () => withFixture((dir) => Promise.all([
    svcSearchWorkspace({ query: 'NEEDLE', dir, outputMode: 'files_with_matches', rgPath: rgBin }),
    svcSearchWorkspace({ query: 'NEEDLE', dir, outputMode: 'count', rgPath: rgBin }),
  ]).then(([files, counts]) => {
    const fl = (files.lines ?? []).sort()
    expect(fl).toHaveLength(2)
    expect(fl[0].endsWith('a.txt')).toBe(true)
    expect(fl[1].endsWith('c.txt')).toBe(true)
    expect(fl.some((l) => l.includes('NEEDLE'))).toBe(false)

    const cl = (counts.lines ?? []).sort()
    expect(cl).toHaveLength(2)
    expect(cl[0].endsWith('a.txt:1')).toBe(true)
    expect(cl[1].endsWith('c.txt:2')).toBe(true)
    expect(cl.some((l) => l.includes('b.txt'))).toBe(false)
  })))

  it('regex 模式：正则语义生效；非法 regex 诚实报错', () => withFixture((dir) => Promise.all([
    svcSearchWorkspace({ query: 'NEEDLE \\w+', dir, regex: true, rgPath: rgBin }),
    svcSearchWorkspace({ query: 'NEEDLE (', dir, regex: true, rgPath: rgBin }),
  ]).then(([ok, bad]) => {
    expect(ok.ok).toBe(true)
    expect((ok.lines ?? []).length).toBe(3)
    expect(bad.ok).toBe(false)
    expect(bad.error).toBeTruthy()
  })))

  it('100 行帽把上下文行也算进去——截断标记如实', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-search-cap-'))
    try {
      // HIT/pad alternating: every hit is adjacent to the next group, so rg
      // prints 400 contiguous lines with no `--` separators; the cap keeps 100.
      writeFileSync(join(dir, 'big.txt'), Array.from({ length: 200 }, () => 'HIT\npad').join('\n') + '\n')
      const res = await svcSearchWorkspace({ query: 'HIT', dir, context: 1, maxResults: 100, rgPath: rgBin })
      const lines = res.lines ?? []
      expect(lines).toHaveLength(100)
      expect(lines.filter((l) => l.includes(':HIT')).length).toBe(50)
      expect(res.truncated).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('无匹配：空行 + 不截断（「无匹配」不是错误的语义在执行器层）', () => withFixture((dir) => svcSearchWorkspace({ query: 'ghost-marker', dir, rgPath: rgBin }).then((res) => {
    expect(res.ok).toBe(true)
    expect(res.lines).toEqual([])
    expect(res.truncated).toBe(false)
  })))
})

// ── 3. wiring ────────────────────────────────────────────────────────────────
describe('wiring：schema 承诺 = 执行器真读，手册同步', () => {
  const search = BUILT_IN_TOOLS.find((t) => t.name === 'search')!
  const props = (search.input_schema as { properties: Record<string, Record<string, unknown>> }).properties

  it('schema 带 output_mode（enum 三值）与 context（integer）', () => {
    expect(props.output_mode).toMatchObject({ type: 'string', enum: ['content', 'files_with_matches', 'count'] })
    expect(props.context).toMatchObject({ type: 'integer' })
    expect(String(props.context.description)).toMatch(/0-5/)
    expect((search.input_schema as { required: string[] }).required).toEqual(['query'])
  })

  it('search schema 的每个属性都被执行器读取——webfetch 教训的反向钉', () => {
    const src = read('src/renderer/src/agent/tool-executors.ts')
    // 执行器 search 臂的 raw.* 读取面
    for (const key of Object.keys(props)) {
      expect(src, `schema property "${key}" is never read by the executor`).toContain(`raw.${key}`)
    }
    // 直连服务的三个参数面（regex 恒开 + 帽 + withDefaultSearchDir 坐标）
    expect(src).toContain('regex: true')
    expect(src).toContain('maxResults: SEARCH_RESULT_CAP')
    expect(src).toContain('withDefaultSearchDir({ search_dir: String(raw.search_dir')
  })

  it('手册：三种 output_mode、context 范围、100 行帽 + 诚实截断；旧口径退场', () => {
    const manual = toolInstructions.search
    expect(manual).toContain('`output_mode`')
    expect(manual).toContain('`files_with_matches`')
    expect(manual).toContain('`count`')
    expect(manual).toContain('`context` (0–5)')
    expect(manual).toMatch(/100 LINES/)
    expect(manual).toContain('context lines count toward it')
    expect(manual).toContain('truncated')
    expect(manual).toContain('An invalid regex is reported as an error')
    expect(manual).not.toContain('100 matches')
  })
})
