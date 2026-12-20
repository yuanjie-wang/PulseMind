// ── Per-iteration runtime overhead (2026-12-05) ───────────────────────────
// The tool loop rebuilds the request several times per turn. Measured on an
// 800-message conversation (scripts/probe-loop-iteration-perf.mjs), three
// costs rode EVERY iteration with no user-visible benefit:
//   D. git subprocess ~22ms (now TTL-cached; call-count pinned in
//      tests/git-context.test.ts)
//   F. `[LLM Request] … bodyLen: JSON.stringify(body).length` + the
//      spawned-agent pretty-print — a 1.4MB transcript stringified (3.07ms)
//      and, for spawns, pretty-printed (10–20ms) just to feed console.log
//   fixed token overhead — estimateTokens(systemPrompt + tools) re-run per
//      iteration even though both are byte-stable across the turn.
// These are source-shape pins: the values they guard are console output and
// memo fields, invisible in any snapshot, so only a negative scan keeps a
// future edit from quietly restoring the cost.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const read = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')

const indexAfter = (src: string, needle: string, from: number): number => {
  const at = src.indexOf(needle, from)
  expect(at, `${needle} not found after offset ${from}`).toBeGreaterThanOrEqual(0)
  return at
}

describe('AgentEngine request diagnostics are DEV-gated', () => {
  const src = read('renderer/src/agent/AgentEngine.ts')

  it('the gate exists and is derived from import.meta.env.DEV (packaged build = off)', () => {
    expect(src).toContain('const DEBUG_REQUEST_LOGS = (() =>')
    expect(src).toContain('Boolean(import.meta.env?.DEV)')
    expect(src).toContain('} catch {\n    return false\n  }')
  })

  it('the spawned-agent full dump and the bodyLen stringify both sit INSIDE the gate', () => {
    const gate = src.indexOf('if (DEBUG_REQUEST_LOGS) {')
    expect(gate).toBeGreaterThanOrEqual(0)
    // Exactly one gate — a second one elsewhere would be dead code, and a
    // console.log outside this block would fire on every iteration again.
    expect(src.split('if (DEBUG_REQUEST_LOGS) {').length - 1).toBe(1)
    const spawned = indexAfter(src, '=== [SpawnedAgent] FULL SYSTEM PROMPT ===', gate)
    const bodyLen = indexAfter(src, "'bodyLen:', JSON.stringify(body).length", gate)
    expect(spawned).toBeGreaterThan(gate)
    expect(bodyLen).toBeGreaterThan(spawned)
    // The pretty-print (the expensive form) lives inside, never before.
    expect(src.indexOf('JSON.stringify(apiMessages, null, 2)')).toBeGreaterThan(gate)
    // And there is no UNGATED bodyLen stringify left anywhere: the only
    // occurrence of this pattern must be the one we just located.
    expect(src.split('JSON.stringify(body).length').length - 1).toBe(1)
  })
})

describe('fixedOverhead memo', () => {
  const src = read('renderer/src/agent/AgentEngine.ts')

  it('re-prices the stable base only when prompt bytes, tool set, or session context change', () => {
    expect(src).toContain('private fixedOverheadCache: { prompt: string; toolsSig: string; sessionContext: string; tokens: number } | null = null')
    expect(src).toContain('cache.prompt === systemPrompt && cache.toolsSig === toolsSig && cache.sessionContext === contextKey')
    expect(src).toContain('const toolsSig = enabledTools.map((t) => `${t.name}:${t.description?.length ?? 0}`).join(\'\\u0000\')')
    expect(src).toContain('const contextKey = sessionContext ?? \'\'')
  })

  it('the state block is still priced fresh on every call', () => {
    expect(src).toContain('return base + (stateBlock ? estimateTokens(stateBlock) : 0)')
  })

  it('the request path calls the memo helper with the live session context and state block', () => {
    expect(src).toContain('this.fixedOverheadOf(systemPrompt, enabledTools, spResult.stateBlock, spResult.sessionContext)')
  })
})

describe('main-host MEMORY.md read cache', () => {
  const src = read('main/agent/main-host.ts')

  it('getMemoryMd serves the cached copy instead of reading the file per call', () => {
    expect(src).toContain('getMemoryMd: () => Promise.resolve(readMemoryMdCached())')
    expect(src).toContain('memoryMdCache.mtimeMs === st.mtimeMs && memoryMdCache.size === st.size')
  })

  it('a write refreshes the cache so the next read is not stale', () => {
    // The save path must not leave the old bytes cached until the mtime moves
    // in the same millisecond (possible on coarse-grained filesystems).
    const saveAt = src.indexOf('saveMemoryMd:')
    expect(saveAt).toBeGreaterThanOrEqual(0)
    const writeAt = indexAfter(src, 'writeFileSync', saveAt)
    const refreshAt = indexAfter(src, 'memoryMdCache =', writeAt)
    expect(refreshAt).toBeGreaterThan(writeAt)
  })
})

describe('api-proxy chunk coalescing', () => {
  const src = read('main/ipc/api-proxy.handler.ts')

  it('every streamed chunk goes through the coalescer', () => {
    expect(src).toContain("import { createChunkCoalescer } from '../llm/stream-chunk-coalescer'")
    expect(src).toContain('onChunk: (text) => chunks.push(text)')
    // One send site, owned by the coalescer. A second direct send of
    // API_STREAM_CHUNK would bypass the window.
    expect(src.split('IPC_CHANNELS.API_STREAM_CHUNK').length - 1).toBe(1)
  })

  it('terminal events flush pending bytes BEFORE they are sent', () => {
    const onError = src.indexOf('onError: (message) => { chunks.flush(); guard(() => webContents.send(IPC_CHANNELS.API_STREAM_ERROR')
    expect(onError).toBeGreaterThanOrEqual(0)
    const retryFlush = src.indexOf('chunks.flush()', src.indexOf('onRetry:'))
    const retrySend = src.indexOf('IPC_CHANNELS.API_STREAM_RETRY', src.indexOf('onRetry:'))
    expect(retryFlush).toBeGreaterThanOrEqual(0)
    expect(retrySend).toBeGreaterThan(retryFlush)
    const done = src.indexOf('onDone: () => { chunks.flush(); guard(() => webContents.send(IPC_CHANNELS.API_STREAM_DONE')
    expect(done).toBeGreaterThanOrEqual(0)
  })

  it('the coalescer is disposed in a finally block (pending dropped, timer cancelled)', () => {
    expect(src).toMatch(/\}\s*finally\s*\{\s*chunks\.dispose\(\)\s*\}/)
  })
})

describe('state-block host-read caches (system-prompt-builder)', () => {
  const src = read('renderer/src/agent/system-prompt-builder.ts')

  it('git section: rendered section cached per cwd with an exported TTL + reset', () => {
    expect(src).toContain('export const GIT_CONTEXT_CACHE_TTL_MS = 3_000')
    expect(src).toContain('export function resetGitContextCache(): void')
    expect(src).toContain('if (host && hit && hit.host === host && now - hit.at < GIT_CONTEXT_CACHE_TTL_MS) return hit.section')
  })

  it('project instructions: 2s cache keyed by workspace with host identity', () => {
    expect(src).toContain('const PROJECT_INSTRUCTIONS_CACHE_TTL_MS = 2_000')
    expect(src).toContain('if (host && hit && hit.host === host && now - hit.at < PROJECT_INSTRUCTIONS_CACHE_TTL_MS) return hit.read')
  })

  it('settings flags: ONE getSettings() call site feeds both consumers', () => {
    // git injection + project commands used to be two independent IPC reads
    // per iteration. A new direct host.getSettings() call would undo it.
    expect(src.split('.getSettings(').length - 1).toBe(1)
    expect(src).toContain('const SETTINGS_SNAPSHOT_TTL_MS = 2_000')
  })

  it('knowledge stats: ONE getStats() call site, behind the 5s cache', () => {
    expect(src.split('.getStats(').length - 1).toBe(1)
    expect(src).toContain('const KNOWLEDGE_STATS_TTL_MS = 5_000')
    expect(src).toContain('await readKnowledgeStatsCached(opts.knowledgeManager, scope ? scope.id : undefined)')
  })
})
