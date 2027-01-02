import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildSegments, createLiveKeys, matchSegment } from '../src/renderer/src/components/chat/message-segments'
import { hasLatexSyntax } from '../src/renderer/src/components/chat/lazy-latex'
import { trimMapLRU } from '../src/main/agent/session-manager'
import { toolInstructions } from '../src/renderer/src/tools/tool-instructions'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')
const readJson = <T = Record<string, unknown>>(rel: string): T => JSON.parse(read(rel)) as T

function msg(id: string, role: 'user' | 'assistant', contentBlocks: ContentBlock[]): AgentMessage {
  return { id, role, content: '', createdAt: '2026-12-08T00:00:00.000Z', contentBlocks }
}

describe('#1 buildSegments streaming prefix cache & O(k) matchSegment', () => {
  it('reuses single-segment object identity across streaming ticks when messages array is unchanged', () => {
    const messages: AgentMessage[] = [
      msg('m1', 'user', [{ type: 'text', text: 'hello' }]),
      msg('m2', 'assistant', [{ type: 'text', text: 'world' }]),
    ]
    const liveKeys = createLiveKeys()
    const accum = new Map()
    const tick1 = buildSegments({
      messages,
      isStreaming: true,
      streamingBlocks: [{ type: 'text', text: 'a' }],
      cached: [],
      streamingToolAccum: accum,
      liveKeys,
    })
    const tick2 = buildSegments({
      messages,
      isStreaming: true,
      streamingBlocks: [{ type: 'text', text: 'ab' }],
      cached: tick1,
      streamingToolAccum: accum,
      liveKeys,
    })
    expect(tick2[0]).toBe(tick1[0])
    expect(tick2[1]).toBe(tick1[1])
    expect(tick2[2]).not.toBe(tick1[2])
  })

  it('matchSegment detects tool_use status changes accurately across many blocks', () => {
    const makeBlocks = (statusForLast: string): ContentBlock[] =>
      Array.from({ length: 20 }, (_, i) => ({
        type: 'tool_use' as const,
        id: `tu_${i}`,
        name: 'ask_user',
        input: {},
        status: i === 19 ? statusForLast : 'completed',
      })) as ContentBlock[]
    const a = { type: 'single' as const, msg: msg('m_a', 'assistant', makeBlocks('pending')) }
    const bSame = { type: 'single' as const, msg: msg('m_a', 'assistant', makeBlocks('pending')) }
    const bChanged = { type: 'single' as const, msg: msg('m_a', 'assistant', makeBlocks('completed')) }
    expect(matchSegment(a, bSame)).toBe(true)
    expect(matchSegment(a, bChanged)).toBe(false)
  })
})

describe('#2 sidebar & AppLayout streaming re-render isolation', () => {
  it('memoizes sidebarConversations projection and wraps sidebar/layout components in React.memo', () => {
    const app = read('src/renderer/src/App.tsx')
    expect(app).toContain('const sidebarConversations = useMemo(')
    expect(app).toContain('conversations={sidebarConversations}')
    expect(read('src/renderer/src/components/layout/ConversationSidebar.tsx')).toContain('export default React.memo(ConversationSidebar)')
    expect(read('src/renderer/src/components/layout/ConversationRows.tsx')).toContain('export default React.memo(ConversationRows)')
    expect(read('src/renderer/src/components/layout/ConversationRows.tsx')).toContain('useMemo(() => [...conversations].sort(byPinnedThenRecency)')
    expect(read('src/renderer/src/components/layout/AppLayout.tsx')).toContain('export default React.memo(AppLayout)')
  })
})

describe('#3 lazy perfTime label avoids serialization when gate is off', () => {
  it('never evaluates label factory when perf gate is disabled', async () => {
    const prev = process.env.PM_PERF
    delete process.env.PM_PERF
    vi.resetModules()
    vi.doMock('electron', () => ({ app: { isPackaged: false } }))
    vi.doMock('../src/main/storage/settings-store', () => ({ settingsStore: { get: vi.fn(async () => ({})) } }))
    try {
      // Simulate non-Electron vitest environment (app.isPackaged undefined)
      vi.doMock('electron', () => ({ app: {} }))
      const { perfTime } = await import('../src/main/perf/perf-log')
      const labelFn = vi.fn(() => 'expensive')
      const res = perfTime(labelFn, () => 42)
      expect(res).toBe(42)
      expect(labelFn).not.toHaveBeenCalled()
    } finally {
      if (prev !== undefined) process.env.PM_PERF = prev
      vi.doUnmock('electron')
      vi.doUnmock('../src/main/storage/settings-store')
    }
  })

  it('saveConversation passes a lazy label factory', () => {
    const convDb = read('src/main/storage/conversation.db.ts')
    expect(convDb).toMatch(/perfTime\(\s*\(\)\s*=>\s*`saveConversation/)
  })
})

describe('#4 HTTP error message dump is gated and truncated', () => {
  it('gates error body message logging behind isLlmDumpEnabled() and caps preview length', () => {
    const proxy = read('src/main/ipc/api-proxy.handler.ts')
    expect(proxy).toContain('if (await isLlmDumpEnabled())')
    expect(proxy).toContain('raw.slice(0, 200)')
  })
})

describe('#5 TranscriptView content-visibility, fresh-set cap, and LRU map trim', () => {
  it('trimMapLRU evicts only oldest entries instead of clearing the whole map', () => {
    const map = new Map<string, number>()
    for (let i = 0; i < 10; i++) map.set(`k${i}`, i)
    trimMapLRU(map, 8, 5)
    expect(map.size).toBe(5)
    expect(map.has('k0')).toBe(false)
    expect(map.has('k4')).toBe(false)
    expect(map.has('k5')).toBe(true)
    expect(map.has('k9')).toBe(true)
  })

  it('wires trimMapLRU in session-manager, contentVisibility in TranscriptView, and MAX_FRESH_KEYS cap', () => {
    const sm = read('src/main/agent/session-manager.ts')
    expect(sm).toContain('trimMapLRU(registry, 4000, 3500)')
    expect(sm).not.toContain('if (registry.size > 4000) registry.clear()')
    expect(read('src/renderer/src/components/chat/TranscriptView.tsx')).toContain("contentVisibility: 'auto'")
    expect(read('src/renderer/src/components/chat/use-segment-entrance.ts')).toContain('MAX_FRESH_KEYS')
  })
})

describe('#6 startup critical path & memories_fts guard', () => {
  it('only backfills memories_fts when table did not exist or forceRebuild is set', () => {
    const db = read('src/main/storage/database.ts')
    expect(db).toContain("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'")
    expect(db).toContain('if (!existed || forceRebuild)')
  })

  it('defers non-critical disk/DB sweeps until after createWindow()', () => {
    const main = read('src/main/index.ts')
    const createWinAt = main.indexOf('createWindow()')
    expect(createWinAt).toBeGreaterThan(0)
    expect(main.indexOf('hardenDataDirPermissions()')).toBeGreaterThan(createWinAt)
    expect(main.indexOf('expireOldBackups()')).toBeGreaterThan(createWinAt)
    expect(main.indexOf('cleanupAsrTmpInstalls()')).toBeGreaterThan(createWinAt)
    expect(main.indexOf('runDeferredDbMaintenance()')).toBeGreaterThan(createWinAt)
  })
})

describe('#7 lazy heavy main-process requires (html-to-pptx & undici)', () => {
  it('loads html-to-pptx and undici lazily rather than at startup', () => {
    const exp = read('src/main/services/office-export.ts')
    expect(exp).not.toMatch(/^import .*html-to-pptx/m)
    expect(exp).toContain("await import('../office-export/html-to-pptx')")

    const proxy = read('src/main/utils/proxy.ts')
    expect(proxy).not.toMatch(/^import\s+\{[^}]*\bProxyAgent\b[^}]*\}\s+from\s+['"]undici['"]/m)
    expect(proxy).toContain("await import('undici')")
  })
})

describe('#8 lazy KaTeX & minified extension content script', () => {
  it('hasLatexSyntax detects math delimiters accurately and skips plain prose', () => {
    expect(hasLatexSyntax('')).toBe(false)
    expect(hasLatexSyntax('Hello world, 100% plain markdown.')).toBe(false)
    expect(hasLatexSyntax('Inline math $E=mc^2$ here')).toBe(true)
    expect(hasLatexSyntax('Display \\[a^2 + b^2 = c^2\\]')).toBe(true)
    expect(hasLatexSyntax('Inline \\(x + y\\)')).toBe(true)
  })

  it('no renderer component statically imports @ant-design/x-markdown/plugins/Latex', () => {
    const files = [
      'src/renderer/src/components/chat/assistant-markdown.tsx',
      'src/renderer/src/components/chat/FileRefChip.tsx',
      'src/renderer/src/components/chat/StreamingBlockPreview.tsx',
      'src/renderer/src/components/chat/MessageGroup.tsx',
      'src/renderer/src/components/preview/MarkdownPreview.tsx',
    ]
    for (const f of files) {
      expect(read(f), f).not.toContain('@ant-design/x-markdown/plugins/Latex')
    }
  })

  it('minifies extension bundles by default unless DEBUG is set', () => {
    const buildExt = read('scripts/build-extension.js')
    expect(buildExt).toContain('minify: !process.env.DEBUG')
  })
})

describe('#9 concurrent MCP & webfetch batch dispatch + #10 protocol floor budget', () => {
  it('dispatches non-gated MCP and webfetch calls concurrently via Promise.all', () => {
    const flow = read('src/renderer/src/agent/engine/execution-flow.ts')
    expect(flow).toContain('Promise.all(mcpTools.map((t) => this.engine.toolExecutor.execMCPTool(t)))')
    // 加速三刀 B（2027-01-01）：webfetch 进预执行族——派发先 settle 已重放的
    // id，fresh 名单照旧 Promise.all 并发（并发语义不变）。
    expect(flow).toContain('Promise.all(webfetchTools.filter(t => !settledFetches.has(t.id)).map((t) => this.engine.toolExecutor.execWebFetch(t)))')
  })

  it('keeps create_plan and todo_write manuals compact while preserving core protocol contracts', async () => {
    expect(Buffer.byteLength(toolInstructions.create_plan, 'utf-8')).toBeLessThan(1900)
    expect(Buffer.byteLength(toolInstructions.todo_write, 'utf-8')).toBeLessThan(2100)
    const { BUILT_IN_TOOLS } = await import('../src/renderer/src/tools/built-in-tools')
    const advance = BUILT_IN_TOOLS.find((d) => d.name === 'advance_plan')!
    expect(advance.instructions).toBeUndefined()
    expect(advance.description).toContain('do NOT report')
  })
})

describe('#11 MCP shutdown sweep & #12 SQLite hygiene', () => {
  it('wires serverManager.stopAll() in before-quit and exposes stopAll on MCPServerManager', () => {
    expect(read('src/main/mcp/MCPServerManager.ts')).toContain('async stopAll(): Promise<void>')
    expect(read('src/main/index.ts')).toContain('serverManager.stopAll()')
  })

  it('maintains message_count triggers and runs WAL/optimize maintenance', () => {
    const db = read('src/main/storage/database.ts')
    expect(db).toContain('trg_messages_after_insert')
    expect(db).toContain('trg_messages_after_delete')
    expect(db).toContain("wal_checkpoint(TRUNCATE)")
    expect(db).toContain("db.pragma('optimize')")
    expect(read('src/main/storage/conversation.db.ts')).toContain('COALESCE(c.message_count, 0) AS message_count')
    expect(read('src/main/index.ts')).toContain('runDbMaintenance()')
  })
})

describe('#13 build hygiene & packaging tail cuts', () => {
  it('isolates tsc -b outDir away from out/ and cleans stale out/ subdirs before esbuild', () => {
    for (const cfg of ['tsconfig.node.json', 'tsconfig.web.json', 'tsconfig.extension.json']) {
      const parsed = readJson<{ compilerOptions: { outDir: string } }>(cfg)
      expect(parsed.compilerOptions.outDir, cfg).toBe('./.cache/tsbuild')
    }
    const buildJs = read('scripts/build.js')
    expect(buildJs).toContain("rmSync(dir, { recursive: true, force: true })")
    expect(buildJs).toContain("'highlight.js'")
  })

  it('moves highlight.js to devDependencies and adds packaging exclusions', () => {
    const pkg = readJson<{ dependencies: Record<string, string>; devDependencies: Record<string, string>; build: { files: string[] } }>('package.json')
    expect(pkg.dependencies['highlight.js']).toBeUndefined()
    expect(pkg.devDependencies['highlight.js']).toBeTruthy()
    const files: string[] = pkg.build.files
    for (const pat of [
      '!out/extension/**',
      '!out/shared/**',
      '!out/preview-picker/**',
      '!out/**/*.d.ts',
      '!node_modules/pdf-parse-tt-message-gone/test/**',
      '!node_modules/fluent-ffmpeg/doc/**',
      '!node_modules/fluent-ffmpeg/tools/**',
    ]) {
      expect(files).toContain(pat)
    }
  })
})

describe('#14 renderer crash-reload restores last active conversation', () => {
  it('arms one-shot recovery on crash and leaves normal launches at null', async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({
      ipcMain: { on: vi.fn(), handle: vi.fn() },
      shell: {},
      BrowserWindow: { fromWebContents: vi.fn() },
      app: {},
    }))
    try {
      const {
        recordActiveConversation,
        armCrashRecovery,
        consumeCrashRecovery,
        clearCrashRecoveryState,
      } = await import('../src/main/ipc/app.handler')

      const wcId = 9001
      clearCrashRecoveryState(wcId)
      expect(consumeCrashRecovery(wcId)).toBeNull()

      recordActiveConversation(wcId, 'conv_live_123')
      // Normal launch without crash still returns null
      expect(consumeCrashRecovery(wcId)).toBeNull()

      // Crash arms one-shot recovery
      expect(armCrashRecovery(wcId)).toBe('conv_live_123')
      expect(consumeCrashRecovery(wcId)).toBe('conv_live_123')
      // Second read returns null (one-shot)
      expect(consumeCrashRecovery(wcId)).toBeNull()

      clearCrashRecoveryState(wcId)
      expect(armCrashRecovery(wcId)).toBeNull()
    } finally {
      vi.doUnmock('electron')
    }
  })

  it('wires crash recovery across main, preload, and App.tsx', () => {
    expect(read('src/main/index.ts')).toContain('armCrashRecovery(wc.id)')
    expect(read('src/preload/index.ts')).toContain('consumeCrashRecoveryConversation')
    expect(read('src/renderer/src/App.tsx')).toContain('consumeCrashRecoveryConversation')
    expect(read('src/renderer/src/App.tsx')).toContain('setActiveConversation')
  })
})
