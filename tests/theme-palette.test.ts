// PLAN-dark-mode M1 — the palette and the theme wiring.
// palette.ts is pure (no DOM, no antd: the main process imports it), so the
// variable sheet and the resolution rule are covered directly. Everything DOM
// or React-shaped is asserted as source scans, because vitest here is
// node-env: the hooks and App cannot be mounted (same reasoning as
// tests/pending-approval.test.ts). Non-vacuity is built in: the AppLayout scan
// fails if a literal hover/ink colour returns to the shell stylesheet, and the
// wiring scans fail if any hop of the resolve chain is dropped.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PALETTE, buildThemeCss, resolveThemePreference } from '../src/renderer/src/theme/palette'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf-8')

describe('PALETTE', () => {
  it('light and dark define the exact same variable set', () => {
    expect(Object.keys(PALETTE.dark).sort()).toEqual(Object.keys(PALETTE.light).sort())
  })

  it('light values are the pre-dark-mode app, byte for byte', () => {
    // The probe pins live here: INK is the welcome send circle's rgb(0,0,0),
    // SURFACE_SUNK is the extension panel's mirrored user bubble, SURFACE the
    // shell ground. Changing any of these changes the light theme.
    expect(PALETTE.light['--pm-ink']).toBe('#000000')
    expect(PALETTE.light['--pm-sunk']).toBe('#f0f2f4')
    expect(PALETTE.light['--pm-surface']).toBe('#f7f7f8')
    expect(PALETTE.light['--pm-bg']).toBe('#ffffff')
    expect(PALETTE.light['--pm-link']).toBe('#1677ff')
    expect(PALETTE.light['--pm-text']).toBe('#262626')
    expect(PALETTE.light['--pm-hover']).toBe('rgba(0, 0, 0, 0.06)')
    // Updated 2026-11-23 (user): the sider's lower stop went from the neutral
    // #f0f0f0 to the warm #faf7f5 — the pin moves with the ruling, it is not
    // allowed to drift without one.
    expect(PALETTE.light['--pm-sidebar']).toBe('linear-gradient(180deg, #f5f7fa 0%, #faf7f5 100%)')
    // The message layer's own literals (M2/T2), pinned for the same reason: each
    // is a value a migrated component used to carry inline, and the light theme
    // is not allowed to move.
    expect(PALETTE.light['--pm-fill']).toBe('#f5f5f5')
    expect(PALETTE.light['--pm-fill-hover']).toBe('#ebebeb')
    expect(PALETTE.light['--pm-well']).toBe('#f6f8fa')
    expect(PALETTE.light['--pm-border-soft']).toBe('#e8e8e8')
    expect(PALETTE.light['--pm-frame']).toBe('#e0e0e0')
    expect(PALETTE.light['--pm-text-body']).toBe('#555555')
    expect(PALETTE.light['--pm-warn-bg']).toBe('#fff7e6')
    expect(PALETTE.light['--pm-warn-border']).toBe('#ffd591')
    expect(PALETTE.light['--pm-link-bg']).toBe('rgba(22, 119, 255, 0.08)')
    // The code card's wash (M2/T5) — the value is x-markdown's own `--light-bg`,
    // which is what paints the inner `<code>` inside the chat's markdown (the §8
    // probe measures both), so the standalone card and the chat's block agree.
    // 2026-12-19 视觉审计 #3：2%（user 2026-10-31「都统一为 2%」）在纯白 /
    // #141414 上看不出底色，浅色抬到 6%、深色抬到 8%。
    expect(PALETTE.light['--pm-code-bg']).toBe('rgba(0, 0, 0, 0.06)')
    expect(PALETTE.dark['--pm-code-bg']).toBe('rgba(255, 255, 255, 0.08)')
    // 2026-12-22 user: text-file previews use a lighter wash than code blocks.
    expect(PALETTE.light['--pm-preview-code-bg']).toBe('rgba(0, 0, 0, 0.03)')
    expect(PALETTE.dark['--pm-preview-code-bg']).toBe('rgba(255, 255, 255, 0.04)')
    // The shell interior's own literals (M3/T0) — the same pin, for the same
    // reason: every one of these was carried inline by a component before the
    // migration, and a "tidier" value here would be a light-mode change.
    expect(PALETTE.light['--pm-text-title']).toBe('#222222')
    // 2026-12-19「先做1」：浅色弱化墨阶整体提亮（见下方对比度门）。
    expect(PALETTE.light['--pm-text-secondary']).toBe('#5c5c5c')
    expect(PALETTE.light['--pm-text-dim']).toBe('#666666')
    expect(PALETTE.light['--pm-text-quiet']).toBe('#6a6a6a')
    expect(PALETTE.light['--pm-text-muted']).toBe('#707070')
    expect(PALETTE.light['--pm-text-soft']).toBe('#808080')
    expect(PALETTE.light['--pm-text-haze']).toBe('#8c8c8c')
    expect(PALETTE.light['--pm-text-faint']).toBe('#999999')
    expect(PALETTE.light['--pm-text-ghost']).toBe('#a6a6a6')
    expect(PALETTE.light['--pm-text-disabled']).toBe('#b3b3b3')
    expect(PALETTE.light['--pm-text-tertiary']).toBe('rgba(0, 0, 0, 0.45)')
    expect(PALETTE.light['--pm-hover-strong']).toBe('rgba(0, 0, 0, 0.08)')
    expect(PALETTE.light['--pm-fill-ghost']).toBe('rgba(0, 0, 0, 0.02)')
    expect(PALETTE.light['--pm-border-faint']).toBe('#f5f5f5')
    expect(PALETTE.light['--pm-row-hover']).toBe('#f7f7f7')
    expect(PALETTE.light['--pm-card']).toBe('#ffffff')
    expect(PALETTE.light['--pm-gold-accent']).toBe('#faad14')
    expect(PALETTE.light['--pm-error-status']).toBe('#ff4d4f')
    expect(PALETTE.light['--pm-error-bright']).toBe('#ff0000')
    // The rename is part of the same contract: the role the deliverables row and
    // the sidebar rows now share is `--pm-row-ink`, and its light value is the
    // `#444444` both of them carried.
    expect(PALETTE.light['--pm-row-ink']).toBe('#444444')
    expect(PALETTE.light['--pm-tile-ink']).toBeUndefined()
    // The welcome band's own literals (M3/T1) — same pin, same reason: each was
    // carried inline by ProjectCards/WelcomeSuggestions before the migration.
    expect(PALETTE.light['--pm-card-soft']).toBe('#f7f7f8')
    expect(PALETTE.light['--pm-card-soft-hover']).toBe('#efeff1')
    expect(PALETTE.light['--pm-dash-border']).toBe('#c8c8cc')
    expect(PALETTE.light['--pm-skeleton']).toBe('#e9e9ec')
    // The preview layer's own literals (M4/T1–T3) — same pin, same reason:
    // each was carried inline by a preview component before the migration.
    // --pm-sheet-ink deserves its note: its light value is the antd colorText
    // the xlsx grid used to INHERIT from the App wrapper, now written down.
    expect(PALETTE.light['--pm-desk']).toBe('#e9eaee')
    expect(PALETTE.light['--pm-shadow-page']).toBe('0 1px 4px rgba(0, 0, 0, 0.18)')
    expect(PALETTE.light['--pm-link-bg-solid']).toBe('#e6f4ff')
    expect(PALETTE.light['--pm-sheet-ink']).toBe('rgba(0, 0, 0, 0.88)')
    expect(PALETTE.light['--pm-input-border']).toBe('#e0e0e6')
    expect(PALETTE.light['--pm-btn-disabled']).toBe('#d9d9d9')
    expect(PALETTE.light['--pm-danger-wash']).toBe('rgba(0, 0, 0, 0.04)')
  })

  it('the browser pane body is the ruled #f4f4f5 in light, dark keeps the pane dark', () => {
    // 用户裁定 2026-12-16「给个背景色」（同日由 #F2F2F2 修订为 #F4F4F5），
    // 取代 2026-09-17 的「面板统一为白」：面板底走独立令牌 --pm-pane-body
    // 而不是复用 --pm-bg，因为两条 chrome 行仍是白的、只有页面区转灰。
    // 暗色不跟翻——原生页面永远是亮色画布，暗面板照旧用面板底暗色
    // （= --pm-bg 的值）。
    expect(PALETTE.light['--pm-pane-body']).toBe('#f4f4f5')
    expect(PALETTE.dark['--pm-pane-body']).toBe(PALETTE.dark['--pm-bg'])
  })

  it('the recording accent is its own role, riding the red status pair', () => {
    // 录音红不是错误红：红色在这里的意思是「正在听」。今天两者取值相同，
    // 但那是一致而不是同一角色——所以是一对独立令牌，而不是复用
    // --pm-error-status。谁想调动其中一方，不该被另一方拦住。
    for (const mode of ['light', 'dark'] as const) {
      expect(PALETTE[mode]['--pm-rec-accent']).toBe(PALETTE[mode]['--pm-error-status'])
      // 发光的颜色必须带 alpha：它是一层叠加，不能盖住卡片自己的玻璃阴影
      expect(PALETTE[mode]['--pm-rec-glow']).toMatch(/^rgba\(255,/)
    }
    expect(PALETTE.light['--pm-rec-glow']).toBe('rgba(255, 77, 79, 0.32)')
    expect(PALETTE.dark['--pm-rec-glow']).toBe('rgba(255, 120, 117, 0.34)')
  })

  it('keeps the ink and border ladders ordered across the flip', () => {
    // Both families are read against opposite grounds, so each runs monotone in
    // both modes and *reverses* its direction: the ink ladder starts at the
    // strongest ink (darkest in light, brightest in dark) and the border ladder
    // at its faintest member (lightest in light, darkest in dark). That is what
    // makes a dark screen read as the same design rather than an inverted one —
    // and it is the assertion a careless new rung breaks.
    const lum = (hex: string): number => {
      const m = /^#([0-9a-f]{6})$/.exec(hex)
      if (!m) throw new Error(`not a hex colour: ${hex}`)
      const n = parseInt(m[1], 16)
      return ((n >> 16) & 255) + ((n >> 8) & 255) + (n & 255)
    }
    const direction = (xs: number[]): number => {
      const deltas = xs.slice(1).map((x, i) => x - xs[i])
      expect(deltas.every((d) => d !== 0)).toBe(true)
      const up = deltas.every((d) => d > 0)
      const down = deltas.every((d) => d < 0)
      expect(up || down).toBe(true)
      return up ? 1 : -1
    }
    const ladders = [
      // --pm-text-dim (M2/T3) sits between secondary and quiet in both columns:
      // #666666 between #5c5c5c and #6a6a6a, #a0a0a0 between #a6a6a6 and #999999.
      // --pm-text-ghost (M3/T0) sits between faint and disabled — the last rung
      // that is still meant to be read: #a6a6a6 between #999999 and #b3b3b3,
      // #4f4f4f between #595959 and #4d4d4d. --pm-text-haze (M3/T1) slots
      // between soft and faint: #8c8c8c in light, #6e6e6e in dark. (Light
      // values recalibrated 2026-12-19「先做1」— see the contrast gate below.)
      ['--pm-text-secondary', '--pm-text-dim', '--pm-text-quiet', '--pm-text-muted', '--pm-text-soft', '--pm-text-haze', '--pm-text-faint', '--pm-text-ghost', '--pm-text-disabled'],
      // --pm-border-faint (M3/T0) is the family's new faintest member: #f5f5f5
      // below #f0f0f0 in light, #262626 below #2b2b2b in dark.
      ['--pm-border-faint', '--pm-border-hairline', '--pm-border-soft', '--pm-frame', '--pm-border', '--pm-border-strong'],
    ]
    for (const ladder of ladders) {
      const light = direction(ladder.map((k) => lum(PALETTE.light[k])))
      const dark = direction(ladder.map((k) => lum(PALETTE.dark[k])))
      expect(dark).toBe(-light)
    }
  })

  it('chart series borrow the app semantic tokens, not a private Tailwind palette (audit #5)', () => {
    // 序列色不再另起一套 --pm-chart-*：输出=warn 橙；缓存命中与未命中输入
    // 用同一 link 蓝系深浅（缓存=link-soft 浅档、未命中=link 基准），用户
    // 2026-12-19 裁定不要紫、输入两段同色系、橙蓝搭配（输出橙/输入蓝）。
    // echarts 画布读不到 CSS 变量，所以 StatisticsPage 从 PALETTE 取字面量。
    const page = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(page).toContain("import { PALETTE } from '../../theme/palette'")
    for (const token of ['--pm-warn', '--pm-link', '--pm-link-soft']) {
      expect(page, token).toContain(`PALETTE.light['${token}']`)
      expect(page, token).toContain(`PALETTE.dark['${token}']`)
      expect(PALETTE.light[token], token).toBeTruthy()
      expect(PALETTE.dark[token], token).toBeTruthy()
    }
    expect(PALETTE.light['--pm-link-soft']).toBe('#69b1ff')
    expect(PALETTE.dark['--pm-link-soft']).toBe('#91caff')
    // 独立的 --pm-chart-* 令牌已退役，统计页也不再消费 verdict / success 色系。
    expect(PALETTE.light['--pm-chart-0']).toBeUndefined()
    expect(PALETTE.dark['--pm-chart-0']).toBeUndefined()
    // 旧私有色值不得回流（Tailwind 序列色与 9 条硬编码 chrome 灰）。
    for (const literal of ['#0284c7', '#0ea5e9', '#0d9488', '#2dd4bf', '#7c3aed', '#a78bfa', '#8c8c8c', '#a6a6a6', '#999999', '#e8e8e8', '#f0f0f0', '#1f1f1f', '#262626', '--pm-verdict-4', '--pm-verdict-5', '--pm-retry-ink', '--pm-success', '--pm-success-status']) {
      expect(page, literal).not.toContain(`'${literal}'`)
    }
  })

  it('the readable light rungs clear 4.5:1 on the white and sidebar grounds', () => {
    // 2026-12-19「先做1」：浅色弱化墨阶原本只有 secondary 过 AA（on white：
    // muted 2.85、quiet 3.54、faint 1.92，而 dark 同阶是 5.5–6.5，两套主题
    // 易读性不对称）。这条门锁住重标定后的下限，防止下次「看起来太深」又
    // 被调回去：可读四档在 --pm-bg 与 --pm-surface 上都 ≥ 4.5:1，装饰档
    // 仍保持可辨且有界，深色 verdict 紫不再单独跌出 4:1。
    const rgb = (hex: string): number[] => {
      const m = /^#([0-9a-f]{6})$/.exec(hex)
      if (!m) throw new Error(`not a hex colour: ${hex}`)
      const n = parseInt(m[1], 16)
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    }
    const lin = (c: number): number => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    const L = (hex: string): number => {
      const [r, g, b] = rgb(hex)
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }
    const contrast = (a: string, b: string): number => {
      const [hi, lo] = [L(a), L(b)].sort((x, y) => y - x)
      return (hi + 0.05) / (lo + 0.05)
    }
    const light = PALETTE.light
    for (const ground of ['--pm-bg', '--pm-surface']) {
      for (const key of ['--pm-text-secondary', '--pm-text-dim', '--pm-text-quiet', '--pm-text-muted']) {
        expect(contrast(light[key], light[ground]), `${key} on ${ground}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    // 装饰档：soft 仍过 3:1（大号/图形门槛），disabled 仍可辨（≥1.8）。
    expect(contrast(light['--pm-text-soft'], light['--pm-bg'])).toBeGreaterThanOrEqual(3)
    expect(contrast(light['--pm-text-disabled'], light['--pm-bg'])).toBeGreaterThanOrEqual(1.8)
    // 深色 verdict 七色在 --pm-bg 上都 ≥ 4.5；紫在用户气泡 --pm-sunk 上
    // 至少与其余锚点色同一水平（≥4:1，旧 #9254de 只有 2.73）。
    for (let i = 0; i <= 6; i++) {
      expect(contrast(PALETTE.dark[`--pm-verdict-${i}`], PALETTE.dark['--pm-bg']), `dark verdict-${i}`).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(PALETTE.dark['--pm-verdict-4'], PALETTE.dark['--pm-sunk']), 'dark verdict-4 on sunk').toBeGreaterThanOrEqual(4)
  })

  it('the user bubble clears every ground it can be painted on', () => {
    // User report 2026-09-21: 「深色模式下，在各种助手中，用户输入的消息的气泡，看
    // 不到背景色了」. The bubble is --pm-sunk and the two built-in assistants paint
    // the chat transcript inside --pm-card, which in dark was the SAME #262626 —
    // so the capsule vanished there and nowhere else (light's #f0f2f4 sits 13 off
    // its #ffffff card). A relationship, not a hex: dark's values are free to
    // move, but this one may not collapse onto a ground it is drawn on.
    const delta = (a: string, b: string): number => {
      const rgb = (hex: string): number[] => {
        const m = /^#([0-9a-f]{6})$/.exec(hex)
        if (!m) throw new Error(`not a hex colour: ${hex}`)
        const n = parseInt(m[1], 16)
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
      }
      const [x, y] = [rgb(a), rgb(b)]
      return Math.round((Math.abs(x[0] - y[0]) + Math.abs(x[1] - y[1]) + Math.abs(x[2] - y[2])) / 3)
    }
    const mean = (hex: string): number => {
      const n = parseInt(/^#([0-9a-f]{6})$/.exec(hex)![1], 16)
      return (((n >> 16) & 255) + ((n >> 8) & 255) + (n & 255)) / 3
    }
    // The two grounds a transcript actually lands on: the assistant column's card
    // (FormAssistColumn) and the chat/assistant-pane ground.
    const FLOOR = 10
    for (const mode of ['light', 'dark'] as const) {
      const sunk = PALETTE[mode]['--pm-sunk']
      for (const ground of ['--pm-card', '--pm-bg']) {
        expect(delta(sunk, PALETTE[mode][ground]), `${mode} --pm-sunk on ${ground}`).toBeGreaterThanOrEqual(FLOOR)
      }
      // …and the direction is the inverted one the role documents: darker than its
      // ground in light, lighter in dark. Same step, opposite sign.
      const card = PALETTE[mode]['--pm-card']
      expect(mode === 'dark' ? mean(sunk) > mean(card) : mean(sunk) < mean(card), `${mode} --pm-sunk direction`).toBe(true)
    }
    // The tool block's header hover is the same story on the same card — it is
    // --pm-fill-hover's only consumer, and it must read as a change of fill.
    expect(delta(PALETTE.dark['--pm-fill-hover'], PALETTE.dark['--pm-card'])).toBeGreaterThanOrEqual(6)
    expect(delta(PALETTE.light['--pm-fill-hover'], PALETTE.light['--pm-card'])).toBeGreaterThanOrEqual(6)
  })

  it('dark flips the alpha overlays to white ink, not black', () => {
    // Black alphas are invisible on a dark ground — the whole point of the
    // hover/veil variables.
    expect(PALETTE.dark['--pm-hover']).toMatch(/^rgba\(255/)
    expect(PALETTE.dark['--pm-veil']).toMatch(/^rgba\(255/)
    expect(PALETTE.dark['--pm-veil-strong']).toMatch(/^rgba\(255/)
    // The three M3/T0 overlays too — the selected-row wash, the patch bar's
    // paper and the nav caret's ink are all black alphas in light, and a black
    // alpha on a dark ground is nothing at all.
    expect(PALETTE.dark['--pm-hover-strong']).toMatch(/^rgba\(255/)
    expect(PALETTE.dark['--pm-fill-ghost']).toMatch(/^rgba\(255/)
    expect(PALETTE.dark['--pm-text-tertiary']).toMatch(/^rgba\(255/)
    expect(PALETTE.dark['--pm-ink']).toBe('#e6e6e6')
    expect(PALETTE.dark['--pm-ink-contrast']).toBe('#000000')
    // The link wash is a *tint*, not a veil: dark lifts the link blue's alpha
    // instead of turning it white.
    expect(PALETTE.dark['--pm-link-bg']).toMatch(/^rgba\(64, 150, 255/)
  })
})

describe('buildThemeCss', () => {
  const css = buildThemeCss()

  it('declares light on :root first and dark on [data-theme] second (order is the cascade)', () => {
    const rootAt = css.indexOf(':root {')
    const darkAt = css.indexOf("[data-theme='dark'] {")
    expect(rootAt).toBeGreaterThanOrEqual(0)
    expect(darkAt).toBeGreaterThan(rootAt)
  })

  it('carries every variable in both blocks', () => {
    // 数字段合法（--pm-verdict-0..6 结果状态调色板，2026-11-18）：字符类不带
    // 0-9 会让那七行整体不匹配，「集漂移即红」的门对新增变量静默失明。
    const namesIn = (section: string): string[] => [...section.matchAll(/(--pm-[a-z0-9-]+):/g)].map((m) => m[1])
    const root = css.slice(css.indexOf(':root {'), css.indexOf("[data-theme='dark']"))
    const dark = css.slice(css.indexOf("[data-theme='dark']"))
    expect(namesIn(dark).sort()).toEqual(namesIn(root).sort())
    expect(namesIn(root).sort()).toEqual(Object.keys(PALETTE.light).sort())
  })

  it('emits the exact light values verbatim', () => {
    expect(css).toContain('--pm-ink: #000000;')
    expect(css).toContain('--pm-sunk: #f0f2f4;')
  })
})

describe('resolveThemePreference', () => {
  it('resolves the system preference against the OS answer', () => {
    expect(resolveThemePreference('system', true)).toBe('dark')
    expect(resolveThemePreference('system', false)).toBe('light')
  })

  it('passes concrete modes through and treats unknown values as light', () => {
    expect(resolveThemePreference('dark', false)).toBe('dark')
    expect(resolveThemePreference('light', true)).toBe('light')
    expect(resolveThemePreference(undefined, true)).toBe('light')
    expect(resolveThemePreference('bogus', true)).toBe('light')
  })
})

describe('wiring (source scans — node-env cannot mount the App)', () => {
  it('dom.ts guards every DOM touch so vitest can import it', () => {
    const src = read('src/renderer/src/theme/dom.ts')
    expect(src).toContain("typeof document === 'undefined'")
    expect(src).toContain("typeof localStorage === 'undefined'")
  })

  it('main.tsx installs the variable sheet and applies the mirror before React mounts', () => {
    const src = read('src/renderer/src/main.tsx')
    expect(src).toContain('installThemeVars()')
    expect(src).toContain('applyThemePreference(bootThemePref')
    expect(src.indexOf('installThemeVars()')).toBeLessThan(src.indexOf('ReactDOM.createRoot'))
  })

  it('App.tsx resolves the preference, listens for OS flips and writes the mirror', () => {
    const src = read('src/renderer/src/App.tsx')
    expect(src).toContain("window.matchMedia('(prefers-color-scheme: dark)')")
    expect(src).toContain("mq.addEventListener('change', onChange)")
    expect(src).toContain('applyThemeAttr(resolvedTheme)')
    expect(src).toContain('writeThemeMirror(themePref)')
    expect(src).toContain('buildAntdTheme(resolvedTheme)')
  })

  it('the main process resolves system against nativeTheme on boot, save and OS flip', () => {
    const index = read('src/main/index.ts')
    expect(index).toContain('resolveThemePreference(')
    expect(index).toContain("nativeTheme.on('updated'")
    expect(index).toContain('WINDOW_BACKGROUND[bootThemeMode]')
    // The save-side resolution lives in the shared side-effects module (both
    // SETTINGS_SET and the template-pack import run it — 2026-11-10).
    const effects = read('src/main/services/settings-side-effects.ts')
    expect(effects).toContain('resolveThemePreference(settings.theme, nativeTheme.shouldUseDarkColors)')
  })

  it('AppLayout consumes the variables and no longer carries literal shell colours', () => {
    const src = read('src/renderer/src/components/layout/AppLayout.tsx')
    // The migration's own pin: the shell stylesheet reads the sheet. If a
    // literal hover/ink/scroller colour returns here, dark mode silently
    // breaks while light still looks fine — exactly the drift this prevents.
    expect(src).not.toContain('rgba(0, 5, 10')
    expect(src).not.toContain('#d0d0d0')
    expect(src).toContain('var(--pm-veil)')
    expect(src).toContain('var(--pm-sidebar)')
    expect(src).toContain('var(--pm-scrollbar)')
  })
})
