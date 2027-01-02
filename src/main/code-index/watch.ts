// ── 代码符号索引：项目根 fs.watch 新鲜度（2027-01-02 第二刀）──
//
// 应用内写入已有 file-ops 钩子（noteFileWrite/noteFileDeleted）。外部改动
// （git checkout/切分支、外部编辑器、其它终端里的 agent）此前只能等 10 分钟
// TTL 全量扫描——期间索引行号与磁盘错位（explore 现读磁盘、按旧行号切片）。
//
// 这里给已索引的项目根挂一个递归 fs.watch（macOS/Windows 原生递归；Linux 靠
// Node 20 的递归实现，抛错时降级为非递归并在日志里说清楚，TTL 仍兜底）：
// 事件先按黑名单目录 / 受支持扩展名 / 根级与嵌套 .gitignore 过滤（与 scanner
// 同源），攒 debounceMs 尾去抖成批；小批交给 service 走单文件增量刷新，大批
// （切分支/批量生成式）升级为一次全量增量扫描（doScan 的 mtime 快路径只重读
// 真正变了的文件）。任意层级 .gitignore 变动无法定位到源码文件，按整树批量事件。
//
// 边界（诚实）：非递归降级只覆盖根直属文件（子目录改动靠 TTL）；不负责应用内
// 写入去重（service 侧 selfWriteAt）。

import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isExcludedRelPath, isUnderRoot } from './scanner'
import { isIgnoredByFrames, makeIgnoreFrame, type IgnoreFrame } from './ignore-rules'
import { langForPath } from './langs'

export const WATCH_DEBOUNCE_MS = 350
/** 一批事件覆盖这么多不同文件就视作大改动（切分支/批量生成）→ 全量增量扫描。 */
export const WATCH_BULK_THRESHOLD = 40
const WATCH_WARN_MAX = 5

export interface WatchCallbacks {
  /** 小批：受支持源码文件的绝对路径（可能含已删除文件——上次索引过或刚被删）。 */
  onBatch(paths: string[]): void
  /** 大批 / 无法定位的事件 / 任意层级 .gitignore 变动 → 全量增量扫描。 */
  onBulk(): void
  onWarn?(message: string, err?: unknown): void
  /** watcher 因 error 自行关闭时通知（调用方清掉登记，下次扫描可重挂）。 */
  onClosed?(): void
}

export interface WatchOptions {
  debounceMs?: number
  bulkThreshold?: number
}

export interface RootWatcherHandle {
  close(): void
  /** false = 平台不支持递归监听，只覆盖根直属文件。 */
  readonly recursive: boolean
}

interface GitignoreCacheEntry {
  mtimeMs: number
  frame: IgnoreFrame | null
}
/** 每个 .gitignore 文件（绝对路径）的 mtime 缓存——watcher 事件过滤用，与
 *  scanProject 同一规则口径（根级 + 嵌套按目录帧叠加；scanner.ts 保持零同步
 *  fs 调用，watch 只在自己的事件路径上 stat/读）。stat/读取失败或规则非法视作
 *  不忽略。 */
const rootIgnoreCache = new Map<string, GitignoreCacheEntry>()

export function isRootGitignored(rootInput: string, rel: string, isDir = false): boolean {
  try {
    const root = resolve(rootInput)
    const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean)
    if (parts.length === 0) return false
    const frames: IgnoreFrame[] = []
    // 祖先目录（含根；不含目标自身——目录自己的 .gitignore 不决定自己是否被忽略）
    const bases = ['']
    for (let i = 0; i < parts.length - 1; i++) bases.push(parts.slice(0, i + 1).join('/'))
    for (const base of bases) {
      const gi = base ? join(root, base, '.gitignore') : join(root, '.gitignore')
      try {
        const st = statSync(gi)
        let entry = rootIgnoreCache.get(gi)
        if (!entry || entry.mtimeMs !== st.mtimeMs) {
          entry = { mtimeMs: st.mtimeMs, frame: makeIgnoreFrame(base, readFileSync(gi, 'utf-8')) }
          rootIgnoreCache.set(gi, entry)
        }
        if (entry.frame) frames.push(entry.frame)
      } catch {
        rootIgnoreCache.delete(gi)
      }
    }
    return isIgnoredByFrames(frames, parts.join('/'), isDir)
  } catch {
    return false
  }
}

/** 把 fs.watch 的 filename 归一成一次事件的含义：
 *  - `null` = 忽略（黑名单/非源码/根外路径）；
 *  - `''` = 无法定位到具体源码文件（filename 缺失、任意层级 .gitignore 变动）→ 批量；
 *  - 其他 = 受支持源码文件的绝对路径。 */
export function resolveWatchEvent(rootInput: string, filename: string | Buffer | null): string | null {
  const root = resolve(rootInput)
  if (filename == null) return ''
  const raw = filename.toString().replace(/\\/g, '/')
  if (!raw || raw === '.') return ''
  if (isExcludedRelPath(raw)) return null
  if (raw === '.gitignore' || raw.endsWith('/.gitignore')) return ''
  const abs = resolve(root, raw)
  if (abs === root || !isUnderRoot(root, abs)) return null
  const rel = relative(root, abs).replace(/\\/g, '/')
  if (rel === '.gitignore' || rel.endsWith('/.gitignore')) return ''
  if (!langForPath(abs)) return null
  if (isRootGitignored(root, rel)) return null
  return abs
}

export function watchProjectRoot(
  rootInput: string,
  cb: WatchCallbacks,
  opts: WatchOptions = {},
): RootWatcherHandle | null {
  const root = resolve(rootInput)
  const debounceMs = opts.debounceMs ?? WATCH_DEBOUNCE_MS
  const bulkThreshold = opts.bulkThreshold ?? WATCH_BULK_THRESHOLD
  let closed = false
  let watcher: FSWatcher | null = null
  let recursive = true
  const pending = new Set<string>()
  let pendingBulk = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let warnCount = 0

  const warn = (message: string, err?: unknown): void => {
    if (warnCount >= WATCH_WARN_MAX) return
    warnCount++
    cb.onWarn?.(message, err)
  }

  const close = (): void => {
    if (closed) return
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    pending.clear()
    pendingBulk = false
    try {
      watcher?.close()
    } catch {
      // 已关闭/已失效
    }
    watcher = null
  }

  const flush = (): void => {
    timer = null
    if (closed) return
    const bulk = pendingBulk
    const batch = [...pending]
    pending.clear()
    pendingBulk = false
    if (bulk || batch.length >= bulkThreshold) {
      cb.onBulk()
      return
    }
    if (batch.length > 0) cb.onBatch(batch)
  }

  const schedule = (): void => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, debounceMs)
  }

  const onEvent = (_event: string, filename: string | Buffer | null): void => {
    if (closed) return
    const abs = resolveWatchEvent(root, filename)
    if (abs === null) return
    if (abs === '') {
      pendingBulk = true
      schedule()
      return
    }
    pending.add(abs)
    schedule()
  }

  try {
    watcher = watch(root, { recursive: true }, onEvent)
  } catch {
    recursive = false
    try {
      watcher = watch(root, onEvent)
      warn(`recursive watch unavailable for ${root} — watching root directory only`)
    } catch (err) {
      warn(`cannot watch ${root}`, err)
      return null
    }
  }

  const active = watcher
  active.on('error', (err) => {
    warn(`watcher error on ${root}`, err)
    close()
    cb.onClosed?.()
  })

  return {
    close,
    get recursive() {
      return recursive
    },
  }
}
