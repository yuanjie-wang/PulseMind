// ── Welcome 玻璃卡面（2026-12-18 user「灰色圆角卡片改成玻璃质感」）──
// Composer 十期配方的卡面版：近全透玻璃（--pm-card-glass，0.1）+ blur(12px)
// + soft 阴影，无边框（user 同日裁定）；Windows 实底降级（--pm-elevated，
// 同 Composer/BrowserTaskPanel 的平台判定）。输入面（composer/URL 输入框）
// 不走这里——它们留在 --pm-elevated-glass 0.85 的可读玻璃上，见 palette 的
// 分家注释。
import type React from 'react'

// 平台探测走模块级共享 promise——welcome 三卡 + 骨架卡 + browser 历史卡 +
// 项目卡（所有实例）一个 IPC 会话只发一次；探测未返回按磨砂渲染（fail-open，
// 与 BrowserTaskPanel 的注释同向）。
let platformWin: Promise<boolean> | null = null
export function isWindows(): Promise<boolean> {
  platformWin ??= window.electronAPI
    .getPlatformInfo()
    .then((info) => info.platform === 'win32')
    .catch(() => false)
  return platformWin
}

export function glassSurface(isWin: boolean): React.CSSProperties {
  return {
    background: isWin ? 'var(--pm-elevated)' : 'var(--pm-card-glass)',
    backdropFilter: isWin ? undefined : 'blur(12px)',
    WebkitBackdropFilter: isWin ? undefined : 'blur(12px)',
    boxShadow: 'var(--pm-shadow-soft)',
  }
}
