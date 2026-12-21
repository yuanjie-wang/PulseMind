// @vitest-environment jsdom
// Immersive right-card switcher: panel chips, badges, kept-alive chat panel,
// and the plan-node jump returning to the chat panel first.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const chromeProps: Array<Record<string, unknown>> = []
const planProps: Array<Record<string, unknown>> = []

vi.mock('../src/renderer/src/components/browser/BrowserPaneChrome', () => ({
  BrowserPaneChrome: (props: Record<string, unknown>) => {
    chromeProps.push(props)
    return React.createElement('div', { 'data-fake-chrome': true })
  },
}))
vi.mock('../src/renderer/src/components/workbench/PlanGraphView', () => ({
  PlanGraphView: (props: Record<string, unknown>) => {
    planProps.push(props)
    return React.createElement('div', { 'data-fake-plan': true })
  },
}))

import { ImmersivePanels } from '../src/renderer/src/popout/ImmersivePanels'
import { useBrowserPaneStore } from '../src/renderer/src/stores/browserPaneStore'
import { useSecondaryLayoutStore } from '../src/renderer/src/stores/secondaryLayoutStore'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  chromeProps.length = 0
  planProps.length = 0
  useSecondaryLayoutStore.getState().setRightPanel('chat')
  useSecondaryLayoutStore.getState().setRightCollapsed(false)
  useBrowserPaneStore.getState().setUpdate({
    visible: true,
    width: 420,
    conversationId: 'conv-1',
    tabs: [
      { id: 't1', url: 'https://a/', title: 'A', active: true },
      { id: 't2', url: 'https://b/', title: 'B', active: false },
    ],
    viewportW: 1280,
    viewportH: 720,
    zoom: null,
  })
  vi.stubGlobal('electronAPI', {
    browserPaneAction: vi.fn(async () => {}),
    browserPaneSetWidth: vi.fn(async () => {}),
    onBrowserPaneUpdate: vi.fn(),
  })
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const clickPanel = (id: string): void => {
  const el = host.querySelector(`[data-panel-id="${id}"]`) as HTMLElement | null
  expect(el).not.toBeNull()
  act(() => {
    el!.click()
  })
}

describe('ImmersivePanels', () => {
  it('starts on the chat panel with tab and plan badges and switches panels via chips', async () => {
    const onPlanJump = vi.fn()
    const onOpenPlanNode = vi.fn()
    const canOpenNode = vi.fn(() => true)
    const onOpenNodeReport = vi.fn()
    await act(async () => {
      root = createRoot(host)
      root.render(
        React.createElement(
          TranslationProvider,
          { initialLocale: 'zh' },
          React.createElement(ImmersivePanels, {
            plan: { nodes: [{ id: 'n1', status: 'done' }, { id: 'n2', status: 'pending' }, { id: 'n3', status: 'done' }] } as never,
            onPlanJump,
            onOpenPlanNode,
            canOpenNode,
            onOpenNodeReport,
            highlightPlanNodeId: 'n2',
            children: React.createElement('div', { 'data-fake-chat': true }),
          }),
        ),
      )
    })
    expect(host.querySelector('[data-pm-panel-chat]')).not.toBeNull()
    expect(host.querySelector('[data-pm-panel-browser]')).toBeNull()
    expect(host.querySelector('[data-pm-panel-plan]')).toBeNull()
    // Badges: 2 browser tabs and 2/3 settled plan nodes.
    const badges = Array.from(host.querySelectorAll('[data-panel-id] span:nth-child(2)')).map((e) => e.textContent)
    expect(badges).toEqual(['2', '2/3'])

    clickPanel('browser')
    expect(useSecondaryLayoutStore.getState().rightPanel).toBe('browser')
    expect(host.querySelector('[data-pm-panel-browser]')).not.toBeNull()
    expect(chromeProps.length).toBeGreaterThan(0)

    // Clicking the active chip is a no-op (does not call setRightPanel).
    const spy = vi.spyOn(useSecondaryLayoutStore.getState(), 'setRightPanel')
    clickPanel('browser')
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()

    clickPanel('plan')
    expect(host.querySelector('[data-pm-panel-plan]')).not.toBeNull()
    expect(planProps.length).toBeGreaterThan(0)
    const pending = planProps[planProps.length - 1]
    expect(pending.highlightNodeId).toBe('n2')
    expect(pending.canOpenNode).toBe(canOpenNode)
    // Plan node jump returns to the chat panel first, then forwards the node.
    act(() => (pending.onJumpToStep as (id: string) => void)('n2'))
    expect(useSecondaryLayoutStore.getState().rightPanel).toBe('chat')
    expect(onPlanJump).toHaveBeenCalledWith('n2')
    expect((pending.onOpenPlanNode as unknown)).toBe(onOpenPlanNode)
    expect((pending.onOpenNodeReport as unknown)).toBe(onOpenNodeReport)
  })

  it('handles absent plan and empty tab list without badges', async () => {
    useBrowserPaneStore.getState().setUpdate({
      visible: false,
      width: 420,
      conversationId: null,
      tabs: [],
      viewportW: 1280,
      viewportH: 720,
      zoom: null,
    })
    await act(async () => {
      root = createRoot(host)
      root.render(
        React.createElement(
          TranslationProvider,
          { initialLocale: 'zh' },
          React.createElement(ImmersivePanels, { children: React.createElement('span') }),
        ),
      )
    })
    expect(host.querySelectorAll('[data-panel-id] span:nth-child(2)').length).toBe(0)
    clickPanel('plan')
    expect(host.querySelector('[data-pm-panel-plan]')).not.toBeNull()
    const pending = planProps[planProps.length - 1]
    expect(pending.plan).toBeNull()
    // onJumpToStep with absent onPlanJump is optional-call safe.
    act(() => (pending.onJumpToStep as (id: string) => void)('missing'))
    expect(useSecondaryLayoutStore.getState().rightPanel).toBe('chat')
  })

  it('closes the right card via the switcher close button and keeps chat mounted', async () => {
    await act(async () => {
      root = createRoot(host)
      root.render(
        React.createElement(
          TranslationProvider,
          { initialLocale: 'zh' },
          React.createElement(ImmersivePanels, { children: React.createElement('div', { 'data-fake-chat': true }) }),
        ),
      )
    })
    const close = host.querySelector('[data-pm-right-panel-close]') as HTMLElement | null
    expect(close).not.toBeNull()
    act(() => close!.click())
    expect(useSecondaryLayoutStore.getState().rightCollapsed).toBe(true)
    // Chat panel stays mounted (display:none handled by ProjectExplorer).
    expect(host.querySelector('[data-pm-panel-chat]')).not.toBeNull()
    // Reopen via the store action restores the flag.
    act(() => useSecondaryLayoutStore.getState().setRightCollapsed(false))
    expect(useSecondaryLayoutStore.getState().rightCollapsed).toBe(false)
  })
})
