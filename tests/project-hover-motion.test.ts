// ── Project hover motion (2026-12-18 user「welcome、项目、项目列表中项目卡片
// 的鼠标悬停效果要调整下」) ──
// 钉三处 hover 语义，不做像素断言（像素读数是 probe-project-cards.mjs 的活）：
//   1. welcome 项目卡：悬停只上浮 + 阴影加深，绝不换底（换底会把玻璃卡面的
//      blur 当场盖成灰板，与 chat 三卡同一条规矩）；编辑钮常驻 DOM 走
//      opacity/pointer-events 揭示，悬停不再挤压标题；
//   2. welcome 新建/空态虚线卡：border/color/background 走同一时长过渡；
//   3. 侧栏项目行：背景过渡对齐会话行（0.2s）并预留固定动作槽，悬停不挤标题。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const cards = readFileSync(join(ROOT, 'src/renderer/src/components/welcome/ProjectCards.tsx'), 'utf8')
const sidebar = readFileSync(
  join(ROOT, 'src/renderer/src/components/layout/ProjectSidebarList.tsx'),
  'utf8'
)

describe('welcome project cards hover', () => {
  it('lifts the card and deepens its shadow without swapping the glass background', () => {
    expect(cards).toContain('.pm-project-card:hover')
    expect(cards).toContain('transform: translateY(-2px)')
    expect(cards).toContain('--pm-project-card-shadow: var(--pm-shadow-pop)')
    expect(cards).toContain('boxShadow: \'var(--pm-project-card-shadow, var(--pm-shadow-soft))\',')
    expect(cards).toContain('transition: transform 0.16s ease, box-shadow 0.16s ease, filter 0.09s ease')
    // 旧换底路径整体退役：inline 改 backgroundColor / backgroundImage 会让
    // blur 消失、且没有过渡。
    expect(cards).not.toContain('WASH_HOVER')
    expect(cards).not.toContain("e.currentTarget.style.backgroundColor = selected ? glassBg : 'var(--pm-hover)'")
    expect(cards).not.toContain("e.currentTarget.style.backgroundImage = selected ? selectedWash(hue, WASH_HOVER) : 'none'")
  })

  it('keeps the edit button mounted and fades it in on hover / keyboard focus', () => {
    expect(cards).not.toContain('{hovered && (')
    expect(cards).toContain('pm-project-card-edit')
    expect(cards).toContain('opacity: 0')
    expect(cards).toContain('pointer-events: none')
    expect(cards).toContain('.pm-project-card:hover .pm-project-card-edit')
    expect(cards).toContain('.pm-project-card:focus-within .pm-project-card-edit')
    expect(cards).toContain('opacity: 1')
    expect(cards).toContain('pointer-events: auto')
    expect(cards).toContain('.pm-project-card-edit:hover')
  })

  it('gives the scroll region vertical shadow breathing room and honors reduced motion', () => {
    expect(cards).toContain("padding: '10px 0'")
    expect(cards).toContain('@media (prefers-reduced-motion: reduce)')
    expect(cards).toContain('.pm-project-card:hover,\n          .pm-project-card:focus-visible { transform: none; }')
  })

  it('eases the dashed create / empty card hover instead of snapping', () => {
    expect(cards).toContain("transition: 'border-color 0.16s ease, color 0.16s ease, background 0.16s ease'")
    expect(cards).toContain("e.currentTarget.style.background = 'var(--pm-hover-faint)'")
    expect(cards).toContain("e.currentTarget.style.background = 'transparent'")
  })
})

describe('sidebar project header hover', () => {
  it('transitions the row wash like conversation rows', () => {
    expect(sidebar).toContain("transition: 'background 0.2s, filter 0.12s ease, opacity 0.12s ease'")
    expect(sidebar).toContain(
      "background: hoveredId === project.id || openMenuId === project.id ? 'var(--pm-hover-weak)' : 'transparent'"
    )
    expect(sidebar).not.toContain("e.currentTarget.style.background = 'var(--pm-hover-weak)'")
  })

  it('reserves a fixed action slot so hovering never squeezes the title', () => {
    expect(sidebar).toContain('width: 42, height: 20, flexShrink: 0')
    expect(sidebar).toContain('project-row-actions')
    expect(sidebar).toContain('@keyframes pm-project-actions-in')
    // 按钮仍条件挂载（隐藏时不进 Tab 序），测试钉的 reveal 条件原样保留。
    expect(sidebar).toContain('{(hoveredId === project.id || openMenuId === project.id) && (')
    expect(sidebar).toContain('@media (prefers-reduced-motion: reduce)')
  })
})
