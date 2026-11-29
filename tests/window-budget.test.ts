import { describe, expect, it } from 'vitest'
import { DEFAULT_OUTPUT_RESERVE, EPOCH_TRIGGER_PAD, fitLineOf, outputAsk, wireMaxTokens } from '../src/renderer/src/agent/engine/window-budget'

/**
 * The numbers below are the ones that were WRONG before this module existed:
 * every compaction gate divided by `opts.contextLength`, the provider's total
 * window, while the request built on that decision also asked for `max_tokens`
 * of output. A gate that fires at 0.9 × total therefore arms a request that
 * cannot fit.
 *
 * PLAN-compaction-fit-line replaced that ratio gate with ONE absolute line,
 * `fitLineOf(y, maxTokens) = y − ask − 5K` (`price > T` ⟺ `price + ask + 5K >
 * y`). The invariant every assertion below leans on is that identity: the line
 * plus the wire ask plus the fixed pad is exactly the window. There is no
 * "reserve ≤ half the window" clamp any more — a window too small for ask + pad
 * floors the line at 0, which means "cut immediately", and that is the honest
 * answer for a config that cannot ship a request at all.
 *
 * The 21K-cap story survives as history: an earlier reserve capped at 21K
 * (copied from ZCode) reserved 21K while asking 32K, so the "safe" gate armed a
 * 72_082-token request against a 65_536 window. `outputAsk` uses the WIRE value
 * (config × 1.5) for exactly this reason — the ask, not the config, is what the
 * provider counts.
 */
describe('fitLineOf — one line, and the window identity closes on it', () => {
  it('sits at y − wire ask − 5K (200K / 32K → 147000)', () => {
    // ask = 48,000 (32K × 1.5), pad = 5,000 → T = 147,000 (73.5% of 200K).
    expect(outputAsk(32_000)).toBe(48_000)
    expect(fitLineOf(200_000, 32_000)).toBe(147_000)
    expect(fitLineOf(200_000, 32_000) + outputAsk(32_000) + EPOCH_TRIGGER_PAD).toBe(200_000)
  })

  it('a request armed AT the line uses the window exactly — never overshoots', () => {
    // The property the old ratio gate could only approximate: at price == T,
    // price + ask + pad == y. One token past it and the predicate is true.
    for (const [window, maxTokens] of [[200_000, 32_000], [128_000, 16_000], [65_536, 16_000]]) {
      const line = fitLineOf(window, maxTokens)
      expect(line + outputAsk(maxTokens) + EPOCH_TRIGGER_PAD, `${window}/${maxTokens}`).toBe(window)
    }
  })

  it('keeps a small provider-reported window solvable', () => {
    // 65_536 is a real value from the 400-oscillation loop (stream-runner
    // re-aims contextLength down to it). With the 16K default the line is
    // 36,536 (55.8%) — still a positive, usable boundary; the retired 21K-cap
    // version armed 72_082 tokens against this window, i.e. the very loop the
    // re-aim exists to close.
    expect(fitLineOf(65_536, 16_000)).toBe(36_536)
    expect(fitLineOf(65_536, 16_000) + outputAsk(16_000) + EPOCH_TRIGGER_PAD).toBe(65_536)
  })

  it('tracks the ask in both directions (not a fixed subtraction)', () => {
    // A 4K output limit needs only 6K of headroom…
    expect(fitLineOf(200_000, 4_000)).toBe(189_000)
    // …a 64K limit genuinely needs 96K on the wire, and the line moves with it.
    expect(fitLineOf(200_000, 64_000)).toBe(99_000)
  })

  it('falls back to the shared default ask when the config is unknown', () => {
    // 16_384 mirrors the main process's assembly default (`profile.maxTokens
    // ?? 16384`, session-manager.ts) — NOT ZCode's 32_000. The two defaults
    // must be one number: the ring's tick falls back here while the engine
    // gets the assembled value, and a split shifts the tick off the real
    // boundary by exactly the difference (the 768-token review find).
    // 16K 是 PLAN-compaction-fit-line D8 的数据门裁定（59 份真实响应 0 例
    // finish_reason=length）；两处缺省必须同刀。
    expect(DEFAULT_OUTPUT_RESERVE).toBe(16_384)
    const withDefault = 200_000 - Math.floor(DEFAULT_OUTPUT_RESERVE * 1.5) - EPOCH_TRIGGER_PAD
    expect(fitLineOf(200_000)).toBe(withDefault)
    // 0 and NaN both mean "the caller cannot say", never "reserve nothing".
    expect(fitLineOf(200_000, 0)).toBe(withDefault)
    expect(fitLineOf(200_000, Number.NaN)).toBe(withDefault)
    expect(fitLineOf(200_000, -1)).toBe(withDefault)
  })

  it('floors at zero instead of going negative on an unusable window', () => {
    // A 50K window with a 32K config asks 48K + 5K pad: nothing is left to
    // ride, so the line is 0 = "cut on every request". A negative line would
    // make `price > T` true for an empty copy and the cut target negative.
    expect(fitLineOf(50_000, 32_000)).toBe(0)
    expect(fitLineOf(1_000, 1_024)).toBe(0)
    expect(fitLineOf(0, 32_000)).toBe(0)
    expect(fitLineOf(-5, 32_000)).toBe(0)
    expect(fitLineOf(Number.NaN, 32_000)).toBe(0)
  })
})

describe('wireMaxTokens reads the same ask the line was drawn with', () => {
  it('wide window: the clamp is inert, the shipped ask is unchanged', () => {
    // 200K / 32K at cold-cut depth: room 82K ≫ 48K.
    expect(wireMaxTokens(32_000, 200_000, 118_000)).toBe(48_000)
    expect(wireMaxTokens(32_000, 200_000, 118_000)).toBe(outputAsk(32_000))
  })

  it('narrow window: clamps to the room the line left', () => {
    // Just above the line the ride is still legal: T + ask + pad == y, so a
    // request at T gets exactly `ask` of output room — the clamp only bites
    // once the copy rides PAST the line (an overflow recast, say).
    const line = fitLineOf(65_536, 16_000)
    expect(wireMaxTokens(16_000, 65_536, line)).toBe(outputAsk(16_000))
    expect(wireMaxTokens(16_000, 65_536, line + 6_000)).toBe(65_536 - (line + 6_000))
  })
})

// ── fitLineOf（PLAN-compaction-fit-line：`price + ask + 5K > y` 触发）────────
// 三个项各扛各的职责：ask（wire 值）扛输出、5K 固定垫扛估算误差（锚之后误差
// 收敛到尾部一条消息，不随窗口缩放）、Δ 的比例钳扛跑道（在 compactor 侧）。
// 环刻度线与这条线同一条——环分子已含 system/tools/state。
describe('fitLineOf / outputAsk', () => {
  it('trigger line sits at y − ask − 5K with the WIRE ask (×1.5)', () => {
    // 128K / 16K 配置：ask = 24,000，线 = 99,000（77.3%）——不是配置值 16K 的
    // 107K：ride 发货房间必须 ≥ wire 申请，思考网关可见回复不被钳回修复前。
    expect(outputAsk(16_000)).toBe(24_000)
    expect(fitLineOf(128_000, 16_000)).toBe(99_000)
  })

  it('the pad is FIXED 5K — it does not scale with the window', () => {
    // 0.95 比例版在 100K 处与固定垫精确相等（0.05y = 5K）；窗口越大固定垫
    // 保留越多（500K：94.2% vs 90%）——user 四轮裁定的「放大」随窗口自然增强。
    expect(fitLineOf(500_000, 16_000)).toBe(500_000 - 24_000 - 5_000)
    expect(fitLineOf(100_000, 16_000)).toBe(100_000 - 24_000 - 5_000)
  })

  it('unknown/invalid ask falls back to the shared default', () => {
    expect(outputAsk(undefined)).toBe(Math.floor(DEFAULT_OUTPUT_RESERVE * 1.5))
    expect(fitLineOf(128_000)).toBe(128_000 - Math.floor(DEFAULT_OUTPUT_RESERVE * 1.5) - 5_000)
    expect(outputAsk(0)).toBe(outputAsk(undefined))
    expect(outputAsk(Number.NaN)).toBe(outputAsk(undefined))
  })

  it('floors at zero so a degenerate window cannot arm a negative line', () => {
    expect(fitLineOf(0, 16_000)).toBe(0)
    expect(fitLineOf(-5)).toBe(0)
  })
})
