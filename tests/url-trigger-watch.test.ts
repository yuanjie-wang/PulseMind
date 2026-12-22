// 网址触发器轮询器（2026-12-22 主动工作（一））与写门归一的 url 分支。
// The real UrlTriggerManager against injected neighbours — a scripted fetch, a
// routine held in a closure, a recording fire door — so no network, no
// database and no scheduler are involved. What is pinned is the poller's
// discipline: baseline first, fire on a changed hash only, keep the old hash
// when the fire was refused, advance the check clock on every outcome.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// 必须先于被测模块的导入：url-watch 在模块加载时就按 HOME 算出快照目录
// （DATA_DIR = ~/.pulsemind）。static import 会被提升到这条赋值之前，所以
// 被测类在 beforeAll 里动态导入（routine-triggers.test.ts 同款）。
const home = mkdtempSync(join(tmpdir(), 'pulsemind-url-watch-'))
process.env.HOME = home

// The manager's default dependencies pull the routine store (better-sqlite3,
// Electron ABI) and the trigger manager (runners); every test injects its own.
vi.mock('../src/main/storage/routine-store', () => ({
  routineStore: { list: () => [], get: () => null, update: () => null },
}))
vi.mock('../src/main/task/task-triggers', () => ({
  taskTriggerManager: { fireTrigger: () => false },
}))

import { normalizeTriggers } from '../src/main/storage/task-config-normalize'
import type { Routine, RoutineUrlTrigger } from '../src/shared/types/routine'
import type { TriggerRunContext } from '../src/shared/types/trigger-context'

type UrlTriggerManagerClass = typeof import('../src/main/task/url-watch').UrlTriggerManager
let UrlTriggerManager: UrlTriggerManagerClass

beforeAll(async () => {
  ;({ UrlTriggerManager } = await import('../src/main/task/url-watch'))
})

const T0 = Date.parse('2026-12-22T01:00:00.000Z')
const URL = 'https://example.com/price'
const SNAPSHOT_DIR = join(home, '.pulsemind', 'cache', 'url-watch')

interface Script {
  html?: string
  status?: number
  contentType?: string
  /** Called per redirect hop with that hop's hostname. */
  isPrivate?: (hostname: string) => boolean
  redirects?: Record<string, string>
  fire?: boolean
}

interface Harness {
  manager: UrlTriggerManager
  fired: Array<{ key: string; context: TriggerRunContext }>
  logs: string[]
  updates: Array<RoutineUrlTrigger | undefined>
  fetches: string[]
  routine: () => Routine
  setRoutine: (next: Routine) => void
  setClock: (ms: number) => void
  /** Wait until every check started by the last tick has settled. */
  settle: (expectedUpdates: number) => Promise<void>
}

function harness(script: Script = {}): Harness {
  let clock = T0
  let routine: Routine = {
    id: 'r1', name: '盯价格', description: '', prompt: 'p', enabled: true, createdAt: '', updatedAt: '',
    triggers: [{ type: 'url', url: URL, intervalMinutes: 15 }],
  }
  const fired: Harness['fired'] = []
  const logs: string[] = []
  const updates: Harness['updates'] = []
  const fetches: string[] = []
  const manager = new UrlTriggerManager({
    fetchImpl: (async (input: RequestInfo | URL) => {
      const target = String(input)
      fetches.push(target)
      const location = script.redirects?.[target]
      if (location) return new Response(null, { status: 302, headers: { location } })
      return new Response(script.html ?? '<html><body><p>价格 100 元</p></body></html>', {
        status: script.status ?? 200,
        headers: { 'content-type': script.contentType ?? 'text/html' },
      })
    }) as unknown as typeof fetch,
    now: () => clock,
    listRoutines: () => [routine],    getRoutine: () => routine,
    updateRoutine: (_id, patch) => {
      updates.push((patch.triggers ?? undefined)?.find((t): t is RoutineUrlTrigger => t.type === 'url'))
      routine = { ...routine, ...patch } as Routine
      return routine
    },
    fire: (key, context) => {
      fired.push({ key, context })
      return script.fire ?? true
    },
    isPrivateHost: (hostname) => Promise.resolve(script.isPrivate?.(hostname) ?? false),
    log: (message) => { logs.push(message) },
  })
  return {
    manager, fired, logs, updates, fetches,
    routine: () => routine,
    setRoutine: (next) => { routine = next },
    setClock: (ms) => { clock = ms },
    settle: async (expectedUpdates) => {
      const start = Date.now()
      while (updates.length < expectedUpdates) {
        if (Date.now() - start > 5000) throw new Error(`settle() timed out at ${updates.length}/${expectedUpdates}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
  }
}

const urlTriggerOf = (routine: Routine): RoutineUrlTrigger => routine.triggers![0] as RoutineUrlTrigger

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('url trigger write normalizer', () => {
  it('keeps a valid page with a clamped interval and passes the poller state through', () => {
    const out = normalizeTriggers([{ type: 'url', url: ' https://example.com/a ', intervalMinutes: 5, lastHash: 'h', lastCheckedAt: 'c', lastChangedAt: 'x', junk: 1 }])
    expect(out).toEqual([{ type: 'url', url: 'https://example.com/a', intervalMinutes: 15, lastHash: 'h', lastCheckedAt: 'c', lastChangedAt: 'x' }])
  })

  it('drops unusable addresses and an all-invalid list', () => {
    expect(normalizeTriggers([{ type: 'url', url: 'ftp://x' }])).toBeUndefined()
    expect(normalizeTriggers([{ type: 'url', url: 'https://u:p@example.com' }])).toBeUndefined()
    expect(normalizeTriggers([{ type: 'url' }])).toBeUndefined()
    // A valid one survives next to an invalid one; the file/webhook arms are untouched.
    expect(normalizeTriggers([{ type: 'url', url: 'bad' }, { type: 'file', paths: ['/a'] }, { type: 'url', url: 'https://example.com' }])).toEqual([
      { type: 'file', paths: ['/a'] },
      { type: 'url', url: 'https://example.com/', intervalMinutes: 60 },
    ])
  })
})

describe('UrlTriggerManager', () => {
  it('the first check records the baseline and never fires', async () => {
    const h = harness()
    h.manager.tick(T0)
    await h.settle(1)
    expect(h.fetches).toEqual([URL])
    expect(h.fired).toHaveLength(0)
    const trigger = urlTriggerOf(h.routine())
    expect(trigger.lastHash).toMatch(/^[0-9a-f]{64}$/)
    expect(trigger.lastCheckedAt).toBe(new Date(T0).toISOString())
    expect(trigger.lastChangedAt).toBeUndefined()
    // The baseline text is snapshotted for the next diff (one file, keyed by
    // the URL's hash, holding the extracted text).
    expect(readdirSync(SNAPSHOT_DIR)).toEqual([`${createHash('sha256').update(URL, 'utf-8').digest('hex')}.txt`])
    expect(readFileSync(join(SNAPSHOT_DIR, readdirSync(SNAPSHOT_DIR)[0]), 'utf-8')).toBe('价格 100 元')
  })

  it('a due check before the interval does not fetch; after it, unchanged content does not fire', async () => {
    const h = harness()
    h.manager.tick(T0)
    await h.settle(1)
    h.manager.tick(T0 + 30_000)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.fetches).toHaveLength(1)
    expect(h.updates).toHaveLength(1)
    h.setClock(T0 + 16 * 60_000)
    h.manager.tick(T0 + 16 * 60_000)
    await h.settle(2)
    expect(h.fetches).toHaveLength(2)
    expect(h.fired).toHaveLength(0)
    expect(urlTriggerOf(h.routine()).lastChangedAt).toBeUndefined()
  })

  it('changed content fires once with a change summary and advances the detector', async () => {
    const h = harness({ html: '<html><body><p>价格 100 元</p></body></html>' })
    h.manager.tick(T0)
    await h.settle(1)
    // The page changes; the next due check sees it.
    const changed = harness({ html: '<html><body><p>价格 90 元</p><p>今日特价</p></body></html>' })
    changed.setRoutine(h.routine())
    changed.setClock(T0 + 16 * 60_000)
    changed.manager.tick(T0 + 16 * 60_000)
    await changed.settle(1)
    expect(changed.fired).toHaveLength(1)
    const { key, context } = changed.fired[0]
    expect(key).toBe('routine:r1')
    expect(context.source).toBe('url')
    expect(context.title).toBe('网页变化 · example.com')
    expect(context.body).toContain('新增内容：')
    expect(context.body).toContain('今日特价')
    expect(context.body).toContain('删除内容：')
    expect(context.body).toContain('价格 100 元')
    const trigger = urlTriggerOf(changed.routine())
    expect(trigger.lastChangedAt).toBe(new Date(T0 + 16 * 60_000).toISOString())
    // The snapshot now holds the NEW text (the next diff's base).
    const snapshot = readFileSync(join(SNAPSHOT_DIR, `${createHash('sha256').update(URL, 'utf-8').digest('hex')}.txt`), 'utf-8')
    expect(snapshot).toContain('价格 90 元')
  })

  it('a refused fire (overlap) keeps the OLD hash so the change is re-detected later', async () => {
    const h = harness({ html: '<p>old</p>' })
    h.manager.tick(T0)
    await h.settle(1)
    const before = urlTriggerOf(h.routine()).lastHash
    const busy = harness({ html: '<p>new</p>', fire: false })
    busy.setRoutine(h.routine())
    busy.setClock(T0 + 16 * 60_000)
    busy.manager.tick(T0 + 16 * 60_000)
    await busy.settle(1)
    expect(busy.fired).toHaveLength(1) // the door was knocked…
    expect(urlTriggerOf(busy.routine()).lastHash).toBe(before) // …and refused: detector not advanced
    expect(urlTriggerOf(busy.routine()).lastChangedAt).toBeUndefined()
    expect(urlTriggerOf(busy.routine()).lastCheckedAt).toBe(new Date(T0 + 16 * 60_000).toISOString())
  })

  it('a failing page neither fires nor moves the hash; the check clock still advances', async () => {
    const h = harness({ html: '<p>old</p>' })
    h.manager.tick(T0)
    await h.settle(1)
    const before = urlTriggerOf(h.routine()).lastHash
    const down = harness({ status: 500, html: '<p>new</p>' })
    down.setRoutine(h.routine())
    down.setClock(T0 + 16 * 60_000)
    down.manager.tick(T0 + 16 * 60_000)
    await down.settle(1)
    expect(down.fired).toHaveLength(0)
    expect(urlTriggerOf(down.routine()).lastHash).toBe(before)
    expect(urlTriggerOf(down.routine()).lastCheckedAt).toBe(new Date(T0 + 16 * 60_000).toISOString())
    expect(down.logs.some((l) => l.includes('HTTP 500'))).toBe(true)
  })

  it('a non-text page is skipped without touching the hash', async () => {
    const h = harness({ html: '<p>old</p>' })
    h.manager.tick(T0)
    await h.settle(1)
    const before = urlTriggerOf(h.routine()).lastHash
    const pdf = harness({ html: '%PDF-1.4', contentType: 'application/pdf' })
    pdf.setRoutine(h.routine())
    pdf.setClock(T0 + 16 * 60_000)
    pdf.manager.tick(T0 + 16 * 60_000)
    await pdf.settle(1)
    expect(pdf.fired).toHaveLength(0)
    expect(urlTriggerOf(pdf.routine()).lastHash).toBe(before)
    expect(pdf.logs.some((l) => l.includes('non-text'))).toBe(true)
  })

  it('a private address is refused — on the first hop and on a redirect hop', async () => {
    const direct = harness({ isPrivate: (host) => host === '10.0.0.5' })
    direct.setRoutine({ ...direct.routine(), triggers: [{ type: 'url', url: 'https://10.0.0.5/admin', intervalMinutes: 15 }] })
    direct.manager.tick(T0)
    await direct.settle(1)
    expect(direct.fetches).toHaveLength(0) // refused before any request
    expect(direct.logs.some((l) => l.includes('refused private address'))).toBe(true)

    const viaRedirect = harness({
      redirects: { [URL]: 'https://internal.example/' },
      isPrivate: (host) => host === 'internal.example',
    })
    viaRedirect.manager.tick(T0)
    await viaRedirect.settle(1)
    expect(viaRedirect.fetches).toEqual([URL]) // the redirect target was never requested
    expect(viaRedirect.logs.some((l) => l.includes('internal.example'))).toBe(true)
  })

  it('a disabled task is never polled', () => {
    const h = harness()
    h.setRoutine({ ...h.routine(), enabled: false })
    h.manager.tick(T0)
    expect(h.fetches).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('one tick starts at most four checks', async () => {
    const due = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) => ({
      id: `r-${letter}`, name: letter, description: '', prompt: '', enabled: true, createdAt: '', updatedAt: '',
      triggers: [{ type: 'url' as const, url: `https://example.com/${letter}`, intervalMinutes: 15 }],
    }))
    const fetches: string[] = []
    const manager = new UrlTriggerManager({
      fetchImpl: (async (input: RequestInfo | URL) => {
        fetches.push(String(input))
        return new Response('<p>x</p>', { status: 200, headers: { 'content-type': 'text/html' } })
      }) as unknown as typeof fetch,
      now: () => T0,
      listRoutines: () => due,
      getRoutine: (id) => due.find((r) => r.id === id) ?? null,
      updateRoutine: (id, patch) => {
        const index = due.findIndex((r) => r.id === id)
        due[index] = { ...due[index], ...patch } as Routine
        return due[index]
      },
      fire: () => true,
      isPrivateHost: () => Promise.resolve(false),
      log: () => {},
    })
    manager.tick(T0)
    // Checks start synchronously but the first request waits on the SSRF
    // lookup (a promise) — give the tick a beat before counting.
    const start = Date.now()
    while (fetches.length < 4 && Date.now() - start < 5000) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fetches).toHaveLength(4)
  })
})
