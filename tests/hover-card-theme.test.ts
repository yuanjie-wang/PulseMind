// ── Hover info cards use the conversation-menu skin (2026-12-18) ──
// 悬浮信息卡片（侧栏会话 / 项目头、「本轮信息」）此前吃 antd Tooltip 的
// `colorBgSpotlight`：浅色下是 rgba(0,0,0,.85) 的近黑气泡、深色下是 #303030
// ——两种模式都不是「跟随主题」。2026-12-04 改成调色板卡片，2026-12-18
// 用户又裁定「背景不透明度100%」「风格学习下会话右侧功能按钮展开的那个菜单」
// 并扩到「本轮信息」：三块统一走 components/common/hover-card.ts 的
// hoverCardStyles(maxWidth)，样式读 --pm-menu-bg / --pm-menu-shadow /
// --pm-text，随 html[data-theme] 翻转；无箭头由调用方 `arrow={false}`
// （antd 6 的 prop 名是 `arrow`，旧 `showArrow` 会被 antd 覆盖）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PALETTE } from '../src/renderer/src/theme/palette'
import { sidebarEdgeOffset } from '../src/renderer/src/components/common/hover-card'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf-8')

const skin = read('src/renderer/src/components/common/hover-card.ts')

describe('hover card skin', () => {
  it('paints the container from palette variables, not fixed greys', () => {
    expect(skin).toContain("background: 'var(--pm-menu-bg)'")
    expect(skin).toContain("color: 'var(--pm-text)'")
    expect(skin).toContain("border: 'none'")
    expect(skin).toContain('borderRadius: 12')
    expect(skin).toContain("boxShadow: 'var(--pm-menu-shadow)'")
    expect(skin).toContain('padding: 4')
    // 箭头已关（arrow={false}），不再需要覆盖 antd 的 arrow 变量或旧薄纱 token。
    expect(skin).not.toContain('--ant-tooltip-arrow-background-color')
    expect(skin).not.toContain('--pm-tooltip-bg')
    // 不能退回写死的颜色（否则深色/浅色必有一边错）。
    expect(skin).not.toMatch(/background:\s*'#/)
  })

  it('the palette backs every variable with a per-mode value', () => {
    for (const key of ['--pm-menu-bg', '--pm-menu-shadow', '--pm-text']) {
      expect(PALETTE.light[key], key).toBeTruthy()
      expect(PALETTE.dark[key], key).toBeTruthy()
    }
    // 菜单地色必须真的翻转，且对齐 antd 会话行 ⋯ 菜单的 colorBgElevated。
    expect(PALETTE.light['--pm-menu-bg']).toBe('#ffffff')
    expect(PALETTE.dark['--pm-menu-bg']).toBe('#1f1f1f')
    // antd Dropdown 的 boxShadowSecondary 三层阴影，浅/深各一份。
    expect(PALETTE.light['--pm-menu-shadow']).toContain('0 6px 16px 0 rgba(0, 0, 0, 0.08)')
    expect(PALETTE.dark['--pm-menu-shadow']).toContain('rgba(255, 255, 255, 0.016)')
    expect(PALETTE.light['--pm-menu-shadow']).not.toBe(PALETTE.dark['--pm-menu-shadow'])
  })

  it('every rich hover panel goes through the shared skin with no arrow', () => {
    for (const file of [
      'src/renderer/src/components/layout/ConversationRows.tsx',
      'src/renderer/src/components/layout/ProjectSidebarList.tsx',
      'src/renderer/src/components/chat/MessageGroup.tsx'
    ]) {
      const src = read(file)
      expect(src, file).toContain("from '../common/hover-card'")
      expect(src, file).toContain('styles={hoverCardStyles(')
      expect(src, file).toContain('arrow={false}')
      expect(src, file).not.toContain('showArrow={false}')
      // 旧的裸 maxWidth 写法不许回来（回来 = 该面板退回近黑气泡）。
      expect(src, file).not.toContain('styles={{ root: { maxWidth')
    }
  })

  it('all panel bodies add the menu item padding', () => {
    expect(read('src/renderer/src/components/layout/sidebar-info-panel.tsx')).toContain("padding: '5px 12px'")
    expect(read('src/renderer/src/components/chat/MessageGroup.tsx')).toContain("padding: '5px 12px'")
  })

  it('sidebar panels use the flush alignment helper', () => {
    // 0 偏移（无 Sider 回落）/ 右缘差值夹到非负。
    const anchor = { closest: (sel: string) => (sel === '.ant-layout-sider' ? ({ getBoundingClientRect: () => ({ right: 280 }) } as unknown as Element) : null), getBoundingClientRect: () => ({ right: 238 }) } as unknown as Element
    expect(sidebarEdgeOffset(anchor)).toBe(42)
    expect(sidebarEdgeOffset(null)).toBeNull()
    const orphan = { closest: () => null, getBoundingClientRect: () => ({ right: 238 }) } as unknown as Element
    expect(sidebarEdgeOffset(orphan)).toBeNull()
  })

  it('the muted label rung works on both grounds', () => {
    // 标签只靠 opacity 调暗，不写死颜色——这是它同时适配白卡与深卡的唯一
    // 前提；改回 --pm-text-muted 之类在深色下会掉到 3:1 附近。
    expect(read('src/renderer/src/components/layout/sidebar-info-panel.tsx')).toContain('opacity: 0.72')
    expect(read('src/renderer/src/components/chat/MessageGroup.tsx')).toContain('panelLabel: React.CSSProperties = { opacity: 0.72 }')
  })
})
