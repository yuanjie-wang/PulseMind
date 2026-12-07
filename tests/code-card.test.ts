// @vitest-environment jsdom
// ── The code card's corner tools (2026-12-07) ──
// 聊天里的代码块原本是一块光板：没有语言标签、没有复制按钮——agent 回答里的
// 代码只能靠划选（选中工具栏）或整条消息复制。现在每张代码卡右上角有一枚
// 小胶囊（语言 + 复制），指针悬停或键盘焦点进入卡片时才显形，静止的转录
// 不多任何东西。本文件真渲染 CodeBlock（静态标记 + 挂载后点击复制），外加
// 显形皮肤、等宽字体与双语文案的接线。
import React, { act } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { CodeBlock } from '../src/renderer/src/components/chat/CodeBlock'
import { PALETTE } from '../src/renderer/src/theme/palette'
import { CODE_FONT, EASE, MOTION, RADIUS } from '../src/renderer/src/theme/tokens'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const block = read('src/renderer/src/components/chat/CodeBlock.tsx')
const highlighter = read('src/renderer/src/components/common/CodeHighlight.tsx')

const wrap = (child: React.ReactElement): React.ReactElement =>
  React.createElement(TranslationProvider, { initialLocale: 'zh' }, child)
// renderToStaticMarkup 会把 style 属性里的单引号转义成 &#x27;。
const MONO_HTML = 'font-family:&#x27;SF Mono&#x27;'
/** 静态渲染一个围栏（默认中文文案）。 */
const fence = (props: Record<string, unknown>, text = 'const a = 1'): string =>
  renderToStaticMarkup(wrap(React.createElement(CodeBlock, { block: true, ...props }, text)))

describe('code card, rendered', () => {
  it('a finished fence carries the language and a copy button', () => {
    const html = fence({ lang: 'nope', className: 'lang-nope' })
    expect(html).toContain('data-pm-code-card')
    expect(html).toContain('class="pm-code-card-tools"')
    expect(html).toContain('>nope<')
    expect(html).toContain('data-pm-code-copy=""')
    expect(html).toContain('aria-label="复制代码"')
    // 纯文本路径的卡片皮：同一地色、同一圆角、同一等宽字体。
    expect(html).toContain(`border-radius:${RADIUS.md}px`)
    expect(html).toContain('background:var(--pm-code-bg)')
    expect(html).toContain(MONO_HTML)
  })

  it('no tools while the fence is still streaming — a half block is not a thing to copy', () => {
    const html = fence({ lang: 'nope', streamStatus: 'loading' })
    expect(html).toContain('data-pm-code-card')
    expect(html).not.toContain('pm-code-card-tools')
    expect(html).not.toContain('data-pm-code-copy')
  })

  it('the label is the info string\'s first token — attributes after it are dropped', () => {
    const html = fence({ lang: 'py title="a.py" linenos' })
    expect(html).toContain('>py<')
    expect(html).not.toContain('a.py')
    expect(html).not.toContain('linenos<')
  })

  it('a highlighted fence gets the same corner tools', () => {
    const html = fence({ lang: 'ts' })
    expect(html).toContain('class="pm-code-card-tools"')
    expect(html).toContain('>ts<')
    expect(html).toContain('data-pm-code-copy=""')
    // 高亮器自己的壳也走同一份等宽字体。
    expect(html.split('pm-code-card-tools')[0]).toContain(MONO_HTML)
  })

  it('a fence with no language has the button and no label', () => {
    const html = fence({})
    expect(html).toMatch(/<div class="pm-code-card-tools"><button/)
    expect(html).toContain('data-pm-code-copy=""')
  })

  it('inline code stays a chip — no card, the shared mono font', () => {
    const html = renderToStaticMarkup(wrap(React.createElement(CodeBlock, { lang: 'ts', className: 'chip' }, 'a')))
    expect(html).not.toContain('pm-code-card')
    expect(html).toContain(MONO_HTML)
  })
})

describe('code card, copy', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null
  const writeText = vi.fn(async (): Promise<void> => undefined)

  beforeEach(() => {
    writeText.mockClear()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  })

  afterEach(() => {
    act(() => { root?.unmount() })
    root = null
    container?.remove()
  })

  const mountFence = (): void => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root!.render(wrap(React.createElement(CodeBlock, { block: true, lang: 'ts' }, 'const a = 1\nconst b = 2'))) })
  }
  const button = (): HTMLElement => {
    const el = container.querySelector<HTMLElement>('button[data-pm-code-copy]')
    if (!el) throw new Error('copy button not rendered')
    return el
  }

  it('writes the fence\'s exact text, flips to copied, and reverts', async () => {
    mountFence()
    expect(button().getAttribute('aria-label')).toBe('复制代码')
    await act(async () => { button().click() })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('const a = 1\nconst b = 2')
    expect(button().getAttribute('data-pm-code-copy')).toBe('copied')
    expect(button().getAttribute('aria-label')).toBe('已复制')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)) })
    expect(button().getAttribute('data-pm-code-copy')).toBe('')
    expect(button().getAttribute('aria-label')).toBe('复制代码')
  })

  it('a refused clipboard leaves the button in its resting state', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'))
    mountFence()
    await act(async () => { button().click() })
    expect(button().getAttribute('data-pm-code-copy')).toBe('')
  })
})

describe('code card, wiring', () => {
  // 引 CodeBlock 这个动作本身就把样式表注进了 document.head（模块级、一次）——
  // 断言打在真注入的 CSS 上，比切模板串源码更接近事实。
  const sheet =
    Array.from(document.querySelectorAll('style'))
      .map((el) => el.textContent ?? '')
      .find((text) => text.includes('pm-code-card-tools')) ?? ''

  it('is injected once, invisible at rest, and shows on hover or keyboard focus', () => {
    expect(sheet).toBeTruthy()
    // 胶囊的定位上下文是卡片自己。
    expect(sheet).toContain('.pm-code-card { position: relative; }')
    expect(sheet).toContain('position: absolute; top: 6px; right: 6px;')
    expect(sheet).toContain('opacity: 0; pointer-events: none;')
    expect(sheet).toContain('.pm-code-card:hover .pm-code-card-tools')
    expect(sheet).toContain('.pm-code-card:focus-within .pm-code-card-tools { opacity: 1; pointer-events: auto; }')
    // 过渡走动效 token；减弱动效时收起。
    expect(sheet).toContain(`transition: opacity ${MOTION.fast} ${EASE};`)
    expect(sheet).toContain('@media (prefers-reduced-motion: reduce)')
    expect(sheet).toContain('.pm-code-card-tools { transition: none; }')
  })

  it('paints from palette variables both themes define — no fixed colour', () => {
    for (const key of ['--pm-elevated', '--pm-border-veil', '--pm-shadow-chip']) {
      expect(sheet, key).toContain(`var(${key})`)
      expect(PALETTE.light[key], `light ${key}`).toBeTruthy()
      expect(PALETTE.dark[key], `dark ${key}`).toBeTruthy()
    }
    // 深色下抬升面必须真的翻转，否则胶囊在深色转录里是一块白斑。
    expect(PALETTE.light['--pm-elevated']).not.toBe(PALETTE.dark['--pm-elevated'])
    expect(sheet).toContain(`border-radius: ${RADIUS.sm}px`)
    expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('is guarded for environments without a document', () => {
    // vitest node env 也会引本模块：注入必须有 document 守卫。
    expect(block).toContain("typeof document !== 'undefined'")
  })

  it('the html artifact card stays ahead of the highlighter', () => {
    // ```html 是要预览的交付物，不是要读的代码；顺序反了 html 围栏会被当语言高亮。
    expect(block.indexOf('isHtmlFenceLang(lang))')).toBeLessThan(block.indexOf('resolveCodeLang(lang)'))
  })

  it('one mono stack for the fences, the highlighter and the inline chips', () => {
    expect(CODE_FONT.startsWith("'SF Mono'")).toBe(true)
    expect(CODE_FONT.endsWith('monospace')).toBe(true)
    expect(highlighter).toContain('const FONT_STACK = CODE_FONT')
    expect(block.match(/fontFamily: CODE_FONT/g)?.length).toBeGreaterThanOrEqual(4)
    // 负扫：围栏路径上不许再出现字面字体栈（那是三套并存时的样子）。
    for (const [name, src] of [['CodeBlock', block], ['CodeHighlight', highlighter]] as const) {
      expect(src, name).not.toMatch(/Menlo|Consolas|'monospace'|"monospace"/)
    }
  })

  it('both locales name the two states', () => {
    expect(zhDict.codeBlock).toEqual({ copy: '复制代码', copied: '已复制' })
    expect(enDict.codeBlock).toEqual({ copy: 'Copy code', copied: 'Copied' })
  })
})
