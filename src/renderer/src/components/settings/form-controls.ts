import type { CSSProperties } from 'react'

// Settings form controls come in exactly two widths: short for selects and
// numbers, long for text fields and composite rows. Keep every pane on these
// two constants instead of authoring per-field pixel widths.
export const SETTINGS_CONTROL_SHORT_WIDTH = 200
export const SETTINGS_CONTROL_LONG_WIDTH = 480

export const SETTINGS_CONTROL_SHORT: CSSProperties = { width: SETTINGS_CONTROL_SHORT_WIDTH }
export const SETTINGS_CONTROL_LONG: CSSProperties = { width: '100%', maxWidth: SETTINGS_CONTROL_LONG_WIDTH }
