import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 派发器在判定环境事实时直接调 hasOccludingOverlay()——node 里没有 DOM，替身
// 由每个用例自己开关。mock 必须 hoisted，工厂才能引用它。
const overlay = vi.hoisted(() => ({ occluded: false }))
vi.mock('../src/renderer/src/utils/overlay-occlusion', () => ({
  hasOccludingOverlay: () => overlay.occluded,
}))

import {
  isVoiceShortcutEvent,
  pickVoiceShortcutHost,
  registerVoiceShortcutHost,
  type VoiceShortcutHost,
} from '../src/renderer/src/components/chat/voice-shortcut'

function host(overrides: Partial<VoiceShortcutHost> = {}): VoiceShortcutHost {
  return {
    onShortcut: () => true,
    ownsFocus: () => false,
    isVisible: () => true,
    ...overrides,
  }
}

function key(overrides: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'code', unknown>> = {}) {
  return { altKey: true, ctrlKey: false, metaKey: false, code: 'KeyV', ...overrides }
}

describe('isVoiceShortcutEvent：⌥V/Alt+V 的修饰键判据', () => {
  it('mac ⌥V 与 Windows/Linux Alt+V 都认（只认 e.code，e.key 随布局变）', () => {
    expect(isVoiceShortcutEvent(key())).toBe(true)
  })

  it('⌘V / ⌃V / ⇧ 之外的组合一律不认——粘贴类命令不能被吃掉', () => {
    expect(isVoiceShortcutEvent(key({ metaKey: true }))).toBe(false)
    expect(isVoiceShortcutEvent(key({ ctrlKey: true }))).toBe(false)
    expect(isVoiceShortcutEvent(key({ altKey: false }))).toBe(false)
    expect(isVoiceShortcutEvent(key({ code: 'KeyC' }))).toBe(false)
  })
})

describe('pickVoiceShortcutHost：这一下按键归谁', () => {
  it('焦点宿主优先——即使别的宿主也在屏上', () => {
    const focused = host({ ownsFocus: () => true })
    const other = host()
    expect(
      pickVoiceShortcutHost([other, focused], { editableFocused: false, occluded: false }),
    ).toBe(focused)
  })

  it('焦点在别的可编辑控件（搜索框/设置项）→ 不抢', () => {
    expect(
      pickVoiceShortcutHost([host()], { editableFocused: true, occluded: false }),
    ).toBeNull()
  })

  it('焦点宿主自身的存在压过 editableFocused（自己就是那个可编辑控件）', () => {
    const focused = host({ ownsFocus: () => true })
    expect(
      pickVoiceShortcutHost([focused], { editableFocused: true, occluded: false }),
    ).toBe(focused)
  })

  it('整窗浮层在屏上（Modal/Drawer）→ 后台输入框不开麦', () => {
    expect(
      pickVoiceShortcutHost([host()], { editableFocused: false, occluded: true }),
    ).toBeNull()
  })

  it('恰好一个可见宿主 → 归它（欢迎页/对话页互斥，隐藏宿主被 display:none 排掉）', () => {
    const visible = host()
    const hidden = host({ isVisible: () => false })
    expect(
      pickVoiceShortcutHost([hidden, visible], { editableFocused: false, occluded: false }),
    ).toBe(visible)
  })

  it('零个宿主 → 不响应', () => {
    expect(pickVoiceShortcutHost([], { editableFocused: false, occluded: false })).toBeNull()
  })

  it('多个可见宿主 → 不响应（宁可不做事，也不能两个一起开录）', () => {
    expect(
      pickVoiceShortcutHost([host(), host()], { editableFocused: false, occluded: false }),
    ).toBeNull()
  })
})

describe('窗口级派发：一个监听器、按需接管、最后一个注销时摘掉', () => {
  type Listener = (e: unknown) => void
  let listener: Listener | null = null
  const addEventListener = vi.fn((_type: string, fn: Listener) => { listener = fn })
  const removeEventListener = vi.fn((_type: string, fn: Listener) => { if (listener === fn) listener = null })
  const body = { tagName: 'BODY' }
  const doc = { activeElement: body as { tagName: string }, body, documentElement: { tagName: 'HTML' } }

  const dispatch = (overrides: Record<string, unknown> = {}) => {
    const e = { ...key(), preventDefault: vi.fn(), stopPropagation: vi.fn(), ...overrides }
    expect(listener).not.toBeNull()
    listener!(e)
    return e
  }

  beforeEach(() => {
    overlay.occluded = false
    listener = null
    addEventListener.mockClear()
    removeEventListener.mockClear()
    vi.stubGlobal('window', { addEventListener, removeEventListener })
    vi.stubGlobal('document', doc)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    doc.activeElement = body
  })

  it('N 个宿主共享一个 keydown 监听；注销后归零才摘掉', () => {
    const offA = registerVoiceShortcutHost(host())
    const offB = registerVoiceShortcutHost(host())
    expect(addEventListener).toHaveBeenCalledTimes(1)

    offA()
    expect(removeEventListener).not.toHaveBeenCalled()
    offB()
    expect(removeEventListener).toHaveBeenCalledTimes(1)
    expect(listener).toBeNull()
  })

  it('幂等注销：同一个 disposer 调两次不会误摘监听', () => {
    const offA = registerVoiceShortcutHost(host())
    const offB = registerVoiceShortcutHost(host())
    offA()
    offA()
    expect(removeEventListener).not.toHaveBeenCalled()
    offB()
    expect(removeEventListener).toHaveBeenCalledTimes(1)
  })

  it('焦点不在输入框时交给唯一可见宿主，并拦住默认行为', () => {
    const onShortcut = vi.fn(() => true)
    const off = registerVoiceShortcutHost(host({ onShortcut }))
    const e = dispatch()
    expect(onShortcut).toHaveBeenCalledTimes(1)
    expect(e.preventDefault).toHaveBeenCalledTimes(1)
    expect(e.stopPropagation).toHaveBeenCalledTimes(1)
    off()
  })

  it('宿主说这一相位无事可做（返回 false）→ 不消费按键', () => {
    const off = registerVoiceShortcutHost(host({ onShortcut: () => false }))
    const e = dispatch()
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(e.stopPropagation).not.toHaveBeenCalled()
    off()
  })

  it('焦点在别的可编辑控件上 → 不响应', () => {
    const onShortcut = vi.fn(() => true)
    const off = registerVoiceShortcutHost(host({ onShortcut }))
    doc.activeElement = { tagName: 'INPUT' }
    const e = dispatch()
    expect(onShortcut).not.toHaveBeenCalled()
    expect(e.preventDefault).not.toHaveBeenCalled()
    off()
  })

  it('contenteditable 的子节点持有焦点也算可编辑控件', () => {
    const onShortcut = vi.fn(() => true)
    const off = registerVoiceShortcutHost(host({ onShortcut }))
    doc.activeElement = { tagName: 'SPAN', closest: () => ({}) } as unknown as { tagName: string }
    dispatch()
    expect(onShortcut).not.toHaveBeenCalled()
    off()
  })

  it('整窗浮层在屏上 → 不响应', () => {
    const onShortcut = vi.fn(() => true)
    const off = registerVoiceShortcutHost(host({ onShortcut }))
    overlay.occluded = true
    dispatch()
    expect(onShortcut).not.toHaveBeenCalled()
    off()
  })

  it('不是 ⌥V 的按键走不到宿主（⌘V 粘贴原样放行）', () => {
    const onShortcut = vi.fn(() => true)
    const off = registerVoiceShortcutHost(host({ onShortcut }))
    const e = dispatch({ metaKey: true })
    expect(onShortcut).not.toHaveBeenCalled()
    expect(e.preventDefault).not.toHaveBeenCalled()
    off()
  })
})