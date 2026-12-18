// PLAN-webview-pivot wave 3: key/mouse description helpers and Input.* dispatch.
import { describe, expect, it, vi } from 'vitest'
import {
  MODIFIER_BITS,
  buttonFlag,
  charNeedsShift,
  describeChar,
  describeKey,
  editingCommandsFor,
  isModifierName,
  modifierBit,
  normalizeKeyName,
  normalizeMouseButton,
  sleep,
} from '../src/main/browser/backends/cdp-input'
import { RawCdpInput } from '../src/main/browser/backends/cdp-input-controller'

describe('cdp-input key descriptions', () => {
  it('normalizes aliases and modifiers', () => {
    expect(normalizeKeyName('Ctrl')).toBe('Control')
    expect(normalizeKeyName('Option')).toBe('Alt')
    expect(normalizeKeyName('Esc')).toBe('Escape')
    expect(normalizeKeyName('Del')).toBe('Delete')
    expect(normalizeKeyName(' ')).toBe('Space')
    expect(normalizeKeyName('cmd')).toBe('Meta')
    expect(normalizeKeyName('ctrl')).toBe('Control')
    expect(normalizeKeyName('CmdOrCtrl')).toBe(process.platform === 'darwin' ? 'Meta' : 'Control')
    expect(normalizeKeyName('CommandOrControl')).toBe(process.platform === 'darwin' ? 'Meta' : 'Control')
    expect(normalizeKeyName('Command')).toBe('Meta')
    expect(normalizeKeyName('KeyA')).toBe('KeyA')
    expect(isModifierName('Shift')).toBe(true)
    expect(isModifierName('Meta')).toBe(true)
    expect(isModifierName('A')).toBe(false)
    expect(modifierBit('Control')).toBe(MODIFIER_BITS.Control)
    expect(modifierBit('nope')).toBe(0)
  })

  it('describes named keys, functions, chars and code aliases', () => {
    expect(describeKey('Enter').description).toMatchObject({ key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' })
    expect(describeKey('NumpadEnter').description.location).toBe(3)
    expect(describeKey('Space').description).toMatchObject({ key: ' ', text: ' ', keyCode: 32 })
    expect(describeKey('F12').description).toMatchObject({ key: 'F12', code: 'F12', keyCode: 123 })
    expect(describeKey('KeyA').description).toMatchObject({ key: 'a', code: 'KeyA', text: 'a' })
    expect(describeKey('Digit7').description).toMatchObject({ key: '7', code: 'Digit7', text: '7' })
    expect(describeKey('Nope').description).toMatchObject({ key: 'Nope', code: 'Nope', keyCode: 0 })
    expect(describeKey('Meta+Shift+P').modifiers).toBe(MODIFIER_BITS.Meta | MODIFIER_BITS.Shift)
    expect(describeKey('Meta+Shift+P').key).toBe('P')
    expect(describeKey('+').key).toBe('+')
    expect(describeKey('Shift+A', MODIFIER_BITS.Control).modifiers).toBe(
      MODIFIER_BITS.Shift | MODIFIER_BITS.Control,
    )
  })

  it('describes ASCII and shifted characters', () => {
    expect(describeChar('a')).toMatchObject({ key: 'a', code: 'KeyA', keyCode: 65, text: 'a' })
    expect(describeChar('A')).toMatchObject({ key: 'A', code: 'KeyA', keyCode: 65, text: 'A' })
    expect(describeChar('\n')).toMatchObject({ key: 'Enter', text: '\r' })
    expect(describeChar('\t')).toMatchObject({ key: 'Tab' })
    expect(describeChar('3')).toMatchObject({ key: '3', code: 'Digit3', text: '3' })
    expect(describeChar('!')).toMatchObject({ key: '!', code: 'Digit1', text: '!' })
    expect(describeChar('/')).toMatchObject({ key: '/', code: 'Slash', keyCode: 191 })
    expect(describeChar('中')).toMatchObject({ key: '中', text: '中' })
    expect(charNeedsShift('A')).toBe(true)
    expect(charNeedsShift('!')).toBe(true)
    expect(charNeedsShift('a')).toBe(false)
    expect(charNeedsShift('3')).toBe(false)
  })

  it('normalizes mouse buttons and flags', async () => {
    expect(normalizeMouseButton()).toBe('left')
    expect(normalizeMouseButton('right')).toBe('right')
    expect(normalizeMouseButton('middle')).toBe('middle')
    expect(normalizeMouseButton('forward')).toBe('forward')
    expect(normalizeMouseButton('bogus')).toBe('left')
    expect(buttonFlag('left')).toBe(1)
    expect(buttonFlag('right')).toBe(2)
    expect(buttonFlag('middle')).toBe(4)
    expect(buttonFlag('back')).toBe(8)
    expect(buttonFlag('forward')).toBe(16)
    expect(buttonFlag('none')).toBe(0)
    await sleep(-5)
  })
})

function makeInput() {
  const calls: Array<{ method: string; params: Record<string, unknown>; opts?: { sessionId?: string } }> = []
  const send = vi.fn(async (method: string, params: Record<string, unknown> = {}, opts?: { sessionId?: string }) => {
    calls.push({ method, params, opts })
    return {}
  })
  return { input: new RawCdpInput(send), calls, send }
}

describe('RawCdpInput', () => {
  it('dispatches interpolated mouse moves, clicks, buttons and wheel with session routing', async () => {
    const { input, calls } = makeInput()
    await input.mouseMove(100, 50, { steps: 2, sessionId: 's1' })
    expect(calls.map((c) => c.method)).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'])
    expect(calls[0].params).toMatchObject({ type: 'mouseMoved', x: 50, y: 25, button: 'none' })
    expect(calls[1].params).toMatchObject({ type: 'mouseMoved', x: 100, y: 50 })
    expect(calls[0].opts).toEqual({ sessionId: 's1' })

    calls.length = 0
    await input.mouseClick(20, 30, { button: 'right', clickCount: 2, sessionId: 's2' })
    const types = calls.map((c) => c.params.type)
    expect(types).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased'])
    expect(calls[1].params).toMatchObject({ x: 20, y: 30, button: 'right', buttons: 2, clickCount: 1 })
    expect(calls[3].params).toMatchObject({ button: 'right', clickCount: 2 })
    expect(calls.every((c) => c.opts?.sessionId === 's2')).toBe(true)

    calls.length = 0
    await input.mouseDown('middle')
    await input.mouseMove(25, 35)
    await input.mouseUp('middle')
    expect(calls[0].params.buttons).toBe(4)
    expect(calls[1].params).toMatchObject({ x: 25, y: 35, buttons: 4 })
    expect(calls[2].params.buttons).toBe(0)
    await input.mouseWheel(10, -20, 's3')
    expect(calls[3].params).toMatchObject({ type: 'mouseWheel', deltaX: 10, deltaY: -20 })
    expect(calls[3].opts).toEqual({ sessionId: 's3' })
  })

  it('sends rawKeyDown without text for command chords and keyDown with text otherwise', async () => {
    const { input, calls } = makeInput()
    await input.keyDown('Control+a', 'sess')
    expect(calls[0].method).toBe('Input.dispatchKeyEvent')
    expect(calls[0].params).toMatchObject({
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      modifiers: MODIFIER_BITS.Control,
    })
    expect(calls[0].params.text).toBeUndefined()
    expect(calls[0].opts).toEqual({ sessionId: 'sess' })
    await input.keyUp('Control+a', 'sess')
    expect(calls[1].params).toMatchObject({ type: 'keyUp', modifiers: MODIFIER_BITS.Control })

    calls.length = 0
    await input.keyDown('A')
    expect(calls[0].params).toMatchObject({ type: 'keyDown', key: 'A', modifiers: MODIFIER_BITS.Shift, text: 'A' })
    expect(calls[0].params.unmodifiedText).toBe('A')
    calls.length = 0
    await input.keyDown('Enter')
    expect(calls[0].params).toMatchObject({ type: 'keyDown', key: 'Enter', text: '\r' })
    await input.keyUp('Enter')
    expect(calls[1].params.text).toBeUndefined()
  })

  it('attaches macOS editing commands to key events (selectAll etc.)', async () => {
    const { input, calls } = makeInput()
    await input.press('Meta+a', { sessionId: 'sm' })
    const keyEvent = calls.find((c) => c.params.key === 'a')!
    if (process.platform === 'darwin') {
      expect(keyEvent.params.commands).toEqual(['selectAll'])
      expect(editingCommandsFor('KeyC', MODIFIER_BITS.Meta)).toEqual(['copy'])
      expect(editingCommandsFor('Enter', 0)).toEqual([])
      expect(editingCommandsFor('', MODIFIER_BITS.Meta)).toEqual([])
    } else {
      expect(keyEvent.params.commands).toBeUndefined()
      expect(editingCommandsFor('KeyA', MODIFIER_BITS.Meta)).toEqual([])
    }
    // keyUp never carries commands
    const up = calls.find((c) => c.params.type === 'keyUp' && c.params.key === 'a')!
    expect(up.params.commands).toBeUndefined()
    calls.length = 0
    await input.keyDown('Shift')
    await input.keyDown('ArrowLeft')
    const shiftArrow = calls[1]
    if (process.platform === 'darwin') {
      expect(shiftArrow.params.commands).toEqual(['moveLeftAndModifySelection'])
    }
  })

  it('tracks held modifiers across keyDown/keyUp and releases them', async () => {
    const { input, calls } = makeInput()
    await input.keyDown('Shift')
    await input.keyDown('Shift') // duplicate held modifier is ignored
    await input.keyDown('ArrowLeft')
    await input.keyUp('Shift')
    await input.keyUp('Shift')
    expect(calls.map((c) => c.params.type)).toEqual(['rawKeyDown', 'rawKeyDown', 'keyUp'])
    expect(calls[0].params).toMatchObject({ key: 'Shift', code: 'ShiftLeft', modifiers: MODIFIER_BITS.Shift })
    expect(calls[1].params).toMatchObject({ key: 'ArrowLeft', modifiers: MODIFIER_BITS.Shift })
    expect(calls[2].params).toMatchObject({ key: 'Shift', modifiers: MODIFIER_BITS.Shift })
  })

  it('press splits chords, pushes modifiers, presses the key, and releases in reverse', async () => {
    const { input, calls } = makeInput()
    await input.press('Meta+Shift+P', { sessionId: 's9' })
    expect(calls.map((c) => `${c.params.type}:${c.params.key}`)).toEqual([
      'rawKeyDown:Meta',
      'rawKeyDown:Shift',
      'rawKeyDown:P',
      'keyUp:P',
      'keyUp:Shift',
      'keyUp:Meta',
    ])
    expect(calls[2].params.modifiers).toBe(MODIFIER_BITS.Meta | MODIFIER_BITS.Shift)
    expect(calls[2].params.text).toBeUndefined()
    expect(calls.every((c) => c.opts?.sessionId === 's9')).toBe(true)

    calls.length = 0
    await input.press('Enter')
    expect(calls.map((c) => c.params.type)).toEqual(['keyDown', 'keyUp'])
  })

  it('types ASCII through key events and non-ASCII through Input.insertText', async () => {
    const { input, calls } = makeInput()
    await input.insertText('你好', 'sf')
    expect(calls[0]).toMatchObject({ method: 'Input.insertText', params: { text: '你好' }, opts: { sessionId: 'sf' } })
    calls.length = 0
    await input.type('aA!中', { sessionId: 's1' })
    const methods = calls.map((c) => c.method)
    expect(methods).toEqual([
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.insertText',
    ])
    expect(calls[0].params).toMatchObject({ type: 'keyDown', key: 'a', text: 'a' })
    expect(calls[2].params).toMatchObject({ type: 'keyDown', key: 'A', modifiers: MODIFIER_BITS.Shift })
    expect(calls[4].params).toMatchObject({ type: 'keyDown', key: '!', modifiers: MODIFIER_BITS.Shift })
    expect(calls[6].params).toEqual({ text: '中' })
    expect(calls.every((c) => c.opts?.sessionId === 's1')).toBe(true)
  })
})
