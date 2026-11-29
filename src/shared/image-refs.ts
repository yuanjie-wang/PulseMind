/**
 * 图片附件的显示去重（PLAN-0.5.3 二，2026-11-28 user 实报：「消息气泡会出现
 * 文件引用框和图片预览两个组件，有点重复」）。
 *
 * `buildMessage` 把每个附件（图片也走这条）拼成 `[file:路径]` 文本——它是非
 * vision 模型的读图回落（ocr/read），落库与请求体都必须保留。同一条消息里的
 * ImageBlock 已经渲染成图片预览后，同一路径的 chip 就是同一附件的第二张脸；
 * 这个函数只在**显示侧**剥掉与图片块同路径的标记，存储文本、wire、DB 一字不动。
 *
 * 只做字面匹配：两侧路径都来自 selectedFiles（同一条数组），且 `]`/`|` 在附件
 * 入口就被拒（chip 解析器把 `]` 当结束符、`|` 当分隔符）——路径里不可能出现
 * 标记语法，也就不需要正则转义。整行只剩被剥标记时连行一起丢：refs 块由
 * `buildMessage` 用 `\n` 逐行拼在正文前，留下空行就是气泡顶部多出的一段空白。
 */
export function stripImageFileRefs(text: string, imagePaths: readonly string[]): string {
  const paths = imagePaths.filter((p) => p.length > 0)
  if (paths.length === 0) return text
  const markers = paths.map((path) => `[file:${path}]`)
  const kept: string[] = []
  for (const line of text.split('\n')) {
    let next = line
    for (const marker of markers) {
      if (next.includes(marker)) next = next.split(marker).join('')
    }
    if (next !== line && next.trim() === '') continue
    kept.push(next)
  }
  // refs 固定在正文之前：剥完后头尾的空行是拼接符的残留，不是用户的排版。
  return kept.join('\n').replace(/^\n+/, '').replace(/\n+$/, '')
}