// ── markdown 字数（状态栏，2026-12-31 快赢包）──
// 「字数」按常见中文编辑器口径：每个 CJK 字 = 1，连续拉丁/数字词 = 1。
// 只计内容，markdown 语法标记（#、**、列表符、围栏、链接 URL、表格竖线、
// HTML 标签、frontmatter）不计入。

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g

export function countMarkdownWords(text: string): number {
  if (!text) return 0
  let s = text.replace(/^\uFEFF/, '')
  // YAML frontmatter（仅文首）
  s = s.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
  // 围栏起止行（``` / ~~~，保留代码内容）
  s = s.replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, '')
  // 图片：保留 alt；链接：保留文字；引用链接定义行整行去掉
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  s = s.replace(/^[ \t]*\[[^\]]+\]:[^\n]*$/gm, '')
  // 自动链接 / HTML 标签 / 注释
  s = s.replace(/<[^>]+>/g, ' ')
  // 分隔线行
  s = s.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
  // 表格对齐分隔行（| --- | :---: |）
  s = s.replace(/^[ \t]*\|?[ \t:|-]*-[ \t:|-]*\|?[ \t]*$/gm, (line) => (line.includes('-') ? '' : line))
  // 标题 / 引用 / 列表标记
  s = s.replace(/^[ \t]{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])[ \t]+/gm, '')
  // 强调、行内代码、删除线、表格竖线
  s = s.replace(/[*_~`]+/g, '')
  s = s.replace(/\|/g, ' ')
  // markdown 反斜杠转义（保留被转义字符）
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1')

  const cjk = s.match(CJK_CHAR_RE)?.length ?? 0
  const latin = s.match(LATIN_WORD_RE)?.length ?? 0
  return cjk + latin
}
