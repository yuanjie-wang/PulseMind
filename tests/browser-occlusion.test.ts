// @vitest-environment jsdom
// Wave 4 (PLAN-webview-pivot): the `<webview>` pivot removes the whole
// occlusion/freeze/dock tax — a DOM webview layers like any other element, so
// there is no "native view above DOM" workaround left to regress. This file
// keeps the one surviving predicate (voice shortcut must not steal keys while
// a window-covering overlay is open) and pins the layering semantics plus the
// repo-discipline negative scan that stops dock/bounds/occlusion regrowing.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { hasBlockingOverlay } from '../src/renderer/src/utils/title-bar-mask'
import { WEBVIEW_HOST_Z_INDEX } from '../src/renderer/src/components/browser/WebviewTabHost'

const ROOT = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf-8')

function mask(alpha: number, className = 'ant-modal-mask'): HTMLElement {
  const el = document.createElement('div')
  el.className = className
  el.style.backgroundColor = `rgba(0, 0, 0, ${alpha})`
  return el
}

function wrap(className: string): HTMLElement {
  const el = document.createElement('div')
  el.className = className
  return el
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('hasBlockingOverlay — 语音快捷键只在无整窗浮层时抢键', () => {
  it('空 body 不算', () => {
    expect(hasBlockingOverlay()).toBe(false)
  })

  it('antd 默认遮罩算（alpha 0.45）', () => {
    document.body.appendChild(mask(0.45))
    expect(hasBlockingOverlay()).toBe(true)
  })

  it('手写 [data-pm-mask]（图片查看器）算', () => {
    const el = mask(0.85, '')
    el.setAttribute('data-pm-mask', '')
    document.body.appendChild(el)
    expect(hasBlockingOverlay()).toBe(true)
  })

  it('Drawer 遮罩算', () => {
    document.body.appendChild(mask(0.45, 'ant-drawer-mask'))
    expect(hasBlockingOverlay()).toBe(true)
  })

  it('在 DOM 里但 display:none 的遮罩不算', () => {
    const hidden = mask(0.45)
    hidden.style.display = 'none'
    document.body.appendChild(hidden)
    expect(hasBlockingOverlay()).toBe(false)
  })

  it('无遮罩的 Modal / Drawer 也靠 wrap 兜住（mask={false} 的漏网）', () => {
    const modal = wrap('ant-modal-wrap')
    document.body.appendChild(modal)
    expect(hasBlockingOverlay()).toBe(true)
    modal.remove()
    document.body.appendChild(wrap('ant-drawer-content-wrapper'))
    expect(hasBlockingOverlay()).toBe(true)
  })

  it('关掉的 wrap（display:none）不算', () => {
    const el = wrap('ant-modal-wrap')
    el.style.display = 'none'
    document.body.appendChild(el)
    expect(hasBlockingOverlay()).toBe(false)
  })

  it('纯背景模糊的遮罩（alpha 0）不计——PulseMind 里没有这种，口径写在这里', () => {
    document.body.appendChild(wrap('ant-modal-mask'))
    expect(hasBlockingOverlay()).toBe(false)
  })
})

describe('z-index 语义 — webview 是普通 DOM 层，浮层天然盖住', () => {
  it('宿主层 5 低于地址栏下拉 40 与工具栏菜单 1000，modal 遮罩 1000 也在其上', () => {
    expect(WEBVIEW_HOST_Z_INDEX).toBe(5)
    expect(WEBVIEW_HOST_Z_INDEX).toBeLessThan(40)
    expect(40).toBeLessThan(1000)
    expect(WEBVIEW_HOST_Z_INDEX).toBeLessThan(1000)
  })

  it('WebviewTabHost：宿主固定层 z-index 5；活跃 guest 2、后台 guest 1', () => {
    const src = read('src/renderer/src/components/browser/WebviewTabHost.tsx')
    expect(src).toContain('export const WEBVIEW_HOST_Z_INDEX = 5')
    expect(src).toContain("style.zIndex = active ? '2' : '1'")
    expect(src).toContain('zIndex: WEBVIEW_HOST_Z_INDEX')
  })

  it('BrowserPaneChrome：地址下拉 40、页签/显示菜单 1000（盖过宿主层 5）', () => {
    const src = read('src/renderer/src/components/browser/BrowserPaneChrome.tsx')
    expect(src).toContain('zIndex: 40')
    expect((src.match(/zIndex: 1000/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })

  it('WorkbenchPane 根不设 zIndex：独立层叠上下文会把 WebviewTabHost(5) 压在面板底色下面', () => {
    // 侧栏浏览器空白事故（2026-12-20）：根上的 zIndex: 30 让整个面板成为
    // 层叠上下文（30 > 根层 host 5），同时把 Chrome 自己的下拉(40)/菜单
    // (1000) 封在 30 以内——panel 盖住 webview，下拉又反被 host 压住。
    // 根必须保持 z-index auto，三层（面板底 / host 5 / chrome 浮层 40·1000）
    // 才会同处根上下文里按数值排序。
    const src = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')
    const rootStyle = src.slice(
      src.indexOf('WORKBENCH_EXIT_CLASS : WORKBENCH_ENTER_CLASS'),
      src.indexOf('data-pm-pane-drag-handle'),
    )
    expect(rootStyle.length).toBeGreaterThan(0)
    expect(rootStyle).not.toMatch(/zIndex\s*:/)
  })
})

describe('仓库纪律负扫 — dock / bounds / occlusion 不许长回来', () => {
  const deletedFiles = [
    'src/main/browser/app-view-dock.ts',
    'src/renderer/src/hooks/useFloatOverlayShift.ts',
    'src/renderer/src/hooks/useBrowserOcclusion.ts',
    'src/renderer/src/hooks/useBrowserFreeze.ts',
    'src/renderer/src/components/browser/BrowserFreezeLayer.tsx',
    'src/renderer/src/utils/overlay-occlusion.ts',
  ]

  it('已退役的 dock / occlusion / freeze 模块不复存在', () => {
    for (const rel of deletedFiles) expect(existsSync(join(ROOT, rel)), rel).toBe(false)
  })

  it('生产源码中不再出现已删除符号或旧像素契约常量', () => {
    const banned =
      /appViewDock|app-view-dock|useBrowserOcclusion|useFloatOverlayShift|useBrowserFreeze|BrowserFreezeLayer|overlay-occlusion|hasOccludingOverlay|PANE_CHROME_HEIGHT|PRIMARY_PANE_CHROME_HEIGHT|WORKBENCH_CARD_(?:TOP|RIGHT|BOTTOM)_INSET|chromeOverlayHeight|browserPaneFreezeFrame|PaneFreezeFrame|freezeSettled|floatOverlay|primaryPaneWidth|immersiveCardWidth|leftOverlay|rightOverlay/
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) out.push(...walk(full))
        else if (/\.(?:ts|tsx|js|jsx|css)$/.test(name)) out.push(full)
      }
      return out
    }
    const hits: string[] = []
    for (const full of walk(join(ROOT, 'src'))) {
      const text = readFileSync(full, 'utf-8')
      const m = text.match(banned)
      if (m) hits.push(`${relative(ROOT, full)}: ${m[0]}`)
    }
    expect(hits).toEqual([])
  })

  it('「原生视图恒盖 DOM」类 workaround 说明清零（源码只谈 DOM 层叠）', () => {
    const staleClaim = /WebContentsView paints|webview paints above|paints above all DOM|paints above (?:all )?DOM|原生\s*(?:WebView|view|视图)\s*恒盖|原生\s*view\s*画在|画在一切\s*DOM|恒盖\s*DOM|native\s+webview\s+inset|无需预留通道/i
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) out.push(...walk(full))
        else if (/\.(?:ts|tsx|js|jsx|css)$/.test(name)) out.push(full)
      }
      return out
    }
    const hits: string[] = []
    for (const full of walk(join(ROOT, 'src'))) {
      const text = readFileSync(full, 'utf-8')
      const m = text.match(staleClaim)
      if (m) hits.push(`${relative(ROOT, full)}: ${m[0]}`)
    }
    expect(hits).toEqual([])
  })

  it('browserPaneStore / useBrowserPane / pane.ts 不再携带 bounds / freeze / occlusion 字段与推送', () => {
    const store = read('src/renderer/src/stores/browserPaneStore.ts')
    for (const token of ['occluded', 'freeze', 'floatOverlay', 'primaryPaneWidth', 'immersiveCardWidth']) {
      expect(store).not.toContain(token)
    }
    const binding = read('src/renderer/src/hooks/useBrowserPane.ts')
    for (const token of ['topInset', 'rightInset', 'bottomInset', 'chromeHeight', 'chromeOverlayHeight', 'paneWidth', 'leftOverlay', 'rightOverlay', 'fold']) {
      expect(binding).not.toContain(token)
    }
    const pane = read('src/shared/browser/pane.ts')
    for (const token of ['PaneFreezeFrame', 'chromeOverlayHeight', 'PANE_CHROME_HEIGHT', 'leftOverlay', 'rightOverlay']) {
      expect(pane).not.toContain(token)
    }
  })

  it('App / Popout 不再挂遮挡、冻结或浮窗让位钩子', () => {
    for (const file of ['src/renderer/src/App.tsx', 'src/renderer/src/popout/PopoutApp.tsx']) {
      const src = read(file)
      for (const token of ['useBrowserOcclusion', 'useBrowserFreeze', 'useFloatOverlayShift', 'BrowserFreezeLayer']) {
        expect(src).not.toContain(token)
      }
    }
  })
})
