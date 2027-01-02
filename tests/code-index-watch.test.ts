// ── 代码符号索引：项目根 fs.watch 新鲜度（2027-01-02 第二刀）──
//
// 纯函数组（事件过滤）+ 真临时目录的递归 watcher 集成（batch/bulk/过滤/关闭）。
// 真实 fs.watch 的时序用轮询等待（上限 4s），不依赖固定 sleep 时长。

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isRootGitignored, resolveWatchEvent, watchProjectRoot, type RootWatcherHandle } from '../src/main/code-index/watch'
import { isExcludedRelPath } from '../src/main/code-index/scanner'

const tempDirs: string[] = []
const handles: RootWatcherHandle[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-cidx-watch-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const h of handles.splice(0)) h.close()
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // 清理失败不影响断言
    }
  }
})

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const started = Date.now()
  while (!cond()) {
    if (Date.now() - started > timeoutMs) return false
    await new Promise((r) => setTimeout(r, 40))
  }
  return true
}

describe('code-index watch: resolveWatchEvent 事件过滤', () => {
  const root = resolve('/tmp/pm-cidx-watch-pure')

  it('受支持源码文件（含嵌套/反斜杠）解析成绝对路径', () => {
    expect(resolveWatchEvent(root, 'src/app.ts')).toBe(resolve(root, 'src/app.ts'))
    expect(resolveWatchEvent(root, 'a/b/c.py')).toBe(resolve(root, 'a/b/c.py'))
    expect(resolveWatchEvent(root, 'src\\app.ts')).toBe(resolve(root, 'src/app.ts'))
    expect(resolveWatchEvent(root, Buffer.from('lib/main.go'))).toBe(resolve(root, 'lib/main.go'))
  })

  it('黑名单目录、非源码扩展名、越界路径一律忽略（null）', () => {
    expect(resolveWatchEvent(root, 'node_modules/pkg/a.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'dist/out.js')).toBeNull()
    expect(resolveWatchEvent(root, 'src/.pulsemind/x.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'README.md')).toBeNull()
    expect(resolveWatchEvent(root, 'src/style.css')).toBeNull()
    expect(resolveWatchEvent(root, '../escape.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'src/../../escape.ts')).toBeNull()
  })

  it('filename 缺失与任意层级 .gitignore 变动归为批量事件（空串）', () => {
    expect(resolveWatchEvent(root, null)).toBe('')
    expect(resolveWatchEvent(root, '')).toBe('')
    expect(resolveWatchEvent(root, '.')).toBe('')
    expect(resolveWatchEvent(root, '.gitignore')).toBe('')
    expect(resolveWatchEvent(root, 'packages/a/.gitignore')).toBe('')
  })

  it('isExcludedRelPath 按段匹配黑名单目录', () => {
    expect(isExcludedRelPath('node_modules')).toBe(true)
    expect(isExcludedRelPath('packages/a/node_modules/b.ts')).toBe(true)
    expect(isExcludedRelPath('.git/config')).toBe(true)
    expect(isExcludedRelPath('src/service.ts')).toBe(false)
    expect(isExcludedRelPath('src/build.ts')).toBe(false)
  })
})

describe('code-index watch: 根 + 嵌套 .gitignore 过滤（与 scanner 同源）', () => {
  it('目录规则/文件名规则都拦；mtime 变了重新读规则；无 .gitignore 不拦', () => {
    const root = makeTempRoot()
    expect(isRootGitignored(root, 'src/app.ts')).toBe(false)
    const gi = join(root, '.gitignore')
    writeFileSync(gi, 'gen/\n*.generated.ts\n')
    expect(isRootGitignored(root, 'gen/a.ts')).toBe(true)
    expect(isRootGitignored(root, 'src/gen/a.ts')).toBe(true)
    expect(isRootGitignored(root, 'src/x.generated.ts')).toBe(true)
    expect(isRootGitignored(root, 'src/app.ts')).toBe(false)
    // 改规则并显式推高 mtime（同毫秒内多次写时 mtime 可能不变）
    writeFileSync(gi, 'other/\n')
    const bumped = new Date(Date.now() + 2000)
    utimesSync(gi, bumped, bumped)
    expect(isRootGitignored(root, 'gen/a.ts')).toBe(false)
    expect(isRootGitignored(root, 'other/a.ts')).toBe(true)
    // watch 侧事件过滤吃同一规则
    expect(resolveWatchEvent(root, 'other/a.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'src/app.ts')).toBe(resolve(root, 'src/app.ts'))
  })

  it('嵌套 .gitignore 按目录帧叠加：深层规则拦目录/文件、可反转父级规则，watcher 同口径', () => {
    const root = makeTempRoot()
    writeFileSync(join(root, '.gitignore'), '*.gen.ts\n')
    mkdirSync(join(root, 'packages', 'a'), { recursive: true })
    writeFileSync(join(root, 'packages', 'a', '.gitignore'), '!keep.gen.ts\nlocal/\n')
    expect(isRootGitignored(root, 'src/x.gen.ts')).toBe(true)
    expect(isRootGitignored(root, 'packages/a/other.gen.ts')).toBe(true)
    expect(isRootGitignored(root, 'packages/a/keep.gen.ts')).toBe(false)
    expect(isRootGitignored(root, 'packages/a/local/hidden.ts')).toBe(true)
    expect(isRootGitignored(root, 'packages/a/ok.ts')).toBe(false)
    expect(resolveWatchEvent(root, 'packages/a/other.gen.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'packages/a/keep.gen.ts')).toBe(resolve(root, 'packages/a/keep.gen.ts'))
    expect(resolveWatchEvent(root, 'packages/a/local/hidden.ts')).toBeNull()
    expect(resolveWatchEvent(root, 'packages/a/.gitignore')).toBe('')
  })
})

describe('code-index watch: 真 watcher 集成', () => {
  it('外部写入源码文件进 batch；排除目录/非源码/被忽略文件静默丢弃', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, '.gitignore'), 'ignored.ts\n')
    const batches: string[][] = []
    const bulks: { count: number } = { count: 0 }
    const h = watchProjectRoot(
      root,
      {
        onBatch: (paths) => batches.push(paths),
        onBulk: () => bulks.count++,
      },
      { debounceMs: 60, bulkThreshold: 10 },
    )
    expect(h).not.toBeNull()
    handles.push(h!)
    // macOS FSEvents 流建立有延迟：watch() 返回后立刻写文件可能漏事件（生产侧扫描
    // 起步到首次外部写入也隔着扫描耗时）；测试先让 watcher 落地一拍。
    await new Promise((r) => setTimeout(r, 120))

    const appTs = join(root, 'src', 'app.ts')
    writeFileSync(appTs, 'export const a = 1\n')
    expect(await waitFor(() => batches.some((b) => b.includes(appTs)))).toBe(true)
    expect(h!.recursive).toBe(true)

    const before = batches.length + bulks.count
    writeFileSync(join(root, 'notes.md'), 'x')
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'dep.ts'), 'export const d = 1\n')
    writeFileSync(join(root, 'ignored.ts'), 'export const g = 1\n')
    await new Promise((r) => setTimeout(r, 300))
    expect(batches.length + bulks.count).toBe(before)

    // 删除事件同样进 batch（service 侧 refreshOne 读盘失败即摘行）
    unlinkSync(appTs)
    expect(await waitFor(() => batches.some((b) => b.includes(appTs)))).toBe(true)
  })

  it('一批 ≥ bulkThreshold 个文件升级为 onBulk（全量增量扫描信号）', async () => {
    const root = makeTempRoot()
    mkdirSync(join(root, 'src'))
    const bulks: number[] = []
    const batches: string[][] = []
    const h = watchProjectRoot(
      root,
      {
        onBatch: (paths) => batches.push(paths),
        onBulk: () => bulks.push(Date.now()),
      },
      { debounceMs: 60, bulkThreshold: 3 },
    )
    handles.push(h!)
    await new Promise((r) => setTimeout(r, 120))
    for (let i = 0; i < 5; i++) writeFileSync(join(root, 'src', `f${i}.ts`), `export const v${i} = ${i}\n`)
    expect(await waitFor(() => bulks.length > 0)).toBe(true)
    expect(batches.length).toBe(0)
  })

  it('根 .gitignore 变动走 onBulk（规则变了 → 全量重扫摘掉被忽略的文件）', async () => {
    const root = makeTempRoot()
    writeFileSync(join(root, '.gitignore'), '')
    const bulks: number[] = []
    const h = watchProjectRoot(
      root,
      {
        onBatch: () => {},
        onBulk: () => bulks.push(Date.now()),
      },
      { debounceMs: 60, bulkThreshold: 10 },
    )
    handles.push(h!)
    await new Promise((r) => setTimeout(r, 120))
    writeFileSync(join(root, '.gitignore'), 'gen/\n')
    expect(await waitFor(() => bulks.length > 0)).toBe(true)
  })

  it('close 之后不再投递事件；不存在的根返回 null 并走 onWarn', () => {
    const root = makeTempRoot()
    const missing = join(root, 'does-not-exist')
    const warnings: string[] = []
    const hMissing = watchProjectRoot(missing, {
      onBatch: () => {},
      onBulk: () => {},
      onWarn: (m) => warnings.push(m),
    })
    expect(hMissing).toBeNull()
    expect(warnings.length).toBe(1)

    const events: string[][] = []
    const h = watchProjectRoot(
      root,
      { onBatch: (p) => events.push(p), onBulk: () => {} },
      { debounceMs: 40, bulkThreshold: 10 },
    )
    handles.push(h!)
    h!.close()
    writeFileSync(join(root, 'late.ts'), 'export const late = 1\n')
    return new Promise<void>((done) => {
      setTimeout(() => {
        expect(events.length).toBe(0)
        done()
      }, 250)
    })
  })
})
