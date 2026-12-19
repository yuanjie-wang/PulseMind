// 2026-12-15 用户报告：回合运行中突然冒出一批「待执行」tool 行，下一拍又整批
// 消失，每个工具轮重复一次。根因：buildSegments 的 streamingToolAccum 按 id
// 跨渲染累积流式 tool_use 块，清账时机是宿主的 `!isStreaming` effect——而自动
// 派发路径整回合不停在 'streaming'（普通工具批从不把 agentStatus 落到
// 'executing'，见 execution-flow.handleToolUseResponse），isStreaming 在整个
// 回合内不翻 false，上一轮已提交的块就以镜像里的陈旧克隆（status 冻结在
// 'pending'、参数可能截到一半）留在账本里，被下一轮的直播尾重播成一批幽灵
// 「待执行」行——该轮 commit 的同一拍又整批消失。
//
// 钉子：buildSegments 必须把账本收敛到 streamingBlocks（引擎按当前请求全量
// 重建的集合）——不在其中的条目按定义是上一轮或另一条会话的残留；同轮之内
// id 恒在集合里，累积行为不变。
import { describe, expect, it } from 'vitest'
import { buildSegments, type Segment } from '../src/renderer/src/components/chat/message-segments'
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../src/renderer/src/types/agent'

const user = (id: string, text: string): AgentMessage => ({
  role: 'user',
  id,
  createdAt: '2026-12-15T00:00:00.000Z',
  contentBlocks: [{ type: 'text', text }],
})
const assistant = (id: string, ...blocks: ContentBlock[]): AgentMessage => ({
  role: 'assistant',
  id,
  createdAt: '2026-12-15T00:00:01.000Z',
  contentBlocks: blocks,
})
const toolUse = (id: string, file: string, status?: string): ToolUseBlock =>
  ({ type: 'tool_use', id, name: 'read', input: { file_path: file }, ...(status ? { status } : {}) }) as ToolUseBlock

/** The live tail's tool ids: blocks inside a 'streaming-exec' slice. */
const liveToolIds = (segs: readonly Segment[]): Set<string> => {
  const ids = new Set<string>()
  for (const seg of segs) {
    if (seg.type !== 'execution') continue
    for (const m of seg.msgs) {
      if (m.id !== 'streaming-exec') continue
      for (const b of m.contentBlocks) if (b.type === 'tool_use') ids.add(b.id)
    }
  }
  return ids
}

/** The committed exec slices' tool ids: blocks inside a `<msgId>__exec` slice. */
const settledToolIds = (segs: readonly Segment[]): Set<string> => {
  const ids = new Set<string>()
  for (const seg of segs) {
    if (seg.type !== 'execution') continue
    for (const m of seg.msgs) {
      if (!m.id.endsWith('__exec')) continue
      for (const b of m.contentBlocks) if (b.type === 'tool_use') ids.add(b.id)
    }
  }
  return ids
}

describe('the streaming tool accumulator follows the live round', () => {
  it('a finished round\'s blocks never replay as the next round\'s live tail (ghost 待执行 rows)', () => {
    const accum = new Map<string, ToolUseBlock>()
    const messages: AgentMessage[] = [user('m1', '改一下导出面板')]
    const build = (streamingBlocks: ContentBlock[], msgs: AgentMessage[]): Segment[] =>
      buildSegments({ messages: msgs, isStreaming: true, streamingBlocks, cached: [], streamingToolAccum: accum })

    // Round one streams two tool calls (the screenshot's pending batch)…
    build([toolUse('tu_1', 'a.ts', 'pending'), toolUse('tu_2', 'b.css', 'pending')], messages)
    expect([...liveToolIds(build([toolUse('tu_1', 'a.ts', 'pending'), toolUse('tu_2', 'b.css', 'pending')], messages))].sort())
      .toEqual(['tu_1', 'tu_2'])

    // …and commits while the turn keeps 'streaming' (the auto-dispatch reality:
    // agentStatus never parks on 'executing' for a plain read batch). The
    // engine empties streamingBlocks at the commit (stream-runner).
    const committed = assistant('m2', toolUse('tu_1', 'a.ts', 'completed'), toolUse('tu_2', 'b.css', 'completed'))
    const afterCommit = build([], [...messages, committed])
    expect(settledToolIds(afterCommit)).toEqual(new Set(['tu_1', 'tu_2']))
    expect(liveToolIds(afterCommit).size).toBe(0)

    // Round two streams ONE new call: the live tail must show exactly that —
    // not tu_1/tu_2 again as frozen 'pending' clones.
    const roundTwo = build([toolUse('tu_3', 'c.ts', 'pending')], [...messages, committed])
    expect(liveToolIds(roundTwo)).toEqual(new Set(['tu_3']))
    // …while the committed transcript keeps round one's calls with real status.
    expect(settledToolIds(roundTwo)).toEqual(new Set(['tu_1', 'tu_2']))
  })

  it('within one round the accumulation still merges per-delta chunks', () => {
    const accum = new Map<string, ToolUseBlock>()
    const messages: AgentMessage[] = [user('m1', '读一下')]
    const build = (streamingBlocks: ContentBlock[]): Segment[] =>
      buildSegments({ messages, isStreaming: true, streamingBlocks, cached: [], streamingToolAccum: accum })

    build([toolUse('tu_1', 'a.ts', 'pending')])
    const both = build([toolUse('tu_1', 'a.ts', 'pending'), toolUse('tu_2', 'b.css', 'pending')])
    expect(liveToolIds(both)).toEqual(new Set(['tu_1', 'tu_2']))
  })

  it('the turn ending (isStreaming false) clears the ledger outright', () => {
    const accum = new Map<string, ToolUseBlock>([['stale', toolUse('stale', 'x.ts', 'pending')]])
    buildSegments({ messages: [], isStreaming: false, streamingBlocks: [], cached: [], streamingToolAccum: accum })
    expect(accum.size).toBe(0)
  })

  it('another conversation\'s live blocks do not survive a conversation swap under the mounted view', () => {
    // ChatView persists across conversation switches (no per-conversation key);
    // switching INTO a mid-stream turn must not replay the previous
    // conversation's live blocks in the new one's tail.
    const accum = new Map<string, ToolUseBlock>([['other-1', toolUse('other-1', 'a.ts', 'pending')]])
    const segs = buildSegments({
      messages: [user('m1', '另一条会话的问题')],
      isStreaming: true,
      streamingBlocks: [toolUse('mine-1', 'b.ts', 'pending')],
      cached: [],
      streamingToolAccum: accum,
    })
    expect(liveToolIds(segs)).toEqual(new Set(['mine-1']))
  })
})
