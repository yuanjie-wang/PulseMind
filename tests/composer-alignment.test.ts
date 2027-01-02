// ── 转写列 ↔ 输入区共轴契约（2026-12-30，user「输入区看着偏右」）──
// 病灶：浮动 Composer 的定位链到 InputArea 自己的 relative wrapper（面板全宽），
// 消息列却在滚动容器的内容盒（右让 CHAT_SCROLLER_EDGE_GAP=6 边缘隙 + thin
// 滚动条宽）里 `margin: 0 auto`——输入框恒偏右 (6+滚动条)/2 ≈ 7px，且滚动条
// 出现瞬间消息列还会横跳半个滚动条宽。修法三件套必须同进退：
//   ① 滚动容器 `scrollbar-gutter: stable`（滚动条宽度恒定保留，中轴不跳）；
//   ② 启动量宽写 `--pm-scrollbar-gutter`（utils/scrollbar-gutter.ts）；
//   ③ Composer 侧按同一保留量收宽（ChatBody.COLUMN_ALIGNED_WIDTH）。
// 本文件钉三件套的存在与成对关系——单改任何一件都会重新偏轴。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const body = read('src/renderer/src/components/chat/ChatBody.tsx')
const view = read('src/renderer/src/components/layout/ChatView.tsx')
const composer = read('src/renderer/src/components/chat/Composer.tsx')
const main = read('src/renderer/src/main.tsx')
const util = read('src/renderer/src/utils/scrollbar-gutter.ts')

describe('scrollbar-gutter 变量（量宽臂）', () => {
  it('探针量法：overflow:scroll 的离屏 div，offsetWidth − clientWidth 写入根变量', () => {
    expect(util).toContain("setProperty('--pm-scrollbar-gutter'")
    expect(util).toContain('overflow:scroll;scrollbar-width:thin')
    expect(util).toContain('probe.offsetWidth - probe.clientWidth')
    // overlay 环境量出 0：宁窄勿偏（与 scrollbar-gutter: stable 在 overlay 下
    // 不预留的行为自洽），不允许负值/undefined 进 calc。
    expect(util).toContain('Math.max(0,')
    // 幂等门：启动只量一次
    expect(util).toContain('if (installed || typeof document === ')
  })

  it('main.tsx 在 React 挂载前接线（theme/菜单 install 同段）', () => {
    expect(main).toContain("import { installScrollbarGutter } from './utils/scrollbar-gutter'")
    expect(main).toContain('installScrollbarGutter()')
    const at = main.indexOf('installScrollbarGutter()')
    expect(at).toBeGreaterThan(main.indexOf('installEditableContextMenu()'))
    expect(at).toBeLessThan(main.indexOf('createRoot'))
  })
})

describe('COLUMN_ALIGNED_WIDTH（收宽臂）', () => {
  it('公式 = 100% − CHAT_SCROLLER_EDGE_GAP − var(--pm-scrollbar-gutter)，单一来源', () => {
    expect(body).toContain('export const COLUMN_ALIGNED_WIDTH')
    expect(body).toMatch(/calc\(100% - \$\{CHAT_SCROLLER_EDGE_GAP\}px - var\(--pm-scrollbar-gutter, 0px\)\)/)
    // ChatView 从 ChatBody 拿同一常量，不允许本地重写公式（两处漂移即偏轴）
    expect(view).toContain("import { ChatBody, CHAT_SCROLLER_EDGE_GAP, COLUMN_ALIGNED_WIDTH } from '../chat/ChatBody'")
    expect(view).not.toMatch(/calc\(100%[^)]*pm-scrollbar-gutter/)
  })

  it('浮动 Composer 挂在共轴包装里（transcript 形态唯一一处）', () => {
    const at = body.indexOf('<div data-pm-composer-align')
    expect(at).toBeGreaterThan(0)
    expect(body.slice(at, at + 120)).toContain('COLUMN_ALIGNED_WIDTH')
    // 包装包住 transcript 形态的 InputArea（welcome 形态是 inline、走包裹宽度）
    const close = body.indexOf('</div>', body.indexOf('onChangeApprovalMode={onChangeApprovalMode}', at))
    expect(close).toBeGreaterThan(at)
    expect(body.slice(at, close)).toContain('<InputArea')
    // composer root 本身不带不对称内缩——偏轴的补偿只发生在包装上
    expect(composer).toContain("padding: '12px 24px 24px'")
    expect(composer).not.toContain('pm-scrollbar-gutter')
  })

  it('welcome 两形态的输入框/引导卡包裹走同一宽度', () => {
    // ChatBody welcome 臂（composer + ApiKeyGuide 引导卡）与 ChatView welcome 臂
    expect(body.match(/width: COLUMN_ALIGNED_WIDTH/g)?.length).toBe(3)
    expect(view).toContain("style={{ flexShrink: 0, padding: '0 24px 16px', maxWidth: 1048, margin: '0 auto', width: COLUMN_ALIGNED_WIDTH }}")
    // 老的全宽写法退役：偏轴回归点
    expect(body).not.toContain("maxWidth: 1048, margin: '0 auto', width: '100%'")
    expect(view).not.toContain("maxWidth: 1048, margin: '0 auto', width: '100%'")
  })
})

describe('scrollbar-gutter: stable（保留臂）', () => {
  it('三个滚动容器都恒定保留：transcript + ChatBody welcome + ChatView welcome', () => {
    // transcript scroller：marginRight 与 gutter 同一个 style 对象（多行形态）
    expect(body).toMatch(/marginRight: CHAT_SCROLLER_EDGE_GAP,\n\s*scrollbarGutter: 'stable',/)
    // 两处 welcome region：同一行上的成对声明
    expect(body).toMatch(/marginRight: CHAT_SCROLLER_EDGE_GAP, scrollbarGutter: 'stable'/)
    expect(view).toMatch(/marginRight: CHAT_SCROLLER_EDGE_GAP, scrollbarGutter: 'stable'/)
  })

  it('其余滚动容器不被误伤（welcome region 之外的 scroller 不带 stable）', () => {
    // TranscriptView 的复用宿主（routine/form-assist/tool-studio）本轮不动：
    // 那些面板的 inline composer 与内容同容器，本就共轴。
    expect(read('src/renderer/src/components/chat/TranscriptView.tsx')).not.toMatch(/scrollbarGutter/)
  })
})
