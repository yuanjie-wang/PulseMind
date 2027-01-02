// ── 跨文件文本编辑落盘（2027-01-02 刀二）──
//
// 重命名 / 快速修复 / 自动导入的「其它文件」编辑由主进程应用：行/列契约
// （line 1-based、col 0-based UTF-16）→ 纯换算（shared/code-index/text-edits）→
// 走 svcWriteFile（沿用 guardFsTarget / 锁 / task-baseline / noteFileWrite
// 索引钩子，不绕写路径）。当前文件（编辑器草稿）的编辑由渲染端在自己的
// 文档上应用——未落盘草稿不会与盘文错位。

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ApplyEditsResult, TextEditFile } from '../../shared/types/code-index'
import { applyTextEditsToText } from '../../shared/code-index/text-edits'
import { isUnderRoot } from './scanner'
import { svcWriteFile } from '../services/file-ops'

/** 主进程落盘入口（IPC handler 调用）。只允许工作区根内路径。 */
export async function svcApplyTextEdits(root: string, files: TextEditFile[]): Promise<ApplyEditsResult> {
  const written: string[] = []
  if (!Array.isArray(files) || files.length === 0) return { ok: true, written }
  const rootResolved = resolve(root)
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || !Array.isArray(f.edits) || f.edits.length === 0) continue
    const abs = resolve(f.path)
    if (!isUnderRoot(rootResolved, abs)) {
      return { ok: false, written, error: `refused: path outside workspace (${f.path})` }
    }
    let text: string
    try {
      text = readFileSync(abs, 'utf-8')
    } catch (err) {
      return { ok: false, written, error: err instanceof Error ? err.message : `cannot read ${f.path}` }
    }
    const next = applyTextEditsToText(text, f.edits)
    if (next === text) continue
    const res = await svcWriteFile({ filePath: abs, content: next })
    if (!res.success) {
      return { ok: false, written, error: res.error ?? `write failed: ${f.path}` }
    }
    written.push(abs)
  }
  return { ok: true, written }
}
