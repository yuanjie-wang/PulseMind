/**
 * probe-compaction-live 的接线钉子（0.5.3 遗憾 3：压缩实测证据）。
 *
 * 回放探针（probe-compaction-replay）能证明「切割在给定输入上做了对的事」，
 * 但它自己造输入、自己判命中，回答不了「真模型真跑一轮时，压缩到底在经济上
 * 发生了什么」。live 探针的价值全部押在「它跑的就是生产路径」上——一旦它手
 * 里的窗口算术、日志格式、档位语义跟生产漂了，跑出来的切割画面就是探针在量
 * 一个虚构的引擎。这一组把四处必须同源的契约钉住（真模型跑在 probe 里，这里
 * 只做源码契约，同 probe-* + workflow 的既有分工）：
 *
 *   1. 探针的 ask/line 算术 === window-budget 的公式（不是抄一份常量）；
 *   2. 三条生产日志模板的字段顺序 === 探针三条正则的分组顺序；
 *   3. ride / 浅切 / 深切的分档语义（who sets cutTarget、唯一升格门、no-op 门
 *      在 epoch 标记之前、prewarm 只在真切时打日志）；
 *   4. 让证据成立的前提（allowedTools 空、真持久化路径、settings 克隆形态、
 *      临时 HOME 拒跑守卫、日志只认生产行）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EPOCH_DEEP_BAR, EPOCH_TRIGGER_PAD, OUTPUT_HEADROOM, fitLineOf, outputAsk } from '../src/renderer/src/agent/engine/window-budget'

const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')

const PROBE = read('scripts', 'probe-compaction-live.mjs')
const ENGINE = read('src', 'renderer', 'src', 'agent', 'AgentEngine.ts')
const COMPACTOR = read('src', 'renderer', 'src', 'agent', 'engine', 'context-compactor.ts')

/**
 * `open` 在 `src` 里第一次出现的位置；`after` 缺失即 `src.length`。
 * 用来钉「A 必须在 B 之前」这类控制流事实（no-op 门先于 epoch 标记、prewarm
 * 日志后于真切判定）——纯 substring 存在性证明不了顺序。
 */
function at(src: string, needle: string): number {
  const i = src.indexOf(needle)
  expect(i, `missing: ${needle}`).toBeGreaterThan(-1)
  return i
}

describe('probe arithmetic IS window-budget arithmetic (not a copy)', () => {
  it('uses the probe window where the numbers stay small enough to force cuts', () => {
    // 24K 窗口 / 4K 输出：跑 14 轮，副本才会长到越过线；窗口再大要几十轮、
    // 窗口再小 ride 区间的样本就没机会出现。
    expect(PROBE).toContain('const CTX = 24_000')
    expect(PROBE).toContain('const MAX_TOKENS = 4_096')
  })

  it('ask = floor(maxTokens × OUTPUT_HEADROOM) — the probe literal equals the constant', () => {
    // 探针写死 1.5（不 import，因为它跑在 esbuild 打包的独立进程里），这把锁
    // 保证「写死的那个数」仍是 OUTPUT_HEADROOM 的值：改常量不改探针即红。
    expect(PROBE).toContain('const EXPECTED_ASK = Math.floor(MAX_TOKENS * 1.5)')
    expect(Math.floor(4_096 * Number(PROBE.match(/MAX_TOKENS \* (\d+(?:\.\d+)?)/)?.[1])), 'probe multiplier must equal OUTPUT_HEADROOM').toBe(outputAsk(4_096))
    expect(OUTPUT_HEADROOM).toBe(1.5)
    expect(outputAsk(4_096)).toBe(6_144)
  })

  it('line = window − ask − EPOCH_TRIGGER_PAD — the probe literal equals the constant', () => {
    expect(PROBE).toContain('const EXPECTED_LINE = CTX - EXPECTED_ASK - 5_000')
    const pad = Number(PROBE.match(/EXPECTED_ASK - (\d[\d_]*)/)?.[1].replace(/_/g, ''))
    expect(pad, 'probe pad must equal EPOCH_TRIGGER_PAD').toBe(EPOCH_TRIGGER_PAD)
    expect(EPOCH_TRIGGER_PAD).toBe(5_000)
    // 完整恒等式落一次地：探针报告的 line 就是生产此刻会给的那条线。
    expect(fitLineOf(24_000, 4_096)).toBe(12_856)
    expect(fitLineOf(24_000, 4_096)).toBe(24_000 - outputAsk(4_096) - EPOCH_TRIGGER_PAD)
  })

  it('the deep bar the probe leans on is the same fixed 4K', () => {
    // 探针靠「overshoot 超过升格门才深切」来设计注水量；这个门是固定 4K，换个
    // 比例版会让探针的「必深切」前提失效。
    expect(EPOCH_DEEP_BAR).toBe(4_000)
    expect(COMPACTOR).toContain('deep = overshoot > EPOCH_DEEP_BAR')
  })
})

describe('the three production log templates keep the field order the probe parses', () => {
  it('fit line: price, line, y, ask, overshoot, Δ, deep, cut, target, arrow, [strategies]', () => {
    // 生产发射点（AgentEngine prepareLoopRequest）：字段顺序就是 parseFit 正则
    // 的分组顺序。任意一处调序/改名都会让探针静默丢样本（fits 为空 → 断言
    // 第一条就红），所以这里逐段钉原文。
    expect(ENGINE).toContain('[AgentEngine] fit price=${Math.round(price)} line=${Math.round(line)} ')
    expect(ENGINE).toContain('y=${totalWindow} ask=${outputAsk(opts.maxTokens)} ')
    expect(ENGINE).toContain('overshoot=${overshoot} Δ=${Math.round(this.compactor.depthFor(totalWindow))} ')
    expect(ENGINE).toContain("deep=${cut?.cut ? (cut.deep ? 'yes' : 'no') : '-'} ")
    expect(ENGINE).toContain('target=${Math.round(cutTarget ?? line)} → ${Math.round(this.compactor.priceFullCopy(pipelineMessages, fixedOverhead))}')
    // 探针侧分组顺序与之逐字对应。
    expect(PROBE).toContain('price=(-?\\d+) line=(-?\\d+) y=(\\d+) ask=(\\d+) overshoot=(-?\\d+) Δ=(\\d+) deep=(\\S+) cut=(\\w+)')
    expect(PROBE).toContain('target=(-?\\d+) → (-?\\d+)(?: \\[([^\\]]+)\\])?')
  })

  it('directCut line: strategies, em-dash, before → after, parenthesised depth', () => {
    expect(COMPACTOR).toContain("[AgentEngine] directCut: ${strategies.join('+')} — copy ${priceBefore} → ${priceAfter} ")
    // margin 是 2026-12-01 的浅档落点余量 δ（诊断字段）：它落在括号里，探针的
    // `\((.*)\)$` 仍是贪婪整段，不需要改解析。
    expect(COMPACTOR).toContain("line ${shallow}, margin ${shallowMargin}, deep=${deep ? 'yes' : 'no'}")
    expect(PROBE).toContain('directCut: (\\S+) — copy (\\d+) → (\\d+) \\((.*)\\)$')
  })

  it('prewarm line: source, strategies, deep, dropped, replays, tokens', () => {
    expect(COMPACTOR).toContain("[AgentEngine] prewarm (${source}): ${result.strategies.join('+')} deep=${result.deep ? 'yes' : 'no'} ")
    expect(PROBE).toContain('prewarm \\((\\S+)\\): (\\S+) deep=(\\S+) dropped (\\d+), replays (\\d+), tokens ~(\\d+) → ~(\\d+)')
  })
})

describe('ride / shallow / deep tiers — the probe can only see what this control flow emits', () => {
  it('a crossing request cuts at the shallow line, and carries shallowTokens so the engine can upgrade', () => {
    // 只有「越线」这条臂设 cutTarget；被动/工具走同一行，overflow 与 manual
    // 是各自点名的单级路径（探针不制造这两种，故只钉被动臂）。
    expect(ENGINE).toContain('else if (price > line) cutTarget = line')
    expect(ENGINE).toContain('...(twoTier ? { shallowTokens: line } : {}),')
  })

  it('the shallow→deep upgrade is ONE gate, evaluated once on the frozen copy', () => {
    // 探针 9 次切割全 deep，靠的就是 overshoot 5.4K > 4K 这一门；它是唯一门，
    // 且必须在 cut 时刻、冻结副本上算（比例版会破 5K 垫的 ride 承诺）。
    const gate = at(COMPACTOR, 'const overshoot = this.copyTokens(working, overhead) - shallow')
    expect(COMPACTOR.slice(gate, gate + 200)).toContain('deep = overshoot > EPOCH_DEEP_BAR')
  })

  it('the no-op gate returns BEFORE strategies.push(epoch) — a ride never carries the epoch marker', () => {
    // 这是「cut=no ⇒ strategies 空」和「真切 ⇒ 必有 epoch」两条断言的承重面：
    // 先 return（strategies 仍空），后 push('epoch')，顺序不可反。
    const noop = at(COMPACTOR, 'if (strategies.length === 0) {')
    const push = at(COMPACTOR, "strategies.push('epoch')")
    expect(noop).toBeLessThan(push)
    // no-op 分支报 cut:false（若报 true，refill breaker 会被从不移动的头顶上）。
    expect(COMPACTOR.slice(noop, noop + 260)).toContain('cut: false')
  })

  it('prewarm prints its line only AFTER confirming it really cut', () => {
    // `if (!result.cut) return null` 在 prewarm 日志之前 ⇒ 探针的 `prewarms=0`
    // 读作「post-turn 臂跑了但每次都空转」，而不是「没跑」——顺序即语义。
    const bail = at(COMPACTOR, 'if (!result.cut) return null')
    const log = at(COMPACTOR, '[AgentEngine] prewarm (')
    expect(bail).toBeLessThan(log)
  })
})

describe('the premises that make its evidence about the production path', () => {
  it('zero tools ⇒ the shallow tier can only no-op, so every real cut is the deep path', () => {
    // 浅档（nano/图片归档）无材料可切；探针想要的是「深切真的落地」的干净样本。
    expect(PROBE).toContain('allowedTools: [],')
  })

  it('persists through the real conversation path — the cache dimension only exists there', () => {
    expect(PROBE).toContain("saveConversation(agentMessagesToConversation(h.messages, sessionId, 'compaction live probe'))")
  })

  it('clones settings to a tiny window but refuses ciphertext keys', () => {
    expect(PROBE).toContain("if (/^enc:/.test(String(owner.apiKey ?? ''))) {")
    expect(PROBE).toContain('encryptSecrets: false,')
    // 旧扁平形态不得继续遮蔽 providers[]（读取侧会自动归组）。
    expect(PROBE).toContain('delete clone.profiles')
    expect(PROBE).toContain('providers: [{ ...owner, models: [{ ...model, maxTokens: MAX_TOKENS, contextLength: CTX }] }]')
  })

  it('takes its knobs from the environment and runs degraded-runtime-safe', () => {
    for (const knob of ['PM_CM_PROFILE', 'PM_CM_TURNS', 'PM_CM_KEEP_DIR', 'PM_CM_SETTINGS']) {
      expect(PROBE, `missing knob ${knob}`).toContain(knob)
    }
    // 持久 shell 的 fd3 哨兵在 ELECTRON_RUN_AS_NODE 降级运行时不可靠。
    expect(PROBE).toContain("PM_PERSISTENT_SHELL: '0',")
    expect(PROBE).toContain("ELECTRON_RUN_AS_NODE: '1',")
  })

  it('refuses to run outside its temp HOME (never touches the user data dir)', () => {
    expect(PROBE).toContain("if (!DATA_DIR.startsWith(home)) throw new Error('DATA_DIR outside PM_HOME — refusing to run')")
    expect(PROBE).toContain("if (!home) throw new Error('PM_HOME missing')")
  })

  it('intercepts only whole production log lines — not the assertion echoes that quote them', () => {
    // startsWith，不是 includes：check() 也走 console.log，detail 里复述生产日志
    // 原文（「the cut carries the epoch marker」那条就是 cuts[0].raw），includes
    // 会把断言自己的回显再吞一次——首轮 metrics 的 directCutLogs 从 9 变 10、
    // 多出一条与首次切割同字节的幽灵记录即此。
    expect(PROBE).toContain("if (text.startsWith('[AgentEngine] fit ')) {")
    expect(PROBE).toContain("} else if (text.startsWith('[AgentEngine] directCut:')) {")
    expect(PROBE).toContain("} else if (text.startsWith('[AgentEngine] prewarm (')) {")
    // 负扫：拦截条件不得回退成 includes（会重新引入幽灵样本）。
    expect(PROBE).not.toContain("text.includes('[AgentEngine] directCut:')")
  })
})

describe('the shrink assertion measures the cut, not the transcript growth', () => {
  it('reads the cut row’s own price → after, with a directCut-row fallback', () => {
    // fit 行的 `→ after` 就是切后副本定价，两者相减才是这次切割的真实收缩量。
    expect(PROBE).toContain('const cutRows = fitCuts.length')
    expect(PROBE).toContain('? fitCuts.map((f) => ({ before: f.price, after: f.after, raw: f.raw }))')
    expect(PROBE).toContain(': cuts.map((c) => ({ before: c.before, after: c.after, raw: c.raw }))')
  })

  it('requires EVERY cut to drop ≥1 000 on its own line', () => {
    expect(PROBE).toContain('const tinyCuts = cutRows.filter((r) => !(r.after <= r.before - 1_000))')
    expect(PROBE).toContain('cutRows.length > 0 && tinyCuts.length === 0')
  })

  it('records the false start in-source (a later-request comparison measures growth, not the cut)', () => {
    // 首版拿「后续请求价格更低」判收缩，实测 9 次切割每次缩 2.6–2.8K 却判红——
    // 每轮注水 ≈3K，一轮内就把缺口填回，price 是锯齿不是单调下降。
    expect(PROBE).toContain('不能拿后来请求的 price 比')
    expect(PROBE).toContain('price 是锯齿不是单调下降')
  })
})
