// ── Hover info cards follow light/dark (2026-12-04) ──
// 悬浮信息卡片（侧栏会话/项目、回合统计「本轮信息」）此前一律吃 antd Tooltip
// 的 `colorBgSpotlight`：浅色下是 rgba(0,0,0,.85) 的近黑气泡、深色下是 #303030
// ——两种模式都不是「跟随主题」。shared/hover-card.ts 把它们改成调色板卡片：
// 背景/墨色/描边/阴影全读 --pm-*，随 html[data-theme] 翻转。本文件钉的是皮
// 肤接线与调色板契约（不测像素），外加 antd 箭头变量的版本敏感点：箭头
// `::before` 的颜色只能经 `--ant-tooltip-arrow-background-color`（styles.arrow
// 够不到伪元素），antd 若改了这个名字/删了这条声明，箭头会静默退回旧底色。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PALETTE } from '../src/renderer/src/theme/palette'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf-8')

const skin = read('src/renderer/src/components/common/hover-card.ts')

describe('hover card skin', () => {
  it('paints the container from palette variables, not fixed greys', () => {
    expect(skin).toContain("background: 'var(--pm-tooltip-bg)'")
    expect(skin).toContain("color: 'var(--pm-text)'")
    expect(skin).toContain("border: '1px solid var(--pm-border-veil)'")
    expect(skin).toContain("boxShadow: 'var(--pm-shadow-pop)'")
    // 箭头与气泡同色：覆盖 antd 声明在 popup 根上的自定义属性。
    expect(skin).toContain("'--ant-tooltip-arrow-background-color': 'var(--pm-tooltip-bg)'")
    // 不能退回写死的颜色（否则深色/浅色必有一边错）。
    expect(skin).not.toMatch(/background:\s*'#/)
  })

  it('the palette backs every variable with a per-mode value', () => {
    for (const key of ['--pm-tooltip-bg', '--pm-text', '--pm-border-veil', '--pm-shadow-pop']) {
      expect(PALETTE.light[key], key).toBeTruthy()
      expect(PALETTE.dark[key], key).toBeTruthy()
    }
    // 卡片地色必须真的翻转（浅色白卡 / 深色抬升面），否则皮肤没有意义；
    // .95 的 alpha 是用户裁定（「带一点点透明」）：地色半透明、文字不透明。
    expect(PALETTE.light['--pm-tooltip-bg']).toBe('rgba(255, 255, 255, 0.95)')
    expect(PALETTE.dark['--pm-tooltip-bg']).toBe('rgba(48, 48, 48, 0.95)')
    // 描边与阴影在深色下必须换成浅色系/更深的阴影——沿用浅色值等于不可见。
    expect(PALETTE.light['--pm-border-veil']).toBe('rgba(0, 0, 0, 0.08)')
    expect(PALETTE.dark['--pm-border-veil']).toBe('rgba(255, 255, 255, 0.14)')
    expect(PALETTE.light['--pm-shadow-pop']).not.toBe(PALETTE.dark['--pm-shadow-pop'])
  })

  it('antd still paints the arrow from that custom property', () => {
    // antd 升级若改了变量名或删了 :before 的取值，箭头会与气泡不同色——这里
    // 直接对 node_modules 的当前形态取指纹，让升级当场红。
    const antdStyle = read('node_modules/antd/es/tooltip/style/index.js')
    expect(antdStyle).toContain("[varName('arrow-background-color')]: tooltipBg")
    expect(antdStyle).toContain("getArrowStyle(token, varRef('arrow-background-color'))")
    const arrowStyle = read('node_modules/antd/es/style/placementArrow.js')
    expect(arrowStyle).toContain("'&:before': {")
    expect(arrowStyle).toContain('background: colorBg')
  })

  it('every rich hover panel goes through the shared skin', () => {
    for (const file of [
      'src/renderer/src/components/layout/ConversationRows.tsx',
      'src/renderer/src/components/layout/ProjectSidebarList.tsx',
      'src/renderer/src/components/chat/MessageGroup.tsx'
    ]) {
      const src = read(file)
      expect(src, file).toContain("from '../common/hover-card'")
      expect(src, file).toContain('styles={hoverCardStyles(')
      // 旧的裸 maxWidth 写法不许回来（回来 = 该面板退回近黑气泡）。
      expect(src, file).not.toContain('styles={{ root: { maxWidth')
    }
  })

  it('the muted label rung works on both grounds', () => {
    // 标签只靠 opacity 调暗，不写死颜色——这是它同时适配白卡与深卡的唯一
    // 前提；改回 --pm-text-muted 之类在深色下会掉到 3:1 附近。
    expect(read('src/renderer/src/components/layout/sidebar-info-panel.tsx')).toContain('opacity: 0.72')
    expect(read('src/renderer/src/components/chat/MessageGroup.tsx')).toContain('panelLabel: React.CSSProperties = { opacity: 0.72 }')
  })
})
