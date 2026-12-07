import type { ComponentProps, CSSProperties } from 'react'
import { theme as antdTheme } from 'antd'
import type { App as AntdApp, ThemeConfig } from 'antd'
import { INK, LINK, SURFACE, type ThemeMode } from './palette'

// ── Design tokens ──
// The app's visual language in one module: brand ink, the neutral ladder, the
// type/radius scales and the antd theme both algorithms build from. Components
// import these instead of repeating hex literals, so the palette cannot drift
// apart between surfaces. The color constants themselves live in palette.ts —
// the pure module the CSS variable sheet and the main process also read — and
// are re-exported here so existing import sites keep working. Values a probe
// pins stay byte-identical here: SURFACE_SUNK is the user bubble the extension
// panel mirrors by hand, and INK is the welcome send circle asserted at
// rgb(0,0,0).

export {
  INK,
  INK_HOVER,
  LINK,
  TEXT,
  TEXT_SECONDARY,
  TEXT_MUTED,
  TEXT_FAINT,
  BORDER,
  BORDER_HAIRLINE,
  SURFACE,
  SURFACE_SUNK,
  type ThemeMode,
  type ThemePreference,
} from './palette'

// ── Type scale ──
export const FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', Roboto, 'Helvetica Neue', 'Microsoft YaHei', Arial, 'Noto Sans', sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji'"
// Every font size in the renderer is one of these rungs — the literal is fine
// at the call site, the VALUE is what the ladder pins (tests/design-ladder
// scans the source). The ladder is the sizes the app actually set, not an
// ideal: before 2026-12-07 it declared four rungs while the two most-used
// sizes (11px ×168, 13px ×112) sat outside it, alongside 25 half-pixel
// values and 9/10px micro type. 11 is the floor for text AND icons.
//   xs      metadata, timestamps, badges, chrome labels
//   sm      captions, dense secondary UI
//   md      the transcript's reading size (chat body, tool cards)
//   base    general UI
//   lg      emphasized body
//   xl      titles
//   xxl     icon buttons, emoji glyphs
//   display hero numbers, empty-state illustrations
export const FONT_SIZE = { xs: 11, sm: 12, md: 13, base: 14, lg: 15, xl: 16, xxl: 18, display: 24 } as const
/** CJK never gets 700: PingFang has no bold cut and synthesizes one that goes
 *  fuzzy at small sizes — semibold is the heaviest weight in the app. */
export const FONT_WEIGHT = { regular: 400, medium: 500, semibold: 600 } as const

// Radius ladder (same contract as FONT_SIZE — the value is pinned, not the
// literal): micro 2 inline highlights, xs 4 chips / tags / skeleton bars,
// sm–md 6–8 controls, card 10 to lg 12 cards, xl 16 sheets and welcome cards,
// pills round. 4 and 10 joined on 2026-12-07: they were the two most-set
// radii in the app (35 and 29 sites) and off the declared ladder. A circle
// is `'50%'`, a pill is `pill` — never half the element's height spelled
// out (3 / 7 / 9 / 13 were exactly that, and broke whenever the height moved).
export const RADIUS = { micro: 2, xs: 4, sm: 6, md: 8, card: 10, lg: 12, xl: 16, pill: 999 } as const

// ── Motion ──
// A three-step duration ladder and ONE curve. Before this ladder the renderer
// carried 82 inline transitions across 11 durations (90ms–600ms) and a single
// custom easing — the segmented control's thumb curve, which is the curve
// here. antd's own motion tokens are fed the same values in buildAntdTheme, so
// a Dropdown, a Drawer and a hand-rolled transition keep one tempo. New motion
// reads these; the scattered literals are not rewritten in bulk (many are
// pinned strings).
export const MOTION = { fast: '0.12s', base: '0.16s', slow: '0.22s' } as const
export const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/** Monospace for code surfaces (fences, inline code, the code card's label).
 *  Before this token the renderer carried three stacks — bare `monospace` for
 *  x-markdown's own code elements, `Menlo, Consolas` in the shared highlighter
 *  and `SF Mono, Menlo` in the command card. SF Mono first (macOS ships it; the
 *  command card already chose it), `ui-monospace` as the platform's own mono,
 *  JetBrains Mono when the user installed it, then the old ladder. */
export const CODE_FONT = "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace"

/** The toast policy every `<AntdApp>` mounts with (three of them: the root
 *  provider in main.tsx, App.tsx's and PopoutApp's — a `useApp()` call resolves
 *  the nearest one, so the config has to be on all three or a toast's behaviour
 *  depends on where its caller happened to render). Before this the message
 *  instance ran on antd's bare defaults: no cap, so a retry loop calling
 *  `message.error` stacked one pill per attempt down the window; and top: 8,
 *  which straddles the 56px title bar and its centered title. */
export const MESSAGE_CONFIG: NonNullable<ComponentProps<typeof AntdApp>['message']> = {
  maxCount: 3,
  duration: 3,
  // Just under the title bar (TITLE_BAR_HEIGHT = 56): the window keeps its name while the toast is up.
  top: 64,
}

/** Numeric text (durations, token counts, ratios) aligns digit columns. */
export const TABULAR_NUMS: CSSProperties = { fontVariantNumeric: 'tabular-nums' }

/**
 * The ConfigProvider theme. Brand ink is the antd primary, which is what
 * replaces the app-wide `.ant-btn-primary` !important paint AppLayout used to
 * carry — antd's own hover and disabled states stay reachable, which the blunt
 * override used to erase. Dark mode flips the algorithm and inverts the solid
 * fill to light ink: black buttons vanish on a dark ground, light ones read.
 * The `mode` argument is the RESOLVED mode (see resolveThemePreference) — the
 * `system` preference never reaches here.
 */
export function buildAntdTheme(mode: ThemeMode): ThemeConfig {
  const dark = mode === 'dark'
  return {
    algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      fontFamily: FONT_FAMILY,
      colorPrimary: dark ? '#e6e6e6' : INK,
      colorLink: LINK,
      colorInfo: LINK,
      // Label on solid primary surfaces: white on ink (light), ink on light (dark).
      colorTextLightSolid: dark ? INK : '#ffffff',
      borderRadius: RADIUS.md,
      borderRadiusSM: RADIUS.sm,
      borderRadiusLG: RADIUS.lg,
      fontSize: FONT_SIZE.base,
      fontSizeSM: FONT_SIZE.sm,
      fontSizeLG: FONT_SIZE.lg,
      colorBgLayout: dark ? undefined : SURFACE,
      // Focus must read like hover: the ink primary derives controlOutline
      // rgba(0,0,0,0.75), which Input/Select/DatePicker/Radio draw as a 2px
      // halo — a border visually tripled in weight. Transparent leaves the
      // border-colour change as the only focus signal.
      controlOutline: 'transparent',
      // The root of the #404040 family the component fixes below keep working
      // around: controlItemBgActive derives from colorPrimaryBg, and under the
      // ink primary the "tint" is a DARK grey — while every consumer paints
      // dark ink on it in light mode. The visible breakage was the Dropdown's
      // own selected row (its sheet reads this alias directly, so no Menu
      // component token reaches it): the 项目 sort popup's current mode, the
      // composer's 授权 and the Table filter dropdown rendered black on
      // #404040, hovering the row black on #333. The same alias is the default
      // behind Menu's itemSelectedBg/itemActiveBg, Tree's nodeSelectedBg,
      // Transfer's selected rows, Calendar's itemActiveBg and Steps' finish
      // icon fill — one neutral pair heals all of them. The two values are the
      // pair Select's optionSelectedBg fix picked; hover is one step past the
      // selected grey per mode (light #ebebeb = --pm-fill-hover's literal).
      controlItemBgActive: dark ? '#333333' : '#f5f5f5',
      controlItemBgActiveHover: dark ? '#404040' : '#ebebeb',
      // ── Motion ──
      // One tempo with the app's own transitions (MOTION / EASE above). antd's
      // defaults are 0.1 / 0.2 / 0.3s under four different curves, so a
      // Dropdown (slide, ease-out-quint), a Modal (zoom, plain `ease`) and the
      // segmented control's thumb each kept a tempo of their own. The "in"
      // curves all take the app curve; the leave and spring curves (InQuint,
      // In/OutBack — a Checkbox's tick, a Wave) keep antd's: they shape an exit
      // or a small mechanical snap, not a surface arriving.
      motionDurationFast: MOTION.fast,
      motionDurationMid: MOTION.base,
      motionDurationSlow: MOTION.slow,
      motionEaseOut: EASE,
      motionEaseOutCirc: EASE,
      motionEaseOutQuint: EASE,
      motionEaseInOut: EASE,
      motionEaseInOutCirc: EASE,
    },
    components: {
      Select: {
        // The ink primary derives controlItemBgActive #404040, so the selected
        // dropdown option is dark grey under dark text. Neutral greys per mode:
        // the classic antd item grey in light, a step above the dark hover fill.
        optionSelectedBg: dark ? '#333333' : '#f5f5f5',
      },
      // The Table's selected row paints controlItemBgActive — the same derived
      // #404040 the Select fix above avoids, but across a WHOLE row: selecting
      // knowledge rows drew a charcoal stripe under dark text (light), and
      // dark mode's #535353 glows against the #141414 ground. The app's own
      // selected-row wash (--pm-hover-strong) per mode; hover one step past
      // it, above the plain rowHoverBg ladder.
      Table: {
        rowSelectedBg: dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
        rowSelectedHoverBg: dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.12)',
      },
      // A checked Checkbox is the primary with a colorWhite tick, and in dark
      // the primary is the near-white #e6e6e6 — the tick vanished (white on
      // white). Scoped colorWhite flips just the tick (the only colorWhite use
      // in the checkbox sheet) to ink, the same inversion solid primary
      // surfaces already take via colorTextLightSolid.
      Checkbox: dark ? { colorWhite: INK } : {},
      // The workspace tree is a DirectoryTree, and DirectoryTree's selected row
      // does NOT read the controlItemBgActive alias the pair above heals — it
      // has its own component tokens, defaulted to colorPrimary +
      // colorTextLightSolid: the ink primary under solid white text, i.e. the
      // selected file read 黑底白字 (user 2026-10-25: 选中行要灰底黑字). The same
      // neutral selected grey the fixes above use, with the row's ordinary
      // colorText so selection does not re-ink the label.
      Tree: {
        directoryNodeSelectedBg: dark ? '#333333' : '#f5f5f5',
        directoryNodeSelectedColor: dark ? 'rgba(255, 255, 255, 0.85)' : 'rgba(0, 0, 0, 0.88)',
      },
      // Radio's checked dot is the same mechanism's second consumer: the dot
      // paints colorWhite on a colorPrimary disc — in dark, white on
      // near-white, the tick-vanished shape again (the MCP 传输类型 radios
      // were unreadable). The radio sheet's colorWhite use is the dot alone,
      // so the same scoped flip applies (review0924 M8).
      Radio: dark ? { colorWhite: INK } : {},
      // Destructive buttons are neutral, not red: every shade a danger Button
      // draws (text, solid fill, border, hover/active) derives from this one
      // seed under the active algorithm. Grey in light; in dark the seed is the
      // light-ink #e6e6e6 the dark theme already uses for its primary, so a
      // danger button reads white (with ink text on the solid confirm) there.
      // Scoped to Button, so error text, validation states and status reds
      // elsewhere keep colorError. The `danger` prop and the
      // .ant-btn-dangerous class stay — only the paint changes.
      Button: {
        colorError: dark ? '#e6e6e6' : '#8c8c8c',
      },
      // A checked Switch is green (antd's green ramp; light base is the same
      // green-6 as --pm-success-status, dark takes its green-5 counterpart).
      // Scoped to the switch: the ink primary everywhere else is untouched.
      Switch: dark
        ? { colorPrimary: '#73d13d', colorPrimaryHover: '#95de64', colorPrimaryActive: '#52c41a' }
        : { colorPrimary: '#52c41a', colorPrimaryHover: '#73d13d', colorPrimaryActive: '#389e0d' },
      // Tooltip text rides colorTextLightSolid, which dark mode flips to ink
      // for solid primary buttons — black on the dark tooltip ground. The
      // tooltip keeps its own light text in both modes (240,240,240 in dark).
      Tooltip: {
        colorTextLightSolid: dark ? 'rgb(240, 240, 240)' : '#ffffff',
      },
    },
  }
}
