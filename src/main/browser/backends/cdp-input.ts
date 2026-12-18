// ── Raw-CDP input helpers (webview pivot wave 3) ──
// Pure key/mouse description tables shared by GuestPage's Mouse/Keyboard
// adapters. The transport side is Input.dispatchMouseEvent /
// Input.dispatchKeyEvent / Input.insertText against the guest session.

export const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const
export type ModifierName = keyof typeof MODIFIER_BITS

export interface KeyDescription {
  key: string
  code: string
  keyCode: number
  text?: string
  location?: number
}

const NAMED_KEYS: Record<string, KeyDescription> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  NumpadEnter: { key: 'Enter', code: 'NumpadEnter', keyCode: 13, text: '\r', location: 3 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  CapsLock: { key: 'CapsLock', code: 'CapsLock', keyCode: 20 },
  ContextMenu: { key: 'ContextMenu', code: 'ContextMenu', keyCode: 93 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
  ShiftLeft: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
  ShiftRight: { key: 'Shift', code: 'ShiftRight', keyCode: 16, location: 2 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  ControlLeft: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  ControlRight: { key: 'Control', code: 'ControlRight', keyCode: 17, location: 2 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  AltLeft: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  AltRight: { key: 'Alt', code: 'AltRight', keyCode: 18, location: 2 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
  MetaLeft: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
  MetaRight: { key: 'Meta', code: 'MetaRight', keyCode: 93, location: 2 },
}
for (let i = 1; i <= 12; i++) {
  NAMED_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i }
}

const PUNCTUATION: Record<string, { code: string; keyCode: number; shift?: string }> = {
  '`': { code: 'Backquote', keyCode: 192, shift: '~' },
  '-': { code: 'Minus', keyCode: 189, shift: '_' },
  '=': { code: 'Equal', keyCode: 187, shift: '+' },
  '[': { code: 'BracketLeft', keyCode: 219, shift: '{' },
  ']': { code: 'BracketRight', keyCode: 221, shift: '}' },
  '\\': { code: 'Backslash', keyCode: 220, shift: '|' },
  ';': { code: 'Semicolon', keyCode: 186, shift: ':' },
  "'": { code: 'Quote', keyCode: 222, shift: '"' },
  ',': { code: 'Comma', keyCode: 188, shift: '<' },
  '.': { code: 'Period', keyCode: 190, shift: '>' },
  '/': { code: 'Slash', keyCode: 191, shift: '?' },
}
const SHIFTED_PUNCTUATION: Record<string, string> = {}
for (const [base, info] of Object.entries(PUNCTUATION)) {
  if (info.shift) SHIFTED_PUNCTUATION[info.shift] = base
}
const SHIFTED_DIGITS: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5',
  '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
}
for (const [shifted, base] of Object.entries(SHIFTED_DIGITS)) SHIFTED_PUNCTUATION[shifted] = base

export function normalizeKeyName(name: string): string {
  if (name === ' ') return 'Space'
  const trimmed = name.trim()
  if (normalizeKeyName.aliases[trimmed]) return normalizeKeyName.aliases[trimmed]
  if (trimmed === 'Ctrl') return 'Control'
  if (trimmed === 'CommandOrControl') {
    return process.platform === 'darwin' ? 'Meta' : 'Control'
  }
  if (trimmed === 'Cmd' || trimmed === 'Command' || trimmed === 'ControlOrMeta') {
    return 'Meta'
  }
  if (trimmed === 'Option') return 'Alt'
  if (trimmed === 'Esc') return 'Escape'
  if (trimmed === 'Del') return 'Delete'
  if (trimmed === ' ') return 'Space'
  return trimmed
}
normalizeKeyName.aliases = {
  CmdOrCtrl: process.platform === 'darwin' ? 'Meta' : 'Control',
  ControlOrMeta: process.platform === 'darwin' ? 'Meta' : 'Control',
  cmd: 'Meta',
  ctrl: 'Control',
} as Record<string, string>

export function isModifierName(name: string): name is ModifierName {
  const n = normalizeKeyName(name)
  return n === 'Shift' || n === 'Control' || n === 'Alt' || n === 'Meta'
}

export function modifierBit(name: string): number {
  const n = normalizeKeyName(name)
  return MODIFIER_BITS[n as ModifierName] ?? 0
}

export interface ParsedChord {
  modifiers: number
  key: string
  description: KeyDescription
}

/** macOS editing commands Playwright attaches to CDP key events (selectAll,
 *  copy/paste, word/line movement). Without `commands`, Chromium on macOS
 *  does not route Meta+A etc. through the editor command dispatcher. */
export const MAC_EDITING_COMMANDS: Record<string, string | string[]> = {
  "Backspace": "deleteBackward",
  "Enter": "insertNewline",
  "NumpadEnter": "insertNewline",
  "Escape": "cancelOperation",
  "ArrowUp": "moveUp",
  "ArrowDown": "moveDown",
  "ArrowLeft": "moveLeft",
  "ArrowRight": "moveRight",
  "F5": "complete",
  "Delete": "deleteForward",
  "Home": "scrollToBeginningOfDocument",
  "End": "scrollToEndOfDocument",
  "PageUp": "scrollPageUp",
  "PageDown": "scrollPageDown",
  "Shift+Backspace": "deleteBackward",
  "Shift+Enter": "insertNewline",
  "Shift+NumpadEnter": "insertNewline",
  "Shift+Escape": "cancelOperation",
  "Shift+ArrowUp": "moveUpAndModifySelection",
  "Shift+ArrowDown": "moveDownAndModifySelection",
  "Shift+ArrowLeft": "moveLeftAndModifySelection",
  "Shift+ArrowRight": "moveRightAndModifySelection",
  "Shift+F5": "complete",
  "Shift+Delete": "deleteForward",
  "Shift+Home": "moveToBeginningOfDocumentAndModifySelection",
  "Shift+End": "moveToEndOfDocumentAndModifySelection",
  "Shift+PageUp": "pageUpAndModifySelection",
  "Shift+PageDown": "pageDownAndModifySelection",
  "Shift+Numpad5": "delete",
  "Control+Tab": "selectNextKeyView",
  "Control+Enter": "insertLineBreak",
  "Control+NumpadEnter": "insertLineBreak",
  "Control+Quote": "insertSingleQuoteIgnoringSubstitution",
  "Control+KeyA": "moveToBeginningOfParagraph",
  "Control+KeyB": "moveBackward",
  "Control+KeyD": "deleteForward",
  "Control+KeyE": "moveToEndOfParagraph",
  "Control+KeyF": "moveForward",
  "Control+KeyH": "deleteBackward",
  "Control+KeyK": "deleteToEndOfParagraph",
  "Control+KeyL": "centerSelectionInVisibleArea",
  "Control+KeyN": "moveDown",
  "Control+KeyO": ["insertNewlineIgnoringFieldEditor", "moveBackward"],
  "Control+KeyP": "moveUp",
  "Control+KeyT": "transpose",
  "Control+KeyV": "pageDown",
  "Control+KeyY": "yank",
  "Control+Backspace": "deleteBackwardByDecomposingPreviousCharacter",
  "Control+ArrowUp": "scrollPageUp",
  "Control+ArrowDown": "scrollPageDown",
  "Control+ArrowLeft": "moveToLeftEndOfLine",
  "Control+ArrowRight": "moveToRightEndOfLine",
  "Shift+Control+Enter": "insertLineBreak",
  "Shift+Control+NumpadEnter": "insertLineBreak",
  "Shift+Control+Tab": "selectPreviousKeyView",
  "Shift+Control+Quote": "insertDoubleQuoteIgnoringSubstitution",
  "Shift+Control+KeyA": "moveToBeginningOfParagraphAndModifySelection",
  "Shift+Control+KeyB": "moveBackwardAndModifySelection",
  "Shift+Control+KeyE": "moveToEndOfParagraphAndModifySelection",
  "Shift+Control+KeyF": "moveForwardAndModifySelection",
  "Shift+Control+KeyN": "moveDownAndModifySelection",
  "Shift+Control+KeyP": "moveUpAndModifySelection",
  "Shift+Control+KeyV": "pageDownAndModifySelection",
  "Shift+Control+Backspace": "deleteBackwardByDecomposingPreviousCharacter",
  "Shift+Control+ArrowUp": "scrollPageUp",
  "Shift+Control+ArrowDown": "scrollPageDown",
  "Shift+Control+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Shift+Control+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "Alt+Backspace": "deleteWordBackward",
  "Alt+Enter": "insertNewlineIgnoringFieldEditor",
  "Alt+NumpadEnter": "insertNewlineIgnoringFieldEditor",
  "Alt+Escape": "complete",
  "Alt+ArrowUp": ["moveBackward", "moveToBeginningOfParagraph"],
  "Alt+ArrowDown": ["moveForward", "moveToEndOfParagraph"],
  "Alt+ArrowLeft": "moveWordLeft",
  "Alt+ArrowRight": "moveWordRight",
  "Alt+Delete": "deleteWordForward",
  "Alt+PageUp": "pageUp",
  "Alt+PageDown": "pageDown",
  "Shift+Alt+Backspace": "deleteWordBackward",
  "Shift+Alt+Enter": "insertNewlineIgnoringFieldEditor",
  "Shift+Alt+NumpadEnter": "insertNewlineIgnoringFieldEditor",
  "Shift+Alt+Escape": "complete",
  "Shift+Alt+ArrowUp": "moveParagraphBackwardAndModifySelection",
  "Shift+Alt+ArrowDown": "moveParagraphForwardAndModifySelection",
  "Shift+Alt+ArrowLeft": "moveWordLeftAndModifySelection",
  "Shift+Alt+ArrowRight": "moveWordRightAndModifySelection",
  "Shift+Alt+Delete": "deleteWordForward",
  "Shift+Alt+PageUp": "pageUp",
  "Shift+Alt+PageDown": "pageDown",
  "Control+Alt+KeyB": "moveWordBackward",
  "Control+Alt+KeyF": "moveWordForward",
  "Control+Alt+Backspace": "deleteWordBackward",
  "Shift+Control+Alt+KeyB": "moveWordBackwardAndModifySelection",
  "Shift+Control+Alt+KeyF": "moveWordForwardAndModifySelection",
  "Shift+Control+Alt+Backspace": "deleteWordBackward",
  "Meta+NumpadSubtract": "cancel",
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+ArrowLeft": "moveToLeftEndOfLine",
  "Meta+ArrowRight": "moveToRightEndOfLine",
  "Shift+Meta+NumpadSubtract": "cancel",
  "Shift+Meta+Backspace": "deleteToBeginningOfLine",
  "Shift+Meta+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "Shift+Meta+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "Shift+Meta+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Shift+Meta+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "Meta+KeyA": "selectAll",
  "Meta+KeyC": "copy",
  "Meta+KeyX": "cut",
  "Meta+KeyV": "paste",
  "Meta+KeyZ": "undo",
  "Shift+Meta+KeyZ": "redo"
}

export function editingCommandsFor(code: string, modifiers: number): string[] {
  if (process.platform !== 'darwin' || !code) return []
  const parts: string[] = []
  if (modifiers & MODIFIER_BITS.Shift) parts.push('Shift')
  if (modifiers & MODIFIER_BITS.Control) parts.push('Control')
  if (modifiers & MODIFIER_BITS.Alt) parts.push('Alt')
  if (modifiers & MODIFIER_BITS.Meta) parts.push('Meta')
  parts.push(code)
  const raw = MAC_EDITING_COMMANDS[parts.join('+')]
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.filter((c) => !c.startsWith('insert'))
}

export function describeKey(raw: string, heldModifiers = 0): ParsedChord {
  // '+' itself is a key; only split chords when there is more than one part.
  const parts = raw.length > 1 && raw.includes('+') ? raw.split('+').filter((p) => p.length > 0) : [raw]
  let chordModifiers = 0
  const main = parts[parts.length - 1] ?? ''
  for (let i = 0; i < parts.length - 1; i++) {
    const m = normalizeKeyName(parts[i])
    chordModifiers |= modifierBit(m)
  }
  const keyName = normalizeKeyName(main)
  let desc: KeyDescription
  if (NAMED_KEYS[keyName]) {
    desc = { ...NAMED_KEYS[keyName] }
    if (keyName === 'Space') desc.text = ' '
  } else if (keyName.length === 1) {
    const ch = keyName
    desc = describeChar(ch)
  } else if (/^Key[A-Z]$/.test(keyName)) {
    const ch = keyName.slice(3).toLowerCase()
    desc = describeChar(ch)
  } else if (/^Digit[0-9]$/.test(keyName)) {
    desc = describeChar(keyName.slice(5))
  } else {
    desc = { key: keyName, code: keyName, keyCode: 0, ...(keyName.length === 1 ? { text: keyName } : {}) }
  }
  // Shifted characters imply Shift in the event unless the caller already
  // asked for it (cdp key events read modifiers + text independently).
  return { modifiers: chordModifiers | heldModifiers, key: desc.key, description: desc }
}

export function describeChar(ch: string): KeyDescription {
  if (ch === '\n' || ch === '\r') return NAMED_KEYS.Enter
  if (ch === '\t') return NAMED_KEYS.Tab
  if (ch === ' ') return { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
  if (/^[a-z]$/.test(ch)) {
    return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), text: ch }
  }
  if (/^[A-Z]$/.test(ch)) {
    return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.charCodeAt(0), text: ch }
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch }
  }
  if (PUNCTUATION[ch]) {
    return { key: ch, code: PUNCTUATION[ch].code, keyCode: PUNCTUATION[ch].keyCode, text: ch }
  }
  if (SHIFTED_PUNCTUATION[ch]) {
    const base = SHIFTED_PUNCTUATION[ch]
    if (PUNCTUATION[base]) {
      return { key: ch, code: PUNCTUATION[base].code, keyCode: PUNCTUATION[base].keyCode, text: ch }
    }
    if (/^[0-9]$/.test(base)) {
      return { key: ch, code: `Digit${base}`, keyCode: base.charCodeAt(0), text: ch }
    }
  }
  return { key: ch, code: '', keyCode: ch.toUpperCase().charCodeAt(0) || 0, text: ch }
}

export function charNeedsShift(ch: string): boolean {
  return /^[A-Z]$/.test(ch) || Boolean(SHIFTED_PUNCTUATION[ch])
}

export type MouseButtonName = 'left' | 'right' | 'middle' | 'back' | 'forward' | 'none'

export function normalizeMouseButton(button?: string): Exclude<MouseButtonName, 'none'> {
  if (button === 'right') return 'right'
  if (button === 'middle') return 'middle'
  if (button === 'back') return 'back'
  if (button === 'forward') return 'forward'
  return 'left'
}

export function buttonFlag(button: string): number {
  switch (button) {
    case 'left':
      return 1
    case 'right':
      return 2
    case 'middle':
      return 4
    case 'back':
      return 8
    case 'forward':
      return 16
    default:
      return 0
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}
