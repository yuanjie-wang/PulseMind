// 自定义斜杠命令的转录展示（2026-12-21）：模型仍读展开后的提示词模板
// （TextBlock.text），而气泡/复制/重发/侧栏预览显示用户输入的原始调用
// （`/review src/a.ts`）。标记是 TextBlock 上的展示专用字段 commandInvocation：
// 适配器逐字段映射 text → 永不上 wire；content_blocks JSON 落库后原样回读。

import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseCommandInvocation } from '../src/shared/chat-commands'
import { agentMessagesToConversation, storedMessagesToAgentMessages } from '../src/renderer/src/utils/message-utils'
import type { AgentMessage, TextBlock } from '../src/renderer/src/types/agent'
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-command-invocation-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { setHost } = await import('../src/renderer/src/agent/host')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')

setHost(new Proxy({}, { get: () => () => Promise.resolve([] as unknown[]) }) as never)

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')

function makeEngine(): InstanceType<typeof AgentEngine> {
  return new AgentEngine({
    apiKey: 'test-key', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 1024,
    myName: 'tester', soul: '', yourName: 'user',
    adapter: {} as never,
    toolManager: new ToolManager() as never, skillManager: new SkillManager() as never,
    conversationId: 'conv_command_invocation',
  } as unknown as AgentEngineOptions)
}

function userBlocks(engine: InstanceType<typeof AgentEngine>, index: number): TextBlock[] {
  const msg = engine.messages.filter((m) => m.role === 'user')[index]
  return msg.contentBlocks.filter((b): b is TextBlock => b.type === 'text')
}

describe('parseCommandInvocation', () => {
  it('splits the literal token from trimmed arguments, including multi-line args and no-arg commands', () => {
    expect(parseCommandInvocation('/review src/a.ts focus')).toEqual({ name: '/review', args: 'src/a.ts focus' })
    expect(parseCommandInvocation('/git:commit   fix login  ')).toEqual({ name: '/git:commit', args: 'fix login' })
    expect(parseCommandInvocation('/init')).toEqual({ name: '/init', args: '' })
    expect(parseCommandInvocation('  /tpl line1\nline2  ')).toEqual({ name: '/tpl', args: 'line1\nline2' })
  })
})

describe('engine attaches commandInvocation (display-only) for one turn', () => {
  it('keeps the expanded prompt in text, attaches the invocation, and clears it for the next send', async () => {
    const engine = makeEngine()
    const loop = vi.spyOn(engine, 'continueLoop').mockResolvedValue(undefined)
    try {
      engine.setTurnCommandInvocation('/review src/a.ts')
      await engine.startLoop('Please review src/a.ts carefully.')
      expect(userBlocks(engine, 0)).toEqual([
        { type: 'text', text: 'Please review src/a.ts carefully.', commandInvocation: '/review src/a.ts' },
      ])

      // One-turn: a plain follow-up carries no invocation marker.
      await engine.startLoop('now check tests')
      expect(userBlocks(engine, 1)).toEqual([{ type: 'text', text: 'now check tests' }])
      expect(userBlocks(engine, 1)[0].commandInvocation).toBeUndefined()
    } finally {
      loop.mockRestore()
    }
  })

  it('consumes the staged invocation on an early-return send too (empty text must not leak it forward)', async () => {
    const engine = makeEngine()
    const loop = vi.spyOn(engine, 'continueLoop').mockResolvedValue(undefined)
    try {
      engine.setTurnCommandInvocation('/review src/a.ts')
      await engine.startLoop('   ')
      await engine.startLoop('ordinary message')
      expect(userBlocks(engine, 0)).toEqual([{ type: 'text', text: 'ordinary message' }])
    } finally {
      loop.mockRestore()
    }
  })
})

describe('persistence prefers the invocation for human-facing content, keeps both in blocks', () => {
  const msg: AgentMessage = {
    id: 'm1', role: 'user', createdAt: '2026-01-01T00:00:00Z',
    contentBlocks: [
      { type: 'text', text: 'Expanded prompt template body', commandInvocation: '/review src/a.ts' },
    ],
  }

  it('content column (sidebar preview / welcome echo / keyword search) uses the invocation', () => {
    const conv = agentMessagesToConversation([msg], 'c1', 'title')
    expect(conv.messages[0].content).toBe('/review src/a.ts')
    expect((conv.messages[0].contentBlocks as TextBlock[])[0]).toEqual({
      type: 'text', text: 'Expanded prompt template body', commandInvocation: '/review src/a.ts',
    })
  })

  it('round-trips the marker through storedMessagesToAgentMessages', () => {
    const conv = agentMessagesToConversation([msg], 'c1', 'title')
    const back = storedMessagesToAgentMessages(conv.messages)
    expect((back[0].contentBlocks[0] as TextBlock).commandInvocation).toBe('/review src/a.ts')
    expect((back[0].contentBlocks[0] as TextBlock).text).toBe('Expanded prompt template body')
  })

  it('leaves ordinary messages unchanged when no invocation is present', () => {
    const plain: AgentMessage = { id: 'm2', role: 'user', createdAt: 't', contentBlocks: [{ type: 'text', text: 'hello' }] }
    expect(agentMessagesToConversation([plain], 'c2', 't').messages[0].content).toBe('hello')
  })
})

describe('wiring: controller → IPC → engine → desktop/extension renderers', () => {
  it('controller stages the invocation before startLoop for /init and prompt commands', () => {
    const ctrl = read('src/renderer/src/hooks/useChatController.ts')
    const stageIdx = ctrl.indexOf('engineHandle.setTurnCommandInvocation(commandInvocation)')
    const loopIdx = ctrl.indexOf('engineHandle.startLoop(content')
    expect(stageIdx).toBeGreaterThan(-1)
    expect(loopIdx).toBeGreaterThan(stageIdx)
    expect(ctrl).toContain("activeCommand?.name === 'init'")
    expect(ctrl).toContain("activeCommand?.kind === 'prompt'")
    expect(ctrl).toContain('? trimmedContent')
  })

  it('the IPC dispatch reaches the engine setter', () => {
    expect(read('src/renderer/src/hooks/useConversationEngine.ts')).toContain("'setTurnCommandInvocation'")
    expect(read('src/main/agent/session-manager.ts')).toContain("case 'setTurnCommandInvocation'")
    expect(read('src/renderer/src/agent/AgentEngine.ts')).toContain('stagedTurnCommandInvocation')
    expect(read('src/renderer/src/agent/AgentEngine.ts')).toContain('? { type: \'text\', text: userMessage, commandInvocation }')
  })

  it('desktop MessageGroup renders the compact chip and copies/resends the invocation', () => {
    const mg = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(mg).toContain('data-command-invocation=""')
    expect(mg).toContain('parseCommandInvocation(invocation)')
    expect(mg).toContain('(b as TextBlock).commandInvocation ?? (b as TextBlock).text')
    expect(mg).toContain('textBlock.commandInvocation')
  })

  it('extension Transcript renders the same compact chip with mirrored styles', () => {
    const tr = read('src/extension/ui/Transcript.tsx')
    expect(tr).toContain('data-command-invocation=""')
    expect(tr).toContain('parseCommandInvocation(invocation)')
    expect(tr).toContain('<CommandInvocation invocation={commandInvocation} />')
    expect(read('src/extension/ui/styles.css')).toContain('.pm-command-invocation')
  })

  it('adapters map text field-explicitly, so the display marker never reaches the wire', () => {
    const anth = read('src/renderer/src/llm/AnthropicAdapter.ts')
    expect(anth).toContain("case 'text':")
    expect(anth).toContain('return { type: \'text\', text: block.text }')
    expect(anth).not.toContain('commandInvocation')
    const openai = read('src/renderer/src/llm/OpenAIAdapter.ts')
    expect(openai).toContain('(b): b is TextBlock => b.type === \'text\'')
    expect(openai).not.toContain('commandInvocation')
  })
})
