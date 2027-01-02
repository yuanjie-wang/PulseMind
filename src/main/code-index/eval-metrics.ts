// ── code_index 对照评测的纯计分口径（2027-01-02 第六刀）──
//
// 目标不是模拟真实 LLM tokenizer，而是给「一次 explore vs grep+read 多步」
// 一个可复现、可单测的对照：文件/符号召回 + 模型可见文本字符数 + 操作数。
// token 仅按 chars/4 粗估（只用于比较相对量级，不宣称计费口径）。
//
// 契约：任务 expectedFiles 用项目相对路径（/ 分隔），expectedSymbols 是标识符；
// 符号命中按词边界匹配（open 不命中 openFile），也接受结果 symbols 列表精确名。

import type { CodeGraphResult } from '../../shared/types/code-graph'

export interface CodeIndexEvalTask {
  id: string
  /** 传给 code_index explore 的自然语言/符号查询串 */
  query: string
  expectedFiles: string[]
  expectedSymbols: string[]
  /** grep 基线用的正则/词；缺省用 expectedSymbols（再缺省用 query） */
  grep?: string[]
  /** grep 后完整 read 的候选文件上限（缺省 3） */
  baselineMaxFiles?: number
}

export interface EvalCoverage {
  filesHit: string[]
  filesMissed: string[]
  symbolsHit: string[]
  symbolsMissed: string[]
  fileRecall: number
  symbolRecall: number
}

export interface EvalMeasurement {
  mode: 'explore' | 'baseline'
  ops: number
  elapsedMs: number
  chars: number
  estTokens: number
  lines: number
  fileCount: number
  blockCount: number
  symbolCount: number
  coverage: EvalCoverage
}

function normSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function pathMatchesExpected(path: string, expected: string): boolean {
  const p = normSlashes(path)
  const e = normSlashes(expected)
  return p === e || p.endsWith(`/${e}`)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function containsSymbol(text: string, symbol: string): boolean {
  if (!symbol) return false
  return new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`).test(text)
}

export function evaluateCoverage(
  input: { paths: string[]; symbols?: string[]; text: string },
  task: Pick<CodeIndexEvalTask, 'expectedFiles' | 'expectedSymbols'>,
): EvalCoverage {
  const filesHit = task.expectedFiles.filter((exp) => input.paths.some((p) => pathMatchesExpected(p, exp)))
  const filesMissed = task.expectedFiles.filter((exp) => !filesHit.includes(exp))
  const symbolsHit = task.expectedSymbols.filter(
    (sym) => (input.symbols?.includes(sym) ?? false) || containsSymbol(input.text, sym),
  )
  const symbolsMissed = task.expectedSymbols.filter((sym) => !symbolsHit.includes(sym))
  return {
    filesHit,
    filesMissed,
    symbolsHit,
    symbolsMissed,
    fileRecall: task.expectedFiles.length === 0 ? 1 : filesHit.length / task.expectedFiles.length,
    symbolRecall: task.expectedSymbols.length === 0 ? 1 : symbolsHit.length / task.expectedSymbols.length,
  }
}

/** 与 executor 的 explore 文本形态对齐（N<tab>line + 路径头 + links/dependents/
 *  notes）——评测量的是模型实际会看到的字符量。executor 的多 workspace 合并
 *  在单根项目下与这里同形。 */
export function renderExploreText(result: CodeGraphResult): string {
  const files = result.explore?.files ?? []
  const links = result.explore?.links ?? []
  const dependents = result.explore?.dependents ?? []
  const out: string[] = [`explore \`${result.symbol}\` — ${files.length} file(s), ${result.total} symbol(s):`]
  for (const f of files) {
    for (const b of f.blocks) {
      out.push('', `── ${f.path}:${b.startLine}-${b.endLine}  [${f.symbols.join(', ')}]`)
      const srcLines = b.text.split('\n')
      for (let i = 0; i < srcLines.length; i++) out.push(`${b.startLine + i}\t${srcLines[i]}`)
    }
  }
  if (links.length > 0) {
    out.push('', 'Links among shown symbols:')
    for (const l of links) {
      out.push(
        `${l.relation}\t${l.from}${l.fromContainer ? ` (${l.fromContainer})` : ''} -> ${l.to}\t${l.fromPath}:${l.fromLine}${l.resolved ? '' : ' (unresolved candidate)'}`,
      )
    }
  }
  if (dependents.length > 0) {
    out.push('', 'Dependents:')
    for (const d of dependents) {
      out.push(`${d.name}: ${d.count} caller(s)${d.callers.length > 0 ? ` — ${d.callers.join(', ')}` : ''}`)
    }
  }
  if (files.length === 0) out.push('', 'No indexed source matched — try symbol or file names from the question.')
  if (result.note) out.push('', result.note)
  return out.join('\n')
}

export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4)
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length
}

export function measureExplore(task: CodeIndexEvalTask, result: CodeGraphResult, elapsedMs: number): EvalMeasurement {
  const files = result.explore?.files ?? []
  const text = renderExploreText(result)
  const paths = files.map((f) => f.path)
  const symbols = files.flatMap((f) => f.symbols)
  const blocks = files.reduce((n, f) => n + f.blocks.length, 0)
  const coverage = evaluateCoverage({ paths, symbols, text }, task)
  return {
    mode: 'explore',
    ops: 1,
    elapsedMs,
    chars: text.length,
    estTokens: estimateTokens(text.length),
    lines: lineCount(text),
    fileCount: files.length,
    blockCount: blocks,
    symbolCount: symbols.length,
    coverage,
  }
}

export interface BaselineInput {
  rgText: string
  matchedFiles: string[]
  readFiles: Array<{ path: string; text: string }>
  elapsedMs: number
}

export function measureBaseline(task: CodeIndexEvalTask, input: BaselineInput): EvalMeasurement {
  const text = [input.rgText, ...input.readFiles.map((f) => f.text)].join('\n')
  const coverage = evaluateCoverage({ paths: input.matchedFiles, text }, task)
  const readChars = input.readFiles.reduce((n, f) => n + f.text.length, 0)
  const chars = input.rgText.length + readChars
  return {
    mode: 'baseline',
    ops: 1 + input.readFiles.length,
    elapsedMs: input.elapsedMs,
    chars,
    estTokens: estimateTokens(chars),
    lines: lineCount(text),
    fileCount: input.matchedFiles.length,
    blockCount: input.readFiles.length,
    symbolCount: 0,
    coverage,
  }
}
