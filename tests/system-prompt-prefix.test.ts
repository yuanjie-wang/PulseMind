import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSystemPrompt } from '../src/renderer/src/agent/system-prompt-builder'
import { openaiAdapter } from '../src/renderer/src/llm/OpenAIAdapter'
import { anthropicAdapter } from '../src/renderer/src/llm/AnthropicAdapter'
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'

// ── Test doubles ──────────────────────────────────────────────────────
//
// The contract under test is byte-level: DeepSeek matches a prompt prefix from
// token 0 and renders `system → tools → messages`, so the system prompt sits in
// front of the tool schemas AND the whole conversation. One volatile byte in it
// re-bills everything behind it, which is what these tests pin down.

const opts = (patch: Partial<AgentEngineOptions> = {}): AgentEngineOptions =>
  ({
    apiKey: null,
    baseURL: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    maxTokens: 4096,
    myName: 'Yuanjie',
    soul: 'terse, technical',
    yourName: 'Pulse',
    locale: 'zh',
    adapter: {} as AgentEngineOptions['adapter'],
    toolManager: undefined as unknown as AgentEngineOptions['toolManager'],
    skillManager: undefined as unknown as AgentEngineOptions['skillManager'],
    ...patch,
  }) as AgentEngineOptions

const userMsg = (text: string) => ({
  id: 'u1',
  role: 'user' as const,
  contentBlocks: [{ type: 'text' as const, text }],
  createdAt: '2026-09-15T00:00:00.000Z',
})

const memoryStub = (context: string) =>
  ({ getManualMemoryContext: async () => context }) as unknown as AgentEngineOptions['memoryManager']

/** Minimal Plan shape — only the fields the v2 plan section reads (PLAN-plan-dag). */
const plan = (mode: string, stepDone: boolean) =>
  ({
    objective: 'ship the cache work',
    mode,
    completed: false,
    version: 2,
    nodes: [
      { id: 'n1', description: 'measure', status: 'completed', dependsOn: [] },
      { id: 'n2', description: 'refactor', status: stepDone ? 'completed' : 'pending', dependsOn: ['n1'] },
    ],
  }) as never

afterEach(() => vi.useRealTimers())

// ── The invariant core ────────────────────────────────────────────────

describe('invariant core', () => {
  it('is byte-identical when the clock, plan and page all move (one shared memory snapshot)', async () => {
    // The memory context now rides the core — byte-stable via the manager's
    // double 3h TTL — so the invariance claim is: one SHARED snapshot does not
    // move when per-turn / per-conversation state does.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T06:00:00.000Z'))
    const sharedMemory = memoryStub('# Memory Context\n- a fact')
    const first = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/tmp/ws-a', memoryManager: sharedMemory }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    vi.setSystemTime(new Date('2026-09-15T09:31:00.000Z'))
    const second = await buildSystemPrompt({
      opts: opts({
        workspaceDir: '/tmp/ws-a',
        memoryManager: sharedMemory,
        pageContext: { url: 'https://example.test/a', title: 'Example' },
      }),
      messages: [userMsg('hello')],
      plan: plan('delegated', true),
    })

    // The whole point: nothing above may differ, or the tools + history behind
    // this prompt are re-billed on every turn.
    expect(second.systemPrompt).toBe(first.systemPrompt)
  })

  it('carries no clock or workspace; standing context lives in the leading session-context message', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T06:00:00.000Z'))
    const { systemPrompt, sessionContext } = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/tmp/ws-a', memoryManager: memoryStub('# Memory Context\n- SECRET_FACT') }),
      messages: [userMsg('hello')],
      plan: null,
    })

    expect(systemPrompt).not.toMatch(/\d{4}-\d{2}-\d{2}/) // no date anywhere
    // 2026-12-20: the workspace rides the LEADING request-scoped message, not
    // the system prompt — system + tools stay byte-identical across workspaces.
    expect(systemPrompt).not.toContain('/tmp/ws-a')
    expect(sessionContext).toContain('/tmp/ws-a')
    // 2026-09-26 contract flip: the memory context IS in the core now (3h
    // snapshot) — this assertion pins the new shape against a silent revert.
    expect(systemPrompt).toContain('SECRET_FACT')
  })

  it('stays identical across conversations AND workspaces; only the leading session context differs', async () => {
    // Same workspace → one warm prefix across conversations. A DIFFERENT
    // workspace shares the exact same system prompt + tools (the expensive
    // shared prefix); its workspace/project block rides the leading
    // <session-context> message instead.
    const a = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/Users/x/project-one' }),
      messages: [userMsg('do A')],
      plan: null,
    })
    const same = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/Users/x/project-one' }),
      messages: [userMsg('do B')],
      plan: plan('auto', true),
    })
    const other = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/Users/x/project-two' }),
      messages: [userMsg('do C')],
      plan: null,
    })
    expect(same.systemPrompt).toBe(a.systemPrompt)
    expect(other.systemPrompt).toBe(a.systemPrompt)
    expect(other.sessionContext).not.toBe(a.sessionContext)
    expect(other.sessionContext).toContain('/Users/x/project-two')
    expect(a.sessionContext).not.toContain('/Users/x/project-two')
  })

  it('wires the same system prompt and tool schemas across workspaces; only the leading session-context differs', async () => {
    const tool = { name: 'read', description: 'Read a file', input_schema: { type: 'object', properties: {} } } as never
    const build = async (workspaceDir: string) => {
      const built = await buildSystemPrompt({
        opts: opts({ workspaceDir }),
        messages: [userMsg('do work')],
        plan: null,
      })
      const ctx = built.sessionContext
      const state = built.stateBlock
      const messages = [
        ...(ctx ? [{ id: 'ctx', role: 'user' as const, contentBlocks: [{ type: 'text' as const, text: ctx }], createdAt: '2026-09-15T00:00:00.000Z' }] : []),
        userMsg('do work'),
        ...(state ? [{ id: 'state', role: 'user' as const, contentBlocks: [{ type: 'text' as const, text: state }], createdAt: '2026-09-15T00:00:00.000Z' }] : []),
      ]
      const openai = openaiAdapter.buildRequest('https://api.deepseek.com/v1', 'k', {
        model: 'deepseek-flash', maxTokens: 4096, messages, tools: [tool], systemPrompt: built.systemPrompt, stream: true,
      }).body as { messages: Array<{ role: string; content: unknown }>; tools: unknown }
      const anthropic = anthropicAdapter.buildRequest('https://api.anthropic.com', 'k', {
        model: 'claude', maxTokens: 4096, messages, tools: [tool], systemPrompt: built.systemPrompt, stream: true,
        transientTailMessage: state !== null,
      }).body as { messages: Array<{ role: string; content: unknown }>; system: unknown; tools: unknown }
      return { built, openai, anthropic }
    }

    const a = await build('/Users/x/project-one')
    const b = await build('/Users/x/project-two')

    // Same toolset: system message + tool schemas are the shared cached prefix.
    expect(a.openai.messages[0]).toEqual(b.openai.messages[0])
    expect(a.openai.tools).toEqual(b.openai.tools)
    expect(a.anthropic.system).toEqual(b.anthropic.system)
    expect(a.anthropic.tools).toEqual(b.anthropic.tools)

    // The workspace only moves in the leading session-context message.
    expect(a.openai.messages[1].content).toContain('/Users/x/project-one')
    expect(b.openai.messages[1].content).toContain('/Users/x/project-two')
    expect(a.openai.messages[1].content).not.toBe(b.openai.messages[1].content)

    // The Anthropic sliding tail marker still points at the last PERSISTED
    // message (skipping the transient state tail and the leading context).
    expect(a.anthropic.messages[1].content).toEqual([{ type: 'text', text: 'do work', cache_control: { type: 'ephemeral' } }])
    expect(a.anthropic.messages[0].content).toBe(a.built.sessionContext)
    expect(JSON.stringify(a.anthropic.messages[0])).not.toContain('cache_control')
    expect(JSON.stringify(a.anthropic.messages[2])).not.toContain('cache_control')
  })

  it('engine prepends the session-context message before persisted history, state block still last', () => {
    const src = readFileSync(join(process.cwd(), 'src/renderer/src/agent/AgentEngine.ts'), 'utf8')
    expect(src).toContain(`const requestMessages: AgentMessage[] = [
      ...(sessionContext ? [sessionContext] : []),
      ...finalMessages,
      ...(stateBlock ? [stateBlock] : []),
    ]`)
    expect(src).toContain('const wireMessages = await this.ensureImageData(requestMessages)')
    expect(src).toContain('transientTailMessage: stateBlock !== null')
  })

  it('keeps the tool-call contract and explains where session state lives', () => {
    return buildSystemPrompt({ opts: opts(), messages: [userMsg('hi')], plan: null }).then(({ systemPrompt }) => {
      expect(systemPrompt).toContain('## Tool Call Format')
      expect(systemPrompt).toContain('## Compressed Tool Results')
      expect(systemPrompt).toContain('## Local Knowledge & Memory')
      expect(systemPrompt).toContain('<session-state>')
      // The state block is request-scoped and never persisted — the notice must
      // not tell the model to look for earlier blocks in history (none exist).
      expect(systemPrompt).toContain('request-scoped and never persisted into the conversation history')
      expect(systemPrompt).not.toContain('earlier blocks in the history')
    })
  })
})

// ── The per-turn state block ──────────────────────────────────────────

describe('session state block', () => {
  it('carries the volatile values instead', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T06:00:00.000Z'))
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({
        workspaceDir: '/tmp/ws-a',
        memoryManager: memoryStub('# Memory Context\n## Extracted Memories\n- SECRET_FACT'),
        pageContext: { url: 'https://example.test/a', title: 'Example Page' },
      }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    expect(stateBlock).toBeTruthy()
    expect(stateBlock).toContain('<session-state>')
    // Memory left the block for the frozen core (2026-09-26); the workspace and
    // the standing project block followed it (2026-12-06). The volatile tail
    // carries only genuinely per-turn values.
    expect(stateBlock).not.toContain('SECRET_FACT')
    expect(stateBlock).not.toContain('/tmp/ws-a')
    expect(stateBlock).toContain('https://example.test/a')
    expect(stateBlock).toContain('Objective: "ship the cache work"')
    expect(stateBlock).toContain('2026-09-15')
  })

  it('ends with the clock, so a tool loop reuses everything above it', async () => {
    // Within one turn the block is re-sent on every iteration; the cache can only
    // reuse it up to the first differing byte, so the always-changing clock has to
    // be the last thing in it.
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({
        workspaceDir: '/tmp/ws-a',
        memoryManager: memoryStub('# Memory Context\n- stable-ish'),
        pageContext: { url: 'https://example.test/a', title: 'Example Page' },
      }),
      messages: [userMsg('tune the perf of this')],
      plan: plan('auto', false),
    })

    const block = stateBlock as string
    const clockAt = block.indexOf('## Current Date')
    expect(clockAt).toBeGreaterThan(-1)
    for (const section of ['## Current Plan', '## Current Page', 'https://example.test/a']) {
      expect(block.indexOf(section)).toBeGreaterThan(-1)
      expect(block.indexOf(section)).toBeLessThan(clockAt)
    }
    // The workspace is standing context now — it must NOT re-bill in the tail.
    expect(block).not.toContain('## Workspace')
    // Nothing but the closing tag may follow the clock.
    expect(block.slice(clockAt)).toMatch(/^## Current Date[\s\S]*<\/session-state>$/)
  })

  it('carries the per-turn capability hints without touching the user message; 经验 hint 已退役（M4）', async () => {
    const hint = () => opts()
    const msgs = [userMsg('tune the perf of this')]
    const { stateBlock, systemPrompt } = await buildSystemPrompt({ opts: hint(), messages: msgs, plan: null })

    // 经验=记忆页：trigger hint 不再注入（经验检索走 memory_search 的静态协议节）
    expect(stateBlock).not.toContain('<experience>')
    expect(stateBlock).not.toContain('Possible experiences')
    expect(systemPrompt).not.toContain('perf-tuning')
    // The hint used to be appended to the last user message in the API copy, which
    // mutated history and vanished once a tool result added a text-less user
    // message. It now rides the state block, so the message itself stays pristine.
    expect((msgs[0].contentBlocks[0] as { text: string }).text).toBe('tune the perf of this')
  })

  it('is omitted entirely for spawned sub-agents, which bring their own prompt', async () => {
    const { systemPrompt, stateBlock } = await buildSystemPrompt({
      opts: opts({ workspaceDir: '/tmp/ws-a', memoryManager: memoryStub('- SECRET_FACT') }),
      spawnSystemPrompt: 'You are a focused worker.',
      spawnSystemPromptAppendix: 'Skills: none.',
      messages: [userMsg('sub-task')],
      plan: plan('auto', false),
    })

    expect(stateBlock).toBeNull()
    expect(systemPrompt).toBe('You are a focused worker.\n\nSkills: none.')
  })
})

// ── K9: the knowledge-count line (PLAN-knowledge-groups R3) ───────────
//
// The knowledge section's acceptance had no test: the section lived in
// buildStateBlock with nothing pinning WHERE it lives. The cache contract makes
// that load-bearing — the count line moves per turn-cycle but rarely per turn,
// so it rides the state block (re-sent, unpersisted); if it ever migrates into
// the frozen core, EVERY conversation's prefix is re-billed and, worse, stale
// counts are baked into the cached identity.

const knowledgeStatsStub = (stats: { total: number; compiled: number; wikiFileCount: number } | null) =>
  ({ getStats: async () => stats }) as unknown as AgentEngineOptions['knowledgeManager']

describe('knowledge count line (K9, state block only)', () => {
  it('rides the state block when the base is non-empty, before the clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T06:00:00.000Z'))
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({ knowledgeManager: knowledgeStatsStub({ total: 3, compiled: 2, wikiFileCount: 13 }) }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    const block = stateBlock as string
    expect(block).toContain('知识库：3 个源（2 已编译），wiki 13 页')
    expect(block).toContain('## Knowledge Base')  // state block 的统计节（标题未随 core 协议节更名）
    // Cache reuse inside a tool loop runs up to the first differing byte, so the
    // always-changing clock must stay AFTER the (rarely-moving) knowledge line.
    expect(block.indexOf('## Knowledge Base')).toBeLessThan(block.indexOf('## Current Date'))
  })

  it('never leaks into the invariant core (moving it there must fail this test)', async () => {
    const { systemPrompt, stateBlock } = await buildSystemPrompt({
      opts: opts({ knowledgeManager: knowledgeStatsStub({ total: 3, compiled: 2, wikiFileCount: 13 }) }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    expect(systemPrompt).not.toContain('知识库：')
    // The core DOES carry the static hint (a different '## Knowledge Base'
    // heading, present since before K9) — only the count line is forbidden.
    expect(systemPrompt).toContain('## Local Knowledge & Memory')
    expect(stateBlock).toContain('知识库：')
  })

  it('is omitted entirely when the base is empty', async () => {
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({ knowledgeManager: knowledgeStatsStub({ total: 0, compiled: 0, wikiFileCount: 0 }) }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    expect(stateBlock).not.toContain('知识库：')
    expect(stateBlock).not.toContain('## Local Knowledge & Memory')  // core 协议节名不得泄漏进 state block
  })
})

describe('scoped knowledge count line (G6)', () => {
  it('an @知识库 turn counts (and names) only its scope', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T06:00:00.000Z'))
    const scopedStub = {
      getStats: async (baseId?: string | null) =>
        baseId === 'kb_x'
          ? { total: 2, compiled: 2, wikiFileCount: 3 }
          : { total: 9, compiled: 5, wikiFileCount: 13 },
    } as unknown as AgentEngineOptions['knowledgeManager']
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({ knowledgeBaseScope: { id: 'kb_x', name: '项目X' }, knowledgeManager: scopedStub }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })

    const block = stateBlock as string
    expect(block).toContain('知识库：@项目X · 2 个源（2 已编译），wiki 3 页')
    expect(block).not.toContain('9 个源')
  })

  it('an unscoped turn keeps the plain count line (no @)', async () => {
    const { stateBlock } = await buildSystemPrompt({
      opts: opts({ knowledgeManager: knowledgeStatsStub({ total: 3, compiled: 2, wikiFileCount: 13 }) }),
      messages: [userMsg('hello')],
      plan: plan('auto', false),
    })
    expect(stateBlock).toContain('知识库：3 个源')
    expect(stateBlock).not.toContain('@')
  })
})
