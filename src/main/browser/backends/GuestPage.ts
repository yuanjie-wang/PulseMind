// ── GuestPage — the Page-subset adapter over a `<webview>` guest ──────────
// Wave 2 drove manual browsing through Electron's WebContents API directly.
// Wave 3 keeps that legacy mode when no raw deps are supplied (unit tests with
// FakeGuest) and backs the full Page surface with a self-built raw-CDP client
// when AppViewBackend provides a connection factory. Playwright's
// connectOverCDP cannot see `type:"webview"` targets, so the adapter speaks the
// wire protocol itself: one WebSocket to the guest target, flat auto-attached
// OOPIF sessions, and a mapping from CDP Page/Runtime/Network/Input events onto
// the Playwright Page methods BrowserService already calls.

import type { WebContents } from 'electron'
import type { Page } from 'playwright-core'
import {
  RawCdpConnection,
  initRawCdpRoot,
} from './raw-cdp'
import { NetworkMonitor, RawCdpResponse } from './cdp-network'
import { RawCdpInput } from './cdp-input-controller'
import {
  ELEMENT_RECT_FN,
  ELEMENT_VISIBLE_FN,
  buildSelectorEval,
  resolveCountExpression,
  resolveElementExpression,
} from './cdp-selector'
import { RefRegistry, type RefTarget } from './cdp-aria'
import { CdpLocator, type ElementHandle, type LocatorHost } from './cdp-locator'
import { pullRawAriaTree, type CdpFrameRecord } from './cdp-snapshot'
import { isPmRefSelector, pmRefOf } from '../../../shared/browser-client/pm-refs'
import { renderAriaTree, type AriaNode } from '../../../shared/browser-client/snapshot-render'

export interface GuestPostBody {
  data: string
  contentType?: string
}

interface GuestGotoOptions {
  waitUntil?: string
  timeout?: number
  referrer?: string
  post?: GuestPostBody
  /** Kept for call-site parity with Playwright's goto options. */
  referrerPolicy?: string
}

/** Raw-CDP transport hook supplied by AppViewBackend. Absent = wave-2 legacy
 *  mode (WebContents API only; automation methods fail loudly). */
export interface GuestRawDeps {
  acquire: () => Promise<RawCdpConnection>
}

interface RawWaiter {
  check: () => boolean
  fail: () => Error | null
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function errorFromDetails(details: Record<string, unknown> | undefined): Error {
  const ex = isObject(details?.exception) ? details.exception : undefined
  const desc = typeof ex?.description === 'string' ? ex.description : ''
  const text = typeof details?.text === 'string' ? details.text : ''
  const raw = desc || text || 'Runtime.evaluate exception'
  const err = new Error(raw)
  const m = /^([A-Za-z_$][\w$]*):/.exec(raw)
  if (m) err.name = m[1]
  return err
}

function normalizeDialogType(t: unknown): string {
  return typeof t === 'string' ? t : 'alert'
}

function stripFragment(url: string): string {
  const i = url.indexOf('#')
  return i < 0 ? url : url.slice(0, i)
}

function globToRegExp(pattern: string): RegExp {
  if (!/[*?]/.test(pattern)) return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')}$`)
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*'
        i++
      } else out += '.*'
    } else if (ch === '?') out += '.'
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  out += '$'
  return new RegExp(out)
}

export class GuestPage implements LocatorHost {
  private conn: RawCdpConnection | null = null
  private connPromise: Promise<RawCdpConnection> | null = null
  private connClosed = false
  private disposed = false
  private connError: Error | null = null
  private offEvent: (() => void) | null = null
  private offClose: (() => void) | null = null
  private network: NetworkMonitor | null = null

  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  private framesMap = new Map<string, CdpFrameRecord>()
  private rootFrameBySession = new Map<string, string>()
  private mainFrameId: string | undefined
  private childInited = new Set<string>()
  private childInitPromises = new Map<string, Promise<void>>()
  private defaultContexts = new Map<string, number>()
  private contextFrame = new Map<number, { sessionId?: string; frameId?: string }>()

  private registry = new RefRegistry()
  private lastTree: AriaNode[] | null = null
  private lastTreeUrl = ''
  private commitSeq = 0
  private domSeq = 0
  private loadSeq = 0
  private waiters = new Set<RawWaiter>()
  private activeInputSessionId: string | undefined
  private inputCtrl: RawCdpInput | null = null
  private cache: Record<string, unknown> = {}

  mouse = {
    click: (
      x: number,
      y: number,
      options: { button?: string; clickCount?: number; delay?: number } = {},
    ): Promise<void> => {
      this.activeInputSessionId = undefined
      return this.input().mouseClick(x, y, options)
    },
    move: (x: number, y: number, options: { steps?: number } = {}): Promise<void> =>
      this.input().mouseMove(x, y, options),
    down: (options: { button?: string } = {}): Promise<void> =>
      this.input().mouseDown(options.button ?? 'left'),
    up: (options: { button?: string } = {}): Promise<void> =>
      this.input().mouseUp(options.button ?? 'left'),
    wheel: (deltaX: number, deltaY: number): Promise<void> => this.input().mouseWheel(deltaX, deltaY),
  }

  keyboard = {
    press: (key: string, options: { delay?: number } = {}): Promise<void> =>
      this.input().press(key, { ...options, sessionId: this.activeInputSessionId }),
    type: (text: string, options: { delay?: number } = {}): Promise<void> =>
      this.input().type(text, { ...options, sessionId: this.activeInputSessionId }),
    insertText: (text: string): Promise<void> =>
      this.input().insertText(text, this.activeInputSessionId),
    down: (key: string): Promise<void> => this.input().keyDown(key, this.activeInputSessionId),
    up: (key: string): Promise<void> => this.input().keyUp(key, this.activeInputSessionId),
  }

  constructor(
    readonly guest: WebContents,
    private readonly rawDeps?: GuestRawDeps,
  ) {}

  private isRaw(): boolean {
    return Boolean(this.rawDeps)
  }

  /** True once the underlying raw-CDP connection closed; AppViewBackend
   *  replaces a cached GuestPage with a fresh one in that case. */
  hasClosedConnection(): boolean {
    return this.connClosed
  }

  /** Detach from the shared raw-CDP connection without closing the socket
   *  (the pool owns it). Called when the backend swaps in a new page handle
   *  or unloads the tab so event listeners do not accumulate. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.offEvent?.()
    this.offClose?.()
    this.offEvent = null
    this.offClose = null
    this.network?.close(new Error('应用内浏览器会话已关闭'))
    this.network = null
    this.waiters.clear()
    this.listeners.clear()
    this.inputCtrl = null
  }

  // ── Connection / event pump ───────────────────────────────────────────
  private input(): RawCdpInput {
    if (!this.inputCtrl) {
      this.inputCtrl = new RawCdpInput((method, params, opts) => this.send(method, params ?? {}, opts?.sessionId))
    }
    return this.inputCtrl
  }

  private async ensureConn(): Promise<RawCdpConnection> {
    if (!this.rawDeps) throw new Error('应用内浏览器 raw-CDP 适配器未启用（波次 3 接入）')
    if (this.disposed) throw new Error('应用内浏览器会话已关闭')
    if (this.conn?.isOpen()) return this.conn
    if (this.connClosed) {
      throw this.connError ?? new Error('应用内浏览器 CDP 连接已断开，请刷新页面后重试')
    }
    if (this.connPromise) return this.connPromise
    const promise = (async () => {
      const conn = await this.rawDeps!.acquire()
      if (this.connClosed) {
        conn.close()
        throw this.connError ?? new Error('应用内浏览器 CDP 连接已断开')
      }
      this.conn = conn
      this.offEvent = conn.onEvent((ev) => this.handleEvent(ev))
      this.offClose = conn.onClose(() => this.handleConnClosed(conn))
      this.network = new NetworkMonitor(
        (method, params, opts) => conn.send(method, params ?? {}, opts ?? {}),
        (name, payload) => this.emit(name, payload),
      )
      try {
        await initRawCdpRoot(conn)
        await this.syncRootFrameTree()
        for (const child of conn.childTargets.values()) {
          if (child.type === 'iframe' || child.type === 'page') void this.initChildSession(child.sessionId)
        }
        await this.settleChildren()
      } catch (err) {
        conn.close()
        this.handleConnClosed(conn)
        throw err
      }
      return conn
    })()
    this.connPromise = promise
    try {
      return await promise
    } finally {
      if (this.connPromise === promise) this.connPromise = null
    }
  }

  private handleConnClosed(conn: RawCdpConnection): void {
    if (this.conn && this.conn !== conn) return
    this.connClosed = true
    this.connError = new Error('应用内浏览器 CDP 连接已断开，请重试')
    this.offEvent?.()
    this.offClose?.()
    this.offEvent = null
    this.offClose = null
    this.network?.close(this.connError)
    for (const waiter of [...this.waiters]) {
      // Waiters only poll; clearing avoids work after close.
      this.waiters.delete(waiter)
    }
    this.emit('close', this)
  }

  private async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    const conn = await this.ensureConn()
    const result = await conn.send(method, params, sessionId ? { sessionId } : undefined)
    return (result ?? {}) as T
  }

  private rawSend(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error('应用内浏览器会话已关闭'))
    if (!this.conn?.isOpen()) return Promise.reject(this.connError ?? new Error('应用内浏览器 CDP 连接未建立'))
    return this.conn.send(method, params, sessionId ? { sessionId } : undefined)
  }

  private emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const listener of [...set]) {
      try {
        listener(...args)
      } catch (err) {
        console.warn(`[GuestPage] ${event} listener failed:`, err instanceof Error ? err.message : err)
      }
    }
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    if (!this.isRaw()) return this
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return this
  }

  once(event: string, listener: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]): void => {
      this.listeners.get(event)?.delete(wrapped)
      listener(...args)
    }
    return this.on(event, wrapped)
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): this {
    this.listeners.get(event)?.delete(listener)
    return this
  }

  // ── Frames / child sessions ───────────────────────────────────────────
  private mergeFrameTree(
    node: Record<string, unknown>,
    sessionId: string | undefined,
    overwrite: boolean,
  ): void {
    const frame = isObject(node.frame) ? node.frame : node
    const id = typeof frame.id === 'string' ? frame.id : ''
    if (!id) return
    const prev = this.framesMap.get(id)
    const record: CdpFrameRecord = {
      id,
      parentId: prev?.parentId ?? (typeof frame.parentId === 'string' ? frame.parentId : undefined),
      url: typeof frame.url === 'string' ? frame.url : prev?.url ?? '',
      name: typeof frame.name === 'string' ? frame.name : prev?.name,
      loaderId: typeof frame.loaderId === 'string' ? frame.loaderId : prev?.loaderId,
      sessionId: sessionId ?? prev?.sessionId,
    }
    if (!record.parentId) record.parentId = undefined
    if (overwrite || !prev) this.framesMap.set(id, record)
    if (!record.parentId) {
      if (!sessionId) this.mainFrameId = id
    }
    const children = Array.isArray(node.childFrames) ? node.childFrames : []
    for (const child of children) {
      if (isObject(child)) this.mergeFrameTree(child, sessionId, overwrite)
    }
  }

  private async syncRootFrameTree(): Promise<void> {
    try {
      const res = await this.send<{ frameTree?: Record<string, unknown> }>('Page.getFrameTree')
      if (res.frameTree) {
        const rootFrame = isObject(res.frameTree.frame) ? res.frameTree.frame : res.frameTree
        if (typeof rootFrame.id === 'string' && !this.mainFrameId) this.mainFrameId = rootFrame.id
        this.mergeFrameTree(res.frameTree, undefined, false)
      }
    } catch {
      /* Page.getFrameTree can fail before first commit */
    }
  }

  private initChildSession(sessionId: string): Promise<void> {
    if (this.childInited.has(sessionId)) return Promise.resolve()
    const existing = this.childInitPromises.get(sessionId)
    if (existing) return existing
    const promise = (async () => {
      await this.rawSend('Runtime.enable', {}, sessionId).catch(() => {})
      await this.rawSend('Page.enable', {}, sessionId).catch(() => {})
      await this.rawSend('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId).catch(() => {})
      await this.rawSend('Network.enable', {}, sessionId).catch(() => {})
      await this.rawSend('DOM.enable', {}, sessionId).catch(() => {})
      await this.rawSend('Accessibility.enable', {}, sessionId).catch(() => {})
      await this.rawSend(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        sessionId,
      ).catch(() => {})
      try {
        const res = (await this.rawSend('Page.getFrameTree', {}, sessionId)) as {
          frameTree?: Record<string, unknown>
        }
        if (res.frameTree) {
          const root = isObject(res.frameTree.frame) ? res.frameTree.frame : res.frameTree
          if (typeof root.id === 'string') this.rootFrameBySession.set(sessionId, root.id)
          this.mergeFrameTree(res.frameTree, sessionId, false)
        }
      } catch {
        /* child may detach during init */
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.childInited.add(sessionId)
        if (this.childInitPromises.get(sessionId) === promise) this.childInitPromises.delete(sessionId)
      })
    this.childInitPromises.set(sessionId, promise)
    return promise
  }

  private async settleChildren(): Promise<void> {
    let rounds = 0
    while (this.childInitPromises.size > 0 && rounds < 10) {
      rounds++
      await Promise.all([...this.childInitPromises.values()])
    }
  }

  listFrames(): CdpFrameRecord[] {
    return [...this.framesMap.values()]
  }

  mainFrameIdValue(): string | undefined {
    if (this.mainFrameId) return this.mainFrameId
    if (this.conn) {
      for (const t of this.conn.childTargets.values()) {
        if (t.type === 'page' || t.type === 'webview') {
          const root = this.rootFrameBySession.get(t.sessionId)
          if (root) return root
        }
      }
    }
    return undefined
  }

  private frameForId(frameId: string): CdpFrameRecord | undefined {
    return this.framesMap.get(frameId)
  }

  private frameSession(frame: CdpFrameRecord | undefined): string | undefined {
    if (!frame) return undefined
    if (frame.sessionId) return frame.sessionId
    let p = frame.parentId
    let guard = 0
    while (p && guard++ < 20) {
      const parent = this.framesMap.get(p)
      if (parent?.sessionId) return parent.sessionId
      p = parent?.parentId
    }
    return undefined
  }

  private contextForFrame(frameId: string | undefined, sessionId?: string): number | undefined {
    if (!frameId) return undefined
    const root = sessionId ? this.rootFrameBySession.get(sessionId) : undefined
    if (sessionId && root === frameId) return undefined
    return this.defaultContexts.get(`${sessionId ?? ''}:${frameId}`)
  }

  private async waitForFrameContext(frameId: string, sessionId?: string, timeout = 1000): Promise<number | undefined> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const ctx = this.contextForFrame(frameId, sessionId)
      if (ctx !== undefined) return ctx
      if (sessionId && this.rootFrameBySession.get(sessionId) === frameId) return undefined
      await new Promise((r) => setTimeout(r, 40))
    }
    return undefined
  }

  // ── CDP event handling ────────────────────────────────────────────────
  private async handleEvent(event: { method: string; params: Record<string, unknown>; sessionId?: string }): Promise<void> {
    try {
      await this.dispatchEvent(event.method, event.params, event.sessionId)
    } catch (err) {
      console.warn('[GuestPage] event failed:', event.method, err instanceof Error ? err.message : err)
    }
  }

  private async dispatchEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    if (this.network && method.startsWith('Network.')) {
      this.network.handleEvent(method, { ...params, ...(sessionId ? { sessionId } : {}) })
      return
    }
    switch (method) {
      case 'Target.attachedToTarget': {
        const info = isObject(params.targetInfo) ? params.targetInfo : {}
        const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
        const type = typeof info.type === 'string' ? info.type : ''
        if (sid && (type === 'iframe' || type === 'page' || type === 'webview')) {
          void this.initChildSession(sid)
        }
        return
      }
      case 'Target.detachedFromTarget': {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
        this.detachChild(sid)
        return
      }
      case 'Runtime.executionContextCreated': {
        const ctx = isObject(params.context) ? params.context : {}
        const id = typeof ctx.id === 'number' ? ctx.id : -1
        const aux = isObject(ctx.auxData) ? ctx.auxData : {}
        const frameId = typeof aux.frameId === 'string' ? aux.frameId : undefined
        if (id < 0) return
        this.contextFrame.set(id, { sessionId, frameId })
        if (frameId) {
          const key = `${sessionId ?? ''}:${frameId}`
          if (aux.isDefault || !this.defaultContexts.has(key)) this.defaultContexts.set(key, id)
        }
        return
      }
      case 'Runtime.executionContextDestroyed': {
        const id = Number(params.executionContextId ?? -1)
        this.contextFrame.delete(id)
        for (const [key, val] of [...this.defaultContexts]) if (val === id) this.defaultContexts.delete(key)
        return
      }
      case 'Runtime.executionContextsCleared': {
        const prefix = `${sessionId ?? ''}:`
        for (const [key] of [...this.defaultContexts]) if (key.startsWith(prefix)) this.defaultContexts.delete(key)
        for (const [id, info] of [...this.contextFrame]) if ((info.sessionId ?? '') === (sessionId ?? '')) this.contextFrame.delete(id)
        return
      }
      case 'Runtime.consoleAPICalled': {
        const rawType = typeof params.type === 'string' ? params.type : 'log'
        const type = rawType === 'warning' ? 'warning' : rawType === 'assert' ? 'error' : rawType
        const args = Array.isArray(params.args) ? params.args : []
        const text = args
          .map((a) => {
            if (!isObject(a)) return String(a)
            if ('value' in a) return typeof a.value === 'string' ? a.value : String(a.value)
            if (typeof a.unserializableValue === 'string') return a.unserializableValue
            return typeof a.description === 'string' ? a.description : ''
          })
          .filter((s) => s !== '')
          .join(' ')
        this.emit('console', {
          type: () => type,
          text: () => text,
          location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }),
        })
        return
      }
      case 'Runtime.exceptionThrown': {
        const details = isObject(params.exceptionDetails) ? params.exceptionDetails : {}
        const err = errorFromDetails(details)
        this.emit('pageerror', err)
        return
      }
      case 'Page.javascriptDialogOpening': {
        const dialogType = normalizeDialogType(params.type)
        const message = typeof params.message === 'string' ? params.message : ''
        const defaultValue = typeof params.defaultPrompt === 'string' ? params.defaultPrompt : ''
        let handled = false
        const handle = (accept: boolean, promptText?: string): Promise<void> => {
          if (handled) return Promise.resolve()
          handled = true
          return this.rawSend('Page.handleJavaScriptDialog', {
            accept,
            ...(promptText !== undefined ? { promptText } : {}),
          }, sessionId)
            .then(() => {})
            .catch(() => {})
        }
        const hasListeners = (this.listeners.get('dialog')?.size ?? 0) > 0
        const wrapper = {
          type: () => dialogType,
          message: () => message,
          defaultValue: () => defaultValue,
          accept: (promptText?: string) => handle(true, promptText),
          dismiss: () => handle(false),
        }
        if (hasListeners) this.emit('dialog', wrapper)
        // Match Playwright's unhandled-dialog policy: auto-dismiss so a modal
        // never wedges Runtime.evaluate. Watched pages install a dialog
        // listener (page-watch accepts each dialog explicitly).
        else void handle(false)
        return
      }
      case 'Page.frameAttached': {
        const frameId = typeof params.frameId === 'string' ? params.frameId : ''
        const parentId = typeof params.parentFrameId === 'string' ? params.parentFrameId : undefined
        if (frameId && !this.framesMap.has(frameId)) {
          const inherited = sessionId ?? (parentId ? this.frameSession(this.framesMap.get(parentId)) : undefined)
          this.framesMap.set(frameId, { id: frameId, parentId, url: '', sessionId: inherited })
        }
        return
      }
      case 'Page.frameNavigated': {
        const frame = isObject(params.frame) ? params.frame : {}
        const id = typeof frame.id === 'string' ? frame.id : ''
        if (!id) return
        const prev = this.framesMap.get(id)
        const parentId = typeof frame.parentId === 'string' ? frame.parentId : prev?.parentId
        const record: CdpFrameRecord = {
          id,
          parentId,
          url: typeof frame.url === 'string' ? frame.url : prev?.url ?? '',
          name: typeof frame.name === 'string' ? frame.name : prev?.name,
          loaderId: typeof frame.loaderId === 'string' ? frame.loaderId : prev?.loaderId,
          sessionId: sessionId ?? prev?.sessionId,
        }
        if (!record.parentId) record.parentId = undefined
        this.framesMap.set(id, record)
        if (!record.parentId && !sessionId) this.mainFrameId = id
        if (id === this.mainFrameId) {
          this.commitSeq++
          this.registry.reset()
          this.lastTree = null
          this.lastTreeUrl = ''
          this.notifyWaiters()
        } else {
          this.registry.resetFrame(id)
          this.lastTree = null
        }
        return
      }
      case 'Page.navigatedWithinDocument': {
        const frameId = typeof params.frameId === 'string' ? params.frameId : ''
        const url = typeof params.url === 'string' ? params.url : ''
        const rec = this.framesMap.get(frameId)
        if (rec && url) rec.url = url
        if (!frameId || frameId === this.mainFrameId) {
          this.commitSeq++
          this.notifyWaiters()
        }
        return
      }
      case 'Page.frameDetached': {
        const frameId = typeof params.frameId === 'string' ? params.frameId : ''
        this.removeFrameSubtree(frameId)
        return
      }
      case 'Page.lifecycleEvent': {
        const frameId = typeof params.frameId === 'string' ? params.frameId : ''
        const name = typeof params.name === 'string' ? params.name : ''
        if (frameId && this.mainFrameId && frameId !== this.mainFrameId) return
        if (name === 'DOMContentLoaded') this.domSeq++
        else if (name === 'load') this.loadSeq++
        if (name === 'DOMContentLoaded' || name === 'load') this.notifyWaiters()
        return
      }
      case 'Page.domContentEventFired':
        this.domSeq++
        this.notifyWaiters()
        return
      case 'Page.loadEventFired':
        this.loadSeq++
        this.notifyWaiters()
        return
      default:
        return
    }
  }

  private detachChild(sessionId: string | undefined): void {
    if (!sessionId) return
    const rootId = this.rootFrameBySession.get(sessionId)
    this.rootFrameBySession.delete(sessionId)
    this.childInited.delete(sessionId)
    this.childInitPromises.delete(sessionId)
    if (rootId) this.removeFrameSubtree(rootId)
    const prefix = `${sessionId}:`
    for (const [key] of [...this.defaultContexts]) if (key.startsWith(prefix)) this.defaultContexts.delete(key)
    for (const [id, info] of [...this.contextFrame]) if (info.sessionId === sessionId) this.contextFrame.delete(id)
  }

  private removeFrameSubtree(frameId: string): void {
    if (!frameId) return
    const remove = new Set<string>([frameId])
    let grew = true
    while (grew) {
      grew = false
      for (const f of this.framesMap.values()) {
        if (f.parentId && remove.has(f.parentId) && !remove.has(f.id)) {
          remove.add(f.id)
          grew = true
        }
      }
    }
    for (const id of remove) {
      if (this.framesMap.delete(id)) this.registry.resetFrame(id)
    }
    this.lastTree = null
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      try {
        if (waiter.check()) this.waiters.delete(waiter)
      } catch {
        /* keep polling */
      }
    }
  }

  // ── Navigation / waiting ──────────────────────────────────────────────
  private mainUrl(): string {
    const id = this.mainFrameIdValue()
    const frame = id ? this.framesMap.get(id) : undefined
    if (frame?.url) return frame.url
    try {
      return this.guest.getURL()
    } catch {
      return ''
    }
  }

  url(): string {
    if (!this.isRaw()) return this.guest.getURL()
    return this.mainUrl() || this.guest.getURL()
  }

  async title(): Promise<string> {
    if (!this.isRaw()) return this.guest.getTitle()
    const t = await this.evaluate('document.title').catch(() => '')
    if (typeof t === 'string' && t) return t
    return this.guest.getTitle()
  }

  private marks(): { commit: number; dom: number; load: number; url: string } {
    return { commit: this.commitSeq, dom: this.domSeq, load: this.loadSeq, url: this.mainUrl() }
  }

  private currentMainReady(): string {
    return String(this.cache.readyState ?? '')
  }

  private async poll(
    check: () => boolean | Promise<boolean>,
    timeout: number,
    timeoutMessage: string,
    fail?: () => Error | null,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, timeout)
    while (Date.now() < deadline) {
      if (this.connClosed) throw this.connError ?? new Error('应用内浏览器 CDP 连接已断开')
      const failure = fail?.()
      if (failure) throw failure
      if (await check()) return
      await new Promise((r) => setTimeout(r, 40))
    }
    throw new Error(timeoutMessage)
  }

  private async readReadyState(sessionId?: string, frameId?: string): Promise<string> {
    try {
      const ctx = frameId ? this.contextForFrame(frameId, sessionId) : undefined
      const res = await this.evalRaw('document.readyState', {
        sessionId,
        contextId: ctx,
        returnByValue: true,
      })
      return typeof res === 'string' ? res : ''
    } catch {
      return ''
    }
  }

  private async waitForNav(
    marks: { commit: number; dom: number; load: number; url: string },
    waitUntil: string | undefined,
    timeout: number,
    opName: string,
    sessionId?: string,
    frameId?: string,
    sameDocExpected = false,
  ): Promise<void> {
    const state = waitUntil ?? 'load'
    const timeoutMessage = `page.${opName}: Timeout ${timeout}ms exceeded`
    let committed = false
    await this.poll(
      async () => {
        if (!committed) {
          const urlNow = frameId ? this.framesMap.get(frameId)?.url ?? '' : this.mainUrl()
          const urlChanged = urlNow !== marks.url
          if (this.commitSeq > marks.commit || urlChanged || sameDocExpected) committed = true
          else return false
        }
        if (state === 'commit') return true
        if (state === 'domcontentloaded') {
          if (this.domSeq > marks.dom) return true
          const ready = await this.readReadyState(sessionId, frameId)
          return ready === 'interactive' || ready === 'complete'
        }
        if (state === 'load') {
          if (this.loadSeq > marks.load) return true
          const ready = await this.readReadyState(sessionId, frameId)
          return ready === 'complete'
        }
        if (state === 'networkidle') {
          if (this.loadSeq <= marks.load) {
            const ready = await this.readReadyState(sessionId, frameId)
            if (ready !== 'complete') return false
          }
          if ((this.network?.activeRequestCount() ?? 0) > 0) return false
          const idleFor = Date.now() - (this.network?.lastActivity ?? 0)
          if (idleFor < 500) return false
          return true
        }
        return true
      },
      timeout,
      timeoutMessage,
    )
  }

  async goto(url: string, options: GuestGotoOptions = {}): Promise<void> {
    if (!this.isRaw()) {
      if (options.post) {
        await this.gotoWithPost(url, options.post, options.referrer, options.timeout)
        return
      }
      await this.waitForCommit(
        () => {
          void this.guest.loadURL(url, options.referrer ? { httpReferrer: options.referrer } : undefined).catch(() => {})
        },
        options.timeout ?? 20_000,
      )
      return
    }
    if (options.post) {
      await this.gotoWithPost(url, options.post, options.referrer, options.timeout)
      return
    }
    await this.ensureConn()
    const timeout = Math.min(Math.max(options.timeout ?? 20_000, 1), 30_000)
    const before = this.marks()
    const res = (await this.send<{ errorText?: string; loaderId?: string }>('Page.navigate', {
      url,
      ...(options.referrer ? { referrer: options.referrer } : {}),
    })) as { errorText?: string; loaderId?: string }
    if (res.errorText) throw new Error(`page.goto: ${res.errorText}`)
    const sameDoc = !res.loaderId
    await this.waitForNav(before, options.waitUntil, timeout, 'goto', undefined, undefined, sameDoc)
  }

  async gotoWithPost(
    url: string,
    post: GuestPostBody,
    referrer?: string,
    timeoutMs = 20_000,
  ): Promise<void> {
    if (!this.isRaw()) {
      const contentType = post.contentType || 'application/x-www-form-urlencoded'
      // Never set content-length here: Chromium's loadURL rejects it as a
      // forbidden header with ERR_INVALID_ARGUMENT (-4); it derives the length
      // from postData itself.
      const extraHeaders = `content-type: ${contentType}\r\n`
      await this.waitForCommit(
        () => {
          void this.guest
            .loadURL(url, {
              postData: [{ type: 'rawData', bytes: Buffer.from(post.data, 'utf8') }],
              extraHeaders,
              ...(referrer ? { httpReferrer: referrer } : {}),
            })
            .catch(() => {})
        },
        timeoutMs,
      )
      return
    }
    await this.ensureConn()
    const contentType = post.contentType || 'application/x-www-form-urlencoded'
    const extraHeaders = `content-type: ${contentType}\r\n`
    const marks = this.marks()
    await this.waitForCommit(
      () => {
        void this.guest
          .loadURL(url, {
            postData: [{ type: 'rawData', bytes: Buffer.from(post.data, 'utf8') }],
            extraHeaders,
            ...(referrer ? { httpReferrer: referrer } : {}),
          })
          .catch(() => {})
      },
      timeoutMs,
    )
    // Electron's loadURL path commits independently of the CDP Page domain;
    // refresh frame state so url()/frames() follow the new document.
    await this.syncRootFrameTree()
    await this.waitForNav(marks, 'domcontentloaded', timeoutMs, 'goto').catch(() => {})
  }

  async goBack(options: { waitUntil?: string; timeout?: number } = {}): Promise<void> {
    if (!this.isRaw()) {
      const history = this.guest.navigationHistory
      if (!history?.canGoBack?.()) return
      await this.waitForCommit(() => {
        history.goBack()
      }, 20_000)
      return
    }
    await this.ensureConn()
    await this.traverseHistory(-1, options, 'goBack')
  }

  async goForward(options: { waitUntil?: string; timeout?: number } = {}): Promise<void> {
    if (!this.isRaw()) {
      const history = this.guest.navigationHistory
      if (!history?.canGoForward?.()) return
      await this.waitForCommit(() => {
        history.goForward()
      }, 20_000)
      return
    }
    await this.ensureConn()
    await this.traverseHistory(1, options, 'goForward')
  }

  private async traverseHistory(
    delta: number,
    options: { waitUntil?: string; timeout?: number },
    opName: string,
  ): Promise<void> {
    const res = (await this.send<{ currentIndex?: number; entries?: Array<{ id: number; url: string }> }>(
      'Page.getNavigationHistory',
    )) as { currentIndex?: number; entries?: Array<{ id: number; url: string }> }
    const entries = res.entries ?? []
    const idx = (res.currentIndex ?? -1) + delta
    const target = entries[idx]
    if (!target) return
    const timeout = Math.min(Math.max(options.timeout ?? 20_000, 1), 30_000)
    const before = this.marks()
    await this.send('Page.navigateToHistoryEntry', { entryId: target.id })
    const sameDoc = stripFragment(before.url) === stripFragment(target.url) && before.url !== target.url
    await this.waitForNav(before, options.waitUntil, timeout, opName, undefined, undefined, sameDoc)
  }

  async reload(options: { waitUntil?: string; timeout?: number } = {}): Promise<void> {
    // CDP Page.reload on a `<webview>` target destroys the guest WebContents in
    // Electron 33 (probe-raw-cdp: guest destroyed + WS 1006 on reload). Electron's
    // own webContents.reload keeps the guest and the raw-CDP connection alive;
    // drive it through the same commit wait as the legacy path, then wait for
    // the requested load state over the CDP lifecycle events.
    const timeout = Math.min(Math.max(options.timeout ?? 20_000, 1), 30_000)
    if (!this.isRaw()) {
      await this.waitForCommit(() => {
        this.guest.reload()
      }, timeout)
      return
    }
    await this.ensureConn()
    const before = this.marks()
    await this.waitForCommit(() => {
      this.guest.reload()
    }, timeout)
    const state = options.waitUntil ?? 'load'
    if (state === 'commit') return
    await this.syncRootFrameTree().catch(() => {})
    await this.waitForNav(before, state, timeout, 'reload').catch(() => {})
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))
  }

  async waitForLoadState(state = 'load', options: { timeout?: number } = {}): Promise<void> {
    if (!this.isRaw()) {
      if (!this.guest.isLoading()) return
      const timeout = Math.min(Math.max(options.timeout ?? 15_000, 1), 60_000)
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          this.guest.removeListener('did-finish-load', onDone)
          this.guest.removeListener('did-fail-load', onFail)
          resolve()
        }
        const onDone = (): void => finish()
        const onFail = (_event: unknown, _code: number, _desc: string, _url: string, isMainFrame?: boolean): void => {
          if (isMainFrame === false) return
          finish()
        }
        const timer = setTimeout(finish, timeout)
        this.guest.once('did-finish-load', onDone)
        this.guest.once('did-fail-load', onFail)
      })
      return
    }
    await this.ensureConn()
    const timeout = Math.min(Math.max(options.timeout ?? 15_000, 1), 60_000)
    const sess = this.mainFrameSessionId()
    const frameId = this.mainFrameIdValue()
    await this.poll(
      async () => {
        const ready = await this.readReadyState(sess, frameId)
        if (state === 'domcontentloaded') return ready === 'interactive' || ready === 'complete'
        if (state === 'networkidle') {
          if (ready !== 'complete') return false
          if ((this.network?.activeRequestCount() ?? 0) > 0) return false
          return Date.now() - (this.network?.lastActivity ?? 0) >= 500
        }
        return ready === 'complete'
      },
      timeout,
      `page.waitForLoadState: Timeout ${timeout}ms exceeded`,
    )
  }

  private mainFrameSessionId(): string | undefined {
    return undefined
  }

  async waitForURL(
    url: string | RegExp | ((url: URL) => boolean),
    options: { timeout?: number; waitUntil?: string } = {},
  ): Promise<void> {
    const timeout = Math.max(1, options.timeout ?? 30_000)
    if (!this.isRaw()) {
      await this.waitForCommit(() => {}, timeout)
      return
    }
    await this.ensureConn()
    const test = (current: string): boolean => {
      try {
        if (typeof url === 'string') {
          if (current === url) return true
          return globToRegExp(url).test(current)
        }
        if (url instanceof RegExp) return url.test(current)
        return url(new URL(current))
      } catch {
        return false
      }
    }
    await this.poll(
      () => test(this.mainUrl()),
      timeout,
      `page.waitForURL: Timeout ${timeout}ms exceeded`,
    )
  }

  async waitForFunction(
    pageFunction: unknown,
    arg?: unknown,
    options: { timeout?: number } = {},
  ): Promise<void> {
    const timeout = Math.max(1, options.timeout ?? 30_000)
    if (!this.isRaw()) {
      const deadline = Date.now() + timeout
      const expr =
        typeof pageFunction === 'function'
          ? `(${pageFunction.toString()})(${JSON.stringify(arg ?? null)})`
          : String(pageFunction ?? '')
      while (Date.now() < deadline) {
        try {
          const v = await this.guest.executeJavaScript(expr, true)
          if (v) return
        } catch {
          /* keep polling */
        }
        await this.waitForTimeout(60)
      }
      throw new Error(`page.waitForFunction: Timeout ${timeout}ms exceeded`)
    }
    await this.ensureConn()
    const expr =
      typeof pageFunction === 'function'
        ? `(${pageFunction.toString()})(${JSON.stringify(arg ?? null)})`
        : String(pageFunction ?? '')
    const sess = undefined
    const frameId = this.mainFrameIdValue()
    await this.poll(
      async () => {
        try {
          const v = await this.evalRaw(expr, { sessionId: sess, contextId: this.contextForFrame(frameId, sess), returnByValue: true })
          return Boolean(v)
        } catch {
          return false
        }
      },
      timeout,
      `page.waitForFunction: Timeout ${timeout}ms exceeded`,
    )
  }

  // ── Evaluate / content / frames ───────────────────────────────────────
  private async evalRaw(
    expression: string,
    opts: {
      sessionId?: string
      contextId?: number
      returnByValue?: boolean
      awaitPromise?: boolean
      userGesture?: boolean
    } = {},
  ): Promise<unknown> {
    const params: Record<string, unknown> = {
      expression,
      returnByValue: opts.returnByValue ?? true,
      awaitPromise: opts.awaitPromise ?? true,
      userGesture: opts.userGesture ?? true,
    }
    if (opts.contextId !== undefined) params.contextId = opts.contextId
    const res = (await this.send('Runtime.evaluate', params, opts.sessionId)) as {
      result?: Record<string, unknown>
      exceptionDetails?: Record<string, unknown>
    }
    if (res.exceptionDetails) throw errorFromDetails(res.exceptionDetails)
    const result = res.result ?? {}
    if ('value' in result) return result.value
    const un = result.unserializableValue
    if (typeof un === 'string') {
      if (un === 'undefined') return undefined
      if (un === 'NaN') return NaN
      if (un === 'Infinity') return Infinity
      if (un === '-Infinity') return -Infinity
      if (un === '-0') return -0
      return un
    }
    return undefined
  }

  async evaluate(pageFunction: unknown, arg?: unknown): Promise<unknown> {
    if (!this.isRaw()) {
      if (typeof pageFunction === 'string') {
        return this.guest.executeJavaScript(pageFunction, true)
      }
      if (typeof pageFunction === 'function') {
        const source = `(${pageFunction.toString()})(${JSON.stringify(arg ?? null)})`
        return this.guest.executeJavaScript(source, true)
      }
      throw new Error('GuestPage.evaluate 只支持字符串或函数')
    }
    let expression: string
    if (typeof pageFunction === 'string') expression = pageFunction
    else if (typeof pageFunction === 'function') {
      expression = `(${pageFunction.toString()})(${JSON.stringify(arg ?? null)})`
    } else throw new Error('GuestPage.evaluate 只支持字符串或函数')
    await this.ensureConn()
    const frameId = this.mainFrameIdValue()
    return this.evalRaw(expression, { contextId: this.contextForFrame(frameId, undefined) })
  }

  private async evaluateInFrame(frameId: string, pageFunction: unknown, arg?: unknown): Promise<unknown> {
    const expression =
      typeof pageFunction === 'string'
        ? pageFunction
        : `(${(pageFunction as (...args: unknown[]) => unknown).toString()})(${JSON.stringify(arg ?? null)})`
    const frame = this.framesMap.get(frameId)
    const sessionId = this.frameSession(frame)
    let contextId = this.contextForFrame(frameId, sessionId)
    if (contextId === undefined && !(sessionId && this.rootFrameBySession.get(sessionId) === frameId)) {
      contextId = await this.waitForFrameContext(frameId, sessionId)
    }
    return this.evalRaw(expression, { sessionId, contextId })
  }

  async content(): Promise<string> {
    if (!this.isRaw()) {
      return (await this.guest.executeJavaScript(
        'document.documentElement ? document.documentElement.outerHTML : ""',
        true,
      )) as string
    }
    const html = await this.evaluate('document.documentElement ? document.documentElement.outerHTML : ""')
    return typeof html === 'string' ? html : ''
  }

  mainFrame(): {
    url: () => string
    name: () => string
    evaluate: (fn: unknown, arg?: unknown) => Promise<unknown>
  } {
    if (!this.isRaw()) return { url: () => this.guest.getURL(), name: () => '', evaluate: (fn, arg) => this.evaluate(fn, arg) }
    return {
      url: () => this.mainUrl(),
      name: () => {
        const id = this.mainFrameIdValue()
        return (id ? this.framesMap.get(id)?.name : '') ?? ''
      },
      evaluate: (fn, arg) => {
        const id = this.mainFrameIdValue()
        if (!id) return this.evaluate(fn, arg)
        return this.evaluateInFrame(id, fn, arg)
      },
    }
  }

  frames(): Array<{
    url: () => string
    name: () => string
    evaluate: (fn: unknown, arg?: unknown) => Promise<unknown>
  }> {
    if (!this.isRaw()) return []
    return this.listFrames().map((f) => ({
      url: () => f.url,
      name: () => f.name ?? '',
      evaluate: (fn: unknown, arg?: unknown) => this.evaluateInFrame(f.id, fn, arg),
    }))
  }

  context(): { newCDPSession: (page?: unknown) => Promise<unknown> } {
    if (!this.isRaw()) {
      return {
        newCDPSession: async () => {
          throw new Error('应用内浏览器自动化截图需要 raw-CDP 适配器（波次 3 接入）')
        },
      }
    }
    return {
      newCDPSession: async () => {
        const conn = await this.ensureConn()
        return {
          send: (method: string, params: Record<string, unknown> = {}) => conn.send(method, params),
          detach: async () => {},
        }
      },
    }
  }

  async waitForResponse(
    predicate?: ((res: RawCdpResponse) => boolean) | string | RegExp,
    options: { timeout?: number } = {},
  ): Promise<RawCdpResponse> {
    if (!this.isRaw()) {
      throw new Error('应用内浏览器网络等待需要 raw-CDP 适配器（波次 3 接入）')
    }
    await this.ensureConn()
    if (this.disposed) throw new Error('应用内浏览器会话已关闭')
    if (this.connClosed) throw this.connError ?? new Error('应用内浏览器 CDP 连接已断开，请重试')
    if (!this.network) throw new Error('应用内浏览器会话已关闭')
    const pred = (res: RawCdpResponse): boolean => {
      if (typeof predicate === 'function') return Boolean(predicate(res))
      if (predicate instanceof RegExp) return predicate.test(res.url())
      if (typeof predicate === 'string') return res.url().includes(predicate)
      return true
    }
    return this.network.waitForResponse(pred, options)
  }

  async route(): Promise<never> {
    if (!this.isRaw()) throw new Error('应用内浏览器请求拦截需要 raw-CDP 适配器（波次 3 接入）')
    throw new Error('应用内浏览器后端不支持请求拦截（请求走 Electron 会话网络栈）')
  }

  async unroute(): Promise<void> {
    return Promise.resolve()
  }

  locator(selector = ''): CdpLocator {
    if (!this.isRaw()) {
      throw new Error('应用内浏览器 Playwright locator 需要 raw-CDP 适配器（波次 3 接入）')
    }
    return new CdpLocator(this, selector)
  }

  // ── Snapshot / locator host ───────────────────────────────────────────
  async pullAriaTree(): Promise<AriaNode[]> {
    await this.ensureConn()
    await this.settleChildren()
    const tree = await pullRawAriaTree(
      {
        send: (method, params, opts) => this.rawSend(method, params ?? {}, opts?.sessionId),
        listFrames: () => this.listFrames(),
        mainFrameId: () => this.mainFrameIdValue(),
      },
      this.registry,
    )
    this.lastTree = tree
    this.lastTreeUrl = this.mainUrl()
    return tree
  }

  async ariaSnapshotString(_selector: string, _handle: ElementHandle | null): Promise<string> {
    const tree = await this.pullAriaTree()
    return renderAriaTree(tree)
  }

  private async callOnObject<T>(
    handle: ElementHandle,
    functionDeclaration: string,
    args: unknown[] = [],
    returnByValue = true,
  ): Promise<T> {
    const params: Record<string, unknown> = {
      objectId: handle.objectId,
      functionDeclaration,
      arguments: args.map((a) => (a === undefined ? {} : { value: a })),
      returnByValue,
      awaitPromise: true,
      userGesture: true,
    }
    const res = (await this.send('Runtime.callFunctionOn', params, handle.sessionId)) as {
      result?: Record<string, unknown>
      exceptionDetails?: Record<string, unknown>
    }
    if (res.exceptionDetails) throw errorFromDetails(res.exceptionDetails)
    if (!returnByValue) return res.result as unknown as T
    const r = res.result ?? {}
    if ('value' in r) return r.value as T
    return undefined as T
  }

  async resolveHandle(selector: string, index = 0): Promise<ElementHandle | null> {
    await this.ensureConn()
    if (isPmRefSelector(selector) || selector.startsWith('aria-ref=')) {
      const token = pmRefOf(selector)
      if (!token) return null
      const target: RefTarget | null = this.registry.get(token)
      if (!target) return null
      try {
        const res = (await this.send(
          'DOM.resolveNode',
          { backendNodeId: target.backendNodeId },
          target.sessionId,
        )) as { object?: { objectId?: string } }
        const oid = res.object?.objectId
        if (!oid) return null
        const handle: ElementHandle = { objectId: oid, sessionId: target.sessionId, frameId: target.frameId }
        // A snapshot ref stops resolving the moment its node leaves the DOM
        // (removed or replaced) — count 0 lets runPlaywrightOp fail fast with
        // the documented 「编号不存在或已失效」 message instead of timing out.
        const connected = await this.callOnObject<boolean>(
          handle,
          `function() { return !!this && this.isConnected !== false; }`,
        ).catch(() => false)
        if (!connected) return null
        return handle
      } catch {
        return null
      }
    }
    try {
      const res = (await this.send('Runtime.evaluate', {
        expression: resolveElementExpression(selector, index),
        returnByValue: false,
        awaitPromise: false,
        userGesture: true,
      })) as { result?: { objectId?: string; subtype?: string }; exceptionDetails?: unknown }
      if (res.exceptionDetails) return null
      if (!res.result?.objectId || res.result.subtype === 'null') return null
      return { objectId: res.result.objectId }
    } catch {
      return null
    }
  }

  async countSelector(selector: string): Promise<number> {
    await this.ensureConn()
    if (isPmRefSelector(selector) || selector.startsWith('aria-ref=')) {
      const token = pmRefOf(selector)
      if (!token || !this.registry.get(token)) return 0
      return (await this.resolveHandle(selector)) ? 1 : 0
    }
    const n = await this.evaluate(resolveCountExpression(selector))
    return typeof n === 'number' ? n : Number(n ?? 0)
  }

  async evalSelector<T = unknown>(selector: string, tail: string): Promise<T> {
    await this.ensureConn()
    return (await this.evalRaw(buildSelectorEval(selector, tail), { returnByValue: true })) as T
  }

  async evalOnHandle<T = unknown>(handle: ElementHandle, fnSource: string, arg?: unknown): Promise<T> {
    const declaration = `function(__pmArg) { return (${fnSource}).call(this, this, __pmArg); }`
    return this.callOnObject<T>(handle, declaration, arg === undefined ? [] : [arg], true)
  }

  async callHandle<T = unknown>(handle: ElementHandle, fnDecl: string, args: unknown[] = []): Promise<T> {
    return this.callOnObject<T>(handle, fnDecl, args, true)
  }

  async handleVisible(handle: ElementHandle): Promise<boolean> {
    try {
      return Boolean(await this.callOnObject<boolean>(handle, ELEMENT_VISIBLE_FN))
    } catch {
      return false
    }
  }

  async handleEnabled(handle: ElementHandle): Promise<boolean> {
    try {
      return Boolean(
        await this.callOnObject<boolean>(
          handle,
          `function() { return !this.disabled && this.getAttribute('aria-disabled') !== 'true'; }`,
        ),
      )
    } catch {
      return false
    }
  }

  async handleRect(handle: ElementHandle): Promise<{ x: number; y: number; width: number; height: number } | null> {
    try {
      const rect = await this.callOnObject<{ x: number; y: number; width: number; height: number } | null>(
        handle,
        ELEMENT_RECT_FN,
      )
      if (!rect || typeof rect.x !== 'number' || rect.width <= 0 || rect.height <= 0) return null
      return rect
    } catch {
      return null
    }
  }

  async selectorElementTextContent(
    _selector: string,
    handle: ElementHandle | null,
    mode: 'textContent' | 'innerText' | 'inputValue',
  ): Promise<string | null> {
    if (!handle) return null
    const fn =
      mode === 'textContent'
        ? `function() { return this.textContent; }`
        : mode === 'innerText'
          ? `function() { return this.innerText !== undefined ? this.innerText : this.textContent; }`
          : `function() { return this.value !== undefined ? String(this.value) : this.getAttribute('value') || ''; }`
    const value = await this.callOnObject<unknown>(handle, fn)
    return value === undefined || value === null ? null : String(value)
  }

  async selectorGetAttribute(_selector: string, handle: ElementHandle | null, name: string): Promise<string | null> {
    if (!handle) return null
    const v = await this.callOnObject<unknown>(handle, `function(name) { return this.getAttribute(name); }`, [name])
    return v === undefined || v === null ? null : String(v)
  }

  async selectorAllTextContents(selector: string): Promise<string[]> {
    await this.ensureConn()
    if (isPmRefSelector(selector) || selector.startsWith('aria-ref=')) {
      const handle = await this.resolveHandle(selector)
      if (!handle) return []
      const text = await this.selectorElementTextContent(selector, handle, 'textContent')
      return text === null ? [] : [text]
    }
    const out = await this.evalSelector<string[]>(selector, `__pmEls.map(function(el) { return el.textContent || ''; })`)
    return Array.isArray(out) ? out : []
  }

  async selectorIsVisible(_selector: string, handle: ElementHandle | null): Promise<boolean> {
    if (!handle) return false
    return this.handleVisible(handle)
  }

  async focusHandle(handle: ElementHandle): Promise<void> {
    this.activeInputSessionId = handle.sessionId
    await this.callOnObject(handle, `function() { this.focus(); }`)
  }

  async fillHandle(handle: ElementHandle, value: string): Promise<void> {
    await this.callOnObject(
      handle,
      `function(value) {
        var el = this;
        if (!el) return false;
        var tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          var proto = tag === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          var desc = Object.getOwnPropertyDescriptor(proto, 'value');
          el.focus();
          if (desc && desc.set) desc.set.call(el, value); else el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        if (tag === 'SELECT') {
          el.focus();
          var opt = Array.prototype.find.call(el.options, function(o) { return o.value === value || o.label === value; });
          if (opt) el.value = opt.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        if (el.isContentEditable) {
          el.focus();
          el.textContent = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
        return false;
      }`,
      [value],
    )
    this.activeInputSessionId = handle.sessionId
    await this.callOnObject(handle, `function() { this.focus(); }`).catch(() => {})
  }

  async pressSequentiallyHandle(handle: ElementHandle, text: string, delay = 0): Promise<void> {
    this.activeInputSessionId = handle.sessionId
    await this.input().type(text, { delay, sessionId: handle.sessionId })
  }

  async pressOnHandle(handle: ElementHandle, key: string, delay = 0): Promise<void> {
    this.activeInputSessionId = handle.sessionId
    await this.input().press(key, { delay, sessionId: handle.sessionId })
  }

  private async waitRectVisible(
    handle: ElementHandle,
    timeout: number,
    label: string,
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    const deadline = Date.now() + Math.max(1, timeout)
    let lastError = `${label}: element not visible`
    while (Date.now() < deadline) {
      const visible = await this.handleVisible(handle)
      const enabled = await this.handleEnabled(handle)
      const rect = visible && enabled ? await this.handleRect(handle) : null
      if (rect) return rect
      if (!visible) lastError = `${label}: element is not visible`
      else if (!enabled) lastError = `${label}: element is disabled`
      await this.waitForTimeout(60)
    }
    throw new Error(`locator.${label}: Timeout ${timeout}ms exceeded. ${lastError}`)
  }

  async mouseClickHandle(
    handle: ElementHandle,
    options: { clickCount?: number; button?: string; timeout?: number } = {},
  ): Promise<void> {
    const timeout = options.timeout ?? 8_000
    const rect = await this.waitRectVisible(handle, timeout, 'click')
    this.activeInputSessionId = handle.sessionId
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    await this.input().mouseClick(x, y, {
      clickCount: options.clickCount ?? 1,
      button: options.button ?? 'left',
      sessionId: handle.sessionId,
    })
  }

  async mouseHoverHandle(handle: ElementHandle, options: { timeout?: number } = {}): Promise<void> {
    const timeout = options.timeout ?? 8_000
    const rect = await this.waitRectVisible(handle, timeout, 'hover')
    this.activeInputSessionId = handle.sessionId
    await this.input().mouseMove(rect.x + rect.width / 2, rect.y + rect.height / 2, {
      sessionId: handle.sessionId,
    })
  }

  async checkHandle(handle: ElementHandle, checked: boolean, timeout = 8_000): Promise<void> {
    const stateFn = `function() {
      if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) return !!this.checked;
      var aria = this.getAttribute('aria-checked');
      if (aria === 'true') return true;
      if (aria === 'false') return false;
      return null;
    }`
    const readState = async (): Promise<boolean | null> => {
      try {
        return await this.callOnObject<boolean | null>(handle, stateFn)
      } catch {
        return null
      }
    }
    const current = await readState()
    if (current === checked) return
    if (current === null) throw new Error(`locator.${checked ? 'check' : 'uncheck'}: element is not checkable`)
    const rect = await this.waitRectVisible(handle, timeout, checked ? 'check' : 'uncheck')
    this.activeInputSessionId = handle.sessionId
    await this.input().mouseClick(rect.x + rect.width / 2, rect.y + rect.height / 2, {
      button: 'left',
      sessionId: handle.sessionId,
    })
    const deadline = Date.now() + Math.max(1, timeout)
    while (Date.now() < deadline) {
      if ((await readState()) === checked) return
      await this.waitForTimeout(50)
    }
    throw new Error(`locator.${checked ? 'check' : 'uncheck'}: Timeout ${timeout}ms exceeded`)
  }

  async selectOptionHandle(handle: ElementHandle, value: string): Promise<void> {
    const ok = await this.callOnObject<boolean>(
      handle,
      `function(value) {
        var el = this;
        if (!el || el.tagName !== 'SELECT') return false;
        var opts = Array.prototype.slice.call(el.options);
        var opt = opts.find(function(o) { return o.value === value; }) ||
          opts.find(function(o) { return o.label === value; }) ||
          opts.find(function(o) { return (o.textContent || '').trim() === value; });
        if (!opt) return false;
        var desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (desc && desc.set) desc.set.call(el, opt.value); else el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`,
      [value],
    )
    if (!ok) throw new Error(`locator.selectOption: option not found: ${value}`)
  }

  async setInputFilesHandle(handle: ElementHandle, filesJson: string): Promise<void> {
    let files: string[]
    try {
      const parsed = JSON.parse(filesJson)
      files = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)]
    } catch {
      files = [filesJson]
    }
    try {
      await this.send('DOM.setFileInputFiles', { objectId: handle.objectId, files }, handle.sessionId)
      return
    } catch {
      /* fall back to nodeId */
    }
    const desc = (await this.send('DOM.describeNode', { objectId: handle.objectId }, handle.sessionId)) as {
      node?: { nodeId?: number }
    }
    const nodeId = desc.node?.nodeId
    if (nodeId == null) throw new Error('locator.setInputFiles: cannot resolve input node')
    await this.send('DOM.setFileInputFiles', { nodeId, files }, handle.sessionId)
  }

  async dragHandleTo(handle: ElementHandle, targetSelector: string, timeout = 8_000): Promise<void> {
    const target = await this.resolveHandle(targetSelector)
    if (!target) throw new Error(`locator.dragTo: target not found: ${targetSelector}`)
    const from = await this.waitRectVisible(handle, timeout, 'dragTo')
    const to = await this.waitRectVisible(target, timeout, 'dragTo')
    this.activeInputSessionId = handle.sessionId
    const input = this.input()
    await input.mouseMove(from.x + from.width / 2, from.y + from.height / 2, { sessionId: handle.sessionId })
    await input.mouseDown('left', { sessionId: handle.sessionId })
    await input.mouseMove(to.x + to.width / 2, to.y + to.height / 2, { steps: 5, sessionId: handle.sessionId })
    await input.mouseUp('left', { sessionId: handle.sessionId })
  }

  async screenshotHandle(handle: ElementHandle, _timeout = 8_000): Promise<Buffer> {
    const rect = await this.handleRect(handle)
    if (!rect) throw new Error('locator.screenshot: element not visible')
    let scroll = { x: 0, y: 0 }
    try {
      scroll = await this.callOnObject<{ x: number; y: number }>(
        handle,
        `function() { return { x: window.scrollX || 0, y: window.scrollY || 0 }; }`,
      )
    } catch {
      /* default 0,0 */
    }
    const zoom = Math.max(0.1, this.guest.getZoomFactor?.() ?? 1)
    const clip = {
      x: (rect.x + scroll.x) * zoom,
      y: (rect.y + scroll.y) * zoom,
      width: rect.width * zoom,
      height: rect.height * zoom,
      scale: 1,
    }
    const res = (await this.send(
      'Page.captureScreenshot',
      { format: 'png', clip, captureBeyondViewport: true },
    )) as { data?: string }
    if (!res.data) throw new Error('locator.screenshot: empty capture')
    return Buffer.from(res.data, 'base64')
  }

  async screenshot(options: { fullPage?: boolean; timeout?: number } = {}): Promise<Buffer> {
    if (!this.isRaw()) throw new Error('应用内浏览器截图需要 raw-CDP 适配器（波次 3 接入）')
    await this.ensureConn()
    // No clip = painted visible viewport (captureBeyondViewport: true without
    // a clip makes Chromium expand to the content size, i.e. silently fullPage).
    const params: Record<string, unknown> = { format: 'png' }
    if (options.fullPage) {
      const metrics = (await this.send('Page.getLayoutMetrics')) as {
        cssContentSize?: { width?: number; height?: number }
      }
      const zoom = Math.max(0.1, this.guest.getZoomFactor?.() ?? 1)
      const width = Number(metrics.cssContentSize?.width ?? 0)
      const height = Number(metrics.cssContentSize?.height ?? 0)
      if (width > 0 && height > 0) {
        params.clip = { x: 0, y: 0, width: width * zoom, height: height * zoom, scale: 1 }
        params.captureBeyondViewport = true
      }
    }
    const res = (await this.send('Page.captureScreenshot', params)) as { data?: string }
    if (!res.data) throw new Error('page.screenshot: empty capture')
    return Buffer.from(res.data, 'base64')
  }

  /** Commit-or-timeout wait used by the legacy Electron-API navigation path
   *  (and by gotoWithPost in both modes). A main-frame load failure rejects. */
  private waitForCommit(action: () => void, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false
      const finish = (err?: Error): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.guest.removeListener('did-navigate', onNavigate)
        this.guest.removeListener('did-navigate-in-page', onNavigate)
        this.guest.removeListener('did-fail-load', onFail)
        if (err) reject(err)
        else resolve()
      }
      const onNavigate = (): void => finish()
      const onFail = (_event: unknown, code: number, desc: string, _url: string, isMainFrame?: boolean): void => {
        if (isMainFrame === false) return
        finish(new Error(`页面加载失败：${desc || 'load failed'} (${code})`))
      }
      const timer = setTimeout(() => finish(), Math.min(Math.max(timeoutMs, 1), 30_000))
      this.guest.once('did-navigate', onNavigate)
      this.guest.once('did-navigate-in-page', onNavigate)
      this.guest.once('did-fail-load', onFail)
      try {
        action()
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }
}

/** Structural type guard so BrowserService can branch between the guest
 *  adapter and a real Playwright Page without importing Playwright types. */
export function isGuestPage(page: unknown): page is GuestPage {
  return page instanceof GuestPage
}

export type GuestPageAsPage = GuestPage & Page
