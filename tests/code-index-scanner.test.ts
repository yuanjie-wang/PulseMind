// ── 代码符号索引：扫描器诚实边界（2027-01-02 第五刀）──
//
// 真临时目录（scanProject 全异步 fs，vitest 可直测，无 DB）。覆盖嵌套 .gitignore
// 叠加/反转、跳过原因分桶、未支持代码语言计数、文件上限 capReached。

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { scanProject } from '../src/main/code-index/scanner'
import { isIgnoredByFrames, makeIgnoreFrame } from '../src/main/code-index/ignore-rules'

const dirs: string[] = []
function makeProj(): string {
  const d = mkdtempSync(join(tmpdir(), 'pm-cidx-scan-'))
  dirs.push(d)
  return d
}
function put(root: string, rel: string, text = 'export const x = 1\n'): void {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, text)
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

describe('code_index scanner: nested .gitignore (gap ⑤)', () => {
  it('ignore frames: deeper frame overrides parent negation; frames only apply inside base', () => {
    const parent = makeIgnoreFrame('', '*.log\n')
    const child = makeIgnoreFrame('packages/a', '!keep.log\n')
    expect(parent).not.toBeNull()
    expect(child).not.toBeNull()
    const frames = [parent!, child!]
    expect(isIgnoredByFrames(frames, 'x.log')).toBe(true)
    expect(isIgnoredByFrames(frames, 'packages/a/other.log')).toBe(true)
    expect(isIgnoredByFrames(frames, 'packages/a/keep.log')).toBe(false)
    expect(isIgnoredByFrames(frames, 'packages/b/keep.log')).toBe(true)
    expect(makeIgnoreFrame('', '   \n')).toBeNull()
  })

  it('scanProject applies root + nested .gitignore, including nested un-ignore', async () => {
    const root = makeProj()
    put(root, '.gitignore', '*.gen.ts\nroot-ignored/\n')
    put(root, 'packages/a/.gitignore', '!keep.gen.ts\nskip/\n')
    put(root, 'src/app.ts')
    put(root, 'src/x.gen.ts')
    put(root, 'packages/a/keep.gen.ts')
    put(root, 'packages/a/other.gen.ts')
    put(root, 'packages/a/skip/hidden.ts')
    put(root, 'packages/a/ok.ts')
    put(root, 'root-ignored/z.ts')
    const result = await scanProject(root)
    const names = result.files.map((f) => basename(f.path)).sort()
    expect(names).toEqual(['app.ts', 'keep.gen.ts', 'ok.ts'])
    // root-ignored dir + x.gen + other.gen + skip dir = 4
    expect(result.skipStats.ignored).toBe(4)
    expect(result.capped).toBe(false)
  })

  it('nested .gitignore change is detectable by the same frames (mtime cache is watcher side)', async () => {
    const root = makeProj()
    put(root, '.gitignore', '')
    put(root, 'pkg/keep.ts')
    put(root, 'pkg/x.ts')
    expect((await scanProject(root)).files.map((f) => basename(f.path)).sort()).toEqual(['keep.ts', 'x.ts'])
    put(root, 'pkg/.gitignore', 'x.ts\n')
    expect((await scanProject(root)).files.map((f) => basename(f.path))).toEqual(['keep.ts'])
  })
})

describe('code_index scanner: skip ledger + cap + unsupported languages (gap ⑤)', () => {
  it('buckets skipped files by reason and counts unsupported source languages separately', async () => {
    const root = makeProj()
    put(root, '.gitignore', 'ignored.ts\n')
    put(root, 'ok.ts', 'export const ok = 1\n')
    put(root, 'ignored.ts')
    put(root, 'README.md', '# hi\n')
    put(root, 'App.vue', '<template></template>\n')
    put(root, 'task.rb', 'def run; end\n')
    put(root, 'big.ts', 'x'.repeat(200))
    const result = await scanProject(root, { maxFileBytes: 64 })
    const names = result.files.map((f) => basename(f.path))
    expect(names).toEqual(['ok.ts'])
    expect(result.skipStats.ignored).toBe(1)
    expect(result.skipStats.unsupported).toBe(4) // .gitignore + README.md + App.vue + task.rb
    expect(result.skipStats.oversize).toBe(1)
    expect(result.oversizeFiles).toEqual([{ path: 'big.ts', size: 200 }])
    expect(result.skippedCount).toBe(
      result.skipStats.excludedDir +
        result.skipStats.ignored +
        result.skipStats.unsupported +
        result.skipStats.oversize +
        result.skipStats.unreadable +
        result.skipStats.capped,
    )
    expect(result.unsupportedCodeFiles).toBe(2)
    expect(result.unsupportedCodeExts).toEqual([
      { ext: '.rb', count: 1 },
      { ext: '.vue', count: 1 },
    ])
    expect(result.capped).toBe(false)
  })

  it('caps candidate files and reports capped count honestly', async () => {
    const root = makeProj()
    for (let i = 0; i < 5; i++) put(root, `f${i}.ts`)
    const result = await scanProject(root, { maxFiles: 2 })
    expect(result.files).toHaveLength(2)
    expect(result.capped).toBe(true)
    expect(result.skipStats.capped).toBe(3)
    expect(result.skippedCount).toBe(3)
  })

  it('excluded dependency dirs still win over anything and are counted as excludedDir', async () => {
    const root = makeProj()
    put(root, 'node_modules/pkg/index.ts')
    put(root, 'src/app.ts')
    const result = await scanProject(root)
    expect(result.files.map((f) => basename(f.path))).toEqual(['app.ts'])
    expect(result.skipStats.excludedDir).toBe(1)
  })
})
