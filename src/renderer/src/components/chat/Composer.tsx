/**
 * The input composer shell: an antd `Sender` with the app's chrome (frosted
 * glass card, pill radius, soft shadow) and the send/stop button, shared by the
 * main chat and the tool studio so both look and behave identically.
 *
 * Callers own their value and submit semantics; `footerLeft` is where the chat
 * hangs its attachment buttons, `trailing` is the right cluster it builds in
 * front of the send button (context ring, model picker). The studio passes
 * neither and gets the bare composer. The forwarded ref is the Sender's own, so
 * a caller can drive the textarea imperatively (focus after an insert).
 */
import React, { forwardRef, useEffect, useRef, useState } from 'react'
import { Sender } from '@ant-design/x'
import { Button, Tooltip } from 'antd'
import { ArrowUpOutlined } from '@ant-design/icons'
import { hsvToCss } from '../../../../shared/hash-color'
import { PRESS_CLASS } from '../common/press'
import { MAX_USER_INPUT_CHARS } from '../../agent/engine/engine-constants'
import { useTranslation } from '../../i18n/useTranslation'
import { MESSAGE_COLUMN_MAX_WIDTH } from '../../../../shared/ui/layout-widths'

/** The Sender's imperative handle. Derived from the component itself because the
 *  package root exports `SenderProps` but not `SenderRef`. */
export type ComposerHandle = React.ElementRef<typeof Sender>

/** Visible width cap of the input card (the .ant-sender rule below) — one
 *  content column everywhere. InputArea's @-mention selector mirrors it so
 *  the popup is exactly as wide as the input box it belongs to. */
export const COMPOSER_MAX_WIDTH = 952

/** Hard character cap of the composer input (user ruling 2026-09-30: 「给输入框
 *  一个4k的上限」). The number lives in engine-constants (MAX_USER_INPUT_CHARS)
 *  because prepareTurn clamps at the same line as the protocol backstop and
 *  AgentEngine must not import a component module. Enforcement lives in the
 *  onChange wrapper below, NOT in an antd maxLength prop: @ant-design/x's
 *  Sender does not declare maxLength, and its imperative insert() (the
 *  @-mention path) writes the DOM value directly — but that insert still
 *  reports through the context onChange, which lands on this prop (verified
 *  against the package source), so every mutation of the box (typing, paste,
 *  mention insert, history recall) funnels through here. A paste past the cap
 *  is CLIPPED, not rejected; the counter tells the user the cap is real.
 *  (Exception: the attachments-capable composer intercepts oversized pastes
 *  BEFORE they reach the box — InputArea's attachTextPaste turns them into
 *  tmp/paste/ file chips — so this clip only fires for typed overflow, hosts
 *  without the attachment feature, and the saveTextPaste failure fallback.) */
export const COMPOSER_MAX_CHARS = MAX_USER_INPUT_CHARS

/** The counter shows once the box is this full, so a long paste sees what
 *  happened to it instead of silently losing its tail. */
export const COMPOSER_COUNT_VISIBLE_AT = Math.floor(COMPOSER_MAX_CHARS * 0.8)

/** Vertical gap between the input card's top edge and the aboveCard slot
 *  (`bottom: calc(100% + ABOVE_CARD_GAP)`). The transcript's bottom reserve is
 *  the measured slot height PLUS this gap, so the two cannot drift: a slot
 *  that reserves its own height but not the gap still lets the last message
 *  peek under the strip. */
export const ABOVE_CARD_GAP = 8

export function clampComposerInput(value: string): string {
  return value.length > COMPOSER_MAX_CHARS ? value.slice(0, COMPOSER_MAX_CHARS) : value
}

/** How dim the send button goes while it cannot be pressed.
 *  antd's own disabled styling is not available to it: AppLayout's stylesheet
 *  repaints every primary button black with `!important`, which outranks the
 *  disabled tokens, so a disabled circle still paints the enabled one byte for
 *  byte (measured: `rgb(0,0,0)` at opacity 1 in both states). Opacity is the
 *  property that ruleset leaves alone — hence the dimming rides it. */
const SEND_DISABLED_OPACITY = 0.35

/** Filled send button in a project's identity color (the hue its welcome card
 *  already wears). A filled circle carries the white arrow, so the fill is that
 *  hue at full saturation and a deliberately low value — which is what keeps
 *  the ink legible for *every* hue rather than only for the blues. Hovering
 *  deepens it (v .58 → .48) rather than lightening it the way the app's own
 *  black button does (#000 → #333): a lifted saturated fill washes out and, on
 *  yellow and green, drops the ink below 3:1 — while going deeper keeps the
 *  floor in *both* states, which is the invariant the probe sweeps. */
const ACCENT_SATURATION = 0.9
const ACCENT_VALUE = 0.58
const ACCENT_VALUE_HOVER = 0.48

/** The send button's fill pair for an identity hue. Exported because the
 *  contrast floor above is a contract of this palette, not a detail of one
 *  render: `scripts/probe-sidebar-newtask.mjs` sweeps all 360 hues against it. */
export function sendAccent(hue: number): { fill: string; hover: string } {
  return {
    fill: hsvToCss(hue, ACCENT_SATURATION, ACCENT_VALUE),
    hover: hsvToCss(hue, ACCENT_SATURATION, ACCENT_VALUE_HOVER),
  }
}

export interface ComposerProps {
  value: string
  onChange: (value: string) => void
  /** Called with the trimmed value when the user sends (button or Enter). The
   *  value is EMPTY when the host sends attachments alone (see hasAttachments). */
  onSubmit: (value: string) => void
  /** The host is holding attachments (files, folders) that alone make a
   *  sendable message. Without it an attachment-only draft reads as an empty
   *  box: the send button dimmed and Enter dropped on the floor (2026-12-22 —
   *  InputArea's submit already accepted it; this gate was what said no). */
  hasAttachments?: boolean
  /** Called instead of submit while a request is in flight (the stop button). */
  onCancel: () => void
  isRequesting: boolean
  /** Blocks input entirely (e.g. a pending approval dialog owns the turn). */
  disabled?: boolean
  /** 只锁用户输入，不阻断程序化写入。
   *  语音听写期间用它而不选 `disabled`：`disabled` 会把文字变灰、并断掉选中复制，
   *  而听写是个持续数秒到数十秒的过程——用户要能看着已转出的文字、也要能选中它。
   *  user 2026-11-22：听写期间锁住输入框，不允许手动编辑。 */
  readOnly?: boolean
  /** Dims the send button and drops Enter, leaving the textarea usable — for a
   *  task form that still owes a choice (the welcome page's project pick). */
  sendBlocked?: boolean
  /** Fired when a send attempt (button or Enter) is refused by sendBlocked.
   *  The refusal itself is silent — this is the host's one hook to answer it
   *  (the welcome page shakes the project picker and warns). Optional: without
   *  it the refusal stays silent, as before. */
  onSendBlocked?: () => void
  /** Identity hue of the project this composer belongs to, or undefined for a
   *  plain conversation / project mode with nothing picked yet: the send button
   *  then takes that project's color, the same one its welcome card wears. */
  sendAccentHue?: number
  loading?: boolean
  placeholder?: string
  /** Rendered inside the card above the textarea (attachment chips). */
  header?: React.ReactNode
  /** Extra footer content, left of the send button (chat: attachment buttons). */
  footerLeft?: React.ReactNode
  /** Right-aligned footer content just before the send button (chat: context
   *  ring, then the model picker). */
  trailing?: React.ReactNode
  /** Content floated just above the input card — the @-mention selector, the
   *  plan strip. Anchored to the inner column, the one box whose height tracks
   *  the card in BOTH layouts: InputArea's own wrapper cannot do this, because
   *  the floating composer is `position: absolute` and out of flow, which
   *  collapses the wrapper to zero height — a `bottom: calc(100% + …)` anchor
   *  there degenerates to the pane bottom and paints the popup on top of the
   *  card (measured, scripts/probe-mention-position.mjs). */
  aboveCard?: React.ReactNode
  /** 'floating' pins the composer to the bottom of the view (chat);
   *  'inline' lays it out in place (studio panel). */
  layout?: 'floating' | 'inline'
  maxRows?: number
  /** Pre-submit key handling on the textarea. May return `false` to veto the
   *  Sender's Enter-submit — preventDefault alone cannot reach it (this is how
   *  InputArea's @-popup turns Enter into "select the highlighted expert").
   *  `false | void` is Sender's own declared contract, not our invention. */
  onKeyDown?: (e: React.KeyboardEvent<Element>) => false | void
  /** Paste on the textarea, forwarded to Sender (which routes it to the inner
   *  input). InputArea's quick-attach handler intercepts file/image clipboard
   *  content here; a plain-text paste must fall through untouched. */
  onPaste?: React.ClipboardEventHandler<HTMLElement>
  /** A file drag is hovering the composer — paints the card with a dashed
   *  border so the drop target is visible. Driven by InputArea's drag counter. */
  dropActive?: boolean
  /** Voice dictation phase, for the card border's cue: `recording` breathes
   *  toward the gold status accent, `transcribing` holds that colour steady,
   *  `idle` leaves the resting veil. Colour only — never the card's height,
   *  which is measured for the transcript's bottom reserve. */
  voicePhase?: 'idle' | 'starting' | 'recording' | 'transcribing'
  /** Focus the textarea once mounted. */
  autoFocus?: boolean
  /** Reports the height of the band the card occupies at the bottom of the
   *  view: distance from the floating root's bottom edge to the card's top
   *  edge (root padding + card height). The transcript reserves exactly this
   *  much so the newest message can scroll clear of the composer — the card
   *  autosizes (draft rows, attachment chips, header), so a fixed constant is
   *  only ever right for one shape (user report 2026-11-04: a multi-row draft
   *  swallowed the 160 band and the staged strip covered the newest message).
   *  Inline layout reports 0 (the card is in flow; nothing floats over the
   *  transcript). */
  onCardBand?: (height: number) => void
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  {
    value,
    onChange,
    onSubmit,
    onCancel,
    isRequesting,
    hasAttachments,
    disabled,
    readOnly,
    sendBlocked,
    onSendBlocked,
    sendAccentHue,
    loading,
    placeholder,
    header,
    footerLeft,
    trailing,
    aboveCard,
    layout = 'floating',
    maxRows = 8,
    onKeyDown,
    onPaste,
    dropActive,
    voicePhase,
    autoFocus,
    onCardBand,
  }: ComposerProps,
  ref,
): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  const [isWin, setIsWin] = useState(false)
  const { t } = useTranslation()

  // Measure the band the floating card occupies (root bottom → card top) and
  // report it to the host. ResizeObserver on the column catches every growth
  // reason (autosize rows, header chips, footer wrap); the window listener
  // catches a reflow that changes the card's height without changing the
  // column's content box.
  useEffect(() => {
    if (!onCardBand) return
    const root = containerRef.current
    const column = columnRef.current
    if (layout !== 'floating' || !root || !column) {
      onCardBand(0)
      return
    }
    const report = () => {
      const band = root.getBoundingClientRect().bottom - column.getBoundingClientRect().top
      onCardBand(Math.max(0, band))
    }
    report()
    const ro = new ResizeObserver(report)
    ro.observe(column)
    ro.observe(root)
    window.addEventListener('resize', report)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', report)
      // The next mount reports its own band; a stale number would keep the
      // transcript padded for a card that is gone.
      onCardBand(0)
    }
  }, [onCardBand, layout])

  useEffect(() => {
    window.electronAPI
      .getPlatformInfo()
      .then((info) => setIsWin(info.platform === 'win32'))
      .catch(() => {
        /* default to the frosted look */
      })
  }, [])

  useEffect(() => {
    if (!autoFocus) return
    containerRef.current?.querySelector('textarea')?.focus()
  }, [autoFocus])

  // Two reasons not to send — nothing to send and a form that still owes a
  // choice (the welcome page's project pick) — and one disabled look for both:
  // a button that cannot be pressed may not read as one that can. "Nothing to
  // send" is an empty box WITHOUT attachments: a card holding only chips is a
  // complete message.
  const hasContent = value.trim().length > 0 || hasAttachments === true
  const sendDisabled = !isRequesting && (!hasContent || sendBlocked)

  // A project task wears its project's color, and only while one is picked: the
  // hue is undefined for a plain conversation, so the button stays the app's
  // black — and in project mode it stays black until a card is chosen, which is
  // what makes the color arriving read as "this task now belongs to Alpha".
  const accent = sendAccentHue === undefined ? null : sendAccent(sendAccentHue)

  const nearLimit = value.length >= COMPOSER_COUNT_VISIBLE_AT

  const send = (): void => {
    if (isRequesting) {
      onCancel()
      return
    }
    // Greyed button, and Enter has to agree with it: a form that still needs a
    // project chosen must not send through the keyboard either. The refusal is
    // silent here by design — the host's onSendBlocked is what speaks (a grey
    // button explains nothing; the user read this as "sending does nothing").
    if (sendBlocked) {
      onSendBlocked?.()
      return
    }
    if (!hasContent) return
    onSubmit(value.trim())
  }

  // Esc stops a running turn (2026-12-12 Nielsen audit: the stop button was the
  // only exit, and it sits at the composer's far corner). An open overlay keeps
  // the key for itself — closing a dialog/popup must not also kill the turn —
  // so the handler stands down whenever something modal is on screen. Hand-rolled
  // overlays join via the [data-pm-mask] hook (chat's ImageViewer listens on
  // window with no stopPropagation, so both handlers run — closing the lightbox
  // must not also kill the turn). Phase is
  // bubble (not capture) on purpose: InputArea's own capture handlers (voice
  // guide) already stopPropagation, and antd's dialogs get first refusal.
  useEffect(() => {
    if (!isRequesting) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      const overlays = document.querySelectorAll(
        '.ant-modal-wrap, .ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), ' +
          '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-picker-dropdown:not(.ant-picker-dropdown-hidden), ' +
          '[data-pm-selection-toolbar], [data-pm-mask]',
      )
      for (const el of Array.from(overlays)) {
        // rc-dialog keeps closed wrappers mounted with `display: none`; every
        // other matched class is only present while its overlay is visible.
        if (el.classList.contains('ant-modal-wrap')) {
          if ((el as HTMLElement).style.display !== 'none') return
          continue
        }
        return
      }
      onCancel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isRequesting, onCancel])

  // Voice classes drive the breathing border in the style sheet below:
  // recording breathes (mic live), transcribing — and the new `starting`
  // phase, the stretch while the OS hands over the mic — hold the warm colour
  // steady, idle leaves the resting veil. Starting shares the steady look so
  // the card answers the click in the same frame instead of after the
  // permission prompt.
  let voiceClass = ''
  if (voicePhase === 'recording') voiceClass = ' pm-voice-busy pm-voice-recording'
  else if (voicePhase === 'transcribing' || voicePhase === 'starting') voiceClass = ' pm-voice-busy'

  return (
    <div
      ref={containerRef}
      className={`pm-composer-root${dropActive ? ' pm-drop-active' : ''}${voiceClass}`}
      style={
        layout === 'floating'
          ? {
              position: 'absolute',
              bottom: 0,
              left: 0,
              right: 0,
              zIndex: 10,
              padding: '12px 24px 24px',
              // The root spans its host's width (ChatBody wraps this composer in
              // an aligning wrapper narrowed to the transcript scroller's content
              // box — COLUMN_ALIGNED_WIDTH, 2026-12-30 共轴刀) and floats OVER
              // the transcript scroller's lower band — the chat scroller is
              // height:100% — so this transparent padding box covered the
              // scrollbar track for the composer's whole height and every grab
              // there hit the composer instead of the track (user report
              // 2026-10-05: 与消息发送区同高的位置滚动条拖不动). Nothing
              // interactive lives in the band — the card is inset ≥24px from
              // both wrapper edges by this very padding, wider than any
              // scrollbar — so the root goes click-through and the inner
              // column below opts back in. Accepted cost: a file drag over the
              // padding band no longer opens the drop highlight; the card
              // itself remains the drop target.
              pointerEvents: 'none',
            }
          : undefined
      }
    >
      <div
        ref={columnRef}
        style={{
          position: 'relative',
          // The click-through root hands events back here — the card and the
          // above-card slot are the composer's whole interactive surface.
          ...(layout === 'floating' ? { pointerEvents: 'auto' } : null),
          // The footer's responsiveness reads THIS box's width: it hugs the
          // Sender card in both layouts (the card is capped at 952 inside it),
          // so the @container rule below sees the card's real width and the
          // 授权/模型 selectors collapse to icons before the row overflows.
          // Layout containment changes nothing here — the column is already
          // the absolute containing block (position: relative) for aboveCard.
          containerType: 'inline-size',
          containerName: 'pm-composer',
          ...(layout === 'floating' ? { maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto' } : null),
        }}
      >
        {/* The above-card slot anchors here — this column hugs the Sender card
            exactly (the root adds 36px of floating padding around it), so
            `bottom: calc(100% + 8px)` lands 8px above the card in both
            layouts, and the card's growth (attachment chips, autosize rows)
            carries the slot up with it. The gap is exported because the
            transcript's bottom reserve must include it (ABOVE_CARD_GAP). */}
        {aboveCard && <div style={{ position: 'absolute', bottom: `calc(100% + ${ABOVE_CARD_GAP}px)`, left: 0, right: 0, zIndex: 100 }}>{aboveCard}</div>}
        <Sender
          ref={ref}
          autoSize={{ minRows: 1, maxRows }}
          header={header}
          footer={
            <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
              {footerLeft}
              {/* The trailing cluster and the send button share one auto-margined
                  group, so the cluster lands against the button's left edge. The
                  margin has to sit on the group: on the button it would open the
                  gap between the two instead. The button is antd's 24px size="small"
                  circle; the ring is deliberately drawn a touch smaller than that. */}
              <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                {/* Near the character cap the count shows in the footer, amber at
                    the line: the honest companion of the onChange clamp — a big
                    paste that got clipped reads what happened instead of
                    discovering it in the transcript. Both inks are theme
                    variables: the warning amber and the muted text rung, so
                    the count reads in dark mode too (2026-12-22 — they were
                    the literal #d46b08 / #999, which the dark ground washed
                    out). */}
                {nearLimit && (
                  <span
                    className="pm-composer-count"
                    style={{
                      fontSize: 11,
                      lineHeight: 1,
                      color: value.length >= COMPOSER_MAX_CHARS ? 'var(--pm-warn)' : 'var(--pm-text-muted)',
                      fontVariantNumeric: 'tabular-nums',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {value.length}/{COMPOSER_MAX_CHARS}
                  </span>
                )}
                {trailing}
                <Tooltip title={isRequesting ? t('chatView.sender.stopGenerating') : t('chatView.sender.send')}>
                  <Button
                    size="small"
                    type="primary"
                    shape="circle"
                    aria-label={isRequesting ? t('chatView.sender.stopGenerating') : t('chatView.sender.send')}
                    className={`${accent ? 'pm-accent-send' : 'pm-send'} ${PRESS_CLASS}${isRequesting ? ' pm-send-stopping' : ''}`}
                    // 生成中 = 中心方块 + 沿按钮边缘转的细环（2026-12-13 user 三连
                    // 裁定的最终形态：图标盒里环套方块的 14px 三层嵌套被否——丑；
                    // 环骑在按钮 rim 上、直径吃满按钮，才有浏览器停止钮的呼吸感）。
                    // 环读「忙」，方块读「按下去 = 停」。Tooltip + aria-label 与
                    // Esc 停止（下方监听）都不受影响。
                    icon={isRequesting ? <span className="pm-send-stop-square" aria-hidden="true" /> : <ArrowUpOutlined className="pm-send-arrow" />}
                    disabled={sendDisabled}
                    style={
                      {
                        opacity: sendDisabled ? SEND_DISABLED_OPACITY : 1,
                        // The fill itself cannot ride this style object: antd's own
                        // primary rules (base, :hover, :disabled) would each fight
                        // an inline declaration per-state. It travels as a custom
                        // property instead, consumed by the !important rules below,
                        // which outrank every one of those states at once.
                        ...(accent ? { '--pm-send-accent': accent.fill, '--pm-send-accent-hover': accent.hover } : null),
                      } as React.CSSProperties
                    }
                    onClick={send}
                  />
                </Tooltip>
              </div>
            </div>
          }
          value={value}
          onChange={(v) => onChange(clampComposerInput(v as string))}
          loading={loading}
          placeholder={placeholder}
          disabled={disabled}
          readOnly={readOnly}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onSubmit={(val) => {
            // An empty string is still a submit attempt: with attachments on
            // the card it is the attachment-only send (hasAttachments decides
            // in send()), and the Sender fires this for every Enter at rest.
            if (typeof val === 'string') send()
          }}
          onCancel={onCancel}
        />
      </div>

      <style>{`
        .ant-sender-actions-btn { display: none !important; }
        /* Responsive footer: the row sheds width in stages, least-essential
           element first, so controls keep their labels down to widths where
           they genuinely no longer fit (2026-11-01 user ruling: the old single
           600px breakpoint compressed the 授权/模型 labels while the common
           row — short model name — still had ~250px of visible slack).
           Measured row pieces (probe-composer-responsive.mjs / real
           Chromium): attach button 28, 授权 full 108 / icon 30, count
           "3400/4000" 59, context ring 16, model full 84 short / 194
           (160px-capped name) / icon 30, send 24, gaps ~36. Absolute worst
           (count + ring + long name + labels) ≈ 493px. The git branch chip
           (glyph + ellipsized name only) adds one more piece. The stages, each
           sized so the post-shed worst row fits every width it applies to:
             ≤ 500  the near-cap count hides (pm-composer-count) — transient
                    typing feedback; the clamp itself is unchanged — and the
                    branch chip sheds its name (pm-branch-label), leaving the
                    glyph. Together they keep the enlarged worst row under 500.
             ≤ 440  the 授权/模型 selectors shed label + caret
                    (pm-collapse-compact, hung by InputArea) and the model
                    picker swaps to a robot glyph (pm-collapse-only) — 28px
                    icons whose colour/tooltip still name the choice.
           (Former stage ≤ 700 hid the compaction chip; the chip and the
           context ring both retired, so the stage went with them. The worst
           row it rescued, pending chip ≈ 692px, no longer exists.)
           (2027-01-02: the work-mode button joins the footer with a full
           label ~109px. Re-measured with a 160px-capped long model name:
           without count the worst row is ~551px, with the near-cap count
           ~611px — so the old 500/440 thresholds let the send button spill
           outside the card from 441–560px. The zh "均衡模式" label adds 12px more
           (worst ~563px / ~623px), so stages moved to ≤640 (count) and ≤580
           (labels), both keeping a comfortable cushion; the model name span
           (minWidth 0 + ellipsis) still absorbs residual estimate error.)
           The breakpoint is the column's width (container pm-composer above),
           which equals the card's width everywhere below its 952 cap. antd 6
           paints the 8px inter-item gap on the button root, so hidden
           elements leave no phantom spacing and one visible icon leaves no
           gap at all. */
        .pm-collapse-only { display: none; }
        @container pm-composer (max-width: 640px) {
          .pm-composer-count { display: none; }
          /* The branch chip sheds its label in this SAME stage — no new
             breakpoint (composer-collapse-stages.test.ts pins the two stages).
             Its BranchesOutlined glyph stays visible at every width. */
          .pm-branch-label { display: none; }
        }
        @container pm-composer (max-width: 580px) {
          .pm-collapse-compact { display: none; }
          .pm-collapse-only { display: inline-block; }
        }
        .ant-sender {
          background: ${isWin ? 'var(--pm-elevated)' : 'var(--pm-elevated-glass)'} !important;
          ${isWin ? '' : 'backdrop-filter: blur(12px);'}
          ${isWin ? '' : '-webkit-backdrop-filter: blur(12px);'}
          /* 静置边框走 veil-weak（user 2026-12-18「减弱 composer 的边框」）：
             比 veil 低一档（0.06/0.10 vs 0.08/0.14）。聚焦不换色（user 2026-12-20
             「焦点在对话消息发送区时，不用将边框高亮」）：这里的
             :focus-within → strong 一条已删；Sender 自身不带聚焦边框、内部
             textarea 是 borderless，所以聚焦时边框原样留在 veil-weak——光标
             即焦点信号。拖放虚线与语音红边两条状态色照旧，与聚焦无关。 */
          border: 1px solid var(--pm-border-veil-weak);
          border-radius: 20px !important;
          /* One content column everywhere: as wide as the chat message column
             (maxWidth 1000 minus its 24px paddings) and the welcome cards. */
          max-width: ${COMPOSER_MAX_WIDTH}px;
          margin: 0 auto;
          box-shadow: var(--pm-shadow-glass) !important;
          /* Only colour/shadow ride the transition: the card's height is
             measured for the transcript's bottom reserve, so no size tween. */
          transition: border-color 0.16s ease, box-shadow 0.16s ease;
        }
        /* Quick-attach drop target: the card reads as a dashed receptacle while
           a file drag hovers it (InputArea's drag counter drives the class on
           this component's root). border-color overrides the veil above — same
           specificity, later in this sheet — and --pm-ink is the app's text
           colour in both themes, so the outline is legible light or dark. */
        .pm-drop-active .ant-sender {
          border-style: dashed;
          border-color: var(--pm-ink);
        }
        /* Voice dictation: the card breathes from its resting veil to a red
           "record" accent, and a red glow breathes with it (user 2026-11-22:
           阴影也要变色，而且要更偏红). The glow cannot ride the card's own
           box-shadow — the base rule above carries !important, and an
           !important author declaration OUTRANKS animations in the cascade, so
           an animated box-shadow written there would be silently dead. It rides
           a ::after layer instead: a separate box with its own shadow, nothing
           to fight, and (antd declares no overflow on .ant-sender) nothing to
           clip. Its geometry matches --pm-shadow-glass so the two read as one
           shadow changing colour.
           Colour and opacity only, never size: the card's height is measured
           for the transcript's bottom reserve. Transcribing holds the red edge
           and the glow steady — the mic is closed, the card is still busy.
           The busy rule out-specifies the resting border on .ant-sender (3
           classes vs 1, and it comes later), so the red edge lands on a
           focused card exactly as on an unfocused one — focus no longer
           paints this border at all (2026-12-20). */
        @keyframes pm-voice-breath {
          0%, 100% { border-color: var(--pm-border-veil-weak); }
          50% { border-color: var(--pm-rec-accent); }
        }
        @keyframes pm-voice-glow {
          0%, 100% { opacity: 0; }
          50% { opacity: 1; }
        }
        .pm-composer-root .ant-sender {
          position: relative;
        }
        .pm-composer-root .ant-sender::after {
          content: '';
          position: absolute;
          inset: -1px;
          border-radius: 20px;
          pointer-events: none;
          box-shadow: 0 5px 20px 2px var(--pm-rec-glow);
          opacity: 0;
        }
        .pm-composer-root.pm-voice-busy .ant-sender {
          border-color: var(--pm-rec-accent);
        }
        .pm-composer-root.pm-voice-busy .ant-sender::after {
          opacity: 1;
        }
        .pm-composer-root.pm-voice-recording .ant-sender {
          animation: pm-voice-breath 2.4s ease-in-out infinite;
        }
        .pm-composer-root.pm-voice-recording .ant-sender::after {
          animation: pm-voice-glow 2.4s ease-in-out infinite;
        }
        /* The arrow appears once the button is actually sendable: one short
           rise on the disabled -> enabled flip, not a looping breath. */
        @keyframes pm-send-arrow-in { from { opacity: 0; transform: translateY(2px); } }
        .pm-composer-root .ant-btn-primary:not(:disabled) .pm-send-arrow {
          animation: pm-send-arrow-in 0.18s ease-out;
        }
        /* 生成中的合成图标（user 2026-12-13 终版 + 环放大调细 + 60% + 四分之一弧）：
           方块居中（8px，同墨 currentColor），细环**骑在按钮 rim**——::after
           inset 1px 紧贴按钮缘（环径≈按钮径），1px 线宽、opacity 0.6（环与方块
           同一不透明度，user 2026-12-14 由 70 降 60）、可见弧 90°（top/right/
           bottom 三段透明）。reduced-motion 环停转：静止环 + 方块仍是完整的
           停止钮形。 */
        .pm-send-stop-square { display: block; width: 8px; height: 8px; background: currentColor; border-radius: 2px; opacity: 0.6; }
        .pm-send-stopping { position: relative; }
        .pm-send-stopping::after {
          content: '';
          position: absolute;
          inset: 1px;
          border-radius: 999px;
          border: 1px solid currentColor;
          border-top-color: transparent;
          border-right-color: transparent;
          border-bottom-color: transparent;
          opacity: 0.6;
          animation: pm-send-stop-spin 1s linear infinite;
          pointer-events: none;
        }
        @keyframes pm-send-stop-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) {
          .pm-send-stopping::after { animation: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .pm-composer-root .ant-sender { transition: none; }
          .pm-composer-root .ant-btn-primary:not(:disabled) .pm-send-arrow { animation: none; }
          /* The breath stops, the red edge and its glow stay: a reduced-motion
             user must still be able to tell the mic is live. */
          .pm-composer-root.pm-voice-recording .ant-sender { animation: none; }
          .pm-composer-root.pm-voice-recording .ant-sender::after { animation: none; }
        }
        /* The send button's fills. The base circle is the antd theme's primary,
           i.e. the ink — black in light, light in dark; pm-send lands only on
           that plain circle, so its rules cannot leak onto the accent one.
           The arrow's ink is pinned in EVERY state (enabled, hover, active,
           disabled, the loading spinner): the fill may change — black → project
           hue, solid → dimmed — but the arrow may not follow antd's per-state
           colours, so light mode always reads a white arrow. --pm-ink-contrast
           is the same value antd itself paints on an enabled primary
           (colorTextLightSolid: white in light, black in dark), so the pin
           changes no enabled pixel; it only removes the states where antd would
           pick another ink — the accent circle's disabled arrow used to fall to
           antd's washed disabled grey, because the accent rules only covered
           the fill. The accent rules exist so the project hue can beat antd's
           own primary states — !important outranks the plain cascade, including
           antd's :disabled, which is how the hue survives a blocked send. The
           disabled case is pinned to the enabled fill on purpose: the dim
           language here is the solid fill at reduced opacity, not antd's
           washed-grey disabled paint, so a project task with an empty box reads
           as its own color, dimmed. */
        .ant-btn-primary.pm-send {
          color: var(--pm-ink-contrast) !important;
        }
        .ant-btn-primary.pm-send:disabled {
          background: var(--pm-ink) !important;
          border-color: var(--pm-ink) !important;
        }
        .ant-btn-primary.pm-accent-send {
          background: var(--pm-send-accent) !important;
          border-color: var(--pm-send-accent) !important;
          color: var(--pm-ink-contrast) !important;
        }
        .ant-btn-primary.pm-accent-send:not(:disabled):hover {
          background: var(--pm-send-accent-hover) !important;
          border-color: var(--pm-send-accent-hover) !important;
        }
      `}</style>
    </div>
  )
})

/**
 * Input history for a composer: ArrowUp walks back through what was sent,
 * ArrowDown returns to the draft. Shared so both composers behave the same.
 */
export function useInputHistory() {
  const historyRef = useRef<string[]>([])
  const indexRef = useRef(-1)
  const draftRef = useRef('')

  const push = (message: string): void => {
    const last = historyRef.current[historyRef.current.length - 1]
    if (historyRef.current.length === 0 || last !== message) {
      historyRef.current.push(message)
    }
    indexRef.current = -1
  }

  const onKeyDown = (e: React.KeyboardEvent<Element>, value: string, setValue: (v: string) => void): void => {
    if (e.key === 'ArrowUp') {
      if (historyRef.current.length === 0) return
      e.preventDefault()
      if (indexRef.current === -1) {
        draftRef.current = value
        indexRef.current = historyRef.current.length - 1
      } else if (indexRef.current > 0) {
        indexRef.current--
      } else {
        return
      }
      setValue(historyRef.current[indexRef.current])
    } else if (e.key === 'ArrowDown') {
      if (indexRef.current === -1) return
      e.preventDefault()
      if (indexRef.current < historyRef.current.length - 1) {
        indexRef.current++
        setValue(historyRef.current[indexRef.current])
      } else {
        indexRef.current = -1
        setValue(draftRef.current)
      }
    }
  }

  return { push, onKeyDown }
}
