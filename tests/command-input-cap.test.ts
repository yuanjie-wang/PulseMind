// Slash-command prompt templates can exceed the 4K user-input cap (OpenSpec
// commands are ~4-6KB). They must reach the model intact, but only for the
// expanded command turn — plain user input and follow-up turns keep the cap.

import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-command-cap-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { setHost } = await import('../src/renderer/src/agent/host')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
import { MAX_USER_INPUT_CHARS } from '../src/renderer/src/agent/engine/engine-constants'

import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'
import type { TextBlock } from '../src/renderer/src/types/agent'

setHost(new Proxy({}, { get: () => () => Promise.resolve([] as unknown[]) }) as never)

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')

function makeEngine(): InstanceType<typeof AgentEngine> {
  return new AgentEngine({
    apiKey: 'test-key', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 1024,
    myName: 'tester', soul: '', yourName: 'user',
    adapter: {} as never,
    toolManager: new ToolManager() as never, skillManager: new SkillManager() as never,
    conversationId: 'conv_command_input_cap',
  } as unknown as AgentEngineOptions)
}

function userText(engine: InstanceType<typeof AgentEngine>, index: number): string {
  const msg = engine.messages.filter((m) => m.role === 'user')[index]
  return (msg.contentBlocks[0] as TextBlock).text
}

describe('command templates bypass MAX_USER_INPUT_CHARS for one turn', () => {
  it('plain input is still clipped to the 4K cap', async () => {
    const engine = makeEngine()
    const loop = vi.spyOn(engine, 'continueLoop').mockResolvedValue(undefined)
    try {
      await engine.startLoop('a'.repeat(MAX_USER_INPUT_CHARS + 500))
      expect(userText(engine, 0).length).toBe(MAX_USER_INPUT_CHARS)
    } finally {
      loop.mockRestore()
    }
  })

  it('an expanded prompt command longer than 4K reaches the model intact, then the exemption is consumed', async () => {
    const engine = makeEngine()
    const loop = vi.spyOn(engine, 'continueLoop').mockResolvedValue(undefined)
    try {
      const template = 't'.repeat(MAX_USER_INPUT_CHARS + 225)
      engine.setTurnAllowsOverInputCap(true)
      await engine.startLoop(template)
      expect(userText(engine, 0).length).toBe(template.length)

      // The next ordinary send must not inherit the exemption.
      await engine.startLoop('b'.repeat(MAX_USER_INPUT_CHARS + 500))
      expect(userText(engine, 1).length).toBe(MAX_USER_INPUT_CHARS)
    } finally {
      loop.mockRestore()
    }
  })

  it('wiring: controller stages the exemption for prompt commands before startLoop, and the IPC dispatch reaches the engine', () => {
    const ctrl = read('src/renderer/src/hooks/useChatController.ts')
    const bypassIdx = ctrl.indexOf('engineHandle.setTurnAllowsOverInputCap(true)')
    const loopIdx = ctrl.indexOf('engineHandle.startLoop(content')
    expect(bypassIdx).toBeGreaterThan(-1)
    expect(loopIdx).toBeGreaterThan(-1)
    expect(bypassIdx).toBeLessThan(loopIdx)
    expect(ctrl).toContain("activeCommand?.kind === 'prompt'")

    expect(read('src/renderer/src/hooks/useConversationEngine.ts')).toContain("'setTurnAllowsOverInputCap'")
    expect(read('src/main/agent/session-manager.ts')).toContain("case 'setTurnAllowsOverInputCap'")
    expect(read('src/renderer/src/agent/AgentEngine.ts')).toContain('!allowOverInputCap && userMessage.length > MAX_USER_INPUT_CHARS')
  })
})
