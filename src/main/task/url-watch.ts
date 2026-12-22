// ── URL trigger poller (2026-12-22) ──
// The third local event source next to the fs watcher and the loopback
// webhook: a watched public page whose content hash changed fires the task
// with a change summary. Driven by the routine scheduler's 30 s tick — each
// tick starts at most MAX_CHECKS_PER_TICK due fetches, so a dozen watched
// pages never turn one tick into a burst.
//
// Discipline:
//   - the poller never fires directly: a change goes through
//     taskTriggerManager.fireTrigger ('url'), the same door as file/webhook
//     events (overlap guard, audit row, runner);
//   - the FIRST check of a page only records its baseline — enabling a
//     trigger must not immediately run the task on the page as it is;
//   - a check that could not fire (the task's previous run still going) keeps
//     the OLD hash, so the change is re-detected after that run settles;
//   - loopback/private addresses are refused at every redirect hop (the
//     webfetch SSRF gate): a trigger is user-authored, but a page that
//     redirects "anywhere" must not turn the app into a local port scanner.
//
// The previous text of each page lives in a snapshot file (not in the routine
// JSON — 200 KB of page text does not belong next to a cron expression); the
// hash on the trigger is the change detector, the snapshot is what the
// sentence diff is computed against.

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { routineStore } from '../storage/routine-store'
import { DATA_DIR } from '../storage/index'
import { taskTriggerManager } from './task-triggers'
import { isPrivateHost } from '../utils/ssrf'
import { diffPageText, extractPageText, summarizePageChange } from '../../shared/task/page-watch'
import type { Routine, RoutineUrlTrigger } from '../../shared/types/routine'
import type { TriggerRunContext } from '../../shared/types/trigger-context'

const FETCH_TIMEOUT_MS = 15_000
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 3
const MAX_CHECKS_PER_TICK = 4
const USER_AGENT = 'PulseMind/0.5 (page-watch)'
const ACCEPT = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5'
/** Excerpt shown when no previous snapshot exists to diff against. */
const NO_SNAPSHOT_EXCERPT_CHARS = 3000
const SNAPSHOT_DIR = join(DATA_DIR, 'cache', 'url-watch')

type FetchResult = { text: string } | { skipped: true; reason: string }

export interface UrlTriggerManagerDeps {
  /** `fetch` by default; tests inject a stub. */
  fetchImpl?: typeof fetch
  now?: () => number
  listRoutines?: () => Routine[]
  getRoutine?: (id: string) => Routine | null
  updateRoutine?: (id: string, patch: Partial<Routine>) => Routine | null
  /** The fire door; defaults to taskTriggerManager.fireTrigger(key, 'url', ctx). */
  fire?: (taskKey: string, context: TriggerRunContext) => boolean
  /** The SSRF gate; defaults to utils/ssrf isPrivateHost (tests inject a
   *  stub so no DNS lookup leaves the test machine). */
  isPrivateHost?: (hostname: string) => Promise<boolean>
  log?: (message: string) => void
}

export function hashPageText(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

function snapshotPath(url: string): string {
  return join(SNAPSHOT_DIR, `${createHash('sha256').update(url, 'utf-8').digest('hex')}.txt`)
}

export class UrlTriggerManager {
  private inflight = new Set<string>()

  constructor(private readonly deps: UrlTriggerManagerDeps = {}) {}

  /** Start every due check. Synchronous: the scheduler tick must not await
   *  network IO. */
  tick(now = Date.now()): void {
    let routines: Routine[]
    try {
      routines = (this.deps.listRoutines ?? (() => routineStore.list()))()
    } catch (err) {
      this.log(`list failed: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    let budget = MAX_CHECKS_PER_TICK
    for (const routine of routines) {
      if (routine.enabled === false) continue
      const triggers = routine.triggers ?? []
      for (let i = 0; i < triggers.length && budget > 0; i++) {
        const trigger = triggers[i]
        if (trigger.type !== 'url') continue
        const key = `${routine.id}#${trigger.url}`
        if (this.inflight.has(key) || !this.isDue(trigger, now)) continue
        budget -= 1
        this.inflight.add(key)
        void this.check(routine.id, trigger.url, now)
          .catch((err) => this.log(`check crashed for ${trigger.url}: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => this.inflight.delete(key))
      }
    }
  }

  private isDue(trigger: RoutineUrlTrigger, now: number): boolean {
    if (!trigger.lastCheckedAt) return true
    const last = Date.parse(trigger.lastCheckedAt)
    if (!Number.isFinite(last)) return true
    return now - last >= (trigger.intervalMinutes ?? 60) * 60_000
  }

  private async check(routineId: string, url: string, now: number): Promise<void> {
    const checkedAt = new Date(now).toISOString()
    let result: FetchResult
    try {
      result = await this.fetchPageText(url)
    } catch (err) {
      // A dead page is not a change: nothing fires and the hash stays, but the
      // check clock moves so the retry waits a full interval instead of
      // hammering the page on every 30 s tick.
      this.log(`check failed for ${url}: ${err instanceof Error ? err.message : String(err)}`)
      this.persist(routineId, url, (t) => ({ ...t, lastCheckedAt: checkedAt }))
      return
    }
    if ('skipped' in result) {
      this.log(`skipped ${url}: ${result.reason}`)
      this.persist(routineId, url, (t) => ({ ...t, lastCheckedAt: checkedAt }))
      return
    }
    const text = result.text
    const hash = hashPageText(text)
    // Re-read at decision time: the user may have edited the task while the
    // fetch was in flight, and the decision below must be made on the row
    // that is about to be written.
    const routine = (this.deps.getRoutine ?? ((id) => routineStore.get(id)))(routineId)
    const trigger = routine?.triggers?.find((t): t is RoutineUrlTrigger => t.type === 'url' && t.url === url)
    if (!routine || !trigger) return
    if (trigger.lastHash === undefined || trigger.lastHash === hash) {
      this.saveSnapshot(url, text)
      this.persist(routineId, url, (t) => ({ ...t, lastCheckedAt: checkedAt, lastHash: hash }))
      return
    }
    const previous = this.loadSnapshot(url)
    const context: TriggerRunContext = {
      source: 'url',
      title: `网页变化 · ${safeHost(url)}`,
      body: previous == null ? noSnapshotSummary(url, checkedAt, text) : summarizePageChange(url, checkedAt, diffPageText(previous, text)),
    }
    const fired = (this.deps.fire ?? ((key, ctx) => taskTriggerManager.fireTrigger(key, 'url', ctx)))(`routine:${routineId}`, context)
    if (fired) {
      // The change has been handed to a run: advance the detector and keep
      // this text as the next diff's base.
      this.saveSnapshot(url, text)
      this.persist(routineId, url, (t) => ({ ...t, lastCheckedAt: checkedAt, lastHash: hash, lastChangedAt: checkedAt }))
    } else {
      // Not fired (overlap): keep the OLD hash and snapshot so the change is
      // detected again after the running task settles; only the check clock
      // moves so the retry waits a full interval instead of every tick.
      this.persist(routineId, url, (t) => ({ ...t, lastCheckedAt: checkedAt }))
    }
  }

  /** Fetch with manual redirects: every hop is SSRF-checked before it is
   *  requested (`redirect: 'follow'` would hand the redirect target to
   *  undici unchecked). Non-HTML/text bodies are skipped, not errors. */
  private async fetchPageText(url: string): Promise<FetchResult> {
    const fetchImpl = this.deps.fetchImpl ?? fetch
    const isPrivate = this.deps.isPrivateHost ?? isPrivateHost
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      let current = url
      let res: Response | null = null
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const target = new URL(current)
        if (await isPrivate(target.hostname)) throw new Error(`refused private address: ${target.hostname}`)
        res = await fetchImpl(current, { redirect: 'manual', signal: controller.signal, headers: { 'user-agent': USER_AGENT, accept: ACCEPT } })
        const loc = res.headers.get('location')
        if (res.status >= 300 && res.status < 400 && loc) {
          void res.body?.cancel()
          current = new URL(loc, current).href
          if (hop === MAX_REDIRECTS) throw new Error('too many redirects')
          continue
        }
        break
      }
      if (!res) throw new Error('no response')
      if (!res.ok) {
        void res.body?.cancel()
        throw new Error(`HTTP ${res.status}`)
      }
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (!/^text\//.test(contentType) && !/json|xml|xhtml|javascript/.test(contentType)) {
        void res.body?.cancel()
        return { skipped: true, reason: `non-text content-type: ${contentType || 'unknown'}` }
      }
      if (!res.body) return { text: '' }
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_BODY_BYTES) {
          controller.abort()
          throw new Error('page too large')
        }
        chunks.push(value)
      }
      const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)))
      return { text: extractPageText(bytes.toString('utf-8')) }
    } finally {
      clearTimeout(timer)
    }
  }

  private persist(routineId: string, url: string, patch: (t: RoutineUrlTrigger) => RoutineUrlTrigger): void {
    try {
      const fresh = (this.deps.getRoutine ?? ((id) => routineStore.get(id)))(routineId)
      if (!fresh?.triggers) return
      let changed = false
      const triggers = fresh.triggers.map((t) => {
        if (t.type !== 'url' || t.url !== url) return t
        changed = true
        return patch(t)
      })
      if (!changed) return
      ;(this.deps.updateRoutine ?? ((id, p) => routineStore.update(id, p)))(routineId, { triggers })
    } catch (err) {
      this.log(`persist failed for ${routineId} (${url}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private saveSnapshot(url: string, text: string): void {
    try {
      mkdirSync(SNAPSHOT_DIR, { recursive: true })
      writeFileSync(snapshotPath(url), text, 'utf-8')
    } catch (err) {
      this.log(`snapshot write failed for ${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private loadSnapshot(url: string): string | null {
    try {
      return readFileSync(snapshotPath(url), 'utf-8')
    } catch {
      return null
    }
  }

  private log(message: string): void {
    (this.deps.log ?? ((m) => console.warn(`[UrlTriggers] ${m}`)))(message)
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function noSnapshotSummary(url: string, changedAt: string, text: string): string {
  const excerpt = text.length > NO_SNAPSHOT_EXCERPT_CHARS ? `${text.slice(0, NO_SNAPSHOT_EXCERPT_CHARS)}…` : text
  return [
    `监控的网页内容发生了变化：${url}`,
    `变化时间：${changedAt}`,
    '没有保存旧版快照，无法逐句对比。当前页面的文本开头如下：',
    excerpt || '（页面未提取到文本）',
  ].join('\n')
}

export const urlTriggerManager = new UrlTriggerManager()
