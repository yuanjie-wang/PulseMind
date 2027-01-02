// ── 主进程内的技能变更通知（2026-12-31，扫描/开关立即生效）──
// 引擎在主进程，mcp-cache 的 skillPrefs 缓存（matchSkills 的关键词自动激活
// 读它）只在启动时 fetch 一次，之后靠 host.onSkillsChanged 回调刷新；mainHost
// 此前把它实现成 no-op，于是扫描补的词/开关改的状态要到重启才进上下文。
// 渲染端还有 SKILLS_CHANGED IPC 广播，主进程这一半用这个无依赖小总线补上。

const listeners = new Set<() => void>()

export function subscribeMainSkillsChanged(callback: () => void): () => void {
  listeners.add(callback)
  return () => {
    listeners.delete(callback)
  }
}

export function notifyMainSkillsChanged(): void {
  for (const callback of [...listeners]) {
    try {
      callback()
    } catch (err) {
      console.warn('[skills] change listener failed:', err)
    }
  }
}
