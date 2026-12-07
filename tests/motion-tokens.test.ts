// ── Motion tokens and the toast policy (2026-12-07) ──
// 渲染端此前有 82 条内联过渡、11 种时长（90–600ms）和一条自定义缓动；antd
// 自己又是一套（0.1/0.2/0.3s 配四种曲线，Modal 的 zoom 从 scale(0.2) 起步）。
// tokens.ts 的 MOTION / EASE 是唯一的节拍，antd 的 motion token 吃同一份值。
// keyframe 名带哈希覆盖不了，所以 Modal 的缩放起点改在稳定的 motion 类上
// （theme/motion.ts）。Toast 则是另一处裸默认：没有 maxCount（重试循环会一
// 路往下叠）、top: 8 压着 56px 的标题栏。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EASE, MESSAGE_CONFIG, MOTION, buildAntdTheme } from '../src/renderer/src/theme/tokens'
import { MODAL_ZOOM_FROM, buildMotionCss } from '../src/renderer/src/theme/motion'
import { TITLE_BAR_HEIGHT } from '../src/shared/window-chrome'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('motion tokens', () => {
  it('a three-step duration ladder and one curve', () => {
    expect(Object.keys(MOTION)).toEqual(['fast', 'base', 'slow'])
    const seconds = Object.values(MOTION).map((value) => {
      expect(value).toMatch(/^\d+\.\d+s$/)
      return Number.parseFloat(value)
    })
    expect(seconds[0]).toBeLessThan(seconds[1])
    expect(seconds[1]).toBeLessThan(seconds[2])
    // 一条三值锚点的缓动曲线：不是关键字，也不是 antd 的四种曲线之一。
    expect(EASE).toMatch(/^cubic-bezier\([\d.]+, [\d.]+, [\d.]+, [\d.]+\)$/)
  })

  it('antd\'s motion tokens carry the same values in both themes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const { token } = buildAntdTheme(mode)
      expect(token, mode).toMatchObject({
        motionDurationFast: MOTION.fast,
        motionDurationMid: MOTION.base,
        motionDurationSlow: MOTION.slow,
        motionEaseOut: EASE,
        motionEaseOutCirc: EASE,
        motionEaseOutQuint: EASE,
        motionEaseInOut: EASE,
        motionEaseInOutCirc: EASE,
      })
    }
  })
})

describe('modal zoom', () => {
  const css = buildMotionCss()

  it('starts where the app\'s own lightbox starts', () => {
    // chat/motion.tsx 的灯箱缩放——同一个「落定」手势，不各弹各的。
    const lightbox = /pm-lightbox-in \{ from \{ opacity: 0; transform: scale\(([\d.]+)\); \} \}/.exec(
      read('src/renderer/src/components/chat/motion.tsx'),
    )?.[1]
    expect(Number(lightbox)).toBe(MODAL_ZOOM_FROM)
    expect(MODAL_ZOOM_FROM).toBeGreaterThan(0.9)
    expect(MODAL_ZOOM_FROM).toBeLessThan(1)
  })

  it('overrides by motion CLASS — the keyframe names carry a per-registration hash', () => {
    expect(css).toContain(`from { transform: scale(${MODAL_ZOOM_FROM}); opacity: 0; }`)
    expect(css).toContain(':root .ant-zoom-appear.ant-zoom-appear-active')
    expect(css).toContain(':root .ant-zoom-enter.ant-zoom-enter-active')
    expect(css).toContain(':root .ant-zoom-leave.ant-zoom-leave-active')
    expect(css).toContain('animation-name: pm-ant-zoom-in;')
    expect(css).toContain('animation-name: pm-ant-zoom-out;')
    // 负扫：按 keyframe 名覆盖（cssinjs 会加哈希前缀）是一条静默失效的路。
    expect(css).not.toMatch(/antZoom/)
    // Dropdown / Popover / Tooltip 的 zoom-big 起点已是 0.8，不是对话框落定，不动。
    expect(css).not.toContain('zoom-big')
  })

  it('is installed before React mounts, right after the theme variables', () => {
    const main = read('src/renderer/src/main.tsx')
    const vars = main.indexOf('installThemeVars()')
    const sheet = main.indexOf('installMotionSheet()')
    const mount = main.indexOf('ReactDOM.createRoot')
    expect(vars).toBeGreaterThan(0)
    expect(vars).toBeLessThan(sheet)
    expect(sheet).toBeLessThan(mount)
    expect(main).toContain("import { installMotionSheet } from './theme/motion'")
  })
})

describe('toast policy', () => {
  it('caps the stack and sits just under the title bar', () => {
    expect(MESSAGE_CONFIG.maxCount).toBe(3)
    expect(MESSAGE_CONFIG.duration).toBe(3)
    // top: 8 会压在 56px 标题栏的居中标题上；标题栏下方 8px 起。
    expect(MESSAGE_CONFIG.top).toBe(TITLE_BAR_HEIGHT + 8)
  })

  it('rides on EVERY <AntdApp> — useApp() only ever sees the nearest one', () => {
    const renderer = join(ROOT, 'src/renderer/src')
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        return statSync(path).isDirectory() ? walk(path) : /\.tsx$/.test(name) ? [path] : []
      })
    // 块注释一并剥掉：notify.tsx 的头注里就有字面 <AntdApp>（文档，不是标签）。
    const stripComments = (src: string): string =>
      src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const withPolicy: string[] = []
    for (const file of walk(renderer)) {
      const tags = stripComments(readFileSync(file, 'utf8')).match(/<AntdApp\b[^>]*>/g) ?? []
      if (tags.length === 0) continue
      for (const tag of tags) expect(tag, file.slice(ROOT.length + 1)).toContain('message={MESSAGE_CONFIG}')
      withPolicy.push(file.slice(ROOT.length + 1))
    }
    // main.tsx（body 钩子的出口）、App.tsx、PopoutApp.tsx——少一个，toast 的行为就取决于调用方恰好渲染在哪。
    expect(withPolicy.sort()).toEqual([
      'src/renderer/src/App.tsx',
      'src/renderer/src/main.tsx',
      'src/renderer/src/popout/PopoutApp.tsx',
    ])
  })

  it('has no fork through antd\'s static message API', () => {
    // message.config() 改的是另一份全局实例，与 useApp() 的那份互不相干。
    const hit = ['App.tsx', 'main.tsx', 'popout/PopoutApp.tsx', 'utils/notify.tsx']
      .filter((rel) => /message\.config\(/.test(read(`src/renderer/src/${rel}`)))
    expect(hit).toEqual([])
  })
})
