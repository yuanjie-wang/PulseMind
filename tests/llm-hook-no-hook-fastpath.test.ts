// ── llm-request hook fast path (2026-12-21) ─────────────────────────────
// Without a deployed ~/.pulsemind/hooks/llm-request.js the hook can never
// change a request — yet applyLlmRequestHook used to JSON.parse the whole
// multi-MB request body (and read settings) on EVERY loop iteration and every
// HTTP retry attempt before checking whether a hook even exists. The fast
// path returns the original string untouched. Pinned two ways: a spy proves
// JSON.parse is never called with no hook on disk, and a wiring scan keeps
// the `loadHook()` guard ahead of the parse.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applyLlmRequestHook } from '../src/main/llm-hook'

const HOME = process.env.HOME as string
const HOOK_PATH = join(HOME, '.pulsemind', 'hooks', 'llm-request.js')

describe('applyLlmRequestHook fast path when no hook script is deployed', () => {
  it('returns the raw body untouched without JSON.parse', async () => {
    rmSync(HOOK_PATH, { force: true })
    expect(existsSync(HOOK_PATH)).toBe(false)
    const body = JSON.stringify({
      model: 'm',
      messages: Array.from({ length: 50 }, (_, i) => ({ role: 'user', content: '很'.repeat(1000) + i })),
    })
    const headers = { 'x-a': '1' }
    const url = 'https://api.example.com/v1/chat/completions'
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      const result = await applyLlmRequestHook(url, headers, body, { requestId: 'nohook_1' })
      expect(result.body).toBe(body) // same string identity — not parsed/re-stringified
      expect(result.headers).toBe(headers)
      expect(result.url).toBe(url)
      expect(parseSpy).not.toHaveBeenCalled()
    } finally {
      parseSpy.mockRestore()
    }
  })

  it('wiring: loadHook() runs before JSON.parse(body) and early-returns', () => {
    const src = readFileSync(join(__dirname, '../src/main/llm-hook.ts'), 'utf-8')
    const loadIdx = src.indexOf('const hook = loadHook()')
    const parseIdx = src.indexOf('JSON.parse(body)')
    expect(loadIdx).toBeGreaterThan(-1)
    expect(parseIdx).toBeGreaterThan(-1)
    expect(loadIdx).toBeLessThan(parseIdx)
    expect(src.slice(loadIdx, parseIdx)).toMatch(/if \(!hook\) return \{ url, headers, body \}/)
  })
})
