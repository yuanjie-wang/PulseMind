// ── 代码符号索引：gitignore 帧匹配（2027-01-02 第五刀：嵌套 .gitignore）──
//
// scanner（异步 fs/promises）与 watcher（同步 stat/readFile mtime 缓存）各自
// 读盘，但规则语义必须同源：每个 .gitignore 是一帧，按 root → 深层顺序叠加，
// 深层帧能覆盖浅层帧（`!keep.log` 反转父级 `*.log`）。纯函数无 fs，单测直测。

import ignore from 'ignore'

export interface IgnoreFrame {
  /** 相对项目根的目录（根 = ''；嵌套 = 'packages/a'），该帧规则相对此目录解释 */
  baseRel: string
  matcher: ReturnType<typeof ignore>
}

/** 把一份 .gitignore 文本变成一帧；规则非法/空文本返回 null（不拦）。 */
export function makeIgnoreFrame(baseRel: string, text: string): IgnoreFrame | null {
  if (text.trim().length === 0) return null
  try {
    const matcher = ignore()
    matcher.add(text)
    return { baseRel: baseRel.replace(/\\/g, '/').replace(/\/+$/, ''), matcher }
  } catch {
    return null
  }
}

/** 按帧序判定 rel 是否被忽略。rel 为项目相对路径（/ 分隔）。 */
export function isIgnoredByFrames(frames: IgnoreFrame[], rel: string, isDir = false): boolean {
  const norm = rel.replace(/\\/g, '/')
  let ignored = false
  for (const frame of frames) {
    let sub = norm
    if (frame.baseRel) {
      if (norm === frame.baseRel) continue
      if (!norm.startsWith(`${frame.baseRel}/`)) continue
      sub = norm.slice(frame.baseRel.length + 1)
    }
    if (!sub) continue
    const candidate = isDir ? `${sub.replace(/\/+$/, '')}/` : sub
    try {
      const verdict = frame.matcher.test(candidate)
      if (verdict.ignored) ignored = true
      else if (verdict.unignored) ignored = false
    } catch {
      // 规则与路径不兼容时按不忽略处理
    }
  }
  return ignored
}
