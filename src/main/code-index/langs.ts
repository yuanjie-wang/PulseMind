// ── 代码符号索引：语言注册表（2026-12-31 第一刀）──
//
// 扩展名 → @lezer 解析器。语法引擎与渲染端 CodeMirror 同款（@codemirror/lang-*
// 就是这些包的薄包装），主进程经 esbuild 内联（devDep 不在 build.js 的
// EXTERNAL 名单——marked/highlight.js 同款先例），打包零改动。
//
// 关键机制：@lezer/javascript 的 TypeScript/JSX 变体走 **dialect**（与
// @codemirror/lang-javascript 的 typescriptLanguage 同款
// `configure({ dialect: 'ts' })`）——`{typescript: true}` 不是它的 API。
//
// 精度定位：语法级。无类型推断，跳转/引用都是名字级 + import 定向。

import type { Parser } from '@lezer/common'
import { parser as jsParser } from '@lezer/javascript'
import { parser as javaParser } from '@lezer/java'
import { parser as pyParser } from '@lezer/python'
import { parser as goParser } from '@lezer/go'
import { parser as rsParser } from '@lezer/rust'
import { parser as cppParser } from '@lezer/cpp'
import type { CodeIndexLang } from '../../shared/types/code-index'

/** 扩展名（小写、含点）→ 语言。顺序敏感：.ts 必须先于 .js 判定无关，但
 *  .tsx/.mts/.cts 这类双字母扩展要精确匹配而不是 startsWith。 */
const EXT_MAP: Record<string, CodeIndexLang> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.java': 'java',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'cpp',
  '.h': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
}

export function langForPath(path: string): CodeIndexLang | null {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return null
  return EXT_MAP[path.slice(dot).toLowerCase()] ?? null
}

/** 所有受支持扩展名的并集（scanner 的文件过滤用）。 */
export const SUPPORTED_EXTS = new Set(Object.keys(EXT_MAP))

const tsParser = jsParser.configure({ dialect: 'ts' })
const tsxParser = jsParser.configure({ dialect: 'ts jsx' })
const jsxParser = jsParser.configure({ dialect: 'jsx' })

/** 语言 → 解析器。 */
export function parserFor(lang: CodeIndexLang): Parser {
  switch (lang) {
    case 'typescript':
      return tsParser
    case 'tsx':
      return tsxParser
    case 'javascript':
      // .jsx 与 .js/.mjs/.cjs 共用 javascript 条目；jsx dialect 对无 JSX 的
      // 文件无害（JSX 产生式只在 < 标签语法处介入），统一用 jsx 变体省一张表。
      return jsxParser
    case 'java':
      return javaParser
    case 'python':
      return pyParser
    case 'go':
      return goParser
    case 'rust':
      return rsParser
    case 'cpp':
      return cppParser
  }
}
