// ManagedBackend runtime coverage: launch resolution, proxy configuration,
// downloads, close error tolerance and candidate fallbacks. No real Chromium is
// launched — playwright-core is replaced with a controllable fake.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const launchMock = vi.hoisted(() => vi.fn())
const settingsGet = vi.hoisted(() => vi.fn())

vi.mock('playwright-core', () => ({ chromium: { launch: launchMock } }))
vi.mock('../src/main/storage/settings-store', () => ({ settingsStore: { get: settingsGet } }))

import { app } from 'electron'
import { ManagedBackend, resolveLaunchOptions } from '../src/main/browser/backends/ManagedBackend'
import { ProxyConfigError } from '../src/shared/proxy'

interface FakePage {
  on: ReturnType<typeof vi.fn>
  goto: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  context: () => FakeContext
}
interface FakeContext {
  closed: boolean
  close: ReturnType<typeof vi.fn>
  newPage: ReturnType<typeof vi.fn>
}
interface FakeBrowser {
  isConnected: () => boolean
  close: ReturnType<typeof vi.fn>
  newContext: ReturnType<typeof vi.fn>
}

let tmp: string
let resourcesPathOrig: unknown
let envOrig: string | undefined
let packagedOrig: boolean
let consoleWarn: ReturnType<typeof vi.spyOn>
let browsers: FakeBrowser[]

const makeContext = (overrides: Partial<{ pageCloseThrows: boolean; contextCloseThrows: boolean }> = {}): {
  context: FakeContext
  pages: FakePage[]
} => {
  const pages: FakePage[] = []
  const context = {
    closed: false,
    close: vi.fn(async () => {
      if (overrides.contextCloseThrows) throw new Error('context gone')
      context.closed = true
    }),
    newPage: vi.fn(async () => {
      const page = {
        on: vi.fn(),
        goto: vi.fn(async () => {}),
        close: vi.fn(async () => {
          if (overrides.pageCloseThrows) throw new Error('page gone')
        }),
        context: () => context,
      } as unknown as FakePage
      pages.push(page)
      return page
    }),
  }
  return { context, pages }
}

const makeFakeBrowser = (newContext: ReturnType<typeof vi.fn>): FakeBrowser => ({
  isConnected: () => true,
  close: vi.fn(async () => {}),
  newContext,
})

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pm-managed-backend-'))
  resourcesPathOrig = (process as unknown as { resourcesPath?: unknown }).resourcesPath
  envOrig = process.env.PULSEMIND_CHROMIUM_PATH
  delete process.env.PULSEMIND_CHROMIUM_PATH
  packagedOrig = app.isPackaged
  ;(app as unknown as { isPackaged: boolean }).isPackaged = false
  launchMock.mockReset()
  settingsGet.mockReset()
  settingsGet.mockResolvedValue({ browser: { headless: true }, proxyEnabled: false })
  browsers = []
  launchMock.mockImplementation(async () => {
    const ctx = makeContext()
    const browser = makeFakeBrowser(vi.fn(async () => ctx.context))
    browsers.push(browser)
    return browser
  })
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  ;(app as unknown as { isPackaged: boolean }).isPackaged = packagedOrig
  if (resourcesPathOrig === undefined) delete (process as unknown as { resourcesPath?: unknown }).resourcesPath
  else (process as unknown as { resourcesPath?: unknown }).resourcesPath = resourcesPathOrig
  if (envOrig === undefined) delete process.env.PULSEMIND_CHROMIUM_PATH
  else process.env.PULSEMIND_CHROMIUM_PATH = envOrig
  consoleWarn.mockRestore()
  rmSync(tmp, { recursive: true, force: true })
})

describe('ManagedBackend descriptor and browser/context accessors', () => {
  it('reports the managed descriptor and reads the live browser/context', async () => {
    const backend = new ManagedBackend()
    expect(backend.descriptor()).toEqual({
      id: 'managed',
      type: 'managed',
      capabilities: {
        browser: ['open', 'tabs', 'favorites', 'downloads', 'documentation', 'network', 'cookies', 'storage', 'fetchRendered'],
        tab: ['navigate', 'snapshot', 'readText', 'waitFor', 'screenshot', 'playwright', 'evaluate', 'download'],
      },
    })
    expect(backend.rawBrowser()).toBeNull()

    const ctx = makeContext()
    const browser = makeFakeBrowser(vi.fn(async () => ctx.context))
    ;(backend as unknown as { browser: FakeBrowser }).browser = browser
    expect(backend.rawBrowser()).toBe(browser)
    const tab = await backend.newTab({ tabId: 't', scopeId: 'scope-a' })
    expect(backend.contextOf(tab)).toBe(ctx.context)
    await expect(backend.contextForScope('scope-a')).resolves.toBe(ctx.context)
    expect(ctx.context.newPage).toHaveBeenCalledTimes(1)
  })

  it('contextForScope starts the browser when not yet running', async () => {
    const backend = new ManagedBackend()
    const context = await backend.contextForScope('scope-b')
    expect(launchMock).toHaveBeenCalled()
    expect(context).toBeTruthy()
  })
})

describe('ManagedBackend.start launch configuration', () => {
  it('is a no-op when the browser is already connected', async () => {
    const backend = new ManagedBackend()
    const browser = makeFakeBrowser(vi.fn())
    ;(backend as unknown as { browser: FakeBrowser }).browser = browser
    await backend.start()
    expect(settingsGet).not.toHaveBeenCalled()
    expect(launchMock).not.toHaveBeenCalled()
  })

  it('honors headless + proxy settings and falls back on settings read failures', async () => {
    settingsGet.mockResolvedValueOnce({
      browser: { headless: false },
      proxyEnabled: true,
      proxyUrl: '127.0.0.1:8888',
    })
    const backend = new ManagedBackend()
    await backend.start()
    const launchArgs = launchMock.mock.calls[launchMock.mock.calls.length - 1][0]
    expect(launchArgs).toMatchObject({ headless: false, proxy: { server: 'http://127.0.0.1:8888/' } })
    expect(backend.rawBrowser()).toBe(browsers[browsers.length - 1])

    // Settings read error (not proxy validation) falls back to defaults.
    const backend2 = new ManagedBackend()
    settingsGet.mockRejectedValueOnce(new Error('settings unavailable'))
    await backend2.start()
    const fallbackArgs = launchMock.mock.calls[launchMock.mock.calls.length - 1][0]
    expect(fallbackArgs).toMatchObject({ headless: true })
    expect(fallbackArgs.proxy).toBeUndefined()

    // Disabled proxy skips parsing entirely even when the URL would be invalid.
    const backend3 = new ManagedBackend()
    settingsGet.mockResolvedValueOnce({
      browser: {},
      proxyEnabled: false,
      proxyUrl: 'socks5://invalid',
    })
    await backend3.start()
    const disabledArgs = launchMock.mock.calls[launchMock.mock.calls.length - 1][0]
    expect(disabledArgs).toMatchObject({ headless: true })
    expect(disabledArgs.proxy).toBeUndefined()

    // Empty browser settings default headless true with proxy enabled but empty URL.
    const backend4 = new ManagedBackend()
    settingsGet.mockResolvedValueOnce({ proxyEnabled: true, proxyUrl: undefined })
    await backend4.start()
    const defaultArgs = launchMock.mock.calls[launchMock.mock.calls.length - 1][0]
    expect(defaultArgs).toMatchObject({ headless: true })
    expect(defaultArgs.proxy).toBeUndefined()
  })

  it('rethrows ProxyConfigError from invalid proxy configuration', async () => {
    settingsGet.mockResolvedValueOnce({
      proxyEnabled: true,
      proxyUrl: 'socks5://127.0.0.1:1080',
      browser: { headless: true },
    })
    const backend = new ManagedBackend()
    await expect(backend.start()).rejects.toBeInstanceOf(ProxyConfigError)
    expect(launchMock).not.toHaveBeenCalled()
  })

  it('stop clears scope contexts, closes the browser and tolerates close failures', async () => {
    const backend = new ManagedBackend()
    const close = vi.fn(async () => {
      throw new Error('already closed')
    })
    const browser = { ...makeFakeBrowser(vi.fn()), close }
    ;(backend as unknown as { browser: FakeBrowser }).browser = browser
    ;(backend as unknown as { scopeContexts: Map<string, unknown> }).scopeContexts.set('s', Promise.resolve({}))
    await backend.stop()
    expect(close).toHaveBeenCalled()
    expect(backend.rawBrowser()).toBeNull()
    expect((backend as unknown as { scopeContexts: Map<string, unknown> }).scopeContexts.size).toBe(0)
    // Stopping again with no browser is a silent no-op.
    await backend.stop()
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('ManagedBackend.newTab download, navigation and close tolerance', () => {
  it('creates the download directory, routes downloads, navigates and tolerates close errors', async () => {
    const backend = new ManagedBackend()
    const ctx = makeContext({ pageCloseThrows: true, contextCloseThrows: true })
    ;(backend as unknown as { browser: FakeBrowser }).browser = makeFakeBrowser(vi.fn(async () => ctx.context))
    const downloadsDir = join(tmp, 'nested', 'workspace-downloads')
    const tab = await backend.newTab({
      tabId: 'tab-1',
      url: 'https://example.com/start',
      downloadsDir,
      ownerWindowId: 7,
    })
    expect(ctx.context.newPage).toHaveBeenCalledTimes(1)
    expect((tab.page as unknown as FakePage).goto).toHaveBeenCalledWith(
      'https://example.com/start',
      { waitUntil: 'domcontentloaded', timeout: 15_000 },
    )
    const page = ctx.pages[0]
    expect(page.on).toHaveBeenCalledWith('download', expect.any(Function))
    const handler = page.on.mock.calls[0][1] as (d: {
      suggestedFilename: () => string
      saveAs: (p: string) => Promise<void>
    }) => void

    const saveAs = vi.fn(async () => {})
    handler({ suggestedFilename: () => 'report.pdf', saveAs })
    expect(saveAs).toHaveBeenCalledWith(join(downloadsDir, 'report.pdf'))

    const saveAsFail = vi.fn(async () => {
      throw new Error('disk full')
    })
    handler({ suggestedFilename: () => '', saveAs: saveAsFail })
    expect(saveAsFail).toHaveBeenCalledTimes(1)
    expect(String(saveAsFail.mock.calls[0][0])).toMatch(/download_\d+/)
    await Promise.resolve()
    await Promise.resolve()
    expect(consoleWarn).toHaveBeenCalled()

    // Both page.close and context.close reject; tab.close still resolves.
    await expect(tab.close()).resolves.toBeUndefined()
    expect(page.close).toHaveBeenCalled()
    expect(ctx.context.close).toHaveBeenCalled()
  })

  it('keeps the shared scope context alive and skips navigation when no url is given', async () => {
    const backend = new ManagedBackend()
    const ctx = makeContext()
    ;(backend as unknown as { browser: FakeBrowser }).browser = makeFakeBrowser(vi.fn(async () => ctx.context))
    const tab = await backend.newTab({ tabId: 'tab-2', scopeId: 'scope-keep' })
    expect(ctx.pages[0].goto).not.toHaveBeenCalled()
    await tab.close()
    expect(ctx.context.close).not.toHaveBeenCalled()
    expect(ctx.context.closed).toBe(false)
  })
})

describe('resolveLaunchOptions candidate ordering and packaged lookup', () => {
  it('prefers the env executable when it exists and skips it when it does not', async () => {
    const executable = join(tmp, 'my-chromium')
    writeFileSync(executable, '')
    process.env.PULSEMIND_CHROMIUM_PATH = executable
    const options = await resolveLaunchOptions(false)
    expect(options).toEqual({ executablePath: executable, headless: false })

    process.env.PULSEMIND_CHROMIUM_PATH = join(tmp, 'missing')
    const fallback = await resolveLaunchOptions()
    expect(fallback).toEqual({ channel: 'chrome', headless: true })
  })

  it('finds a bundled Chromium under resources when packaged and ignores it otherwise', async () => {
    const resources = join(tmp, 'resources')
    const bundled = join(resources, 'chromium', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    mkdirSync(join(resources, 'chromium', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(bundled, '')
    ;(process as unknown as { resourcesPath?: unknown }).resourcesPath = resources
    ;(app as unknown as { isPackaged: boolean }).isPackaged = true
    const options = await resolveLaunchOptions()
    expect(options).toEqual({ executablePath: bundled, headless: true })

    // Packaged with no bundled binary falls through to system channels.
    rmSync(join(resources, 'chromium'), { recursive: true, force: true })
    const system = await resolveLaunchOptions()
    expect(system).toEqual({ channel: 'chrome', headless: true })

    ;(app as unknown as { isPackaged: boolean }).isPackaged = false
    const unpackaged = await resolveLaunchOptions()
    expect(unpackaged).toEqual({ channel: 'chrome', headless: true })
  })

  it('tries every candidate and throws a readable error when none launch', async () => {
    launchMock.mockReset()
    launchMock.mockRejectedValue(new Error('nope'))
    await expect(resolveLaunchOptions()).rejects.toThrow('没有可用的浏览器内核')
    expect(launchMock).toHaveBeenCalledTimes(2)
    expect(launchMock.mock.calls[0][0]).toEqual({ channel: 'chrome', headless: true })
    expect(launchMock.mock.calls[1][0]).toEqual({ channel: 'msedge', headless: true })
  })
})
