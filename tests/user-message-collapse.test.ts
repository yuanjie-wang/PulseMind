// @vitest-environment jsdom
// ── 超长用户消息折叠（2026-12-17 user「用户发送的消息太长的情况下，需要设置
//    一个最大高度，超长后折叠，但可以展开」）──
// 真渲染 + 假高度钉住：短消息不折叠也不出钮；超长消息默认收在 320px 内、出
// 渐隐与「展开」钮，点开后撤掉 clamp 并换成「收起」，再点收回；宽度/内容变化
// 由 ResizeObserver 重新判定（观察的是未 clamp 的内层）。另加双 locale 键位
// 与 MessageGroup 接线扫描。
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { USER_MESSAGE_COLLAPSED_HEIGHT, UserMessageClamp, shouldCollapseUserMessage } from '../src/renderer/src/components/chat/UserMessageClamp'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import zh from '../src/renderer/src/i18n/locales/zh'
import en from '../src/renderer/src/i18n/locales/en'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const wrap = (child: React.ReactElement): React.ReactElement => React.createElement(TranslationProvider, { initialLocale: 'zh' }, child)

describe('shouldCollapseUserMessage threshold', () => {
  it('only exceeds at heights past the max (+1px tolerance)', () => {
    expect(shouldCollapseUserMessage(USER_MESSAGE_COLLAPSED_HEIGHT)).toBe(false)
    expect(shouldCollapseUserMessage(USER_MESSAGE_COLLAPSED_HEIGHT + 1)).toBe(false)
    expect(shouldCollapseUserMessage(USER_MESSAGE_COLLAPSED_HEIGHT + 2)).toBe(true)
    expect(shouldCollapseUserMessage(800)).toBe(true)
  })
})

describe('UserMessageClamp, rendered', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null
  let measuredHeight = 100
  const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    measuredHeight = 100
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return measuredHeight
      },
    })
  })

  afterEach(async () => {
    if (root)
      await act(async () => {
        root!.unmount()
      })
    root = null
    container.remove()
    if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
    vi.unstubAllGlobals()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  const mount = async (enabled = true, height = 100): Promise<void> => {
    measuredHeight = height
    root = createRoot(container)
    await act(async () => {
      root!.render(wrap(React.createElement(UserMessageClamp, { enabled }, React.createElement('div', null, 'long text'))))
    })
  }

  const clampEl = (): HTMLElement | null => container.querySelector('[data-pm-user-msg-clamp]')
  const toggleEl = (): HTMLButtonElement | null => container.querySelector('[data-pm-user-msg-toggle]')

  it('keeps short user messages untouched (no clamp, no toggle)', async () => {
    await mount(true, 100)
    expect(clampEl()?.getAttribute('data-pm-user-msg-clamp')).toBe('none')
    expect(clampEl()?.style.maxHeight).toBe('')
    expect(toggleEl()).toBeNull()
  })

  it('clamps long user messages to the max height and expands/collapses on click', async () => {
    await mount(true, 900)
    expect(clampEl()?.getAttribute('data-pm-user-msg-clamp')).toBe('collapsed')
    expect(clampEl()?.style.maxHeight).toBe(`${USER_MESSAGE_COLLAPSED_HEIGHT}px`)
    expect(clampEl()?.style.overflow).toBe('hidden')
    const toggle = toggleEl()
    expect(toggle?.textContent).toBe('')
    expect(toggle?.getAttribute('aria-label')).toBe(zh.chatView.expandLongMessage)
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      toggle!.click()
    })
    expect(clampEl()?.getAttribute('data-pm-user-msg-clamp')).toBe('expanded')
    expect(clampEl()?.style.maxHeight).toBe('')
    expect(toggleEl()?.textContent).toBe('')
    expect(toggleEl()?.getAttribute('aria-label')).toBe(zh.chatView.collapseLongMessage)
    expect(toggleEl()?.getAttribute('aria-expanded')).toBe('true')

    await act(async () => {
      toggleEl()!.click()
    })
    expect(clampEl()?.getAttribute('data-pm-user-msg-clamp')).toBe('collapsed')
    expect(clampEl()?.style.maxHeight).toBe(`${USER_MESSAGE_COLLAPSED_HEIGHT}px`)
  })

  it('non-user (disabled) passes children through without clamp', async () => {
    await mount(false, 900)
    expect(clampEl()).toBeNull()
    expect(toggleEl()).toBeNull()
    expect(container.textContent).toBe('long text')
  })

  it('re-evaluates overflow when the observed content resizes', async () => {
    let observerCb: (() => void) | null = null
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          observerCb = cb
        }
        observe(): void {}
        disconnect(): void {}
      },
    )
    await mount(true, 100)
    expect(toggleEl()).toBeNull()
    measuredHeight = 900
    await act(async () => {
      observerCb?.()
    })
    expect(clampEl()?.getAttribute('data-pm-user-msg-clamp')).toBe('collapsed')
    expect(toggleEl()).not.toBeNull()
  })
})

describe('wiring and locale keys', () => {
  it('MessageGroup wraps the user bubble content in UserMessageClamp', () => {
    const src = readFileSync(join(__dirname, '..', 'src/renderer/src/components/chat/MessageGroup.tsx'), 'utf8')
    expect(src).toContain("from './UserMessageClamp'")
    expect(src).toContain('<UserMessageClamp enabled={isUser}>')
    expect(src).toContain('</UserMessageClamp>')
  })

  it('both locales define the expand/collapse labels', () => {
    expect(zh.chatView.expandLongMessage).toBe('展开')
    expect(zh.chatView.collapseLongMessage).toBe('收起')
    expect(en.chatView.expandLongMessage).toBe('Expand')
    expect(en.chatView.collapseLongMessage).toBe('Collapse')
  })
})
