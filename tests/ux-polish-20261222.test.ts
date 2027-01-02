// ── UX polish wave 2026-12-22 — nails ──
// 用户裁定「把【一】【二】【五】做了」之后落地的行为，按机制钉住：
//   一  失败可见：重命名/置顶回滚、加载失败态、崩溃页的三个出口
//   二  输入与阅读：仅附件可发送、草稿按会话保留、审批等待解锁、语音空结果提示、
//      回到底部 + 新消息计数、日期分隔线
//   五  一致性：测试连接、密钥/地址去空白、确认文案、日期格式、颜色走主题变量
// 纯逻辑（store / 分类 / 格式化 / 探测）直接驱动；渲染期契约用源码扫描（与仓库
// 其余 wiring 测试同一做法）。jsdom 的 hook 行为在 tests/tail-arrivals.test.ts。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  useInputDraftStore,
  isDraftEmpty,
  type ComposerDraft,
} from '../src/renderer/src/stores/inputDraftStore'
import {
  buildProbeRequest,
  classifyProbeError,
  streamErrorOf,
  probeProvider,
  type ProbeDeps,
} from '../src/renderer/src/llm/provider-probe'
import { newCountLabel } from '../src/renderer/src/components/chat/MessageNavigator'
import {
  localDayKey,
  segmentDayKey,
  opensNewDay,
  dayDividerLabel,
} from '../src/renderer/src/components/chat/day-divider'
import { formatDateTime } from '../src/renderer/src/utils/datetime'
import { crashDiagnosticText } from '../src/renderer/src/components/ErrorBoundary'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const zh = zhDict as unknown as Record<string, any>
const en = enDict as unknown as Record<string, any>

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

// ── 二.1 草稿槽位 ──────────────────────────────────────────────────────────
describe('草稿按会话保留（inputDraftStore）', () => {
  it('写入后可按槽位读回，空草稿不占槽位', () => {
    const store = useInputDraftStore.getState()
    store.clear('c1')
    const draft: ComposerDraft = { text: 'hello', files: ['/tmp/a.png'], folders: [], quotes: [{ id: 1, text: 'q' }] }
    store.write('c1', draft)
    expect(useInputDraftStore.getState().read('c1')).toEqual(draft)
    useInputDraftStore.getState().write('c1', { text: '', files: [], folders: [], quotes: [] })
    expect(useInputDraftStore.getState().read('c1')).toBeUndefined()
    expect(isDraftEmpty(undefined)).toBe(true)
  })

  it('clear 只动指定槽位', () => {
    useInputDraftStore.getState().write('keep', { text: 'x', files: [], folders: [], quotes: [] })
    useInputDraftStore.getState().write('drop', { text: 'y', files: [], folders: [], quotes: [] })
    useInputDraftStore.getState().clear('drop')
    expect(useInputDraftStore.getState().read('drop')).toBeUndefined()
    expect(useInputDraftStore.getState().read('keep')?.text).toBe('x')
    useInputDraftStore.getState().clear('keep')
  })

  it('InputArea：有槽位才挂载恢复、变更写回、发送成功清槽；三处聊天挂载点都传槽位', () => {
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain("draftSlot ? useInputDraftStore.getState().read(draftSlot) : undefined")
    expect(input).toContain('useInputDraftStore.getState().write(draftSlot,')
    expect(input).toContain('useInputDraftStore.getState().clear(draftSlot)')
    // 三个清空点都走 resetComposer（状态 + 槽位一起清）
    expect(input.match(/const clear = resetComposer/g)?.length).toBe(2)
    expect(input).toContain('      resetComposer()\n      return false')
    for (const host of ['src/renderer/src/components/chat/ChatBody.tsx', 'src/renderer/src/components/layout/ChatView.tsx']) {
      expect(read(host).match(/draftSlot=\{conversationId \?\? 'new'\}/g)?.length).toBeGreaterThan(0)
    }
  })
})

// ── 二.2 仅附件可发送 ──────────────────────────────────────────────────────
describe('仅附件、没有文字的消息可发送', () => {
  it('Composer 的发送门认附件：按钮不禁用、send() 放行、空字符串也算一次提交', () => {
    const composer = read('src/renderer/src/components/chat/Composer.tsx')
    expect(composer).toContain('const hasContent = value.trim().length > 0 || hasAttachments === true')
    expect(composer).toContain('const sendDisabled = !isRequesting && (!hasContent || sendBlocked)')
    expect(composer).toContain('    if (!hasContent) return\n    onSubmit(value.trim())')
    expect(composer).toContain("if (typeof val === 'string') send()")
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('hasAttachments={hasAttachments}')
    expect(input).toContain('(inputValue.trim() || hasAttachments)')
  })
})

// ── 二.3 语音：空结果提示、启动中 ─────────────────────────────────────────
describe('语音输入的三个缺口', () => {
  it('整次听写没有转出文字时给出提示；启动中有独立相位并可取消', () => {
    const hook = read('src/renderer/src/components/chat/useVoiceInput.ts')
    expect(hook).toContain("export type VoiceInputPhase = 'idle' | 'starting' | 'recording' | 'transcribing'")
    expect(hook).toContain("setPhaseSafe('starting')")
    expect(hook).toContain('if (cancelledRef.current) {\n        stream.getTracks().forEach((track) => track.stop())')
    expect(hook).toContain("if (!hadText) notify.warning(t('voiceInput.emptyResult'))")
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain("else if (voice.state.phase === 'starting') voice.cancel()")
    expect(input).toContain("t('voiceInput.micCancelTranscribing')")
    for (const dict of [zh, en]) {
      for (const key of ['emptyResult', 'micStarting', 'micCancelTranscribing']) {
        expect(dict.voiceInput[key as keyof typeof dict.voiceInput]).toBeTruthy()
      }
    }
  })
})

// ── 二.4 审批等待 ──────────────────────────────────────────────────────────
describe('等待审批时输入框保持可用 + 待办提示条', () => {
  it('只锁 ask_user（答案必须走提问卡），审批期间回车进暂存队列', () => {
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('const isInputDisabled = isAwaitingInput')
    expect(input).not.toContain('const isInputDisabled = isAwaitingApproval || isAwaitingInput')
  })
  it('提示条在卡片上方的常驻槽里，可点时调用宿主的定位回调；ChatView 把审批条滚到可见处', () => {
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    // 2026-12-30 提问卡可见性门：提问卡在视区内时不出条（ChatView 的
    // IntersectionObserver 算 pendingAskInView）；审批条不受门。
    expect(input).toContain('const hasPendingStrip = isAwaitingApproval || (isAwaitingInput && !pendingAskInView)')
    expect(input).toContain('const hasPersistentAboveCard = !!topSlot || hasStagedStrip || hasPendingStrip')
    expect(input).toContain("data-pending-strip-action=\"\"")
    expect(input).toContain("t('chatView.sender.pendingApproval')")
    const view = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain("querySelectorAll<HTMLElement>('[data-approval-area]')")
    expect(view).toContain('follow.release()\n    target.scrollIntoView({ block: \'center\', behavior: \'smooth\' })')
    expect(read('src/renderer/src/components/chat/ChatBody.tsx')).toContain('onLocatePending={onLocatePending}')
  })
})

// ── 二.5 回到底部 + 新消息计数 ────────────────────────────────────────────
describe('回到底部与新消息计数', () => {
  it('计数徽标：0 不显示、超限显示 99+', () => {
    expect(newCountLabel(undefined)).toBeNull()
    expect(newCountLabel(0)).toBeNull()
    expect(newCountLabel(7)).toBe('7')
    expect(newCountLabel(150)).toBe('99+')
  })
  it('两处转写宿主都挂同一个圆钮并喂同一份到达计数', () => {
    const view = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('useTailArrivals(allSegments.length, awayFromBottom, conversationId)')
    expect(view).toContain('newCount={newBelowCount}')
    const transcript = read('src/renderer/src/components/chat/TranscriptView.tsx')
    expect(transcript).toContain('useTailArrivals(segCount, !following, entranceKey)')
    expect(transcript).toContain('{!following && (')
    expect(transcript).toContain('<JumpToBottomButton')
  })
})

// ── 二.6 日期分隔线 ────────────────────────────────────────────────────────
describe('日期分隔线', () => {
  it('本地日历日；空/非法时间不开新的一天', () => {
    expect(localDayKey('2026-12-22T01:00:00+08:00')).toBe('2026-12-22')
    expect(localDayKey('')).toBeNull()
    expect(localDayKey('not a date')).toBeNull()
    expect(localDayKey(undefined)).toBeNull()
  })
  it('相邻两段跨日才出线；无时间戳的流式段不算边界', () => {
    expect(opensNewDay('2026-12-21', '2026-12-22')).toBe(true)
    expect(opensNewDay('2026-12-22', '2026-12-22')).toBe(false)
    expect(opensNewDay(null, '2026-12-22')).toBe(false)
    expect(opensNewDay('2026-12-22', null)).toBe(false)
    const single = { type: 'single' as const, msg: { role: 'user', content: 'hi', id: 'm1', createdAt: '2026-12-22T10:00:00.000Z' } }
    const live = { type: 'single' as const, msg: { role: 'assistant', content: '', id: 'streaming-text', createdAt: '' } }
    expect(segmentDayKey(single as never)).toBe(localDayKey('2026-12-22T10:00:00.000Z'))
    expect(segmentDayKey(live as never)).toBeNull()
  })
  it('标签：今天 / 昨天 / 其余按语言格式化', () => {
    const now = new Date(2026, 11, 22, 12, 0, 0).getTime()
    const t = (k: string): string => k
    const formatDate = (d: Date): string => `${d.getMonth() + 1}月${d.getDate()}日`
    expect(dayDividerLabel('2026-12-22', { t, formatDate, now })).toBe('chatView.dayDivider.today')
    expect(dayDividerLabel('2026-12-21', { t, formatDate, now })).toBe('chatView.dayDivider.yesterday')
    expect(dayDividerLabel('2026-12-06', { t, formatDate, now })).toBe('12月6日')
    expect(dayDividerLabel('2025-12-06', { t, formatDate, now })).toBe('12月6日 2025')
  })
  it('两处宿主都在渲染段时插入分隔线', () => {
    expect(read('src/renderer/src/components/chat/TranscriptView.tsx')).toContain('opensNewDay(prevDay, segmentDayKey(seg))')
    expect(read('src/renderer/src/components/chat/ChatBody.tsx')).toContain('opensNewDay(segmentDayKey(renderedSegments[i - 1]), segDay)')
  })
})

// ── 一.2 测试连接 ──────────────────────────────────────────────────────────
describe('模型配置：测试连接（provider-probe）', () => {
  const base = { apiFormat: 'openai' as const, baseURL: 'https://api.example.com/v1/', apiKey: ' sk-1 ', model: ' gpt-x ' }
  it('请求形态与真实回合同源：地址去尾斜杠、Bearer 头、单 token、流式', () => {
    const req = buildProbeRequest(base)
    expect(req.url).toBe('https://api.example.com/v1/chat/completions')
    expect(req.headers.Authorization).toBe('Bearer sk-1')
    expect(req.body).toMatchObject({ model: 'gpt-x', max_tokens: 1, stream: true })
    expect((req.body.messages as Array<{ content: string }>)[0].content).toBe('ping')
  })
  it('Anthropic 形态走 /v1/messages、x-api-key 与版本头；空值自定义头被丢弃', () => {
    const req = buildProbeRequest({ ...base, apiFormat: 'anthropic', headers: { 'x-a': ' 1 ', 'x-b': '' } })
    expect(req.url).toBe('https://api.example.com/v1/v1/messages')
    expect(req.headers['x-api-key']).toBe('sk-1')
    expect(req.headers['anthropic-version']).toBe('2023-06-01')
    expect(req.headers['x-a']).toBe('1')
    expect(req.headers).not.toHaveProperty('x-b')
  })
  it('错误分类读代理的错误文本形态', () => {
    expect(classifyProbeError('HTTP 401: {"error":"invalid key"}')).toEqual({ outcome: 'auth', httpStatus: 401 })
    expect(classifyProbeError('HTTP 404: not found')).toEqual({ outcome: 'notFound', httpStatus: 404 })
    expect(classifyProbeError('HTTP 429: slow down')).toEqual({ outcome: 'rateLimit', httpStatus: 429 })
    expect(classifyProbeError('HTTP 503: down')).toEqual({ outcome: 'server', httpStatus: 503 })
    expect(classifyProbeError('HTTP 418: teapot')).toEqual({ outcome: 'http', httpStatus: 418 })
    expect(classifyProbeError('getaddrinfo ENOTFOUND api.example.com')).toEqual({ outcome: 'network' })
  })
  it('200 的流里带 error 对象 / error 事件也算失败', () => {
    expect(streamErrorOf('data: {"error":{"message":"bad model"}}\n')).toBe('bad model')
    expect(streamErrorOf('event: error\ndata: {"type":"error","error":{"message":"overloaded"}}')).toBe('overloaded')
    expect(streamErrorOf('data: {"choices":[{"delta":{"content":"hi"}}]}\n')).toBeNull()
    expect(streamErrorOf('data: [DONE]\n')).toBeNull()
  })

  /** 一个可手动推动的假传输：测试决定何时到第一块、何时报错。 */
  function fakeDeps(clock: { now: number }) {
    let push: ((chunk: string) => void) | null = null
    const aborted: string[] = []
    const deps: ProbeDeps = {
      fetchStream: ((_id: string, _url: string, _headers: Record<string, string>, _body: Record<string, unknown>, opts?: { onChunk?: (c: string) => void }) => {
        push = opts?.onChunk ?? null
        return new Promise<string[]>(() => { /* the probe settles before the stream ends */ })
      }) as ProbeDeps['fetchStream'],
      abort: (id) => { aborted.push(id) },
      now: () => clock.now,
      setTimeout: () => 'timer',
      clearTimeout: () => {},
    }
    return { deps, aborted, firstChunk: (c: string) => push?.(c) }
  }

  it('首个正常分片即判成功并中止请求（不为答案继续付费）', async () => {
    const f = fakeDeps({ now: 1_000 })
    const pending = probeProvider(base, f.deps)
    f.firstChunk('data: {"choices":[{"delta":{"content":"p"}}]}\n')
    const r = await pending
    expect(r).toMatchObject({ ok: true, outcome: 'ok' })
    expect(f.aborted.length).toBe(1)
  })
  it('首块就是错误对象 → 失败并中止', async () => {
    const f = fakeDeps({ now: 0 })
    const pending = probeProvider(base, f.deps)
    f.firstChunk('data: {"error":{"message":"no such model"}}\n')
    const r = await pending
    expect(r).toMatchObject({ ok: false, outcome: 'http', detail: 'no such model' })
    expect(f.aborted.length).toBe(1)
  })
  it('传输拒绝按 HTTP 状态分类', async () => {
    const deps: ProbeDeps = {
      fetchStream: () => Promise.reject(new Error('HTTP 401: unauthorized')),
      abort: () => {},
      now: () => 0,
      setTimeout: () => 'timer',
      clearTimeout: () => {},
    }
    expect(await probeProvider(base, deps)).toMatchObject({ ok: false, outcome: 'auth', httpStatus: 401, detail: 'HTTP 401: unauthorized' })
  })
  it('地址/密钥/模型缺失时不发请求', async () => {
    let called = false
    const deps: ProbeDeps = {
      fetchStream: () => { called = true; return Promise.resolve([]) },
      abort: () => {},
      now: () => 0,
      setTimeout: () => 'timer',
      clearTimeout: () => {},
    }
    expect(await probeProvider({ ...base, apiKey: '  ' }, deps)).toMatchObject({ ok: false, outcome: 'invalid' })
    expect(called).toBe(false)
  })
  it('超时：到点中止请求并按超时结算，迟到的结果不覆盖', async () => {
    const fired: Array<() => void> = []
    const f = fakeDeps({ now: 0 })
    const deps: ProbeDeps = { ...f.deps, setTimeout: (fn) => { fired.push(fn); return 'timer' } }
    const pending = probeProvider(base, deps, 50)
    fired[0]()
    f.firstChunk('data: {"choices":[]}\n')
    expect(await pending).toMatchObject({ ok: false, outcome: 'timeout' })
    expect(f.aborted.length).toBe(1)
  })
  it('设置页：按钮 + 结果句 + 去空白三处；保存前统一 trim', () => {
    const s = read('src/renderer/src/components/settings/LlmSettings.tsx')
    expect(s).toContain('await probeProvider({')
    expect(s).toContain("t('settingsDrawer.testConnection')")
    expect(s).toContain('data-probe-result={probeResult.outcome}')
    expect(s).toContain('apiKey: e.target.value.trim()')
    expect(s).toContain("if (trimmed !== draftProvider.baseURL) updateDraftProvider(draftProvider.id, { baseURL: trimmed })")
    expect(s.match(/saveModelConfig\(trimmedDraft\(\)/g)?.length).toBe(2)
    expect(s).toContain("notifyFailure('settings.saveModel', err, t('settingsDrawer.modelSaveFailed'))")
  })
})

// ── 一.3 加载失败态 ────────────────────────────────────────────────────────
describe('加载失败不冒充「没有数据」', () => {
  it('五处都把失败落进 loadError 并渲染带重试的失败态', () => {
    const sites: Array<[string, string]> = [
      ['src/renderer/src/components/settings/MCPSettings.tsx', 'setLoadError({ error: err })'],
      ['src/renderer/src/components/routine/RoutineCenter.tsx', 'onRetry={() => void reload()}'],
      ['src/renderer/src/components/tool-studio/ToolListPage.tsx', 'onRetry={() => void load()}'],
      ['src/renderer/src/components/layout/StatisticsPage.tsx', 'onRetry={() => setReloadToken((n) => n + 1)}'],
    ]
    for (const [file, retry] of sites) {
      const src = read(file)
      expect(src, file).toContain('setLoadError({ error: err })')
      expect(src, file).toContain('<LoadErrorState')
      expect(src, file).toContain(retry)
    }
    // 统计页：换范围不清空旧数据，而是调暗；失败与「暂无数据」分开
    const stats = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(stats).toContain('if (hasAnalyticsRef.current) setRefreshing(true)')
    expect(stats).toContain('opacity: refreshing ? 0.55 : 1')
    expect(stats.indexOf('{loadError ? (')).toBeLessThan(stats.indexOf(') : loading ? ('))
  })
})

// ── 一.4 崩溃页 ────────────────────────────────────────────────────────────
describe('崩溃兜底页', () => {
  it('诊断文本包含错误、堆栈与组件栈', () => {
    const text = crashDiagnosticText(new Error('boom'), { componentStack: '\n    at ChatView' } as never)
    expect(text).toContain('boom')
    expect(text).toContain('Component stack:')
    expect(text).toContain('at ChatView')
  })
  it('三个出口都在，堆栈默认折叠', () => {
    const src = read('src/renderer/src/components/ErrorBoundary.tsx')
    expect(src).toContain("tCurrent('errorBoundary.copyDiagnostics')")
    expect(src).toContain("tCurrent('errorBoundary.openLogs')")
    expect(src).toContain("tCurrent('errorBoundary.reload')")
    expect(src).toContain("tCurrent('errorBoundary.showStack')")
    expect(src).not.toContain('useTranslation')
  })
})

// ── 一.5 / 五 一致性 ───────────────────────────────────────────────────────
describe('确认文案、日期格式与颜色', () => {
  it('五处删除确认都写明后果与能否恢复', () => {
    for (const s of [
      zh.knowledgePanel.confirmDeleteContent,
      zh.mcpSettings.deleteContent,
      zh.routineCenter.deleteContent,
      zh.memoryPages.deleteConfirm,
    ]) {
      expect(s).toMatch(/不可撤销|重新添加|一并删除|会从知识库移除|会被删除|不会再出现/)
    }
    expect(zh.knowledgePanel.confirmDelete).toContain('{{name}}')
    expect(en.mcpSettings.deleteContent).toMatch(/add it again|cannot|stop working/i)
  })
  it('日期时间格式：按界面语言、不带秒数、非法输入为空', () => {
    const ts = new Date(2026, 11, 22, 9, 41, 7).getTime()
    expect(formatDateTime(ts, 'zh')).toMatch(/^2026\/12\/22 09:41$/)
    expect(formatDateTime(ts, 'en')).toMatch(/12\/22\/2026.*9:41/)
    expect(formatDateTime('nope')).toBe('')
    expect(formatDateTime(null)).toBe('')
  })
  it('批量运行弹窗与运行弹窗不再写死颜色', () => {
    for (const f of ['src/renderer/src/components/routine/BatchRunModal.tsx', 'src/renderer/src/components/routine/RoutineRunModal.tsx']) {
      expect(read(f)).not.toMatch(/'#(cf1322|999|389e0d)'/)
    }
  })
})

// ── 2027-01-02 QA 追加：SSRF 拦截的 probe 分类、供应商删除确认、错误态补课 ──
describe('测试连接：SSRF 拦截单列 blocked（不再冒充「连不上该地址」）', () => {
  it('分类器把 SSRF 拦截识别为 blocked，其余仍走 network', () => {
    expect(classifyProbeError('SSRF 拦截: 目标地址 127.0.0.1 为内网 IP，且非 LLM 配置地址')).toEqual({ outcome: 'blocked' })
    expect(classifyProbeError('getaddrinfo ENOTFOUND api.example.com')).toEqual({ outcome: 'network' })
    expect(classifyProbeError('HTTP 502: bad gateway')).toEqual({ outcome: 'server', httpStatus: 502 })
  })
  it('双语词典都有 blocked 句，且话术指向「先保存」而非「查地址」', () => {
    expect(zh.settingsDrawer.probe.blocked).toContain('保存')
    expect(en.settingsDrawer.probe.blocked).toMatch(/save/i)
  })
  it('豁免判定已抽出为 hostnameInConfiguredProviders，单点 activeProfile 豁免已移除', () => {
    const ssrf = read('src/main/utils/ssrf.ts')
    expect(ssrf).toContain('export function hostnameInConfiguredProviders')
    const proxy = read('src/main/ipc/api-proxy.handler.ts')
    expect(proxy).toContain('hostnameInConfiguredProviders(parsed.hostname')
    expect(proxy).not.toMatch(/const activeProfile = settings\.profiles\.find/)
  })
})

describe('供应商删除走确认弹窗', () => {
  it('handleDeleteProvider 用 modal.confirm，文案 key 双语齐', () => {
    const s = read('src/renderer/src/components/settings/LlmSettings.tsx')
    expect(s).toMatch(/handleDeleteProvider[\s\S]{0,500}modal\.confirm\(\{/)
    expect(s).toContain("t('settingsDrawer.deleteProviderTitle', { name })")
    expect(s).toContain("t('settingsDrawer.deleteProviderConfirm')")
    expect(s).toContain('okButtonProps: { danger: true }')
    expect(zh.settingsDrawer.deleteProviderTitle).toContain('{{name}}')
    expect(en.settingsDrawer.deleteProviderTitle).toContain('{{name}}')
    expect(zh.settingsDrawer.deleteProviderConfirm).toBeTruthy()
    expect(en.settingsDrawer.deleteProviderConfirm).toBeTruthy()
  })
})

describe('错误态补课（2026-12-22 专项漏网的三处 + MCP 重载）', () => {
  it('MemoryPagesPanel：load catch 落 loadError，空数据时渲染 LoadErrorState', () => {
    const s = read('src/renderer/src/components/knowledge/MemoryPagesPanel.tsx')
    expect(s).toContain('const [loadError, setLoadError] = useState<unknown>(null)')
    expect(s).toContain('} catch (err) {')
    expect(s).toContain('<LoadErrorState error={loadError} onRetry={() => void load()}')
  })
  it('KnowledgePanel：列表失败不再冒充「去导入」空态', () => {
    const s = read('src/renderer/src/components/knowledge/KnowledgePanel.tsx')
    expect(s).toContain('const [loadError, setLoadError] = useState<unknown>(null)')
    expect(s).toContain('emptyText: loadError ? (')
    expect(s).toContain('<LoadErrorState')
  })
  it('SkillBrowser：读文件失败有 catch，不再转圈到天荒地老', () => {
    const s = read('src/renderer/src/components/settings/SkillBrowser.tsx')
    expect(s).toMatch(/readEntryFile\([\s\S]{0,400}\.catch\(/)
    expect(s).toContain("setContentState('missing')")
    expect(s).toContain('setLoadedKey(requestedKey)')
  })
  it('MCPSettings：从磁盘重载失败有提示', () => {
    const s = read('src/renderer/src/components/settings/MCPSettings.tsx')
    expect(s).toContain("notifyFailure('mcp-reload', result.error ?? 'reload failed', t('mcpSettings.reloadFailed'))")
    expect(s).toContain("notifyFailure('mcp-reload', err, t('mcpSettings.reloadFailed'))")
    expect(zh.mcpSettings.reloadFailed).toBeTruthy()
    expect(en.mcpSettings.reloadFailed).toBeTruthy()
  })
})
