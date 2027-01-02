// ── 代码符号索引：项目扫描器（2026-12-31 第一刀；2027-01-02 第五刀扩嵌套 ignore + 跳过账本）──
//
// 磁盘真相层：walk 项目根 → 支持语言的文件清单（含 stat），不做 DB 也不做
// 解析——增量比对（hash/mtime）由 service 对照 store 的基线自行裁决。
//
// 排除纪律（体积公式第一乘数）：目录黑名单 + **根级与嵌套 .gitignore**
// （`ignore` 包，按目录帧叠加；深层 `!rule` 可反转浅层规则）。node_modules 等
// 依赖目录是索引爆炸的唯一现实来源——只索引 first-party 源码同时也是「跳转
// 只指向项目内声明」的产品语义。
//
// 上限（超限如实计数，不静默）：MAX_FILES / MAX_FILE_BYTES 双帽，防御性——
// 正常 first-party 项目远在其下。2027-01-02 第五刀起跳过原因分桶入账
// （excludedDir/ignored/unsupported/oversize/unreadable/capped），常见未支持
// 代码语言（.vue/.svelte/.cs/.rb/…）单独计数，状态与工具结果能把「索引不全」
// 如实告诉用户/模型。
//
// 2026-12-31 修大项目卡死：walk 从同步 fs 调用改全异步 fs/promises，
// 并每 512 个条目显式让一拍事件循环——巨型树（黑名单外的 data/logs/生成物）
// 不再把 Electron 主进程事件循环整段占死。

import { readdir, readFile, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { SUPPORTED_EXTS } from './langs'
import { isIgnoredByFrames, makeIgnoreFrame, type IgnoreFrame } from './ignore-rules'

export const MAX_FILES = 5000
/** 单文件上限（2027-01-02：512KB → 1MB——超大单文件仓库的主循环文件曾整体掉索引，
 *  如 HermesAgent 的 run_agent.py 560KB；超限仍如实计数并进查询 caveat）。 */
export const MAX_FILE_BYTES = 1024 * 1024

export const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.idea',
  '.vscode',
  '.pulsemind',
  '.codegraph',
  '.cache',
  '.next',
  '.nuxt',
  'site-packages',
  'cmake-build-debug',
  'CMakeFiles',
  'Pods',
  'DerivedData',
  'bin',
  'obj',
  '_build',
  'deps',
])

/** 常见但索引不支持的源码扩展名——跳过仍计数，但要单独告诉用户「这不是噪音，
 *  是没被索引的代码」。只列明确是 source 的语言，不把 .md/.json/.css 算进来。 */
export const UNSUPPORTED_CODE_EXTS = new Set([
  '.vue',
  '.svelte',
  '.astro',
  '.cs',
  '.fs',
  '.vb',
  '.rb',
  '.php',
  '.kt',
  '.kts',
  '.swift',
  '.scala',
  '.lua',
  '.dart',
  '.ex',
  '.exs',
  '.erl',
  '.hs',
  '.ml',
  '.clj',
  '.pl',
  '.pm',
  '.r',
  '.jl',
  '.m',
  '.mm',
  '.groovy',
])

const WALK_YIELD_EVERY = 512

export interface ScanCandidate {
  path: string
  size: number
  mtimeMs: number
}

export interface ScanSkipStats {
  /** 目录黑名单命中（node_modules/dist/…） */
  excludedDir: number
  /** .gitignore（根或嵌套）命中 */
  ignored: number
  /** 扩展名不在支持列表（含 UNSUPPORTED_CODE_EXTS 与 .md/.json 等非源码） */
  unsupported: number
  /** > maxFileBytes */
  oversize: number
  /** readdir/stat/readFile 失败 */
  unreadable: number
  /** 超过 maxFiles 后跳过的候选数 */
  capped: number
}

export interface ScanUnsupportedExt {
  ext: string
  count: number
}

/** 超限单文件样本（根相对路径 + 字节数）：查询 coverage 用它点名漏掉的文件，
 *  而不只是报一个计数。样本有帽，真实总数仍看 skipStats.oversize。 */
export interface ScanOversizeFile {
  path: string
  size: number
}

/** 一次扫描最多收集的超大文件样本数（避免巨型仓库把状态/文案撑爆）。 */
const MAX_OVERSIZE_SAMPLES = 8

export interface ScanResult {
  /** 支持语言的文件清单（stat 已带，供 mtime 快路径比对） */
  files: ScanCandidate[]
  /** 因黑名单/gitignore/上限/不支持扩展名而未纳入的文件数（如实入账，不冒充全量） */
  skippedCount: number
  /** 跳过原因分桶（第五刀诚实账本） */
  skipStats: ScanSkipStats
  /** 超大文件样本（根相对路径 + 字节数，最多 MAX_OVERSIZE_SAMPLES 个） */
  oversizeFiles: ScanOversizeFile[]
  /** 是否触到 maxFiles 上限（结果必然不含全部 first-party 源码） */
  capped: boolean
  /** 未支持代码语言的文件总数（UNSUPPORTED_CODE_EXTS 口径） */
  unsupportedCodeFiles: number
  /** 未支持代码语言按扩展名计数（count 降序，最多 6 项） */
  unsupportedCodeExts: ScanUnsupportedExt[]
}

export interface ScanOptions {
  /** 测试/诊断可注入更小上限；缺省 MAX_FILES */
  maxFiles?: number
  maxFileBytes?: number
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

async function readIgnoreFrame(dir: string, baseRel: string): Promise<IgnoreFrame | null> {
  try {
    return makeIgnoreFrame(baseRel, await readFile(join(dir, '.gitignore'), 'utf-8'))
  } catch {
    return null
  }
}

/** Walk 项目根，产出受支持文件清单。根级 + 嵌套 .gitignore 按目录帧叠加；
 *  黑名单恒生效（即使用户 gitignore 了它们——依赖目录从定义上就不该进取）。 */
export async function scanProject(root: string, opts: ScanOptions = {}): Promise<ScanResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? MAX_FILES)
  const maxFileBytes = Math.max(1, opts.maxFileBytes ?? MAX_FILE_BYTES)
  const skipStats: ScanSkipStats = { excludedDir: 0, ignored: 0, unsupported: 0, oversize: 0, unreadable: 0, capped: 0 }
  const unsupportedCodeCounts = new Map<string, number>()
  const oversizeFiles: ScanOversizeFile[] = []
  const rootFrame = await readIgnoreFrame(root, '')
  const files: ScanCandidate[] = []
  let overflow = false
  let seenEntries = 0

  const walk = async (dir: string, rel: string, depth: number, frames: IgnoreFrame[]): Promise<void> => {
    if (overflow || depth > 32) return
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      skipStats.unreadable++
      return
    }
    for (const entry of entries) {
      seenEntries++
      if (seenEntries % WALK_YIELD_EVERY === 0) {
        await new Promise<void>((r) => setTimeout(r, 0))
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) {
          skipStats.excludedDir++
          continue
        }
        if (isIgnoredByFrames(frames, childRel, true)) {
          skipStats.ignored++
          continue
        }
        const nested = await readIgnoreFrame(join(dir, entry.name), childRel)
        await walk(join(dir, entry.name), childRel, depth + 1, nested ? [...frames, nested] : frames)
      } else if (entry.isFile()) {
        const ext = extOf(entry.name)
        if (!SUPPORTED_EXTS.has(ext)) {
          skipStats.unsupported++
          if (UNSUPPORTED_CODE_EXTS.has(ext)) {
            unsupportedCodeCounts.set(ext, (unsupportedCodeCounts.get(ext) ?? 0) + 1)
          }
          continue
        }
        if (isIgnoredByFrames(frames, childRel, false)) {
          skipStats.ignored++
          continue
        }
        if (files.length >= maxFiles) {
          overflow = true
          skipStats.capped++
          continue
        }
        const abs = join(dir, entry.name)
        try {
          const st = await stat(abs)
          if (st.size > maxFileBytes) {
            skipStats.oversize++
            if (oversizeFiles.length < MAX_OVERSIZE_SAMPLES) oversizeFiles.push({ path: childRel, size: st.size })
            continue
          }
          files.push({ path: abs, size: st.size, mtimeMs: Math.round(st.mtimeMs) })
        } catch {
          skipStats.unreadable++
        }
      }
    }
  }

  await walk(root, '', 0, rootFrame ? [rootFrame] : [])
  const skippedCount =
    skipStats.excludedDir +
    skipStats.ignored +
    skipStats.unsupported +
    skipStats.oversize +
    skipStats.unreadable +
    skipStats.capped
  const unsupportedCodeFiles = [...unsupportedCodeCounts.values()].reduce((n, c) => n + c, 0)
  const unsupportedCodeExts = [...unsupportedCodeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([ext, count]) => ({ ext, count }))
  return {
    files,
    skippedCount,
    skipStats,
    oversizeFiles,
    capped: overflow || skipStats.capped > 0,
    unsupportedCodeFiles,
    unsupportedCodeExts,
  }
}

/** path 是否在 root 之下（含相等）。 */
export function isUnderRoot(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`..${sep}`))
}

/** 相对路径的任一段是否命中黑名单目录（watcher 事件过滤用；与 walk 同一张表）。 */
export function isExcludedRelPath(rel: string): boolean {
  for (const seg of rel.split(/[\\/]+/)) {
    if (seg && EXCLUDED_DIRS.has(seg)) return true
  }
  return false
}
