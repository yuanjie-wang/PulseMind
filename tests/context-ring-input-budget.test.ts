import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveContextWindow, resolveMaxTokens } from '../src/renderer/src/utils/context-window'
import { DEFAULT_OUTPUT_RESERVE, EPOCH_TRIGGER_PAD, fitLineOf, outputAsk } from '../src/renderer/src/agent/engine/window-budget'
import { estimateAfterNanoTokens } from '../src/renderer/src/agent/engine/context-compactor'
import { applySessionEvent, freshSessionState, seedSessionState } from '../src/shared/agent-session/mirror'
import type { AgentEventData } from '../src/shared/agent-protocol'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

/**
 * 环上的「压缩线」刻度（PLAN-compaction-fit-line M5，取代方案 A 的「输入预算」刻度）。
 *
 * 环的分母仍保持**总窗口 y** —— 用户理解的「这个模型多大」；引擎的触发线换成了一条
 * 绝对线 `T = y − wire ask − 5K`（`price > T` ⟺ `price + ask + 5K > y`）。同一份
 * 200K 窗口配 16K 配置时两者差 29K：环显示 84% 时压缩其实已经触发。刻度线画在
 * **触发线本身**上，且与引擎判据是同一个数（同一个 `fitLineOf`）——这一组断言钉的
 * 就是「刻度位置 == 引擎的边界」，而不是各算一套。
 *
 * 组件本身在 node 环境（无 jsdom）渲染不了，所以几何与接线走源码扫描 ——
 * 与本仓库对 hook/组件层的既定测法一致（staged-queue-wiring.test.ts 同款）。
 * 能直接算的那部分（解析链、刻度百分比、投影）用真函数跑，不复制实现。
 */

const src = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')

const RING = 'src/renderer/src/components/chat/ContextRing.tsx'
const APP = 'src/renderer/src/App.tsx'
const POPOUT = 'src/renderer/src/popout/PopoutApp.tsx'

describe('resolveMaxTokens — 解析链镜像主进程', () => {
  const profiles = [
    { id: 'A', contextLength: 100_000, maxTokens: 4_000 },
    { id: 'B', contextLength: 200_000, maxTokens: 32_000 },
  ]

  it('prefers the session-pinned model', () => {
    // 会话钉在 A：拿 A 的 ask 画线。拿成 B 的 32K 会把 A 的线画低 42K
    // （ask 49152 vs 6144）—— 那正是 2026-10-18 报告的那类错。
    expect(resolveMaxTokens(profiles, 'A', 'B')).toBe(4_000)
  })

  it('falls back to the active profile, then the first entry', () => {
    expect(resolveMaxTokens(profiles, undefined, 'B')).toBe(32_000)
    expect(resolveMaxTokens(profiles, undefined, undefined)).toBe(4_000)
  })

  it('never borrows another model’s ask when the hit entry has none', () => {
    // 红线：命中的条目没设 maxTokens 时给 undefined（下游按缺省 ask 算：
    // DEFAULT_OUTPUT_RESERVE = 16_384，镜像主进程装配缺省，见下方钉子），
    // 不顺延到 profiles[0]。这里 profiles[0] 恰好有 32_000，若实现写成
    // `?.maxTokens ?? profiles[0]?.maxTokens` 就会静默通过 —— 所以另配一组
    // 让「别人有、它有」的差异可见。
    const mixed = [
      { id: 'A', contextLength: 100_000 },
      { id: 'B', contextLength: 200_000, maxTokens: 32_000 },
    ]
    expect(resolveMaxTokens(mixed, 'A', 'B')).toBeUndefined()
  })

  it('preserves an explicit zero instead of swallowing it', () => {
    // 与主进程 `profile.maxTokens ?? 16384` 同型：`??` 只吞 null/undefined。
    // 0 是显式值，这里只保证不被解析链吞掉；0 在下游被当成「无法表述」
    // 而回落默认 ask，那是 window-budget 的口径，已有单测覆盖。
    expect(resolveMaxTokens([{ id: 'A', maxTokens: 0 }], 'A', undefined)).toBe(0)
  })

  it('缺省 ask 镜像主进程装配缺省（session-manager 的 ?? 16384）', () => {
    // 渲染端刻度对「profile 没设 maxTokens」的回落值，必须与主进程喂给引擎
    // 的装配缺省是同一个数——两边各说各话时，刻度与引擎真实边界差 768
    // tokens（32_000 vs 32_768，2026-11-17 评审钉死；16K 数据门裁定后
    // 同一个坑换成 16_000 vs 16_384）。扫装配处的字面量：
    // 将来改主进程缺省而忘了改 DEFAULT_OUTPUT_RESERVE（或反之），这里先红。
    const sessions = src('src/main/agent/session-manager.ts')
    const defaults = [...sessions.matchAll(/maxTokens: profile\.maxTokens \?\? (\d+)/g)].map((m) => m[1])
    expect(defaults.length, 'main process assembles maxTokens in at least one place').toBeGreaterThan(0)
    expect(new Set(defaults)).toEqual(new Set([String(DEFAULT_OUTPUT_RESERVE)]))
  })

  it('reads window and ask off the SAME entry', () => {
    // 拆成两份实现就会漂移：窗口取 A、ask 取 B 时，线会凭空低 42K。
    const mixed = [
      { id: 'A', contextLength: 100_000 },
      { id: 'B', contextLength: 200_000, maxTokens: 32_000 },
    ]
    expect(resolveContextWindow(mixed, 'A', 'B')).toBe(100_000)
    expect(resolveMaxTokens(mixed, 'A', 'B')).toBeUndefined()
    // 非空性：B 的两个值都不是上面读到的，证明确实是按 A 读的。
    expect(mixed[1].contextLength).not.toBe(100_000)
    expect(mixed[1].maxTokens).not.toBeUndefined()
  })
})

describe('刻度位置 == 引擎的触发线（同一个 fitLineOf）', () => {
  it('200K 窗口配 16K ask：环上 86% 就是压缩点', () => {
    // 这行断言就是这次功能的全部意义：用户看到指针越过刻度线（86%），
    // 压缩开始 —— 不再对着「才 86% 怎么就压缩了」发懵。
    const total = 200_000
    const line = fitLineOf(total, 16_000)
    expect(line).toBe(171_000)
    expect(Math.round((line / total) * 100)).toBe(86)
    // 与引擎判据同式：线 + ask + 垫 == 窗口（越线即超窗）。
    expect(line + outputAsk(16_000) + EPOCH_TRIGGER_PAD).toBe(total)
  })

  it('小窗口下刻度落在环的半途', () => {
    // 65536 是 re-aim 收回来的真实值（400 振荡那一例）。这里刻度在 56%：
    // 越早画出来越是好事，说明「环还很空就开始压缩」有可见的理由。
    const total = 65_536
    const line = fitLineOf(total, 16_000)
    expect(line).toBe(36_536)
    expect(Math.round((line / total) * 100)).toBe(56)
  })

  it('ask 未知时按默认 ask 画，与引擎同一回落', () => {
    // 缺省 ask = 16_384（镜像主进程装配缺省，PLAN-compaction-fit-line D8 的
    // 16K 数据门裁定）：200_000 − 24_576 − 5_000 = 170_424，数值上与引擎
    // 边界严格同值。
    const total = 200_000
    expect(fitLineOf(total, undefined)).toBe(170_424)
    expect(fitLineOf(total, 0)).toBe(170_424)
    expect(fitLineOf(total, Number.NaN)).toBe(170_424)
  })
})

describe('ContextRing — 刻度几何', () => {
  const ring = src(RING)

  it('draws only for 0 < fitLine < total', () => {
    // 等于 total 时刻度正落在顶点（无信息）；大于 total 说明宿主与本组件
    // 口径不一致 —— 宁可不画，也不画一根与引擎不符的线。NaN 同挡。
    expect(ring).toContain('fitLine != null && Number.isFinite(fitLine) && fitLine > 0 && fitLine < total')
    expect(ring).toContain('fitLine / total')
  })

  it('places the tick by the same angle convention as the fill arc', () => {
    // 填充弧用 rotate(-90) 把 0% 转到顶点；刻度的角度若也按 0%=顶点算，
    // 必须自己减 π/2。两处约定一旦分叉，刻度就会与指针起点对不齐。
    expect(ring).toContain('rotate(-90')
    const ticks = ring.match(/tick \* 2 \* Math\.PI - Math\.PI \/ 2/g) ?? []
    // cos/sin 各一次（起点与终点各一组 x/y）。
    expect(ticks.length).toBe(4)
  })

  it('draws the tick THROUGH the ring: a stub inside the hole and one outside', () => {
    // 2026-11-22 user：原来只从描边外沿探出 1.25，在 16px 的环上几乎看不见。
    // 现在两端各自伸出描边：内端进中心空腔、外端出环外。缺任何一端都会退化 ——
    // 只有外端就是旧版那根挂在环外的毛刺，只有内端则埋在空腔里看不出指向。
    expect(ring).toContain('r - RING_STROKE / 2 - TICK_INNER_REACH')
    expect(ring).toContain('r + RING_STROKE / 2 + TICK_OUTER_REACH')
  })

  it('橙色，且压在环的上方（SVG 文档顺序 = 绘制顺序）', () => {
    // 2026-11-22 user 第二刀：改橙色 + 叠到环上面。SVG 没有 z-index，最后一个子
    // 元素就是最上层；挪到两个 circle 前面会被描边盖住，只剩环外那一小截。
    expect(ring).toContain("stroke: 'var(--pm-warn)'")
    const lineAt = ring.indexOf('<line')
    expect(lineAt).toBeGreaterThan(ring.indexOf('strokeDashoffset={offset}'))
    // 线之后再没有别的图形 —— 它确实是最后一个绘制元素。
    expect(ring.slice(lineAt)).not.toContain('<circle')
  })

  it('刻度两端都留在盒内，且内端真的进了空腔（按 16px 的实参算）', () => {
    // 拉到盒边会被抗锯齿抹掉；内端若没越过描边内沿，就还是「贴在环外」的老样子。
    // 这两个数在 24 的盒子里很紧，靠肉眼守不住 —— 用组件自己的常量算一遍。
    const num = (name: string): number => Number((ring.match(new RegExp(`const ${name} = ([0-9.]+)`)) ?? [])[1])
    const box = num('RING_BOX')
    const stroke = num('RING_STROKE')
    const inset = num('RING_INSET')
    const inner = num('TICK_INNER_REACH')
    const outer = num('TICK_OUTER_REACH')
    // InputArea 传 diameter={16}；默认半径是 None 时的兜底。
    for (const r of [(16 - stroke) / 2 - inset, num('DEFAULT_RING_RADIUS')]) {
      const innerEnd = r - stroke / 2 - inner
      const outerEnd = r + stroke / 2 + outer
      expect(outerEnd).toBeLessThan(box / 2) // 不贴盒边
      expect(innerEnd).toBeGreaterThan(0) // 不越过圆心
      expect(innerEnd).toBeLessThan(r - stroke / 2) // 真的进了空腔
      // 长度要撑得住「看得见」：16px 的环上至少 5px。
      expect(outerEnd - innerEnd).toBeGreaterThanOrEqual(5)
    }
  })

  it('浮窗是结构化栅格：一个指标一行，标签列问、值列答（user 2026-11-21）', () => {
    // 旧形态是三句话 <br/> 拼接 —— 读的人要在散文里找数。现钉结构化形态：
    // .pm-ctx-tip 栅格存在，且四个标签全部经 i18n 取词（不许把文案硬编码进组件）。
    // 标题行自带用量（user 同日三刀「上下文使用 59% · 86.3K / 146.5K」，
    // 单独的已用行退役，used 键随删）。
    expect(ring).toContain('pm-ctx-tip')
    for (const key of ['title', 'line', 'cache', 'strategies']) {
      expect(ring).toContain(`chatView.contextRing.${key}`)
    }
    expect(ring).toContain("hint: `${inK(used)} / ${inK(total)}`")
    expect(ring).not.toContain("t('chatView.contextRing.used')")
    // 退役口径：刻度行的标签是「压缩线」，不是方案 A 的「输入预算」。
    expect(ring).not.toContain('chatView.contextRing.budget')
  })

  it('刻度行与缓存行是条件行，hint 语义分档保留', () => {
    // 刻度不存在（无压缩线或口径不符）不出现空行；无缓存计数不出 0% 误导。
    // 命中与「仅供参考」仍是两条文案 —— 少样本的数字必须带保留意见。
    expect(ring).toContain('if (tick != null)')
    expect(ring).toContain('chatView.contextRing.lineHint')
    // 2026-12-11 user：刻度行主值是百分数（「压缩线 86% · 越过 171.0K 开始压缩」），
    // token 量退到 hint —— 原「171.0K · 越过 86%」的主次反过来，别再倒回去。
    expect(ring).toContain('value: `${Math.round(tick * 100)}%`')
    expect(ring).toContain("hint: t('chatView.contextRing.lineHint', { line: inK(fitLine as number) })")
    expect(ring).toContain('cacheHit.requestCount > 0')
    expect(ring).toContain("cacheHit.reliable ? 'chatView.contextRing.cacheDetail' : 'chatView.contextRing.cacheTentative'")
  })

  it('压缩行只报会话级累计：次数 + 累计释放量（user 2026-12-05）', () => {
    // droppedMessages 不再出现在浮窗：nano/light 混合口径下条数已经不准
    // （user 同日裁定去掉）。次数与释放量取事件上的 passCount/totalFreedTokens
    // ——引擎发射漏斗写入、随 last_compaction 落库，重启后仍是会话级累计。
    // 累计值描述整个会话，单次 pass 的「下次请求生效」注解随之退役。
    expect(ring).toContain('chatView.contextRing.stats')
    expect(ring).toContain('compactionStatsOf(lastCompaction)')
    expect(ring).not.toContain('lastCompaction.droppedMessages')
    expect(ring).not.toContain('strategiesPending')
    expect(ring).toContain('if (lastCompaction)')
    // 机制词表与效果描述已随明细行退役，不许在组件里长回来。
    expect(ring).not.toContain('STRATEGY_LABEL_KEYS')
    expect(ring).not.toContain('strategyDesc')
  })
})

describe('K 单位约定：token 显示一律十进制 K（/1000），/1024 是字节世界的惯例（2026-11-21）', () => {
  // 模型窗口按供应商十进制报价（本例配置值就是字面 150_000）；/1024 把窗口
  // 读成 146.5K、还让浮窗括号里的 X/Y 除不出旁边的百分比。字节面（fileSize
  // KB、content KB）的 /1024 是另一个物理量，不在本约定内。
  const read = (p: string): string => src(p).replace(/\/\/[^\n]*/g, '')
  const files: Array<[string, string]> = [
    ['src/renderer/src/components/chat/ContextRing.tsx', '环浮窗 inK/freedK'],
    ['src/renderer/src/hooks/useChatController.ts', '压缩 toast'],
    ['src/extension/ui/StateStrip.tsx', '面板压缩条'],
  ]
  for (const [path, what] of files) {
    it(`${what}（${path}）的 token K 值走 /1000`, () => {
      const s = read(path)
      expect(s).not.toMatch(/\/\s*1024/)
      expect(s).toContain('/ 1000')
    })
  }

  it('进档边界同线：StateStrip 的 K 档 1000 整入档（与 formatTokenCount 同一条线）', () => {
    expect(read('src/extension/ui/StateStrip.tsx')).toContain('if (n >= 1000)')
  })
})

describe('接线：分母与压缩线同源，四层贯通', () => {
  it('App derives the line through fitLineOf, never a local subtraction', () => {
    const app = src(APP)
    expect(app).toContain('fitLineOf(displayContextLength, resolveMaxTokens(')
    // 反证：不许在 App 层自己减一个常数 —— 那会与引擎的线各走一套。
    expect(app).not.toMatch(/displayContextLength\s*-\s*[\d_]/)
    expect(app).toContain('fitLine={displayFitLine}')
  })

  it('PopoutApp uses the same derivation (popout must not drift)', () => {
    const popout = src(POPOUT)
    expect(popout).toContain('fitLineOf(displayContextLength, resolveMaxTokens(')
    expect(popout).toContain('fitLine={displayFitLine}')
  })

  it('destructures the prop in every layer, not merely declares it', () => {
    // 这组断言来自一次真失败：类型块加了 `inputBudget?: number`、转发点也写了
    // `inputBudget={inputBudget}`，但三处**解构列表**都漏了它。上面的扫描全绿，
    // tsc 才报 `Cannot find name 'inputBudget'` —— 声明一个 prop 与在组件作用域
    // 里拿到它是两件事，接线扫描必须钉后者。改名 fitLine 时同一课重演过一次。
    // 解构项在本仓库的形态是 2 空格缩进的裸标识符行；类型块那条带 `?:`，不会误配。
    for (const rel of [
      'src/renderer/src/components/layout/ChatView.tsx',
      'src/renderer/src/components/chat/ChatBody.tsx',
      'src/renderer/src/components/chat/InputArea.tsx',
    ]) {
      expect(src(rel), rel).toMatch(/^ {2}fitLine,$/m)
    }
  })

  it('threads the prop through ChatView → ChatBody → InputArea → ContextRing', () => {
    // 计数是刻意的：ChatView 与 ChatBody 各有**两条**渲染分支（主视图 /
    // popout 形态），漏掉一条就会在那种形态下静默少一根刻度。
    const view = src('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('fitLine?: number')
    expect((view.match(/fitLine=\{fitLine\}/g) ?? []).length).toBe(2)

    const body = src('src/renderer/src/components/chat/ChatBody.tsx')
    expect(body).toContain('fitLine?: number')
    expect((body.match(/fitLine=\{fitLine\}/g) ?? []).length).toBe(2)

    const input = src('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('fitLine?: number')
    expect((input.match(/fitLine=\{fitLine\}/g) ?? []).length).toBe(1)
    // 唯一那处必须落在 ContextRing 上（非空性）。
    expect(input).toMatch(/<ContextRing[^>]*fitLine=\{fitLine\}/)
  })

  it('strategies row rides the SAME lastCompaction the chip reads (single source)', () => {
    // 策略行与已压缩 chip 必须同源：InputArea 只有一份 lastCompaction prop，
    // 原样透传给 ContextRing —— 再造一份解析（自己另取事件流）就会与 chip
    // 各说各话（已生效 vs 下次生效的判定分叉）。
    const ring = src(RING)
    expect(ring).toContain('lastCompaction?: CompactionEvent | null')
    const input = src('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toMatch(/<ContextRing[^>]*lastCompaction=\{lastCompaction\}/)
  })
})

describe('i18n — 浮窗标签与占位符齐全（两 locale）', () => {
  const zh = src('src/renderer/src/i18n/locales/zh.ts')
  const en = src('src/renderer/src/i18n/locales/en.ts')

  it.each([
    ['zh', zh],
    ['en', en],
  ])('%s: lineHint 带 line（压缩线刻度的 K 值），两档缓存文案都带 count', (_name, text) => {
    // 少一个占位符不会报错，只会在浮窗里原样显示 {{line}}。
    // 2026-12-11 user：刻度行改读「压缩线 86% · 越过 171.0K 开始压缩」——
    // 百分数是主值、token 量退到 hint，占位符随换 {{line}}。
    // 捕获限定在 contextRing 块内 —— 全文匹配会撞上 compaction/approval 的
    // 同名键（它们也有 tooltip: / 但语义无关）。
    const block = text.match(/contextRing: \{([\s\S]*?)\n {4}\},/)?.[1]
    expect(block).toBeDefined()
    expect(block!).toContain("lineHint: '")
    expect(block!.match(/lineHint: '([^']+)'/)?.[1]).toContain('{{line}}')
    expect(block!.match(/lineHint: '([^']+)'/)?.[1]).not.toContain('{{percent}}')
    expect(block!.match(/cacheDetail: '([^']+)'/)?.[1]).toContain('{{count}}')
    expect(block!.match(/cacheTentative: '([^']+)'/)?.[1]).toContain('{{count}}')
  })

  it('压缩线行的标签两 locale 都在册', () => {
    // 刻度行了就有标签可读：zh「压缩线」/ en "Compaction line"。
    expect(zh).toMatch(/line: '压缩线'/)
    expect(en).toMatch(/line: 'Compaction line'/)
  })

  it.each([
    ['zh', zh],
    ['en', en],
  ])('%s: stats 行带 count+freed 两个占位符，dropped/pending 已退役', (_name, text) => {
    // 少一个占位符只会在浮窗里原样显示 {{count}}。条数口径已退役
    // （user 2026-12-05），locale 里不许再留 dropped 占位符；累计值也不该
    // 挂单次 pass 的「下次请求生效」注解。
    const block = text.match(/contextRing: \{([\s\S]*?)\n {4}\},/)?.[1]
    expect(block).toBeDefined()
    const line = block!.match(/stats: '([^']+)'/)?.[1]
    expect(line).toContain('{{count}}')
    expect(line).toContain('{{freed}}')
    expect(line).not.toContain('{{dropped}}')
    expect(block).not.toContain('compacted:')
    expect(block).not.toContain('strategiesPending')
    expect(block).not.toContain('strategy:')
    expect(block).not.toContain('strategyDesc:')
    expect(block).not.toContain('strategiesApplied:')
  })

  it('退役的行级键不再残留（含方案 A 的 budget/budgetHint）', () => {
    // 结构化之后旧键留在 locale 里就是邀请 run-on 句/独立已用行长回来。
    // budget: / budgetHint: 是「输入预算」刻度的两个键，随 PLAN-compaction-
    // fit-line 换成 line / lineHint —— 残留会让下一个改组件的人以为还有两条线。
    for (const text of [zh, en]) {
      const block = text.match(/contextRing: \{([\s\S]*?)\n {4}\},/)?.[1] ?? ''
      expect(block).not.toContain('tooltip:')
      expect(block).not.toContain('cacheHit:')
      expect(block).not.toContain('cacheHitTentative:')
      expect(block).not.toContain('budget:')
      expect(block).not.toContain('budgetHint:')
      expect(block).not.toContain('inputBudget:')
      expect(block).not.toContain('used:')
    }
  })
})

// ── 投影口径（2026-11-28 随 fit-line 重写）─────────────────────────────
// 环的显示分母是总窗口；投影里 nano 的**深度**是引擎的热态浅线 `epochTarget`
// （= T，D9：nano 越过 T 就压、回到 T 以下就停，所以 T 才是投影该除的数）。
// `inputWindow` 参数只当开关（quota 路径的 usedTokens 闸），数值不参与运算 ——
// 这一点以前不被重视，方案 A 的测试甚至拿两个不同窗口断言读数不同；现在直接钉
// 「两个窗口数值读数相等」，把语义写明白。
describe('投影：线只做开关，深度来自引擎热态线', () => {
  const total = 200_000
  const line = fitLineOf(total, 16_000) // 171_000
  const anchor = 130_000

  /** 24 个 exec 工具批（2500 CJK chars ≈ 2500 tokens each）。quota 路径的
   *  hot budget 28K 保护最新 11 条，exec 保留表再保 3 条 ⇒ 14 条整价、
   *  10 条候选。 */
  const tail: AgentMessage[] = Array.from({ length: 24 }, (_, i) => [
    {
      id: `a${i}`, role: 'assistant' as const, createdAt: '2026-11-28T00:00:00.000Z',
      contentBlocks: [{ type: 'tool_use', id: `tu${i}`, name: 'exec', input: {} }] as ContentBlock[],
    },
    {
      id: `u${i}`, role: 'user' as const, createdAt: '2026-11-28T00:00:00.000Z',
      contentBlocks: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: '果'.repeat(2_500) }] as ContentBlock[],
    },
  ]).flat()

  it('窗口数值只当开关：两个不同窗口、无深度 → 同一个 quota 读数', () => {
    const bySmall = estimateAfterNanoTokens(tail, 65_536, anchor)
    const byLarge = estimateAfterNanoTokens(tail, total, anchor)
    const noWindow = estimateAfterNanoTokens(tail, undefined, anchor)
    expect(bySmall).toBe(byLarge)
    expect(byLarge).toBe(noWindow)
    // quota 路径真的归档了一部分（10 个候选全拿 → 14 条整价）。
    expect(byLarge).toBeLessThan(anchor + 24 * 2_500)
    expect(byLarge).toBeGreaterThan(0)
  })

  it('给了引擎热态线才定向：越 T 的部分被压回 T 以下', () => {
    // used = anchor + raw = 190K > T = 171K → 定向归档到 T 以下。
    const projected = estimateAfterNanoTokens(tail, line, anchor, line)
    expect(projected).toBeLessThan(anchor + 24 * 2_500)
    expect(anchor + projected).toBeLessThanOrEqual(line)
    // 没给深度（hosted / RoutineWorkspace 宿主）时只剩 quota 路径：它把 10 个
    // 候选全拿（回收 ~24.5K），在这个只越线 19K 的 tail 上反而拿得比定向需要
    // 的多 —— quota 保证「压掉整段可归档区」，不保证贴线；定向贴线（8 个）。
    expect(projected).toBeGreaterThan(estimateAfterNanoTokens(tail, line, anchor))
  })

  it('深度越深归档越多（同一个 tail 单调，不是被忽略的参数）', () => {
    const shallow = estimateAfterNanoTokens(tail, line, anchor, line) // T = 171K
    const deep = estimateAfterNanoTokens(tail, line, anchor, 120_000)
    expect(deep).toBeLessThan(shallow)
    expect(deep).toBeGreaterThan(0)
  })

  it('负数/NaN 深度回落 quota 路径，0 是合法深度', () => {
    const quota = estimateAfterNanoTokens(tail, line, anchor)
    expect(estimateAfterNanoTokens(tail, line, anchor, Number.NaN)).toBe(quota)
    expect(estimateAfterNanoTokens(tail, line, anchor, -1)).toBe(quota)
    // 0 = 「压到空」：hot budget 缩到 12K（保护 4 + 保留 3 = 7 条），17 个
    // 候选全压掉，比 quota 的 10 个更多。
    expect(estimateAfterNanoTokens(tail, line, anchor, 0)).toBeLessThan(quota)
  })

  it('环侧接线：窗口回落顺序 + 深度透传（源码扫描）', () => {
    const ring = src(RING)
    // 线缺席的宿主用总窗口开 quota 开关，而不是 0（关闭归档）。
    expect(ring).toContain('const projectionWindow = fitLine ?? contextLength')
    expect(ring).toContain('estimateAfterNanoTokens(messages.slice(i + 1), projectionWindow, t, epochTarget)')
    expect(ring).toContain('estimateAfterNanoTokens(tailMsgs, fitLine ?? contextLength, compaction.tokensAfter, epochTarget)')
  })
})

describe('投影深度线 == 引擎热态 epochTarget（落点 = floor，不是触发线 T）', () => {
  const total = 200_000
  const line = fitLineOf(total, 16_000)
  const anchor = 130_000
  const tail: AgentMessage[] = Array.from({ length: 24 }, (_, i) => [
    {
      id: `h${i}`, role: 'assistant' as const, createdAt: '2026-11-28T00:00:00.000Z',
      contentBlocks: [{ type: 'tool_use', id: `htu${i}`, name: 'exec', input: {} }] as ContentBlock[],
    },
    {
      id: `v${i}`, role: 'user' as const, createdAt: '2026-11-28T00:00:00.000Z',
      contentBlocks: [{ type: 'tool_result', tool_use_id: `htu${i}`, content: '果'.repeat(2_500) }] as ContentBlock[],
    },
  ]).flat()

  it('引擎把 floor 本身发出去（一次切割的目标就是 floor）', () => {
    // PLAN-compaction-bands D3：nano 是阶梯的一环，阶梯停在 floor；T 只决定
    // 「什么时候切」。投影的目标必须是 floor，否则切除后每回合都系统性
    // 低估占用——低估是这个读数唯一不能走的方向。
    const engine = src('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('this.epochTarget = floor')
    // 重置点归零（会话切换/引擎重置）。
    expect(engine).toContain('this.epochTarget = 0')
    // 旧口径的两个来源都已退役，且不留调用形态。
    expect(engine).not.toMatch(/epochLines\s*\(/)
    expect(src('src/renderer/src/agent/engine/context-compactor.ts')).not.toMatch(/epochLines\s*\(/)
  })

  it('更深的投影目标读得更低：取错口径会低估', () => {
    const shallow = estimateAfterNanoTokens(tail, line, anchor, line)
    const deep = estimateAfterNanoTokens(tail, line, anchor, line - 30_000)
    expect(deep).toBeLessThan(shallow)
  })

  it('status 事件折进 mirror，缺席即清掉（status 词不变也会更新）', () => {
    const state = freshSessionState()
    applySessionEvent(state, { type: 'status', status: 'executing', epochTarget: 99_000 } as AgentEventData)
    expect(state.epochTarget).toBe(99_000)
    applySessionEvent(state, { type: 'status', status: 'executing' } as AgentEventData)
    expect(state.epochTarget).toBeUndefined()
  })

  it('重连快照从 status 载体读热态 target（与 turnMs 同形，不再漏在顶层）', () => {
    const state = freshSessionState()
    seedSessionState(state, {
      messages: [], status: { status: 'idle', turnMs: 42, epochTarget: 88_000 },
      streamingBlocks: [], plan: null, fileChanges: [],
    })
    expect(state.epochTarget).toBe(88_000)
    expect(state.turnMs).toBe(42)
  })

  it('热态线四层贯通：引擎 → 协议 → mirror → 环', () => {
    const core = src('src/renderer/src/agent/engine/engine-core.ts')
    expect(core).toContain('epochTarget: number')

    const wire = src('src/shared/agent-protocol/payloads.ts')
    expect(wire).toContain('epochTarget?: number')

    const sm = src('src/main/agent/session-manager.ts')
    expect(sm.match(/epochTargetOf\(this\.sessions, sessionId\)/g)).toHaveLength(2)
    // 两处 spread 都必须落在 status 载体里：快照顶层那条路 mirror 不读。
    // Snapshot status carrier: statusSnapshotOf plus epochTargetOf both land in
    // `status` (not at the snapshot's top level, which the mirror never reads).
    expect(sm).toContain(': statusSnapshotOf(entry.engine.agentStatus)),')
    expect(sm).toContain('...epochTargetOf(this.sessions, sessionId),\n    }')

    const mirror = src('src/shared/agent-session/mirror.ts')
    expect(mirror).toContain('state.epochTarget = data.epochTarget')
    expect(mirror).toContain('state.epochTarget = snapshot.status.epochTarget')

    // 两个 hook 的 mirror 局部名不同（st / state），但都必须独立比较：
    // status 词不变、只有切深线变化时也要推进 React。
    for (const [rel, needle] of [
      ['src/renderer/src/hooks/useConversationEngine.ts', 'if (st.epochTarget !== last.epochTarget)'],
      ['src/renderer/src/hooks/useHostedAgentSession.ts', 'if (state.epochTarget !== last.epochTarget)'],
    ]) {
      expect(src(rel), rel).toContain(needle)
    }
    expect(src('src/renderer/src/hooks/useChatController.ts')).toContain('epochTarget: engine.epochTarget')

    const view = src('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('projectContextUsed(messages, lastCompaction, contextLength, fitLine, epochTarget)')
    expect(view).toContain('[messages, lastCompaction, contextLength, fitLine, epochTarget]')
    expect(src(APP)).toContain('epochTarget={epochTarget}')
    expect(src(POPOUT)).toContain('epochTarget={epochTarget}')
  })
})
