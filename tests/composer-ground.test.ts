// ── The floating composer's ground (2026-12-07) ──
// 浮动输入框底下原本没有「地面」：滚到卡片下方的文字会从卡片四周透出来——
// root 透明的 24px 下边距里露一行、毛玻璃后面糊着占位符，2026-12-06 审计
// 截图深浅两套主题都能看到。ComposerGround 是滚动容器底部的一条 sticky 带，
// 把滚过去的内容先渐隐到地色——渐变铺满整条（2026-12-07 user 裁定「直接渐变
// 到输入区的上方」，首版只有底部 8px 一条、被指太生硬）。本文件钉的是几何契约与宿主接线；像素级效果
// 在隔离实例里量过（渐隐 757–925、卡片 799–901、条带右缘 1169 < 容器 1179，
// 不压滚动条槽）。
import React from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ComposerGround } from '../src/renderer/src/components/chat/ComposerGround'
import { PALETTE } from '../src/renderer/src/theme/palette'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const ground = read('src/renderer/src/components/chat/ComposerGround.tsx')
const body = read('src/renderer/src/components/chat/ChatBody.tsx')
const composer = read('src/renderer/src/components/chat/Composer.tsx')

describe('composer ground: the strip', () => {
  it('is a sticky, see-through strip whose own height is cancelled out', () => {
    const html = renderToStaticMarkup(React.createElement(ComposerGround, { height: 168, fade: 8 }))
    expect(html).toContain('data-pm-composer-fade')
    expect(html).toContain('aria-hidden="true"')
    const style = /style="([^"]*)"/.exec(html)?.[1] ?? ''
    expect(style).toContain('position:sticky')
    expect(style).toContain('bottom:0')
    expect(style).toContain('pointer-events:none')
    const height = Number(/height:(\d+)px/.exec(style)?.[1])
    const marginTop = Number(/margin-top:(-?\d+)px/.exec(style)?.[1])
    expect(height).toBe(168)
    // 负外边距抵消自身高度：滚动几何与 data-pm-composer-spacer 的探针都不受影响。
    expect(marginTop).toBe(-168)
    // 渐隐铺满整条（user 2026-12-07「直接渐变到输入区的上方」）：条带顶缘
    // （输入卡上方）全透；2026-12-19 视觉审计 #4 把终点提前到卡片下沿——卡片
    // 底部距条带底缘 24px（根节点下内距），终点之后保持全不透明，滚过卡片的
    // 文字不再从那一带透出来。
    expect(ground).toContain('const COMPOSER_GROUND_TAIL_PX = 24')
    expect(ground).toContain('var(--pm-bg) calc(100% - ${COMPOSER_GROUND_TAIL_PX}px)')
    expect(ground).toContain('var(--pm-bg) 100%)')
    expect(style).toContain('linear-gradient(to bottom, transparent 0%, var(--pm-bg) calc(100% - 24px), var(--pm-bg) 100%)')
  })

  it('rides inside the scroller — sticky, never fixed', () => {
    // fixed 条会盖住滚动条槽（2026-10-05「滚动条拖不动」的那条教训）。
    expect(ground).toContain("position: 'sticky'")
    expect(ground).not.toContain("position: 'fixed'")
  })

  it('sits under the composer, on a ground both themes define', () => {
    const groundZ = Number(/COMPOSER_GROUND_Z = (\d+)/.exec(ground)?.[1])
    // Composer 根节点的 zIndex（文件里第一个 zIndex 就是它）。
    const composerZ = Number(/zIndex: (\d+)/.exec(composer)?.[1])
    expect(groundZ).toBeGreaterThan(0)
    expect(composerZ).toBe(10)
    expect(groundZ).toBeLessThan(composerZ)
    expect(ground).toContain('var(--pm-bg)')
    for (const mode of ['light', 'dark'] as const) expect(PALETTE[mode]['--pm-bg'], mode).toBeTruthy()
  })
})

describe('composer ground: the host', () => {
  const renderLine = '{!hideComposer && <ComposerGround height={composerFadeHeight} />}'

  it('is rendered after the spacer and inside the scroller, and only with a composer', () => {
    expect(body).toContain("import { ComposerGround } from './ComposerGround'")
    const at = body.indexOf(renderLine)
    expect(at).toBeGreaterThan(0)
    // 四个锚点的先后：滚动容器开标签 < 占位 < 地面 < 滚动容器闭标签。
    const scrollerOpen = body.indexOf('marginRight: CHAT_SCROLLER_EDGE_GAP')
    const spacer = body.indexOf('data-pm-composer-spacer')
    const scrollerClose = body.lastIndexOf('</div>', body.indexOf('<SelectionToolbar'))
    expect(scrollerOpen).toBeGreaterThan(0)
    expect(scrollerOpen).toBeLessThan(spacer)
    expect(spacer).toBeLessThan(at)
    expect(at).toBeLessThan(scrollerClose)
  })

  it('stands on the reserve band, and the whole strip is the fade', () => {
    // 与占位同一条公式（同一 160 地板 + 同一条带），只少了上方卡片的预留。
    expect(body).toContain('const composerPad = Math.max(160, composerBand + TRANSCRIPT_TAIL_GAP) + aboveCardReserve')
    expect(body).toContain('const composerFadeHeight = Math.max(160, composerBand) + TRANSCRIPT_TAIL_GAP')
    // 宿主只给高度；渐变铺满整条是 ComposerGround 自己的事（user 裁定），
    // 不再接受「底部一条窄渐变」的旧形态。终点提前由组件自己的 tail 常量负责。
    expect(body).toContain('<ComposerGround height={composerFadeHeight} />')
    expect(body).not.toContain('fade={')
    expect(ground).toContain('background: `linear-gradient(to bottom, transparent 0%, var(--pm-bg)')
  })

  it('does not make the transcript a sticky citizen', () => {
    // tests/turn-duration.test.ts 对 ChatBody 负扫 sticky（回合徽章必须是
    // 滚动内容）；地面因此住在自己的模块里，是这条规矩唯一的例外。
    expect(body).not.toContain("position: 'sticky'")
  })
})
