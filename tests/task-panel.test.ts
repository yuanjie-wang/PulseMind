// @vitest-environment jsdom
// TaskPanel real-mount behavior (2027-01-02 刀四): toggle → package scripts →
// stream output → exit status → stop → declined command.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfigProvider } from 'antd'
import TaskPanel from '../src/renderer/src/components/workbench/TaskPanel'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

interface FakeBridge {
  executeCommand: ReturnType<typeof vi.fn>
  killCommand: ReturnType<typeof vi.fn>
  emitOutput: (data: { processId: string; type: 'stdout' | 'stderr'; data: string }) => void
  emitExit: (data: { processId: string; code: number | null; signal: string | null }) => void
  emitError: (data: { processId: string; message: string }) => void
}

function installFakeApi(): FakeBridge {
  const out = new Set<(d: { processId: string; type: 'stdout' | 'stderr'; data: string }) => void>()
  const exit = new Set<(d: { processId: string; code: number | null; signal: string | null }) => void>()
  const err = new Set<(d: { processId: string; message: string }) => void>()
  const executeCommand = vi.fn().mockResolvedValue('p1')
  const killCommand = vi.fn().mockResolvedValue(undefined)
  const readFile = vi.fn().mockResolvedValue(JSON.stringify({ scripts: { dev: 'vite', test: 'vitest run' } }))
  ;(globalThis as { window?: unknown }).window = Object.assign(globalThis.window ?? {}, {
    electronAPI: {
      readFile,
      executeCommand,
      killCommand,
      onTerminalOutput: (cb: (d: { processId: string; type: 'stdout' | 'stderr'; data: string }) => void) => {
        out.add(cb)
        return () => out.delete(cb)
      },
      onTerminalExit: (cb: (d: { processId: string; code: number | null; signal: string | null }) => void) => {
        exit.add(cb)
        return () => exit.delete(cb)
      },
      onTerminalError: (cb: (d: { processId: string; message: string }) => void) => {
        err.add(cb)
        return () => err.delete(cb)
      },
    },
  })
  return {
    executeCommand,
    killCommand,
    emitOutput: (d) => out.forEach((cb) => cb(d)),
    emitExit: (d) => exit.forEach((cb) => cb(d)),
    emitError: (d) => err.forEach((cb) => cb(d)),
  }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }))
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('TaskPanel behavior', () => {
  it('opens from the bar, runs package scripts and typed commands, streams output and stops', async () => {
    const api = installFakeApi()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        React.createElement(
          ConfigProvider,
          null,
          React.createElement(TranslationProvider, { initialLocale: 'zh' }, React.createElement(TaskPanel, { workspaceDir: '/ws' })),
        ),
      )
      await flush()
    })
    try {
      // Collapsed by default; clicking the header opens and reveals scripts.
      expect(container.querySelector('[data-pm-task-panel]')?.getAttribute('data-open')).toBe('false')
      expect(container.querySelector('[data-pm-task-output]')).toBeNull()
      await act(async () => {
        ;(container.querySelector('[data-pm-task-toggle]') as HTMLElement).click()
        await flush()
      })
      expect(container.querySelector('[data-pm-task-panel]')?.getAttribute('data-open')).toBe('true')
      const devChip = container.querySelector<HTMLButtonElement>('[data-pm-task-script="dev"]')
      expect(devChip).not.toBeNull()
      expect(api.executeCommand).not.toHaveBeenCalled()

      await act(async () => {
        devChip!.click()
        await flush()
      })
      expect(api.executeCommand).toHaveBeenCalledWith('npm run dev', '/ws')
      expect(container.querySelector('[data-pm-task-status]')?.textContent).toContain('运行中')
      expect(container.querySelector<HTMLButtonElement>('[data-pm-task-stop]')!.disabled).toBe(false)

      await act(async () => {
        api.emitOutput({ processId: 'p1', type: 'stdout', data: 'ready on 5173\n' })
        api.emitOutput({ processId: 'p1', type: 'stderr', data: 'warn line\n' })
        await flush()
      })
      const output = container.querySelector('[data-pm-task-output]')
      expect(output?.textContent).toContain('ready on 5173')
      expect(container.querySelector('[data-pm-task-stream="stderr"]')?.textContent).toBe('warn line\n')

      await act(async () => {
        api.emitExit({ processId: 'p1', code: 0, signal: null })
        await flush()
      })
      expect(container.querySelector('[data-pm-task-status]')?.textContent).toBe('完成')
      expect(container.querySelector<HTMLButtonElement>('[data-pm-task-stop]')!.disabled).toBe(true)

      // Typed command → run → stop before exit → 已停止.
      const input = container.querySelector<HTMLInputElement>('input[data-pm-task-input]')!
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        nativeSetter.call(input, 'echo hi')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
      })
      await act(async () => {
        ;(container.querySelector('[data-pm-task-run]') as HTMLButtonElement).click()
        await flush()
      })
      expect(api.executeCommand).toHaveBeenLastCalledWith('echo hi', '/ws')
      await act(async () => {
        ;(container.querySelector('[data-pm-task-stop]') as HTMLButtonElement).click()
        await flush()
      })
      expect(api.killCommand).toHaveBeenCalledWith('p1')
      await act(async () => {
        api.emitExit({ processId: 'p1', code: null, signal: 'SIGTERM' })
        await flush()
      })
      expect(container.querySelector('[data-pm-task-status]')?.textContent).toBe('已停止')

      // Declined system dialog rejects executeCommand → error text + error status.
      api.executeCommand.mockRejectedValueOnce(new Error('Execution declined by the user'))
      await act(async () => {
        ;(container.querySelector('[data-pm-task-run]') as HTMLButtonElement).click()
        await flush()
      })
      expect(container.querySelector('[data-pm-task-output]')?.textContent).toContain('[error] Execution declined by the user')
      expect(container.querySelector('[data-pm-task-status]')?.textContent).toBe('执行失败')

      // Clear empties the output and returns to idle.
      await act(async () => {
        ;(container.querySelector('[data-pm-task-clear]') as HTMLButtonElement).click()
        await flush()
      })
      expect(container.querySelector('[data-pm-task-output]')?.textContent).toContain('输入命令')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('history ↑ recalls the last command and runs it again', async () => {
    const api = installFakeApi()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        React.createElement(ConfigProvider, null, React.createElement(TranslationProvider, { initialLocale: 'zh' }, React.createElement(TaskPanel, { workspaceDir: '/ws' }))),
      )
      await flush()
    })
    try {
      await act(async () => {
        ;(container.querySelector('[data-pm-task-toggle]') as HTMLElement).click()
        await flush()
      })
      const input = container.querySelector<HTMLInputElement>('input[data-pm-task-input]')!
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        nativeSetter.call(input, 'ls -la')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
      })
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await flush()
      })
      expect(api.executeCommand).toHaveBeenCalledWith('ls -la', '/ws')
      await act(async () => {
        api.emitExit({ processId: 'p1', code: 0, signal: null })
        await flush()
      })
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
        await flush()
      })
      expect(input.value).toBe('ls -la')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
