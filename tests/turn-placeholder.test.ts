/**
 * 空窗期占位（2026-11-28 user report）：刚发送消息、模型首个 token 还没到时，
 * 转录里只有用户自己的消息——徽章「执行中，已运行 X」的数字在走，但屏幕上
 * 没有任何「正在等模型」的痕迹，看起来像卡住了。现行契约：
 *   - 判据唯一在 `liveTurnAwaitingFirstOutput`（本轮尚无任何 assistant 输出，或末尾是
 *     已结算的 ask_user 卡——2026-12-22 答完提问续跑同属空窗，混合批尚有未结算
 *     兄弟工具除外）；
 *   - 渲染只在 ChatBody 的徽章块内，排在时长徽章**上方**，行式与 segment
 *     收起头逐项一致（34px 行、14×14 loading 圆环、13px/22px muted）；
 *   - 上方是执行段时，徽章块用负上外边距抵消段的 8px 下边距——段→徽章与
 *     占位行→徽章是同一距离（紧贴）；
 *   - 回合收口（`turnElapsedMs` 变 null）时徽章不硬切：读数镜面 `shownMs` 冻住
 *     最后一句，opacity 走到 0 后再卸载（TURN_BADGE_FADE_MS，与 CentersPage 的
 *     导入进度条同一套 linger 语义）；
 *   - 自动重试用它自己的横幅当占位；
 *   - 引擎被用户按住（手动停止 / 审批 / 提问 / 扩展等待）不是空窗（2026-11-28
 *     五刀）：停止是冻结不是收口，`turnMs` 故意存活，判据因此自己排掉
 *     `isWaitingOnUserStatus`；徽章文案同步换「已暂停，已运行 X」；占位行不硬删，
 *     opacity + 高度（34 → 0）一起走 TURN_BADGE_FADE_MS，下方「任务已暂停」
 *     卡片平滑跟进而不是突然上跳一格；
 *   - 被首个输出替代时相反（2026-11-30，user「由 segment 替代时会有抖动的过程」）：
 *     新的 segment/assistant 行与占位行同高，两者同帧换位（不 linger、不塌高）——
 *     留着淡出就是两行叠加 34px，徽章先被顶下去再浮回来，读作抖动；
 *   - 两个 locale 都有文案。
 */
import { describe, expect, it } from 'vitest'
import { buildSegments, liveTurnAwaitingFirstOutput, type Segment } from '../src/renderer/src/components/chat/message-segments'
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../src/renderer/src/types/agent'
import { readFileSync } from 'node:fs'

let seq = 0
const msg = (role: 'user' | 'assistant', contentBlocks: ContentBlock[]): AgentMessage => ({
  id: `p${++seq}`,
  role,
  contentBlocks,
  createdAt: '2026-11-28T00:00:00.000Z',
})

const text = (t: string): ContentBlock => ({ type: 'text', text: t })
const tool = (id: string, name = 'write', status: ToolUseBlock['status'] = 'pending'): ToolUseBlock => ({
  type: 'tool_use',
  id,
  name,
  input: {},
  status,
})

const NO_ACCUM = new Map()
const build = (messages: AgentMessage[], streamingBlocks: ContentBlock[] = []): Segment[] =>
  buildSegments({ messages, isStreaming: streamingBlocks.length > 0, streamingBlocks, cached: [], streamingToolAccum: NO_ACCUM })

describe('liveTurnAwaitingFirstOutput (the send → first-token gap)', () => {
  it('a lone user send is the gap', () => {
    expect(liveTurnAwaitingFirstOutput(build([msg('user', [text('你好')])]))).toBe(true)
  })

  it('nothing at all is not a gap (no turn in flight to describe)', () => {
    expect(liveTurnAwaitingFirstOutput([])).toBe(false)
  })

  it('committed tool activity closes the gap', () => {
    const segs = build([msg('user', [text('go')]), msg('assistant', [tool('t1')]), msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])])
    expect(segs.map((s) => s.type)).toEqual(['single', 'execution'])
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(false)
  })

  it('streaming thinking closes it too (the execution group is already on screen)', () => {
    expect(liveTurnAwaitingFirstOutput(build([msg('user', [text('go')])], [{ type: 'thinking', thinking: 'reasoning…' }]))).toBe(false)
  })

  it('streaming text closes it', () => {
    expect(liveTurnAwaitingFirstOutput(build([msg('user', [text('go')])], [text('答')]))).toBe(false)
  })

  it('a mid-stream steer re-opens it: the new user message is the tail', () => {
    // 引擎把转向文本当普通 user 消息追加（同一回合内的新回合起点），从它开始
    // 确实什么都还没产出——占位重新出现是正确的，不是误报。
    const segs = build([
      msg('user', [text('第一个问题')]),
      msg('assistant', [tool('t1')]),
      msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
      msg('user', [text('换个方向')]),
    ])
    expect(segs[segs.length - 1].type).toBe('single')
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(true)
  })

  it('settled history followed by a fresh send: only the fresh turn is the gap', () => {
    const segs = build([msg('user', [text('q1')]), msg('assistant', [text('a1')]), msg('user', [text('q2')])])
    expect(segs.map((s) => s.type)).toEqual(['single', 'single', 'single'])
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(true)
  })

  it('a windowed slice that lost the turn start answers false (it has output on screen)', () => {
    // PAGE_SIZE 截窗后切片可能从 assistant 段开始——此时看不到本轮起点，
    // 判据不猜，直接按「已有内容」处理，占位不出现。
    const segs = build([msg('user', [text('q1')]), msg('assistant', [text('a1')])])
    expect(segs.map((s) => s.type)).toEqual(['single', 'single'])
    expect(liveTurnAwaitingFirstOutput(segs.slice(-1))).toBe(false)
  })

  it('an ask_user card after the send is output, not a gap', () => {
    const segs = build([msg('user', [text('go')]), msg('assistant', [tool('a1', 'ask_user')])])
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(false)
  })

  it('an ANSWERED ask_user card re-opens the gap (same wait as a new send)', () => {
    // 2026-12-22 user report: 答完 ask_user 后要显示「正在思考中，请稍候...」。
    // The answer appends a tool_result that groupMessages drops (no pending
    // execution), so the tail is the settled __ask single — the engine is now
    // driving the next LLM round with no new user bubble.
    const segs = build([
      msg('user', [text('go')]),
      msg('assistant', [tool('a1', 'ask_user', 'completed')]),
      msg('user', [{ type: 'tool_result', tool_use_id: 'a1', content: 'cron 表达式' }]),
    ])
    expect(segs.map((s) => s.type)).toEqual(['single', 'single'])
    expect(segs[segs.length - 1].msg.id.endsWith('__ask')).toBe(true)
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(true)
  })

  it('a rejected/skipped ask_user card also counts as settled', () => {
    const segs = build([msg('user', [text('go')]), msg('assistant', [tool('a1', 'ask_user', 'rejected')])])
    expect(liveTurnAwaitingFirstOutput(segs)).toBe(true)
  })

  it('a two-question ask batch only re-opens once EVERY question is settled', () => {
    const partial = build([
      msg('user', [text('go')]),
      msg('assistant', [tool('a1', 'ask_user', 'completed'), tool('a2', 'ask_user', 'queued')]),
    ])
    expect(liveTurnAwaitingFirstOutput(partial)).toBe(false)
    const all = build([
      msg('user', [text('go')]),
      msg('assistant', [tool('a1', 'ask_user', 'completed'), tool('a2', 'ask_user', 'completed')]),
    ])
    expect(liveTurnAwaitingFirstOutput(all)).toBe(true)
  })

  it('mixed batch: a settled ask next to an unsettled sibling tool is NOT the gap', () => {
    // ask_user + a held/running tool from one assistant message: groupMessages
    // flushes the sibling as an execution slice before the __ask single. The
    // turn is parked on the sibling (approval / running), not thinking.
    const held = build([
      msg('user', [text('问一下再跑')]),
      msg('assistant', [tool('a1', 'ask_user', 'completed'), tool('t1', 'exec', 'pending')]),
    ])
    expect(held.map((s) => s.type)).toEqual(['single', 'execution', 'single'])
    expect(liveTurnAwaitingFirstOutput(held)).toBe(false)
    const settled = build([
      msg('user', [text('问一下再跑')]),
      msg('assistant', [tool('a1', 'ask_user', 'completed'), tool('t1', 'exec', 'completed')]),
    ])
    expect(liveTurnAwaitingFirstOutput(settled)).toBe(true)
  })

  it('the next round’s streaming output closes the answered-ask gap again', () => {
    const messages = [msg('user', [text('go')]), msg('assistant', [tool('a1', 'ask_user', 'completed')])]
    expect(liveTurnAwaitingFirstOutput(build(messages))).toBe(true)
    expect(liveTurnAwaitingFirstOutput(build(messages, [text('答')]))).toBe(false)
    expect(liveTurnAwaitingFirstOutput(build(messages, [{ type: 'thinking', thinking: 'reasoning…' }]))).toBe(false)
  })

  it('a trailing orphan tool_result (no pending execution) is not a gap either', () => {
    expect(liveTurnAwaitingFirstOutput(build([msg('user', [{ type: 'tool_result', tool_use_id: 'gone', content: 'ok' }])]))).toBe(false)
  })
})

describe('ChatBody wiring (2026-11-28)', () => {
  const body = readFileSync(new URL('../src/renderer/src/components/chat/ChatBody.tsx', import.meta.url), 'utf8')

  it('renders the placeholder from the shared predicate, gated on a live turn', () => {
    expect(body).toContain('liveTurnAwaitingFirstOutput(renderedSegments)')
    expect(body).toMatch(/turnElapsedMs != null[\s\S]{0,120}liveTurnAwaitingFirstOutput/)
    // 自动重试有自己的横幅，不叠加第二行提示。
    expect(body).toContain("agentStatus.status !== 'retrying'")
  })

  it('a user-parked turn is not a "thinking" gap (2026-11-28 五刀)', () => {
    // user「手动停止后【正在思考中，请稍候】还在，让人以为任务没停」：停止是冻结
    // 不是收口（turnMs 故意存活），所以判据必须自己排掉等待态，不能只看 prop。
    expect(body).toContain('const parkedOnUser = isWaitingOnUserStatus(agentStatus.status)')
    expect(body).toMatch(/turnElapsedMs != null && !parkedOnUser[\s\S]{0,80}liveTurnAwaitingFirstOutput/)
    // 徽章文案同步换口径：冻结的时钟配「执行中」是第三处谎话。
    expect(body).toContain("t(parkedOnUser ? 'chatView.turnElapsedPaused' : 'chatView.turnElapsed'")
  })

  it('the placeholder sits ABOVE the elapsed badge, in the same column', () => {
    const badge = body.indexOf('data-pm-turn-elapsed')
    const placeholder = body.indexOf('data-pm-turn-placeholder')
    const spacer = body.indexOf('data-pm-composer-spacer')
    expect(spacer).toBeGreaterThan(-1)
    expect(badge).toBeGreaterThan(spacer)
    // 2026-11-28 二刀 user「应该在执行时长的上方」——先「我在等」，再「等了多久」。
    expect(placeholder).toBeGreaterThan(spacer)
    expect(placeholder).toBeLessThan(badge)
  })

  it('the placeholder row is the segment header recipe, spinner included', () => {
    const placeholder = body.indexOf('data-pm-turn-placeholder')
    const badge = body.indexOf('data-pm-turn-elapsed')
    const block = body.slice(placeholder, badge)
    // 行式：34px 行高 / 0 10px 内边距，与 ExecutionSegment 收起头逐项一致。
    // 五刀起高度带退场分支（34 → 0），静止态仍是 34。
    expect(block).toContain('height: placeholderFading ? 0 : 34')
    expect(block).toContain("padding: '0 10px'")
    expect(block).toContain("display: 'flex'")
    // loading 图标：同款 14×14 圆环（two-tone 边框 + pulsemind-spin + 6px 右距）。
    expect(block).toContain('width: 14')
    expect(block).toContain('height: 14')
    expect(block).toContain('2px solid var(--pm-border-soft)')
    expect(block).toContain("borderTopColor: 'var(--pm-ink)'")
    expect(block).toContain('pulsemind-spin 1s linear infinite')
    expect(block).toContain('marginRight: 6')
    // 文本行式：13px / 22px / muted / fade-in，长文案省略不换行。
    expect(block).toContain('fontSize: 13')
    expect(block).toContain("lineHeight: '22px'")
    expect(block).toContain('var(--pm-text-muted)')
    expect(block).toContain('pulsemind-fade-in')
    expect(block).toContain("textOverflow: 'ellipsis'")
  })

  it('the execution-segment bracket is pulled flush against the badge, same as the placeholder row', () => {
    // 2026-11-28 三刀 user「这两行的间距很棒，需要将【execution segment】和
    // 徽章的间距也调整为这个距离」：占位行与徽章行是两条紧贴的 34px 行（间距
    // 0），所以「上方是执行段」时徽章也要紧贴——段根自带 8px 上下边距（经
    // SegmentBlock 塌出），用等值的负上外边距抵掉、上内边距归零。数字同源：
    // 从 ExecutionSegment 读，两边漂移即红。
    const seg = readFileSync(new URL('../src/renderer/src/components/chat/ExecutionSegment.tsx', import.meta.url), 'utf8')
    const segMargin = /margin: '(\d+)px 0'/.exec(seg)
    expect(segMargin).not.toBeNull()
    expect(body).toContain(`margin: prevIsExecutionSegment ? '-${segMargin![1]}px auto 0' : '0 auto'`)
    expect(body).toContain("padding: prevIsExecutionSegment ? '0 24px 4px' : '10px 24px 4px'")
  })

  it('the badge lingers and fades instead of vanishing when the turn settles (2026-11-28 四刀)', () => {
    // user「「执行中，已运行 X」消失时要带过渡动画」：收口那一帧 `turnElapsedMs`
    // 直接变 null，按 prop 门控就是硬切。契约 = 读数镜面 `shownMs` 冻住最后一句，
    // opacity 走到 0 后再卸载；同一套 linger 语义见 CentersPage 的导入进度条。
    expect(body).toMatch(/const TURN_BADGE_FADE_MS = \d+/)
    expect(body).toContain('useState<number | null>(turnElapsedMs ?? null)')
    expect(body).toContain('setShownMs(turnElapsedMs)')
    expect(body).toContain('setTimeout(() => setShownMs(null), TURN_BADGE_FADE_MS)')
    expect(body).toContain('clearTimeout(timer)')
    expect(body).toContain('const badgeMs = turnElapsedMs ?? shownMs')
    expect(body).toContain('const badgeFading = turnElapsedMs == null && shownMs != null')
    // 渲染面：门开在镜面上（prop 只剩 null 时它还有值），wrapper 带
    // opacity/transition，淡出期间不吃点击。
    expect(body).toContain('{badgeMs != null && (')
    expect(body).toContain('opacity: badgeFading ? 0 : 1')
    expect(body).toContain('transition: `opacity ${TURN_BADGE_FADE_MS}ms ease`')
    expect(body).toContain("pointerEvents: badgeFading ? 'none' : undefined")
    // 读数画的是冻结值（`badgeMs`），淡出期间不能变成空串。
    expect(body).toContain('formatDurationHms(badgeMs, locale)')
    // 负扫：徽章块不得再按 prop 门控——那正是硬切的写法。
    expect(body).not.toContain('{turnElapsedMs != null && (')
  })

  it('the placeholder fades and collapses instead of yanking the stop prompt up (2026-11-28 五刀)', () => {
    // 停止后「任务已暂停」卡片就在徽章块下方；占位行若同帧硬删，卡片会突然上跳
    // 34px。契约与徽章的 linger 同源：镜面 `shownPlaceholder` 让行留在场上，
    // opacity 与高度走同一条 transition，计时器到点才真卸载。
    expect(body).toContain('useState(awaitingFirstOutput)')
    expect(body).toContain('setShownPlaceholder(true)')
    expect(body).toContain('setTimeout(() => setShownPlaceholder(false), TURN_BADGE_FADE_MS)')
    expect(body).toContain('const placeholderFading = !awaitingFirstOutput && shownPlaceholder && !placeholderHandedOff')
    // 渲染面：门开在镜面上（判据已关时行还在），淡出期间两轴同时收。
    expect(body).toContain('{renderPlaceholder && (')
    expect(body).toContain('opacity: placeholderFading ? 0 : 1')
    expect(body).toContain('transition: `opacity ${TURN_BADGE_FADE_MS}ms ease, height ${TURN_BADGE_FADE_MS}ms ease`')
    expect(body).not.toContain('{awaitingFirstOutput && (')
  })

  it('arriving output swaps the row out in the same commit — no double occupancy (2026-11-30)', () => {
    // user「由 segment 替代时会有抖动的过程」：首个 token 那一帧上方已经长出新的
    // segment/assistant 行，占位行若还留着收高 260ms，徽章就被顶下再浮回来。
    // 「换位」（有替代行）与「收场」（停住/收口/重试，没有替代行）必须分叉。
    // 2026-12-30 prettier 收成单行（行宽装得下），钉表达式语义不再钉换行位置。
    expect(body).toContain(
      "const placeholderHandedOff = !awaitingFirstOutput && turnElapsedMs != null && !parkedOnUser && agentStatus.status !== 'retrying'",
    )
    expect(body).toContain('const renderPlaceholder = awaitingFirstOutput || (shownPlaceholder && !placeholderHandedOff)')
    // 换位臂不排计时器：镜面立即清零（渲染门同帧已关，行不会多留一帧）。
    expect(body).toMatch(/if \(placeholderHandedOff\) \{\s*setShownPlaceholder\(false\)\s*return\s*\}/)
    // 正扫：五刀那套 linger 仍在（停住/收口/重试还要靠它）。
    expect(body).toContain('setTimeout(() => setShownPlaceholder(false), TURN_BADGE_FADE_MS)')
    // 负扫：渲染门不得退回「镜面在场就画」——那正是双占位的写法。
    expect(body).not.toContain('(awaitingFirstOutput || shownPlaceholder) && (')
  })

  it('both locales carry the placeholder copy', () => {
    for (const locale of ['zh', 'en']) {
      const src = readFileSync(new URL(`../src/renderer/src/i18n/locales/${locale}.ts`, import.meta.url), 'utf8')
      expect(src).toMatch(/turnThinking: '[^']+'/)
      // 五刀：暂停口径两 locale 同源，别只在中文里有。
      expect(src).toMatch(/turnElapsedPaused: '[^']*\{\{time\}\}[^']*'/)
    }
    // 2026-11-30 user 指定文案带省略号。
    const zh = readFileSync(new URL('../src/renderer/src/i18n/locales/zh.ts', import.meta.url), 'utf8')
    expect(zh).toContain("turnThinking: '正在思考中，请稍候...'")
    expect(body).toContain("t('chatView.turnThinking')")
  })
})
