// ── 浏览器任务空态里的「页名」──
// 零消息的浏览器任务容器没有可提炼的标题（auto-title 不参与），开场白要指
// 名道姓就只能读 pane 快照：标题先到就用标题，标题未落（SPA 首帧、about:blank）
// 就退回域名，两者都没有就返回 null——调用方据此显示「正在打开」，而不是编
// 一个名字。

/** 浏览器任务容器会话标题的长度上限（侧栏一行短标题，不是地址栏）。 */
export const BROWSER_TASK_TITLE_MAX_CHARS = 32

/** URL → 会话标题：去 scheme / www. 与尾斜杠后按字符上限截断（超长补 …）。
 *  容器创建时还没有页面标题可读，标题不能直接塞整条 URL——长地址会把侧栏
 *  撑成一行乱码且再也读不出站点。空串原样返回，调用方负责回落。 */
export function browserTaskTitleFromUrl(url: string | null | undefined, maxChars = BROWSER_TASK_TITLE_MAX_CHARS): string {
  const raw = (url ?? '').trim()
  if (!raw) return ''
  let readable = raw.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '')
  if (!readable) readable = raw
  const limit = Math.max(2, Math.floor(maxChars))
  const chars = Array.from(readable)
  if (chars.length <= limit) return readable
  return `${chars.slice(0, limit - 1).join('')}…`
}

/** 标题 → 域名（去 www.）→ null。about:blank / 空串都落到 null。 */
export function browserTaskDisplayName(title: string | null | undefined, url: string | null | undefined): string | null {
  const heading = (title ?? '').trim()
  // 新页签的 guest title 就是字面量 "about:blank"，与空标题同义（不展示给用户）。
  if (heading && heading !== 'about:blank') return heading
  const raw = (url ?? '').trim()
  if (!raw) return null
  try {
    const host = new URL(raw).hostname.replace(/^www\./, '')
    return host || null
  } catch {
    return null
  }
}
