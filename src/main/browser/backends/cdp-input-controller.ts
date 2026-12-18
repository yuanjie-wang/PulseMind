// ── Raw-CDP Mouse / Keyboard adapters for GuestPage ──────────────────────
// Sends trusted Input.dispatchMouseEvent / dispatchKeyEvent / insertText
// over the shared raw-CDP connection. Session routing lets clicks and typing
// target an OOPIF child session while page-level events use the root session.

import {
  MODIFIER_BITS,
  buttonFlag,
  charNeedsShift,
  describeChar,
  describeKey,
  editingCommandsFor,
  isModifierName,
  normalizeKeyName,
  normalizeMouseButton,
  sleep,
  type ModifierName,
} from './cdp-input'

type Send = (
  method: string,
  params?: Record<string, unknown>,
  opts?: { sessionId?: string },
) => Promise<unknown>

export class RawCdpInput {
  private modifiers = 0
  private held = new Set<ModifierName>()
  private x = 0
  private y = 0
  private buttons = 0

  constructor(private readonly send: Send) {}

  // ── Mouse ────────────────────────────────────────────────────────────
  async mouseMove(x: number, y: number, options: { steps?: number; sessionId?: string } = {}): Promise<void> {
    const steps = Math.max(1, options.steps ?? 1)
    const startX = this.x
    const startY = this.y
    for (let i = 1; i <= steps; i++) {
      const t = steps === 1 ? 1 : i / steps
      this.x = startX + (x - startX) * t
      this.y = startY + (y - startY) * t
      await this.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: this.x,
          y: this.y,
          button: 'none',
          buttons: this.buttons,
          modifiers: this.modifiers,
        },
        options.sessionId ? { sessionId: options.sessionId } : undefined,
      )
    }
  }

  async mouseDown(button = 'left', options: { clickCount?: number; sessionId?: string } = {}): Promise<void> {
    const b = normalizeMouseButton(button)
    this.buttons |= buttonFlag(b)
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: this.x,
        y: this.y,
        button: b,
        buttons: this.buttons,
        clickCount: options.clickCount ?? 1,
        modifiers: this.modifiers,
      },
      options.sessionId ? { sessionId: options.sessionId } : undefined,
    )
  }

  async mouseUp(button = 'left', options: { clickCount?: number; sessionId?: string } = {}): Promise<void> {
    const b = normalizeMouseButton(button)
    this.buttons &= ~buttonFlag(b)
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: this.x,
        y: this.y,
        button: b,
        buttons: this.buttons,
        clickCount: options.clickCount ?? 1,
        modifiers: this.modifiers,
      },
      options.sessionId ? { sessionId: options.sessionId } : undefined,
    )
  }

  async mouseClick(
    x: number,
    y: number,
    options: { button?: string; clickCount?: number; delay?: number; sessionId?: string } = {},
  ): Promise<void> {
    const button = normalizeMouseButton(options.button)
    const count = Math.max(1, options.clickCount ?? 1)
    await this.mouseMove(x, y, { sessionId: options.sessionId })
    for (let i = 1; i <= count; i++) {
      await this.mouseDown(button, { clickCount: i, sessionId: options.sessionId })
      await this.mouseUp(button, { clickCount: i, sessionId: options.sessionId })
      if (options.delay) await sleep(options.delay)
    }
  }

  async mouseWheel(deltaX: number, deltaY: number, sessionId?: string): Promise<void> {
    await this.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseWheel',
        x: this.x,
        y: this.y,
        deltaX,
        deltaY,
        button: 'none',
        buttons: this.buttons,
        modifiers: this.modifiers,
      },
      sessionId ? { sessionId } : undefined,
    )
  }

  // ── Keyboard ─────────────────────────────────────────────────────────
  private modBits(): number {
    let bits = 0
    for (const name of this.held) bits |= MODIFIER_BITS[name]
    return bits | this.modifiers
  }

  private async dispatchKey(
    type: 'keyDown' | 'rawKeyDown' | 'keyUp',
    desc: { key: string; code: string; keyCode: number; text?: string; location?: number },
    modifiers: number,
    sessionId?: string,
  ): Promise<void> {
    const params: Record<string, unknown> = {
      type,
      modifiers,
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.keyCode,
      nativeVirtualKeyCode: desc.keyCode,
      location: desc.location ?? 0,
      isKeypad: (desc.location ?? 0) === 3,
    }
    if (desc.text && type === 'keyDown') {
      params.text = desc.text
      params.unmodifiedText = desc.text
    }
    if (type !== 'keyUp') {
      const commands = editingCommandsFor(desc.code, modifiers)
      if (commands.length > 0) params.commands = commands
    }
    await this.send('Input.dispatchKeyEvent', params, sessionId ? { sessionId } : undefined)
  }

  private async pushModifier(name: ModifierName, sessionId?: string): Promise<void> {
    if (this.held.has(name)) return
    this.held.add(name)
    const desc = describeKey(name).description
    this.modifiers |= MODIFIER_BITS[name]
    await this.dispatchKey('rawKeyDown', desc, this.modifiers, sessionId)
  }

  private async releaseModifier(name: ModifierName, sessionId?: string): Promise<void> {
    if (!this.held.has(name)) return
    const desc = describeKey(name).description
    try {
      // Keep the modifier bit on the release event itself (Chromium reports
      // Shift as still active on Shift keyUp); clear held state afterwards.
      await this.dispatchKey('keyUp', desc, this.modifiers, sessionId)
    } finally {
      this.held.delete(name)
      this.modifiers &= ~MODIFIER_BITS[name]
    }
  }

  async keyDown(rawKey: string, sessionId?: string): Promise<void> {
    const name = normalizeKeyName(rawKey)
    if (isModifierName(name)) {
      await this.pushModifier(name as ModifierName, sessionId)
      return
    }
    const chord = describeKey(rawKey, this.modBits())
    const desc = chord.description
    const shift = charNeedsShift(chord.key) ? MODIFIER_BITS.Shift : 0
    const modifiers = chord.modifiers | shift
    // Control/Alt/Meta chords are commands, not text: send rawKeyDown with no
    // text so Chromium runs the shortcut instead of the text-insertion path.
    const commandChord = (modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta)) !== 0
    const type = desc.text && !commandChord ? 'keyDown' : 'rawKeyDown'
    await this.dispatchKey(type, desc, modifiers, sessionId)
  }

  async keyUp(rawKey: string, sessionId?: string): Promise<void> {
    const name = normalizeKeyName(rawKey)
    if (isModifierName(name)) {
      await this.releaseModifier(name as ModifierName, sessionId)
      return
    }
    const chord = describeKey(rawKey, this.modBits())
    const desc = chord.description
    const shift = charNeedsShift(chord.key) ? MODIFIER_BITS.Shift : 0
    const modifiers = chord.modifiers | shift
    await this.dispatchKey('keyUp', desc, modifiers, sessionId)
  }

  async press(rawKey: string, options: { delay?: number; sessionId?: string } = {}): Promise<void> {
    const sessionId = options.sessionId
    if (rawKey.length > 1 && rawKey.includes('+')) {
      const parts = rawKey.split('+').filter((p) => p.length > 0)
      const mods: ModifierName[] = []
      for (const part of parts.slice(0, -1)) {
        const name = normalizeKeyName(part)
        if (isModifierName(name)) mods.push(name as ModifierName)
      }
      const main = parts[parts.length - 1] ?? ''
      for (const mod of mods) await this.pushModifier(mod, sessionId)
      await this.keyDown(main, sessionId)
      if (options.delay) await sleep(options.delay)
      await this.keyUp(main, sessionId)
      for (const mod of [...mods].reverse()) await this.releaseModifier(mod, sessionId)
      return
    }
    await this.keyDown(rawKey, sessionId)
    if (options.delay) await sleep(options.delay)
    await this.keyUp(rawKey, sessionId)
  }

  async insertText(text: string, sessionId?: string): Promise<void> {
    await this.send('Input.insertText', { text }, sessionId ? { sessionId } : undefined)
  }

  async type(text: string, options: { delay?: number; sessionId?: string } = {}): Promise<void> {
    for (const ch of text) {
      if (ch.codePointAt(0)! > 0x7f) {
        await this.insertText(ch, options.sessionId)
        if (options.delay) await sleep(options.delay)
        continue
      }
      const desc = describeChar(ch)
      const shift = charNeedsShift(ch) ? MODIFIER_BITS.Shift : 0
      const modifiers = this.modBits() | shift
      const type = desc.text ? 'keyDown' : 'rawKeyDown'
      await this.dispatchKey(type, desc, modifiers, options.sessionId)
      await this.dispatchKey('keyUp', desc, modifiers, options.sessionId)
      if (options.delay) await sleep(options.delay)
    }
  }
}
