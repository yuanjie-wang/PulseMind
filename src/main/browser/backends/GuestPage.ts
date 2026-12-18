// ── GuestPage — the Page-subset adapter over a `<webview>` guest ──────────
// Wave 2 (PLAN-webview-pivot): manual browsing drives the guest through
// Electron's WebContents API directly. No CDP handle is involved yet; wave 3
// swaps this adapter for the raw-CDP Page subset that restores automation
// parity (Playwright's connectOverCDP cannot see `type:"webview"` targets —
// spike §2). The service's manual paths only need the handful of methods
// below; the rest fail loudly with the wave-3 marker instead of silently
// pretending to work.

import type { WebContents } from 'electron'
import type { Page } from 'playwright-core'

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

export class GuestPage {
  constructor(readonly guest: WebContents) {}

  url(): string {
    return this.guest.getURL()
  }

  async title(): Promise<string> {
    return this.guest.getTitle()
  }

  async goto(url: string, options: GuestGotoOptions = {}): Promise<void> {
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
  }

  /** Form POST replay (window.open target=_blank POST): Electron's loadURL
   *  supports postData + extraHeaders on the guest webContents, so no
   *  Playwright route rewrite is needed here. */
  async gotoWithPost(
    url: string,
    post: GuestPostBody,
    referrer?: string,
    timeoutMs = 20_000,
  ): Promise<void> {
    const contentType = post.contentType || 'application/x-www-form-urlencoded'
    const bytes = Buffer.byteLength(post.data, 'utf8')
    const extraHeaders = `content-type: ${contentType}\r\ncontent-length: ${bytes}\r\n`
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
  }

  async goBack(_options?: { waitUntil?: string; timeout?: number }): Promise<void> {
    const history = this.guest.navigationHistory
    if (!history?.canGoBack?.()) return
    await this.waitForCommit(() => {
      history.goBack()
    }, 20_000)
  }

  async goForward(_options?: { waitUntil?: string; timeout?: number }): Promise<void> {
    const history = this.guest.navigationHistory
    if (!history?.canGoForward?.()) return
    await this.waitForCommit(() => {
      history.goForward()
    }, 20_000)
  }

  async reload(_options?: { waitUntil?: string; timeout?: number }): Promise<void> {
    await this.waitForCommit(() => {
      this.guest.reload()
    }, 20_000)
  }

  async evaluate(pageFunction: unknown, arg?: unknown): Promise<unknown> {
    if (typeof pageFunction === 'string') {
      return this.guest.executeJavaScript(pageFunction, true)
    }
    if (typeof pageFunction === 'function') {
      const source = `(${pageFunction.toString()})(${JSON.stringify(arg ?? null)})`
      return this.guest.executeJavaScript(source, true)
    }
    throw new Error('GuestPage.evaluate 只支持字符串或函数')
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))
  }

  async waitForLoadState(_state?: string, options?: { timeout?: number }): Promise<void> {
    if (!this.guest.isLoading()) return
    const timeout = Math.min(Math.max(options?.timeout ?? 15_000, 1), 60_000)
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
  }

  async content(): Promise<string> {
    return (await this.guest.executeJavaScript(
      'document.documentElement ? document.documentElement.outerHTML : ""',
      true,
    )) as string
  }

  /** Page-watch hooks attach listeners through `.on`. Wave 2 keeps the shape
   *  (no throw on agent tab creation); the raw-CDP adapter in wave 3 backs
   *  these with real CDP events. */
  on(_event: string, _listener: (...args: unknown[]) => void): void {}

  mainFrame(): { url: () => string } {
    return { url: () => this.guest.getURL() }
  }

  frames(): Array<{ url: () => string }> {
    return []
  }

  context(): { newCDPSession: (page: unknown) => Promise<never> } {
    return {
      newCDPSession: async () => {
        throw new Error('应用内浏览器自动化截图需要 raw-CDP 适配器（波次 3 接入）')
      },
    }
  }

  waitForResponse(): Promise<never> {
    return Promise.reject(new Error('应用内浏览器网络等待需要 raw-CDP 适配器（波次 3 接入）'))
  }

  route(): Promise<never> {
    return Promise.reject(new Error('应用内浏览器请求拦截需要 raw-CDP 适配器（波次 3 接入）'))
  }

  unroute(): Promise<void> {
    return Promise.resolve()
  }

  locator(): never {
    throw new Error('应用内浏览器 Playwright locator 需要 raw-CDP 适配器（波次 3 接入）')
  }

  /** Commit-or-timeout wait used by every navigation helper. A main-frame
   *  load failure rejects (parity with Playwright's goto/reload): agent tool
   *  calls surface the error instead of reporting the stale URL as success. */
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
