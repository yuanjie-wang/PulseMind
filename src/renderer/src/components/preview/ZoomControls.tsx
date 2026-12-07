// ── Shared footer zoom control ── The limits and ratio arithmetic plus the
//  适应/−/%/＋ row that the docx and image previews both put in their footer.
//  Extracted on the second consumer: the state machine stays per-viewer (each
//  one measures its own content — a page's width, an image's natural size),
//  but the range, the arithmetic and the button row are the same.
//
//  The zoom is stepless: a command multiplies the current scale by a ratio
//  instead of snapping to a ladder of stops, so a fitted 56% grows to 101% and
//  42% shrinks to 23% — the pane keeps whatever scale the user has arrived at
//  rather than jumping to a value someone else picked.
//
//  The percentage is click-to-type: a viewer that passes onZoomSet turns the
//  label into an input; a typed value parses through parseZoomInput and clamps
//  to the same range the buttons respect.

import React, { useEffect, useRef, useState } from 'react'
import { Tooltip } from 'antd'
import { ExpandOutlined, MinusOutlined, PlusOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { PRESS_CLASS, PRESS_ROW_CLASS } from '../common/press'

/** One − / + click multiplies the scale by this much (its reciprocal shrinks). */
export const ZOOM_STEP_FACTOR = 1.8
/** The supported range. Below MIN_ZOOM a page is illegible and a photograph is
 *  a thumbnail; above MAX_ZOOM neither has detail left to show. */
export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 8

/** Clamp a scale into the supported range. */
export function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale))
}

/** Parse a typed zoom percent ('75', '75%', ' 12.5 ') into a clamped scale;
 *  null when it does not parse (the editor then just closes, keeping the
 *  current scale). Out-of-range numbers clamp — the same wall the buttons
 *  hit, never an error. */
export function parseZoomInput(text: string): number | null {
  const parsed = Number.parseFloat(text)
  return Number.isFinite(parsed) ? clampZoom(parsed / 100) : null
}

/** Hover wash + the transition that keeps pm-press's squash eased, in a tiny
 *  injected sheet — inline styles can't express :hover. The transition MUST
 *  carry transform/filter: .pm-zoom-btn lands later in the head than press.ts's
 *  .pm-press at the same specificity, so a bare `transition: background` here
 *  would override the press transition and drop the squash to instant (the
 *  interplay press.ts documents); carrying the same items keeps both eased.
 *  Reduced motion collapses to instant. */
const ZOOM_BUTTON_CSS = `
.pm-zoom-btn { transition: background 0.12s ease, color 0.12s ease, transform 0.09s ease, filter 0.09s ease; }
.pm-zoom-btn:hover { background: var(--pm-hover); color: var(--pm-ink); }
@media (prefers-reduced-motion: reduce) {
  .pm-zoom-btn { transition: none !important; }
}
`

let zoomButtonCssInjected = false
if (typeof document !== 'undefined' && !zoomButtonCssInjected) {
  const el = document.createElement('style')
  el.textContent = ZOOM_BUTTON_CSS
  document.head.appendChild(el)
  zoomButtonCssInjected = true
}

/** One zoom-bar icon button's shared look. 2026-12-05 hand-feel pass: these
 *  were divs with cursor:pointer and zero feedback; they are real <button>s
 *  now, so the UA resets (background/border/padding/font) live HERE and every
 *  consumer — the six ZoomControls instances and PdfPreview's page steppers —
 *  stays style-identical. Hover/press/focus-ring come from the classes. */
const ZOOM_BUTTON: React.CSSProperties = {
  width: 22,
  height: 22,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 6,
  color: 'var(--pm-text-secondary)',
  flexShrink: 0,
  cursor: 'pointer',
  background: 'transparent',
  border: 'none',
  padding: 0,
  fontFamily: 'inherit',
}

/** A zoom-bar icon button: hover wash (.pm-zoom-btn), squash press + keyboard
 *  focus ring (PRESS_CLASS), keyboard-reachable by construction. Its label is
 *  an antd Tooltip — the app-wide rule for icon-only buttons (a native title
 *  here would be the one OS-styled bubble among styled ones). */
export function ZoomIconButton({
  title,
  onClick,
  children,
}: {
  title: string
  onClick: () => void
  children: React.ReactNode
}): React.ReactElement {
  return (
    <Tooltip title={title}>
      <button type="button" className={`pm-zoom-btn ${PRESS_CLASS}`} style={ZOOM_BUTTON} aria-label={title} onClick={onClick}>
        {children}
      </button>
    </Tooltip>
  )
}

/** The percentage read-out's shared look — a <button> when editable (the title
 *  carries the hint), a plain div when a viewer passes no onZoomSet. Buttons
 *  don't inherit font, hence the explicit family here. */
const ZOOM_LABEL: React.CSSProperties = {
  minWidth: 40,
  textAlign: 'center',
  fontSize: 11,
  color: 'var(--pm-text-secondary)',
  fontVariantNumeric: 'tabular-nums',
  fontFamily: 'inherit',
}

/** Apply a zoom command: `current` times `factor`, clamped. A ratio rather
 *  than a ladder stop — the buttons pass ZOOM_STEP_FACTOR, the wheel a factor
 *  derived from the gesture, and neither quantises the scale. */
export function zoomByFactor(current: number, factor: number): number {
  return clampZoom(current * factor)
}

/** The three buttons and the percentage read-out. `fitKey` names the fit
 *  button's tooltip: a paged document fills the pane's width, an image fits
 *  inside it, and an html page measures its content width through the
 *  main-process frame channel (fitWidth). */
export function ZoomControls({
  zoom,
  fitKey,
  onFit,
  onZoomIn,
  onZoomOut,
  onZoomSet,
}: {
  zoom: number
  fitKey: 'fitWidth' | 'fitWindow'
  onFit: () => void
  onZoomIn: () => void
  onZoomOut: () => void
  /** Commit a hand-typed scale (already parsed and clamped). Absent = the
   *  percentage stays a plain read-out. */
  onZoomSet?: (zoom: number) => void
}): React.ReactElement {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  // Focus and pre-select when the editor opens, so typing replaces the whole
  // current value the way a browser's own zoom field behaves.
  useEffect(() => {
    if (editing) inputRef.current?.select()
  }, [editing])

  const beginEdit = () => {
    if (!onZoomSet) return
    setDraft(String(Math.round(zoom * 100)))
    setEditing(true)
  }
  const commit = () => {
    if (onZoomSet) {
      const parsed = parseZoomInput(draft)
      if (parsed !== null) onZoomSet(parsed)
    }
    setEditing(false)
  }

  if (editing) {
    return (
      <>
        <ZoomIconButton title={t(`previewPane.${fitKey}`)} onClick={onFit}>
          <ExpandOutlined style={{ fontSize: 12 }} />
        </ZoomIconButton>
        <ZoomIconButton title={t('previewPane.zoomOut')} onClick={onZoomOut}>
          <MinusOutlined style={{ fontSize: 12 }} />
        </ZoomIconButton>
        <input
          ref={inputRef}
          value={draft}
          inputMode="decimal"
          title={t('previewPane.zoomInput')}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
            else if (event.key === 'Escape') setEditing(false)
          }}
          style={{
            width: 46,
            minWidth: 0,
            padding: '0 2px',
            textAlign: 'center',
            fontSize: 11,
            color: 'var(--pm-text-secondary)',
            fontVariantNumeric: 'tabular-nums',
            background: 'transparent',
            border: 'none',
            borderBottom: '1px solid var(--pm-border-hairline)',
            outline: 'none',
            borderRadius: 0,
          }}
        />
        <ZoomIconButton title={t('previewPane.zoomIn')} onClick={onZoomIn}>
          <PlusOutlined style={{ fontSize: 12 }} />
        </ZoomIconButton>
      </>
    )
  }

  return (
    <>
      <ZoomIconButton title={t(`previewPane.${fitKey}`)} onClick={onFit}>
        <ExpandOutlined style={{ fontSize: 12 }} />
      </ZoomIconButton>
      <ZoomIconButton title={t('previewPane.zoomOut')} onClick={onZoomOut}>
        <MinusOutlined style={{ fontSize: 12 }} />
      </ZoomIconButton>
      {onZoomSet ? (
        <button
          type="button"
          data-zoom-label
          className={`pm-zoom-btn ${PRESS_ROW_CLASS}`}
          onClick={beginEdit}
          title={t('previewPane.zoomInput')}
          style={{ ...ZOOM_LABEL, cursor: 'text' }}
        >
          {Math.round(zoom * 100)}%
        </button>
      ) : (
        <div data-zoom-label style={ZOOM_LABEL}>
          {Math.round(zoom * 100)}%
        </div>
      )}
      <ZoomIconButton title={t('previewPane.zoomIn')} onClick={onZoomIn}>
        <PlusOutlined style={{ fontSize: 12 }} />
      </ZoomIconButton>
    </>
  )
}
