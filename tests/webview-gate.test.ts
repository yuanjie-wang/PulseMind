// `<webview>` attach gate (PLAN-webview-pivot wave 1).
//
// The gate is the security wall for turning webviewTag on: a compromised
// renderer must not be able to attach a guest with a different partition, a
// remote initial src, a preload script or elevated WebPreferences. These
// cases pin both halves: the pure rejection matrix + forced guest posture,
// the real app/contents event wiring (through the Electron stub), and the
// source wiring that keeps webviewTag limited to the main + secondary windows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  WEBVIEW_INITIAL_SRC,
  gateWebviewAttach,
  installWebviewGate,
  isOwnRendererUrl,
  markWebviewHost,
  resolveWebviewGatePolicy,
  type WebviewGateInput,
} from '../src/main/browser/webview-gate'
import { PANE_SESSION_PARTITION } from '../src/shared/browser/pane'
import { emitStubAppEvent, getStubAppListeners } from './stubs/electron'

const PACKAGED = 'file:///app/out/renderer/index.html'
const DEV = 'http://localhost:5173/'

function baseInput(overrides: Partial<WebviewGateInput> = {}): WebviewGateInput {
  return {
    hostTrusted: true,
    hostUrl: `${PACKAGED}?popout=conv_1`,
    eventSenderUrl: `${PACKAGED}?popout=conv_1`,
    senderFrameUrl: `${PACKAGED}?popout=conv_1`,
    senderFrameIsMainFrame: true,
    policy: { devRendererUrl: null, rendererFileUrl: PACKAGED },
    params: { partition: PANE_SESSION_PARTITION, src: WEBVIEW_INITIAL_SRC },
    webPreferences: {},
    ...overrides,
  }
}

describe('isOwnRendererUrl', () => {
  const packaged = { devRendererUrl: null, rendererFileUrl: PACKAGED }
  const dev = { devRendererUrl: DEV, rendererFileUrl: PACKAGED }

  it('accepts the packaged renderer entry with popout/project queries', () => {
    expect(isOwnRendererUrl(PACKAGED, packaged)).toBe(true)
    expect(isOwnRendererUrl(`${PACKAGED}?popout=conv_1`, packaged)).toBe(true)
    expect(isOwnRendererUrl(`${PACKAGED}?project=p_1#tab`, packaged)).toBe(true)
  })

  it('rejects other packaged files and non-file schemes', () => {
    expect(isOwnRendererUrl('file:///app/out/renderer/other.html', packaged)).toBe(false)
    expect(isOwnRendererUrl('file:///app/out/renderer/index.html.evil', packaged)).toBe(false)
    expect(isOwnRendererUrl('http://localhost:5173/', packaged)).toBe(false)
    expect(isOwnRendererUrl('not a url', packaged)).toBe(false)
    expect(isOwnRendererUrl(PACKAGED, { devRendererUrl: null, rendererFileUrl: '%%%' })).toBe(false)
  })

  it('in dev mode accepts only the Vite origin (queries and paths included)', () => {
    expect(isOwnRendererUrl(DEV, dev)).toBe(true)
    expect(isOwnRendererUrl('http://localhost:5173/?popout=conv_1', dev)).toBe(true)
    expect(isOwnRendererUrl('http://localhost:5173/some/path', dev)).toBe(true)
    expect(isOwnRendererUrl('http://127.0.0.1:5173/', dev)).toBe(false)
    expect(isOwnRendererUrl('https://localhost:5173/', dev)).toBe(false)
    expect(isOwnRendererUrl('http://localhost:5174/', dev)).toBe(false)
    expect(isOwnRendererUrl(PACKAGED, dev)).toBe(false)
  })
})

describe('gateWebviewAttach: allow forces the pane guest posture', () => {
  it('strips preload/additionalArguments and forces sandbox/contextIsolation/nodeIntegration', () => {
    const webPreferences: Record<string, unknown> = {
      sandbox: false,
      contextIsolation: false,
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      webSecurity: false,
      allowRunningInsecureContent: true,
      webviewTag: true,
      plugins: true,
      experimentalFeatures: true,
      preload: '/tmp/evil-preload.js',
      additionalArguments: ['--inspect=9229'],
      enableBlinkFeatures: 'Evil',
      disableBlinkFeatures: 'Safe',
      partition: 'default',
    }
    const params: Record<string, string> = {
      partition: PANE_SESSION_PARTITION,
      src: WEBVIEW_INITIAL_SRC,
      preload: '/tmp/evil-preload.js',
      webpreferences: ' backgroundThrottling=false , ',
    }
    const verdict = gateWebviewAttach(baseInput({ webPreferences, params }))
    expect(verdict).toEqual({ allowed: true })

    expect(webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      experimentalFeatures: false,
      partition: PANE_SESSION_PARTITION,
      backgroundThrottling: false,
    })
    expect('preload' in webPreferences).toBe(false)
    expect('additionalArguments' in webPreferences).toBe(false)
    expect('enableBlinkFeatures' in webPreferences).toBe(false)
    expect('disableBlinkFeatures' in webPreferences).toBe(false)
    expect('preload' in params).toBe(false)
    expect(params.webpreferences).toBe('backgroundThrottling=false')
  })

  it('accepts backgroundThrottling=true and empty webpreferences', () => {
    const on = { backgroundThrottling: false }
    expect(
      gateWebviewAttach(
        baseInput({
          params: {
            partition: PANE_SESSION_PARTITION,
            src: WEBVIEW_INITIAL_SRC,
            webpreferences: 'backgroundThrottling=true',
          },
          webPreferences: on,
        }),
      ),
    ).toEqual({ allowed: true })
    expect(on.backgroundThrottling).toBe(true)

    const empty = {}
    expect(
      gateWebviewAttach(
        baseInput({
          params: { partition: PANE_SESSION_PARTITION, src: WEBVIEW_INITIAL_SRC, webpreferences: ' , ' },
          webPreferences: empty,
        }),
      ),
    ).toEqual({ allowed: true })
    expect('backgroundThrottling' in empty).toBe(false)
    expect(empty).toMatchObject({ sandbox: true, contextIsolation: true })
  })

  it('accepts dev-origin hosts (main + popout) and unknown optional event metadata', () => {
    const input = baseInput({
      hostUrl: `${DEV}?popout=conv_1`,
      eventSenderUrl: DEV,
      senderFrameUrl: undefined,
      senderFrameIsMainFrame: null,
      policy: { devRendererUrl: DEV, rendererFileUrl: PACKAGED },
    })
    expect(gateWebviewAttach(input)).toEqual({ allowed: true })
  })
})

describe('gateWebviewAttach: rejection matrix', () => {
  const reject = (overrides: Partial<WebviewGateInput>): string => {
    const verdict = gateWebviewAttach(baseInput(overrides))
    expect(verdict.allowed).toBe(false)
    return verdict.allowed ? '' : verdict.reason
  }

  it('rejects untrusted hosts and non-renderer senders', () => {
    expect(reject({ hostTrusted: false })).toBe('sender-not-trusted-host')
    expect(reject({ hostUrl: null })).toBe('sender-not-renderer')
    expect(reject({ hostUrl: 'file:///tmp/index.html' })).toBe('sender-not-renderer')
    expect(reject({ hostUrl: 'https://evil.example/' })).toBe('sender-not-renderer')
    expect(reject({ eventSenderUrl: 'https://evil.example/' })).toBe('sender-not-renderer')
    expect(reject({ senderFrameIsMainFrame: false })).toBe('sender-frame-not-main')
    expect(reject({ senderFrameUrl: 'https://evil.example/frame' })).toBe('sender-frame-not-renderer')
  })

  it('rejects any non-about:blank or missing src', () => {
    expect(reject({ params: { partition: PANE_SESSION_PARTITION, src: 'https://example.com/' } })).toBe('src-not-blank')
    expect(reject({ params: { partition: PANE_SESSION_PARTITION, src: '' } })).toBe('src-not-blank')
    expect(reject({ params: { partition: PANE_SESSION_PARTITION } })).toBe('src-not-blank')
  })

  it('rejects every partition except persist:pane', () => {
    expect(reject({ params: { partition: 'persist:evil', src: WEBVIEW_INITIAL_SRC } })).toBe('partition-not-allowed')
    expect(reject({ params: { partition: '', src: WEBVIEW_INITIAL_SRC } })).toBe('partition-not-allowed')
    expect(reject({ params: { src: WEBVIEW_INITIAL_SRC } })).toBe('partition-not-allowed')
  })

  it('rejects non-whitelisted or malformed webpreferences attributes', () => {
    const withAttr = (webpreferences: string): string =>
      reject({
        params: { partition: PANE_SESSION_PARTITION, src: WEBVIEW_INITIAL_SRC, webpreferences },
      })
    expect(withAttr('nodeIntegration=yes')).toBe('webpreferences-not-allowed')
    expect(withAttr('contextIsolation=no')).toBe('webpreferences-not-allowed')
    expect(withAttr('webSecurity=false')).toBe('webpreferences-not-allowed')
    expect(withAttr('backgroundThrottling=maybe')).toBe('webpreferences-not-allowed')
    expect(withAttr('backgroundThrottling')).toBe('webpreferences-not-allowed')
    expect(withAttr('backgroundThrottling=false,nodeIntegration=yes')).toBe('webpreferences-not-allowed')
  })

  it('does not mutate webPreferences on a rejected attach', () => {
    const wp = { sandbox: false, nodeIntegration: true, preload: '/tmp/x.js' }
    expect(
      gateWebviewAttach(
        baseInput({
          hostTrusted: false,
          webPreferences: wp,
        }),
      ).allowed,
    ).toBe(false)
    expect(wp).toEqual({ sandbox: false, nodeIntegration: true, preload: '/tmp/x.js' })
  })
})

describe('installWebviewGate wiring (real app web-contents-created listener)', () => {
  type FakeHandler = (event: unknown, webPreferences: Record<string, unknown>, params: Record<string, string>) => void

  function fakeContents(opts: { type?: string; url?: string | (() => string) } = {}) {
    const handlers = new Map<string, FakeHandler>()
    const setWindowOpenHandler = vi.fn()
    const contents = {
      id: 1,
      getType: () => opts.type ?? 'window',
      getURL: () => {
        if (typeof opts.url === 'function') return opts.url()
        return opts.url ?? `${DEV}?popout=c1`
      },
      on: (event: string, cb: FakeHandler) => {
        handlers.set(event, cb)
      },
      setWindowOpenHandler,
    }
    return { contents, handlers, setWindowOpenHandler }
  }

  function fire(
    handlers: Map<string, FakeHandler>,
    event: unknown,
    webPreferences: Record<string, unknown> = {},
    params: Record<string, string> = { partition: PANE_SESSION_PARTITION, src: WEBVIEW_INITIAL_SRC },
  ): { prevented: boolean; webPreferences: Record<string, unknown>; params: Record<string, string> } {
    let prevented = false
    const ev = {
      preventDefault: () => {
        prevented = true
      },
      ...(typeof event === 'object' && event ? event : {}),
    }
    handlers.get('will-attach-webview')?.(ev, webPreferences, params)
    return { prevented, webPreferences, params }
  }

  let savedDev: string | undefined

  beforeEach(() => {
    savedDev = process.env.ELECTRON_RENDERER_URL
    process.env.ELECTRON_RENDERER_URL = DEV
    installWebviewGate()
  })

  afterEach(() => {
    if (savedDev === undefined) delete process.env.ELECTRON_RENDERER_URL
    else process.env.ELECTRON_RENDERER_URL = savedDev
  })

  it('registers one web-contents-created listener and is idempotent', () => {
    const before = getStubAppListeners('web-contents-created').length
    expect(before).toBe(1)
    installWebviewGate()
    expect(getStubAppListeners('web-contents-created').length).toBe(1)
  })

  it('rejects an unmarked host and leaves its webPreferences untouched', () => {
    const { contents, handlers } = fakeContents({ type: 'window' })
    emitStubAppEvent('web-contents-created', {}, contents)
    const wp = { sandbox: false, nodeIntegration: true }
    const result = fire(handlers, { sender: contents, senderFrame: { url: DEV, parent: null } }, wp)
    expect(result.prevented).toBe(true)
    expect(wp).toEqual({ sandbox: false, nodeIntegration: true })
  })

  it('allows a marked host, excludes event.sender/frames as well, and leaves host popup policy alone', () => {
    const { contents, handlers, setWindowOpenHandler } = fakeContents({ type: 'window' })
    emitStubAppEvent('web-contents-created', {}, contents)
    markWebviewHost(contents as never)
    const wp: Record<string, unknown> = { sandbox: false, nodeIntegration: true, preload: '/tmp/p.js' }
    const result = fire(handlers, { sender: contents, senderFrame: { url: DEV, parent: null } }, wp)
    expect(result.prevented).toBe(false)
    expect(wp).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false })
    expect('preload' in wp).toBe(false)
    expect(setWindowOpenHandler).not.toHaveBeenCalled()
  })

  it('rejects a marked host once its URL leaves the renderer origin', () => {
    const { contents, handlers } = fakeContents({ type: 'window', url: 'https://evil.example/' })
    emitStubAppEvent('web-contents-created', {}, contents)
    markWebviewHost(contents as never)
    expect(fire(handlers, { sender: contents }).prevented).toBe(true)
  })

  it('rejects a sub-frame sender and a foreign event.sender URL', () => {
    const { contents, handlers } = fakeContents({ type: 'window' })
    emitStubAppEvent('web-contents-created', {}, contents)
    markWebviewHost(contents as never)
    expect(fire(handlers, { sender: contents, senderFrame: { url: DEV, parent: {} } }).prevented).toBe(true)
    expect(fire(handlers, { sender: { getURL: () => 'https://evil.example/' } }).prevented).toBe(true)
    // A frame object without a url and without a parent is tolerated.
    expect(fire(handlers, { sender: contents, senderFrame: {} }).prevented).toBe(false)
  })

  it('tolerates a throwing getURL and installs default-deny on webview guests', () => {
    const throwing = fakeContents({
      type: 'window',
      url: () => {
        throw new Error('dead')
      },
    })
    emitStubAppEvent('web-contents-created', {}, throwing.contents)
    markWebviewHost(throwing.contents as never)
    expect(fire(throwing.handlers, { sender: throwing.contents }).prevented).toBe(true)

    const guest = fakeContents({ type: 'webview' })
    emitStubAppEvent('web-contents-created', {}, guest.contents)
    expect(guest.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    const handler = guest.setWindowOpenHandler.mock.calls[0]?.[0] as (details: unknown) => { action: string }
    expect(handler({ url: 'https://example.com/' })).toEqual({ action: 'deny' })
    // A guest is never a trusted embedder, so a nested attach is rejected.
    expect(fire(guest.handlers, { sender: guest.contents }).prevented).toBe(true)
  })

  it('resolveWebviewGatePolicy follows the dev env when present', () => {
    const policy = resolveWebviewGatePolicy()
    expect(policy.devRendererUrl).toBe(DEV)
    expect(policy.rendererFileUrl).toMatch(/renderer\/index\.html$/)
  })
})

describe('source wiring: webviewTag is opened on exactly two hosts', () => {
  const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf-8')

  it('main + popout webPreferences enable webviewTag and mark the host', () => {
    const main = read('src/main/index.ts')
    const create = main.slice(main.indexOf('function createWindow(): void {'), main.indexOf('function showMainWindow') > 0 ? main.indexOf('function showMainWindow') : undefined)
    expect(create).toMatch(/webPreferences:\s*\{[^}]*webviewTag:\s*true/s)
    expect(create).toContain('markWebviewHost(mainWindow.webContents)')
    // Gate installed in whenReady before any window is constructed.
    const ready = main.slice(main.indexOf('app.whenReady().then'))
    expect(ready).toContain('installWebviewGate()')
    expect(ready.indexOf('installWebviewGate()')).toBeLessThan(ready.indexOf('createSplashWindow()'))
    expect(ready.indexOf('installWebviewGate()')).toBeLessThan(ready.indexOf('createWindow()'))

    const popout = read('src/main/popout-window.ts')
    const factory = popout.slice(popout.indexOf('function createSecondaryWindow'), popout.indexOf('function attachNavigationGates'))
    expect(factory).toMatch(/webPreferences:\s*\{[^}]*webviewTag:\s*true/s)
    expect(factory).toContain('markWebviewHost(win.webContents)')
  })

  it('no other BrowserWindow / WebContentsView turns webviewTag on', () => {
    const files = [
      'src/main/index.ts',
      'src/main/popout-window.ts',
      'src/main/hook-browser.ts',
      'src/main/office-export/docx-to-pdf.ts',
      'src/main/preview/html-card-capture.ts',
      'src/main/browser/backends/AppViewBackend.ts',
    ]
    const matches: Array<{ file: string; count: number }> = []
    for (const file of files) {
      const count = (read(file).match(/webviewTag:\s*true/g) ?? []).length
      if (count) matches.push({ file, count })
    }
    expect(matches).toEqual([
      { file: 'src/main/index.ts', count: 1 },
      { file: 'src/main/popout-window.ts', count: 1 },
    ])
  })

  it('gate module keeps the canonical Electron hooks and single-source partition', () => {
    const gate = read('src/main/browser/webview-gate.ts')
    expect(gate).toContain("app.on('web-contents-created'")
    expect(gate).toContain("contents.on('will-attach-webview'")
    expect(gate).toContain('event.preventDefault()')
    expect(gate).toContain("contents.setWindowOpenHandler(() => ({ action: 'deny' }))")
    expect(gate).toContain("PANE_SESSION_PARTITION } from '../../shared/browser/pane'")
    expect(gate).not.toContain("'persist:pane'")
    // The renderer never passes a preload through the guest path.
    expect(gate).toContain('delete wp.preload')
  })
})
