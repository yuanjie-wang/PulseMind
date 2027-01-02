// ── 滚动条宽度变量 --pm-scrollbar-gutter（2026-12-30）──
// 全局滚动条是 scrollbar-width: thin 的经典细条（index.html 的红线：不许
// ::-webkit-scrollbar），它占据布局宽度——转写滚动容器一溢出，内容列的
// `margin: 0 auto` 中轴就左移半个滚动条宽。浮动 Composer 不在那个容器里
// （ChatBody 的 fragment 直挂，见 ChatBody 的共轴包装），想与消息列共轴
// 就必须预留同样的宽度，而 CSS 拿不到 thin 的实际像素值（平台相关），
// 所以启动时量一次，写成根元素上的 CSS 变量给 calc() 消费。
//
// 量法是经典探针：离屏 overflow:scroll 的 div，offsetWidth − clientWidth
// 即滚动条宽。overlay 滚动条环境量出 0——scrollbar-gutter: stable 在
// overlay 下同样不预留，两个消费方天然一致，不需要任何分支。
//
// 约定（钉在 tests/composer-alignment.test.ts）：变量只服务「与转写列共轴」
// 的盒子——ChatBody 的 COLUMN_ALIGNED_WIDTH 消费它，三个滚动容器
// （transcript / 两处 welcome region）配 scrollbar-gutter: stable。新增
// 浮动 Composer 宿主或改 CHAT_SCROLLER_EDGE_GAP 时两边必须同进退。
let installed = false

/** 启动时调用一次（main.tsx，React 挂载前）。量出的宽度写入
 *  documentElement 的 `--pm-scrollbar-gutter`；量不出（无 body / overlay）
 *  落 0px——宁窄勿偏，0 与 overlay 下 stable 的行为自洽。 */
export function installScrollbarGutter(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:absolute;top:-9999px;left:-9999px;width:120px;height:60px;' + 'overflow:scroll;scrollbar-width:thin;visibility:hidden;pointer-events:none;'
  document.body.appendChild(probe)
  const width = Math.max(0, probe.offsetWidth - probe.clientWidth)
  probe.remove()
  document.documentElement.style.setProperty('--pm-scrollbar-gutter', `${width}px`)
}
