// @vitest-environment jsdom
// ── 扩展 UI 质感精修（2026-12-18）──────────────────────────────────────
// 浅色面板保持与桌面端对齐的定量指标（气泡/输入卡/授权与模型按钮/FAB 均由
// probe-panel-render.mjs 钉死），本文件钉的是这一轮补上的可用性面：
// 焦点环与 reduced-motion、空态引导可直接发送、工具/思考头键盘可达、
// 授权与模型下拉的 aria 与 Esc、HTML 卡 aria/焦点显示，以及 options 页
// 的明暗 token、密码态与防重复「已保存」。

import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { freshSessionState } from '../src/shared/agent-session/mirror'
import { Transcript } from '../src/extension/ui/Transcript'
import { useDropdown } from '../src/extension/ui/useDropdown'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')
const STYLES = read('src', 'extension', 'ui', 'styles.css')
const APP = read('src', 'extension', 'ui', 'App.tsx')
const MESSAGE_BLOCKS = read('src', 'extension', 'ui', 'MessageBlocks.tsx')
const COMPOSER = read('src', 'extension', 'ui', 'Composer.tsx')
const SESSIONS_MENU = read('src', 'extension', 'ui', 'SessionsMenu.tsx')
const USE_DROPDOWN = read('src', 'extension', 'ui', 'useDropdown.ts')
const HTML_CARD = read('src', 'extension', 'ui', 'HtmlArtifactCard.tsx')
const OPTIONS_HTML = read('src', 'extension', 'options', 'options.html')
const OPTIONS_TS = read('src', 'extension', 'options', 'index.ts')

describe('styles: tokens, focus and motion', () => {
  it('defines semantic tokens for readable secondary text and surfaces', () => {
    for (const token of ['--pm-secondary', '--pm-surface', '--pm-surface-subtle', '--pm-border', '--pm-focus-ring', '--pm-motion-fast', '--pm-shadow-menu']) {
      expect(STYLES).toContain(`${token}:`)
    }
    // 被探针钉死的 --pm-faint 不动；可读档落在 --pm-muted。
    expect(STYLES).toContain('--pm-faint: #bbb;')
    expect(STYLES).toContain('--pm-muted: #777;')
  })

  it('has global focus-visible rings and desktop-style input focus feedback', () => {
    // 2026-12-18 对齐桌面：通用焦点环走中性墨色（桌面 colorPrimary = ink），
    // 输入卡的聚焦信号只是边框换成 --pm-border-strong（桌面 controlOutline
    // 透明，不画蓝色光环）。
    expect(STYLES).toMatch(/button:focus-visible,\s*\[role='button'\]:focus-visible\s*\{[^}]*outline: 2px solid var\(--pm-focus-ring\)/)
    expect(STYLES).toMatch(/\.pm-input-card:focus-within\s*\{[^}]*border-color: var\(--pm-border-strong\)/)
    expect(STYLES).not.toMatch(/\.pm-input-card:focus-within\s*\{[^}]*var\(--pm-focus-ring\)/)
    expect(STYLES).toMatch(/\.pm-empty-suggestion:hover/)
    expect(STYLES).toContain('.pm-approval-open .pm-approval-caret')
  })

  it('aligns primary actions with the desktop ink theme instead of blue', () => {
    // 桌面浅色 colorPrimary = INK：发送圆钮 / 运行 / 确认走黑底白字；
    // 蓝色仍是链接与 ask 选择行的色，不删除。
    expect(STYLES).toMatch(/\.pm-send\s*\{[^}]*background: var\(--pm-ink\)/)
    expect(STYLES).toMatch(/\.pm-send:disabled\s*\{[^}]*background: var\(--pm-ink\)/)
    expect(STYLES).toMatch(/\.pm-approve-btn-primary\s*\{[^}]*background: var\(--pm-ink\)/)
    expect(STYLES).toMatch(/\.pm-cmd-btn-primary\s*\{[^}]*background: var\(--pm-ink\)/)
    expect(STYLES).toMatch(/\.pm-approval-item-active,[\s\S]*?background: var\(--pm-fill\)/)
    expect(STYLES).toContain('--pm-link: #1677ff;')
  })

  it('paints the welcome ambient on the whole empty panel so it reaches behind the composer', () => {
    // user 2026-12-21：光晕此前只挂在 .pm-empty 的 transcript 盒上，输入框
    // （.pm-composer 是其兄弟）周围因此是一圈白底。空态时改由面板本体铺
    // 环境光，头部盖回白底；有消息时面板保持纯白。
    expect(STYLES).toMatch(/\.pm-panel:has\(\.pm-empty\)\s*\{[^}]*background-image: var\(--pm-welcome-ambient\)/)
    expect(STYLES).toMatch(/\.pm-panel:has\(\.pm-empty\) > \.pm-header\s*\{[^}]*background: #fff/)
    const emptyBlock = STYLES.match(/\.pm-empty\s*\{[^}]*flex: 1;[^}]*\}/)?.[0] ?? ''
    expect(emptyBlock).not.toContain('background: var(--pm-welcome-ambient)')
  })

  it('anchors the sessions menu to the header so it never overflows the panel', () => {
    // 2026-12-22 user report「历史会话列表弹窗宽度太大，会超出整个插件的外边界，
    // 导致被裁减展示不完整」：菜单此前以历史按钮（右侧还有 3-4 个按钮槽位）为
    // 锚点、right:0 再向左侧展开最多 320px，左缘顶出 380px 面板后被 overflow:
    // hidden 裁掉。改为以 header 为包含块、右缘对齐 header 右内边距，320px 上限
    // 整体落在面板内。
    expect(STYLES).toMatch(/\.pm-header\s*\{[^}]*position: relative;/)
    expect(STYLES).not.toMatch(/\.pm-sessions-anchor\s*\{[^}]*position:/)
    expect(STYLES).toMatch(/\.pm-sessions-menu\s*\{[^}]*right: 10px;/)
    expect(STYLES).toMatch(/\.pm-sessions-menu\s*\{[^}]*max-width: 320px;/)
    expect(STYLES).toMatch(/\.pm-panel\s*\{[^}]*width: 380px;/)
  })

  it('converges motion under prefers-reduced-motion', () => {
    const block = STYLES.slice(STYLES.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(block).toContain('.pm-fab:hover')
    expect(block).toContain('transform: none')
    expect(block).toContain('.pm-turn-elapsed svg')
    expect(block).toContain('animation: none')
  })

  it('uses natural wrapping for long paths and commands', () => {
    expect(STYLES).not.toContain('word-break: break-all')
    expect(STYLES).toContain('overflow-wrap: anywhere')
  })

  it('wraps long markdown content instead of drawing horizontal scrollbars', () => {
    // 2026-12-18 user 裁定：面板不出现水平滚动条，超长内容（长 URL / 行内代码 /
    // 代码块 / 表格）全部折行。reset 层在桌面端挂在 .x-markdown，面板根只有
    // 主题类，所以换行规则必须由 .pm-md.x-markdown-light 自己补。
    expect(STYLES).toMatch(/\.pm-transcript\s*\{[^}]*overflow-x: hidden/)
    expect(STYLES).toMatch(/\.pm-md\.x-markdown-light\s*\{[^}]*overflow-wrap: anywhere/)
    expect(STYLES).toMatch(/\.pm-md\.x-markdown-light code,[\s\S]*?white-space: pre-wrap/)
    expect(STYLES).toMatch(/\.pm-md\.x-markdown-light pre\s*\{[^}]*overflow-x: hidden/)
    expect(STYLES).toMatch(/\.pm-md\.x-markdown-light table\s*\{[^}]*table-layout: fixed/)
  })
})

describe('Transcript: rich empty state wired to onAsk', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount() })
    root = null
    container.remove()
  })

  it('renders the brand mark and the two suggestions, and sends one on click', async () => {
    const asked: string[] = []
    root = createRoot(container)
    await act(async () => {
      root!.render(
        React.createElement(Transcript, {
          session: freshSessionState(),
          busy: false,
          onApprovalResponse: () => {},
          onAnswer: () => {},
          onClearError: () => {},
          onAsk: (text: string) => asked.push(text),
        }),
      )
    })
    expect(container.querySelector('.pm-empty')?.textContent).toContain('有什么可以帮您？')
    expect(container.querySelector('.pm-empty-mark svg')).not.toBeNull()
    const buttons = [...container.querySelectorAll('.pm-empty-suggestion')]
    expect(buttons.map((b) => b.textContent)).toEqual(['总结这个页面', '把这个表单填了'])
    await act(async () => { (buttons[0] as HTMLButtonElement).click() })
    expect(asked).toEqual(['总结这个页面'])
  })

  it('stays compatible with fixtures that omit onAsk', async () => {
    root = createRoot(container)
    await act(async () => {
      root!.render(
        React.createElement(Transcript, {
          session: freshSessionState(),
          busy: false,
          onApprovalResponse: () => {},
          onAnswer: () => {},
          onClearError: () => {},
        }),
      )
    })
    const button = container.querySelector('.pm-empty-suggestion') as HTMLButtonElement
    await act(async () => { button.click() })
    expect(container.querySelector('.pm-empty')).not.toBeNull()
  })

  it('App wires onAsk to panel.ask', () => {
    expect(APP).toContain('onAsk={(t) => void panel.ask(t)}')
  })

  it('keeps the previous answer action row when a new user message starts a busy turn', async () => {
    // 2026-12-22 user report「用户发送的消息和上方转写区的间距太小了」：
    // busy 时旧逻辑从尾部回搜最后一条 assistant single 并撤掉操作行——新
    // 用户消息排在它后面时，那行是上一回合已落定的最终答案，它的 16px
    // marginBottom 正是新气泡上方的间距；撤掉后气泡直接贴住上一条正文。
    // 只有真正处在尾部的进行中 assistant 段才该保持无操作行。
    const msg = (id: string, role: 'user' | 'assistant', text: string): any => ({
      id,
      role,
      createdAt: '2026-12-22T00:00:00.000Z',
      contentBlocks: [{ type: 'text', text }],
    })
    root = createRoot(container)
    await act(async () => {
      root!.render(
        React.createElement(Transcript, {
          session: {
            ...freshSessionState(),
            agentStatus: { status: 'streaming' },
            messages: [
              msg('u1', 'user', '第一问'),
              msg('a1', 'assistant', '第一轮回答'),
              msg('u2', 'user', '第二问'),
            ] as any,
          },
          busy: true,
          onApprovalResponse: () => {},
          onAnswer: () => {},
          onClearError: () => {},
        }),
      )
    })
    expect(container.querySelector('.pm-row-assistant .pm-actions')).not.toBeNull()

    // 对照：只有一条已落地的 assistant 文本且回合仍在进行（它是尾部）→ 无操作行。
    await act(async () => {
      root!.render(
        React.createElement(Transcript, {
          session: {
            ...freshSessionState(),
            agentStatus: { status: 'streaming' },
            messages: [msg('u1', 'user', '第一问'), msg('a1', 'assistant', '进行中的回答')] as any,
          },
          busy: true,
          onApprovalResponse: () => {},
          onAnswer: () => {},
          onClearError: () => {},
        }),
      )
    })
    expect(container.querySelector('.pm-row-assistant .pm-actions')).toBeNull()
  })

  it('never hides the previous answer row during thinking, even before the new user message lands', async () => {
    // 2026-12-22 user report「在思考过程中，前一条消息尾部的工具条会隐藏，之后又会出现」：
    // 上一回合的最终答案行在 idle→busy 之前就已落定，本回合status streaming
    // 可能先于新用户消息的 messages_append 到达（或快照 seed 滞后）——若只看
    // 「尾部是 assistant single」就会把它误当进行中尾条撤掉行，等新消息/回合
    // 结束再恢复，形成隐藏→重现的闪烁。思考流式块进来时前一条答案行必须一直在。
    const msg = (id: string, role: 'user' | 'assistant', text: string): any => ({
      id,
      role,
      createdAt: '2026-12-22T00:00:00.000Z',
      contentBlocks: [{ type: 'text', text }],
    })
    const render = async (props: { busy: boolean; messages: any[]; streamingBlocks?: any[]; status?: any }) => {
      await act(async () => {
        root!.render(
          React.createElement(Transcript, {
            session: {
              ...freshSessionState(),
              agentStatus: props.status ?? { status: 'streaming' },
              messages: props.messages,
              streamingBlocks: props.streamingBlocks ?? [],
            } as any,
            busy: props.busy,
            onApprovalResponse: () => {},
            onAnswer: () => {},
            onClearError: () => {},
          }),
        )
      })
    }
    root = createRoot(container)
    // idle：上一回合结束，答案行在。
    await render({ busy: false, status: { status: 'idle' }, messages: [msg('u1', 'user', '第一问'), msg('a1', 'assistant', '第一轮回答')] })
    expect(container.querySelector('.pm-row-assistant .pm-actions')).not.toBeNull()
    // busy 先到、新用户消息尚未到达：上一回合的答案行不能被撤掉。
    await render({ busy: true, messages: [msg('u1', 'user', '第一问'), msg('a1', 'assistant', '第一轮回答')] })
    expect(container.querySelector('.pm-row-assistant .pm-actions')).not.toBeNull()
    // 新用户消息到达 + 思考流式块：答案行照旧在。
    await render({
      busy: true,
      messages: [msg('u1', 'user', '第一问'), msg('a1', 'assistant', '第一轮回答'), msg('u2', 'user', '第二问')],
      streamingBlocks: [{ type: 'thinking', thinking: '先想一下' }],
    })
    expect(container.querySelector('.pm-row-assistant .pm-actions')).not.toBeNull()
    // 本回合中途落地的 assistant 文本（真正进行中的尾条）仍然不带行。
    await render({
      busy: true,
      messages: [
        msg('u1', 'user', '第一问'),
        msg('a1', 'assistant', '第一轮回答'),
        msg('u2', 'user', '第二问'),
        msg('a2', 'assistant', '进行中的回答'),
      ],
    })
    const rows = [...container.querySelectorAll('.pm-row-assistant')]
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelector('.pm-actions')).not.toBeNull()
    expect(rows[1].querySelector('.pm-actions')).toBeNull()
  })
})

describe('keyboard and aria wiring', () => {
  it('tool and thinking heads are operable buttons with expanded state', () => {
    const heads = MESSAGE_BLOCKS.match(/role="button"\s+tabIndex=\{0\}\s+aria-expanded=/g) ?? []
    expect(heads.length).toBeGreaterThanOrEqual(2)
    expect(MESSAGE_BLOCKS).toContain("e.key === 'Enter' || e.key === ' '")
    expect(MESSAGE_BLOCKS).toContain('aria-label={copied ? \'已复制\' : \'复制\'}')
    expect(MESSAGE_BLOCKS).toContain('role="alert"')
  })

  it('composer dropdowns expose menu semantics and open-state hooks', () => {
    expect(COMPOSER).toContain('pm-approval-open')
    expect(COMPOSER).toContain('pm-model-open')
    expect(COMPOSER).toContain('aria-haspopup="menu"')
    expect(COMPOSER).toContain('aria-expanded={approvalMenu.open}')
    expect(COMPOSER).toContain('aria-expanded={modelMenu.open}')
    expect(COMPOSER).toContain('role="menuitemradio"')
    // Selected model carries the check at the row's right edge (desktop parity).
    expect(COMPOSER).toContain('pm-model-item-check')
    expect(COMPOSER).toContain('<Icon name="check" />')
    expect(STYLES).toContain('.pm-model-item-check')
    expect(STYLES).toContain('justify-content: space-between')
    // Provider group headers are section labels, not look-alike menu rows.
    expect(STYLES).toMatch(/\.pm-model-group-title\s*\{[^}]*font-size: 11px;[^}]*font-weight: 600;/)
    expect(STYLES).toContain('.pm-model-group-title:not(:first-child)')
    expect(STYLES).toContain('border-top: 1px solid var(--pm-border-subtle)')
    expect(COMPOSER).toContain('aria-label="发送"')
    expect(COMPOSER).toContain('aria-label="停止"')
  })

  it('header and menu controls carry labels and expanded state', () => {
    expect(APP).toContain('aria-label="打开 PulseMind 面板"')
    expect(APP).toContain('aria-label={wide ? \'还原\' : \'放大\'}')
    expect(APP).toContain('aria-pressed={wide}')
    expect(SESSIONS_MENU).toContain('aria-haspopup="menu"')
    expect(SESSIONS_MENU).toContain('aria-expanded={menu.open}')
    expect(SESSIONS_MENU).toContain('role="menu"')
    expect(SESSIONS_MENU).toContain('aria-label="删除会话"')
    expect(USE_DROPDOWN).toContain("e.key !== 'Escape'")
  })

  it('Escape closes an open dropdown and returns focus to its trigger', async () => {
    const anchor = document.createElement('span')
    const trigger = document.createElement('button')
    anchor.appendChild(trigger)
    document.body.appendChild(anchor)
    let latest: ReturnType<typeof useDropdown> | null = null
    function Harness(): React.JSX.Element {
      const d = useDropdown()
      latest = d
      return React.createElement('span', { ref: d.anchorRef }, React.createElement('button', { onClick: d.toggle }, 'open'))
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r = createRoot(host)
    await act(async () => { r.render(React.createElement(Harness)) })
    const btn = host.querySelector('button') as HTMLButtonElement
    await act(async () => { btn.click() })
    expect(latest!.open).toBe(true)
    await act(async () => { btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(latest!.open).toBe(false)
    expect(host.querySelector('button')).toBe(document.activeElement)
    await act(async () => { r.unmount() })
    host.remove()
    anchor.remove()
  })

  it('HTML artifact card exposes aria state and focuses chrome without stealing the click', () => {
    expect(HTML_CARD).toContain('aria-pressed={view === \'preview\'}')
    expect(HTML_CARD).toContain('aria-pressed={view === \'code\'}')
    expect(HTML_CARD).toContain('aria-label="在浏览器打开"')
    expect(HTML_CARD).toContain('onFocusCapture')
    expect(HTML_CARD).toContain('requestAnimationFrame')
    expect(STYLES).toContain('.pm-html-card:focus-within .pm-html-card-float')
  })

  it('App banners and error surfaces are live regions', () => {
    expect(APP).toContain('role="status" aria-live="polite"')
    expect(APP).toContain('role="alert" aria-live="assertive"')
    expect(APP).toContain('role="alertdialog"')
  })
})

describe('options page polish', () => {
  it('adapts light/dark via tokens and color-scheme', () => {
    expect(OPTIONS_HTML).toContain('color-scheme: light dark')
    expect(OPTIONS_HTML).toContain('@media (prefers-color-scheme: dark)')
    expect(OPTIONS_HTML).toMatch(/--surface: #ffffff/)
    expect(OPTIONS_HTML).toMatch(/--surface: #1e2024/)
    expect(OPTIONS_HTML).toContain('background: var(--bg)')
    expect(OPTIONS_HTML).toContain('color: var(--text)')
  })

  it('has focus rings, password token input and a live status region', () => {
    expect(OPTIONS_HTML).toContain('input:focus-visible')
    expect(OPTIONS_HTML).toContain('button:focus-visible')
    expect(OPTIONS_HTML).toContain('id="token" type="password"')
    expect(OPTIONS_HTML).toContain('role="status" aria-live="polite"')
    expect(OPTIONS_HTML).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('disables save while in flight and replaces the previous saved badge', () => {
    expect(OPTIONS_TS).toContain('if (saveBtn.disabled) return')
    expect(OPTIONS_TS).toContain('saveBtn.disabled = true')
    expect(OPTIONS_TS).toContain('finally {')
    expect(OPTIONS_TS).toContain("host?.querySelectorAll('.saved').forEach((node) => node.remove())")
    expect(OPTIONS_TS).toContain("statusEl.className = 'status ok'")
    expect(OPTIONS_TS).toContain("statusEl.className = 'status bad'")
  })
})
