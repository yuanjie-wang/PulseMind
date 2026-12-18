import { mkdirSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { basename, join } from 'node:path'

// Minimal stand-in for the electron module so main-process storage modules can
// be imported under plain Node. getTemplatesDir() reads app.isPackaged and
// app.getAppPath(); provide a scratch approot whose templates/pulsemind exists
// so ensureDataDir()'s recursive template copy is a no-op.
const APP_ROOT = join(process.env.HOME || '/tmp', 'pulsemind-test-approot')
mkdirSync(join(APP_ROOT, 'templates', 'pulsemind'), { recursive: true })

type StubAppListener = (...args: unknown[]) => void
const stubAppListeners = new Map<string, StubAppListener[]>()
export const app = {
  isPackaged: false,
  getAppPath: () => APP_ROOT,
  // hook-browser awaits this defensively before constructing a window; under
  // the stub there is nothing to wait for (the app is "ready" by definition).
  whenReady: async (): Promise<void> => undefined,
  // webview-gate registers its app-wide web-contents-created listener through
  // app.on; the registry lets tests drive the real wiring in-process.
  on(event: string, listener: StubAppListener): void {
    const list = stubAppListeners.get(event) ?? []
    list.push(listener)
    stubAppListeners.set(event, list)
  },
  getPath(name: string): string {
    const home = process.env.HOME || '/tmp'
    const known: Record<string, string> = {
      home,
      downloads: join(home, 'Downloads'),
      desktop: join(home, 'Desktop'),
      documents: join(home, 'Documents'),
      pictures: join(home, 'Pictures'),
      temp: join(home, 'tmp'),
      userData: join(home, '.config', 'pulsemind'),
    }
    return known[name] ?? join(home, name)
  },
}
export function emitStubAppEvent(event: string, ...args: unknown[]): void {
  for (const listener of stubAppListeners.get(event) ?? []) listener(...args)
}
export function getStubAppListeners(event: string): StubAppListener[] {
  return [...(stubAppListeners.get(event) ?? [])]
}
export function resetStubAppListeners(): void {
  stubAppListeners.clear()
}

// `powerSaveBlocker` is here for the keep-awake guard (src/main/system/keep-awake.ts):
// a tiny in-process model — start() hands out ids, stop() retires them — so the
// wiring can be driven for real under vitest. The live count is the assertion
// surface: holding must mean exactly one OS-level blocker, never two.
let blockerSeq = 0
const liveBlockers = new Map<number, string>()
export const powerSaveBlocker = {
  start: (type: string): number => {
    const id = ++blockerSeq
    liveBlockers.set(id, type)
    return id
  },
  stop: (id: number): void => {
    liveBlockers.delete(id)
  },
  isStarted: (id: number): boolean => liveBlockers.has(id),
}

/** How many blockers this stub currently reports as started. */
export function livePowerSaveBlockers(): number {
  return liveBlockers.size
}

/** Where this stub's `shell.trashItem` parks what it "trashes". */
export const TEST_TRASH_DIR = join(process.env.HOME || '/tmp', 'pulsemind-test-trash')

// `shell` is here for svcDeletePath: a delete goes to the OS trash first and
// only falls back to a real removal where no trash exists. Modelling the happy
// path (a move into a scratch trash) is what makes "a deleted file is
// recoverable" a claim a test can check; the fallback is exercised by a test
// that replaces this function with a throwing one. `openExternal` records the
// URLs the window-open gate handed the OS launcher (review 2026-09-26 中3) —
// an empty log on a popup URL is the non-vacuity surface for "the gate ran".
const externalOpens: string[] = []
export const shell = {
  trashItem: async (target: string): Promise<void> => {
    mkdirSync(TEST_TRASH_DIR, { recursive: true })
    await rename(target, join(TEST_TRASH_DIR, `${Date.now()}-${basename(target)}`))
  },
  openExternal: async (url: string): Promise<void> => {
    externalOpens.push(url)
  },
}
export function getStubExternalOpens(): string[] {
  return [...externalOpens]
}
export function resetStubExternalOpens(): void {
  externalOpens.length = 0
}

// ── safeStorage (PLAN-security-hardening P1) ──
// A reversible fake so the settings-store encryption round-trip runs for real
// under vitest. The transform must produce bytes distinct from the plaintext
// (an encrypt that returned its input would make "盘上是密文" vacuous), so it
// wraps base64 in a marker; `decryptString` throws on anything else, which is
// how the corrupt-blob test drives the drop-and-warn path. `available` is
// module state a test flips to drive the plaintext-fallback branch.
let stubEncryptionAvailable = true
const STUB_ENC_MARK = 'stubenc:'

export const safeStorage = {
  isEncryptionAvailable: (): boolean => stubEncryptionAvailable,
  encryptString: (plain: string): Buffer => {
    if (denyEncrypt) throw new Error('The user denied access to the keychain')
    return Buffer.from(STUB_ENC_MARK + Buffer.from(plain, 'utf-8').toString('base64'), 'utf-8')
  },
  decryptString: (blob: Buffer): string => {
    const s = blob.toString('utf-8')
    if (!s.startsWith(STUB_ENC_MARK)) throw new Error('not a stub-encrypted blob')
    return Buffer.from(s.slice(STUB_ENC_MARK.length), 'base64').toString('utf-8')
  },
}

/** Flip the stub's availability — the plaintext-fallback branch's driver. */
export function setStubEncryptionAvailable(available: boolean): void {
  stubEncryptionAvailable = available
}

/** Simulate the user DECLINING the macOS keychain prompt: availability says
 *  yes, but every encryptString throws. One-shot per setting. */
let denyEncrypt = false
export function setStubKeychainDenied(denied: boolean): void {
  denyEncrypt = denied
}

// ── clipboard (browser real-input primitives) ──
// The main-process clipboard BrowserService reads/writes for tab.clipboard.
// Module state stands in for the OS clipboard so a test can seed and inspect
// what an agent "copied" without touching the developer's real clipboard.
let stubClipboardText = ''
export const clipboard = {
  readText: (): string => stubClipboardText,
  writeText: (text: string): void => {
    stubClipboardText = text
  },
}
export function resetStubClipboard(): void {
  stubClipboardText = ''
}

// ── ipcMain / dialog / BrowserWindow (terminal gate, review 2026-09-25 P0-3) ──
// `ipcMain.handle` registers into a Map so a test drives the REAL registered
// handler with a synthetic invoke event — the gate under test is the
// production code path, never a copy of it. Importing THIS file and letting
// the handler import 'electron' resolve through the vitest alias yields the
// same module instance, so the registry the test reads is the one the
// handler filled.
export const ipcMain = {
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle(channel: string, listener: (...args: unknown[]) => unknown): void {
    this.handlers.set(channel, listener)
  },
  removeHandler(channel: string): void {
    this.handlers.delete(channel)
  },
}
export function resetStubIpcHandlers(): void {
  ipcMain.handlers.clear()
}

// `dialog.showMessageBox` — the native confirmation the gate blocks on.
// response 0 = 允许执行, 1 = 拒绝 (the handler's defaultId/cancelId).
// The call log is the non-vacuity surface for "the gate really asked": a gate
// that skipped the dialog and fell through to allowed shows an empty log.
let stubDialogResponse = 1
const stubDialogCalls: unknown[][] = []
export function setStubDialogResponse(response: number): void {
  stubDialogResponse = response
}
export function getStubDialogCalls(): unknown[][] {
  return stubDialogCalls
}
export function resetStubDialog(): void {
  stubDialogResponse = 1
  stubDialogCalls.length = 0
}
export const dialog = {
  showMessageBox: async (
    ...args: unknown[]
  ): Promise<{ response: number; checkboxChecked: boolean }> => {
    stubDialogCalls.push(args)
    return { response: stubDialogResponse, checkboxChecked: false }
  },
}

// ── BrowserWindow ──
// `fromWebContents` returns null — the window-less fallback overload the gate
// must handle (detached/crashed renderer). `getSender()` then talks to the
// event's own webContents, which is what a test's fake sender is.
//
// Instances exist for hook-browser: the login-window primitive constructs one
// exactly as the app does, so the stub models the four runtime facts its
// contract rests on — construction options (assertable), loadURL (records
// the navigation), destroy → 'closed' (the event `close()` resolves on), and
// isDestroyed (the idempotency guard). The registry + reset are the
// assertion surface: how many windows opened, with what, and whether they
// were actually destroyed.
export class BrowserWindow {
  static fromWebContents(_webContents: unknown): null {
    return null
  }

  readonly options: Record<string, unknown>
  readonly loadedUrls: string[] = []
  private destroyed = false
  private readonly listeners = new Map<string, Array<() => void>>()
  /** The registered window-open handler + the will-navigate listener — the
   *  P0-2 gates the login window installs (review 2026-09-26 中3). */
  private windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null
  private willNavigateListener: ((details: { url: string; preventDefault: () => void }) => void) | null = null
  private pageTitleListener: ((event: { preventDefault: () => void }) => void) | null = null
  readonly windowOpenDecisions: Array<{ url: string; action: string }> = []
  /** Every page <title> driven through page-title-updated, with whether the
   *  window kept its own title (preventDefault called). */
  readonly pageTitleUpdates: Array<{ title: string; keptOwn: boolean }> = []
  /** Every `setTitleBarOverlay` repaint, in order — the caption-button
   *  theme × mask blend asserts against this (tests/title-bar-mask.test.ts). */
  readonly overlayUpdates: Array<{ color: string; symbolColor: string; height: number }> = []

  setTitleBarOverlay(overlay: { color: string; symbolColor: string; height: number }): void {
    this.overlayUpdates.push(overlay)
  }

  /** What setMenu received, if it was ever called (the Win/Linux menu-strip
   *  gate in hook-browser). Undefined on a platform that skips the call —
   *  note tests running on darwin therefore cannot assert the call happened,
   *  only that the option side carried autoHideMenuBar. */
  lastSetMenu: unknown
  setMenu(menu: unknown): void {
    this.lastSetMenu = menu
  }

  readonly webContents = {
    setWindowOpenHandler: (handler: (details: { url: string }) => { action: string }): void => {
      this.windowOpenHandler = handler
    },
    on: (event: string, listener: (details: { url: string; preventDefault: () => void }) => void): void => {
      if (event === 'will-navigate') this.willNavigateListener = listener
    },
  }

  /** Drive a page-side window.open through the registered gate. */
  openWindow(url: string): { action: string } {
    const decision = this.windowOpenHandler ? this.windowOpenHandler({ url }) : { action: 'allow' }
    this.windowOpenDecisions.push({ url, action: decision.action })
    return decision
  }

  /** Drive a top-frame navigation; true = allowed, false = preventDefault'd. */
  navigate(url: string): boolean {
    let blocked = false
    this.willNavigateListener?.({ url, preventDefault: () => { blocked = true } })
    return !blocked
  }

  on(event: string, listener: (event: { preventDefault: () => void }) => void): void {
    if (event === 'page-title-updated') this.pageTitleListener = listener
  }

  /** Drive a page <title> through page-title-updated; true = the window kept
   *  its own title (the listener preventDefault'd). */
  pageTitleUpdated(title: string): boolean {
    let prevented = false
    this.pageTitleListener?.({ preventDefault: () => { prevented = true } })
    this.pageTitleUpdates.push({ title, keptOwn: prevented })
    return prevented
  }

  constructor(options: Record<string, unknown> = {}) {
    this.options = options
    stubBrowserWindows.push(this)
  }

  loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url)
    return Promise.resolve()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  once(event: string, listener: () => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    for (const listener of this.listeners.get('closed') ?? []) listener()
    this.listeners.delete('closed')
  }
}

const stubBrowserWindows: BrowserWindow[] = []

/** Every window constructed since the last reset, in creation order. */
export function getStubBrowserWindows(): BrowserWindow[] {
  return [...stubBrowserWindows]
}

export function resetStubBrowserWindows(): void {
  stubBrowserWindows.length = 0
}

// ── webContents (webview guest validation, PLAN-webview-pivot wave 2) ──
// BrowserService validates a renderer-reported guest webContentsId through
// `webContents.fromId`; tests register fake guest objects here. `fromId`
// returns null for unknown/destroyed ids, matching Electron.
const stubWebContents = new Map<number, unknown>()
export const webContents = {
  fromId: (id: number): unknown => stubWebContents.get(id) ?? null,
}
export function registerStubWebContents(id: number, contents: unknown): void {
  stubWebContents.set(id, contents)
}
export function resetStubWebContents(): void {
  stubWebContents.clear()
}

// ── session (pane guest downloads / webview lifecycle tests) ──
// fromPartition returns a stable per-partition object that records event
// listeners, so tests can drive `will-download` without a real Electron
// session. `defaultSession` is kept separate for media-permission tests.
type StubSessionListener = (...args: unknown[]) => void
const stubSessionListeners = new Map<string, Map<string, StubSessionListener[]>>()

function makeStubSession(key: string) {
  return {
    on(event: string, listener: StubSessionListener): unknown {
      let byEvent = stubSessionListeners.get(key)
      if (!byEvent) {
        byEvent = new Map()
        stubSessionListeners.set(key, byEvent)
      }
      const list = byEvent.get(event) ?? []
      list.push(listener)
      byEvent.set(event, list)
      return this
    },
    once(event: string, listener: StubSessionListener): unknown {
      const wrapper: StubSessionListener = (...args) => {
        this.removeListener(event, wrapper)
        listener(...args)
      }
      return this.on(event, wrapper)
    },
    removeListener(event: string, listener: StubSessionListener): unknown {
      const byEvent = stubSessionListeners.get(key)
      const list = byEvent?.get(event)
      if (list) {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
      return this
    },
    setPermissionRequestHandler(_handler: unknown): void {},
    setPermissionCheckHandler(_handler: unknown): void {},
  }
}

const stubSessions = new Map<string, ReturnType<typeof makeStubSession>>()
function stubSessionFor(key: string) {
  let ses = stubSessions.get(key)
  if (!ses) {
    ses = makeStubSession(key)
    stubSessions.set(key, ses)
  }
  return ses
}

export const session = {
  get defaultSession() {
    return stubSessionFor('default')
  },
  fromPartition(partition: string) {
    return stubSessionFor(`partition:${partition}`)
  },
}

/** Drive listeners registered on a partition (or 'default') session. */
export function emitStubSessionEvent(partition: string | null, event: string, ...args: unknown[]): void {
  const key = partition ? `partition:${partition}` : 'default'
  for (const listener of stubSessionListeners.get(key)?.get(event) ?? []) listener(...args)
}

export function resetStubSessions(): void {
  stubSessionListeners.clear()
  stubSessions.clear()
}

// ── Notification ──
// routine-runner imports it at module load for its best-effort desktop
// notify; the real class must never appear in a test, so `isSupported()` is
// false and every path past it is a silent no-op shape.
export class Notification {
  static isSupported(): boolean { return false }
  constructor(_options?: { title?: string; body?: string }) {}
  show(): void {}
  on(_event: string, _listener: () => void): this { return this }
}
