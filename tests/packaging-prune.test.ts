// 打包侧三包冗余构建产物裁剪（2026-12-03，0.5.3 收尾）。
//
// 背景：docx 9.16.2 的 dist 从 4.2M 涨到 20M —— 除根入口外新增 9 个子路径
// 入口（./html ./math ./charts ./layout ./macros ./shapes ./watermarks
// ./bibliography ./embedded-files），每个入口都带 mjs / iife.js / cjs /
// umd.cjs 四套完整构建。PulseMind 只 `from 'docx'` 根入口，其余全是死重量。
// exceljs 的 dist/ 只被 Vite 渲染端（browser 字段）与探针脚本在构建期读，
// 主进程的 `require('exceljs')` / `await import('exceljs')` 一律走
// excel.js → lib/；pptxgenjs 主进程走 exports.require →
// dist/pptxgen.cjs.js，另三份是浏览器/UMD/压缩形态。
//
// 红线：这是纯 electron-builder 打包排除 —— 不动 dependencies、不用 npm
// overrides（archiver-utils 族的教训见 packed-node-modules.test.ts：Go 树读
// 磁盘物理 package.json，overrides 对它不可见）。node_modules 的 files 匹配
// 器只取否定模式（getNodeModuleFileMatcher「grab only excludes」），所以每个
// 排除项必须是显式 `!` glob，且不能指望「正向再包含」回来。
//
// 本测试用 minimatch（electron-builder 同一引擎）模拟 asar 侧的取舍，钉四件事：
// (1) 排除模式逐条在 build.files 里（被删=红）；
// (2) 每个包的运行期入口存在、非空、且不被任何 `!` 命中 —— 主进程 CJS
//     require 与 await import 都只认这一份；
// (3) 每个包保留下来的 JS 恰是预期的那几份（docx 升级/新增子路径时自动红）；
// (4) 源码没有 import 任何被排除的路径（Vite 构建期能读盘，主进程运行时只能
//     认 asar 内文件；一句 `import 'docx/html'` 就会在装机后 MODULE_NOT_FOUND）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { minimatch } from 'minimatch'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), 'utf-8'))
const readText = (rel: string) => readFileSync(join(ROOT, rel), 'utf-8')

const FILES: string[] = readJson('package.json').build.files
const EXCLUDES = FILES.filter((p) => p.startsWith('!')).map((p) => p.slice(1))

/** asar 内的相对路径（'/' 分隔，带 node_modules 前缀）是否被某条 `!` 命中。 */
function excluded(rel: string): boolean {
  return EXCLUDES.some((pattern) => minimatch(rel, pattern))
}

/** 包内相对路径 → asar 路径（节点 resolve 语义只归一 './'，不跨出包根）。 */
const appPath = (name: string, rel: string) => posix.normalize(`node_modules/${name}/${rel}`)

/** `require(name)`（Node 20 = Electron 33）真正命中的 CJS 入口。 */
function runtimeEntry(name: string): string {
  const pkg = readJson(`node_modules/${name}/package.json`)
  const exp = pkg.exports
  const root = exp && typeof exp === 'object' ? (exp['.'] ?? exp) : exp
  const req = root && typeof root === 'object' ? root.require : undefined
  const rel = typeof req === 'string' ? req : typeof req?.default === 'string' ? req.default : pkg.main
  if (typeof rel !== 'string' || !rel) throw new Error(`${name}: no runtime entry`)
  return appPath(name, rel)
}

/** 递归列出 dist 下的 JS 文件（包内相对路径），再按 build.files 过滤。 */
function keptJs(name: string, dir: string): string[] {
  const out: string[] = []
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const nextRel = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(join(abs, entry.name), nextRel)
      else if (/\.(?:cjs|mjs|js)$/.test(entry.name)) out.push(nextRel)
    }
  }
  walk(join(ROOT, 'node_modules', name, dir), dir)
  return out.filter((rel) => !excluded(appPath(name, rel))).sort()
}

function walkSource(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) walkSource(rel, out)
    else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) out.push(rel)
  }
  return out
}

describe('build.files prunes the office bundle copies', () => {
  it('declares every exclusion as an explicit negation', () => {
    // 匹配器只读否定模式 —— 少一条就是一份整包构建进 asar，且没有任何正向
    // 模式能把它救回来。这里逐条钉住，改名/删行即红。
    expect(FILES).toContain('!node_modules/exceljs/dist/**')
    for (const pattern of [
      '!node_modules/docx/dist/*.mjs',
      '!node_modules/docx/dist/*.iife.js',
      '!node_modules/docx/dist/*.d.ts',
      '!node_modules/docx/dist/*.d.cts',
      '!node_modules/docx/dist/{bibliography,charts,embedded-files,html,layout,macros,math,shapes,watermarks}.cjs',
      '!node_modules/docx/dist/{bibliography,charts,embedded-files,html,layout,macros,math,shapes,watermarks}.umd.cjs',
    ]) {
      expect(FILES).toContain(pattern)
    }
    for (const pattern of [
      '!node_modules/pptxgenjs/dist/pptxgen.es.js',
      '!node_modules/pptxgenjs/dist/pptxgen.bundle.js',
      '!node_modules/pptxgenjs/dist/pptxgen.min.js',
    ]) {
      expect(FILES).toContain(pattern)
    }
  })

  it('keeps every runtime entry present, non-empty and unexcluded', () => {
    expect(runtimeEntry('docx')).toBe('node_modules/docx/dist/index.cjs')
    expect(runtimeEntry('exceljs')).toBe('node_modules/exceljs/excel.js')
    expect(runtimeEntry('pptxgenjs')).toBe('node_modules/pptxgenjs/dist/pptxgen.cjs.js')

    const entries = [
      runtimeEntry('docx'),
      // docx 的 "main" 是 umd 兜底：解析器忽略 exports 时 require 落到这里，
      // 少它 = 某些运行环境下一启动就 MODULE_NOT_FOUND。
      appPath('docx', readJson('node_modules/docx/package.json').main),
      runtimeEntry('exceljs'),
      runtimeEntry('pptxgenjs'),
    ]
    for (const rel of entries) {
      expect(existsSync(join(ROOT, rel))).toBe(true)
      expect(statSync(join(ROOT, rel)).size).toBeGreaterThan(0)
      expect(excluded(rel)).toBe(false)
    }
  })

  it('excludes every docx subpath build (the app never imports them)', () => {
    const exp = readJson('node_modules/docx/package.json').exports
    const subpaths = Object.keys(exp).filter((key) => key !== '.')
    // 9 个子路径入口 —— docx 升级新增入口时，brace 列表没跟上就红。
    expect(subpaths.sort()).toEqual(['./bibliography', './charts', './embedded-files', './html', './layout', './macros', './math', './shapes', './watermarks'])
    for (const key of subpaths) {
      for (const condition of ['import', 'require']) {
        const rel = exp[key][condition]?.default
        expect(rel, `${key} ${condition}`).toBeTruthy()
        expect(excluded(appPath('docx', rel)), `${key} ${rel}`).toBe(true)
      }
    }
  })

  it('ships exactly the runtime JS left in each dist', () => {
    // docx：根入口 CJS + umd 兜底；mjs/iife/子路径/类型声明全部排除。
    expect(keptJs('docx', 'dist')).toEqual(['dist/index.cjs', 'dist/index.umd.cjs'])
    // pptxgenjs：CJS 构建（exports.require）一份；es/bundle/min 都是浏览器形态。
    expect(keptJs('pptxgenjs', 'dist')).toEqual(['dist/pptxgen.cjs.js'])
    // exceljs：dist 整棵（含 es5/ 的第二种 nodejs 构建）只服务 Vite 构建期，
    // 主进程走 excel.js → lib/，asar 里不该有任何 dist/*.js。
    expect(keptJs('exceljs', 'dist')).toEqual([])
  })

  it('no shipped source imports an excluded specifier', () => {
    // 显式路径 import 会绕过 package.json 入口，在装机后指向 asar 里不存在
    // 的文件；构建期（Vite/esbuild 读磁盘）不会报，只有运行期炸。
    const banned = [
      /['"]exceljs\/dist\//,
      /['"]pptxgenjs\/dist\//,
      /['"]docx\/dist\//,
      /['"]docx\/(?:bibliography|charts|embedded-files|html|layout|macros|math|shapes|watermarks)(?:['"/])/,
    ]
    const offenders = walkSource('src').flatMap((rel) =>
      readText(rel)
        .split('\n')
        .map((line, i) => ({ rel, line: i + 1, text: line }))
        .filter(({ text }) => banned.some((re) => re.test(text)))
        .map(({ rel: file, line, text }) => `${file}:${line} ${text.trim()}`),
    )
    expect(offenders).toEqual([])
  })
})
