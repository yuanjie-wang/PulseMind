// 设计阶梯门禁（2026-12-07，review_20261207 第二档「一致性」）
// 字号 / 圆角 / 主题 token / 图标 / 悬停标签五条硬规矩，全部以扫描落门——
// 退出码即门（工作节奏第 4 条），新增越阶字面量、幽灵 token、第二套图标库
// 或裸 title 图标钮都会在这里红。
//
// 扫描口径与历史裁定一致：CSS 变量以 **值** 为准（调色板锁的是 role 不是字
// 面量），阶梯锁的也是值——组件里写 `fontSize: 12` 还是 `FONT_SIZE.sm` 都行，
// 但值必须落在阶梯上。例外逐条列出并给理由，新增例外必须在本文件登记。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { FONT_SIZE, RADIUS } from '../src/renderer/src/theme/tokens'
import { PALETTE } from '../src/renderer/src/theme/palette'

const ROOT = join(__dirname, '..')
const SRC = join(ROOT, 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const rel = (p: string): string => relative(ROOT, p).replaceAll('\\', '/')

// ── 1. 阶梯本体 ──

describe('tokens：字号与圆角阶梯', () => {
  it('FONT_SIZE 恰为八档（xs 是文本与图标的下限）', () => {
    expect(FONT_SIZE).toEqual({ xs: 11, sm: 12, md: 13, base: 14, lg: 15, xl: 16, xxl: 18, display: 24 })
  })

  it('RADIUS 恰为 2/4/6/8/10/12/16 + 胶囊（4 和 10 已收编，孤儿值归档）', () => {
    expect(RADIUS).toEqual({ micro: 2, xs: 4, sm: 6, md: 8, card: 10, lg: 12, xl: 16, pill: 999 })
  })
})

// ── 2. 字号 / 圆角字面量扫描 ──

// 结构性不可能落在 UI 阶梯上的文件（写明理由，扩清单要同步这里）：
const SCAN_SKIP = new Set([
  // pptx 设计路线的示例 html / tokens.css 文档——它有自己的一套 --pm-* 命名
  // 空间（office-export 侧），字号（36/72/96px 大数字）是幻灯片排版语义。
  'src/renderer/src/skills/built-in/office-references.ts',
  // 元素编辑 agent 的提示词文本（给模型的指令，不是渲染样式）。
  'src/renderer/src/agent/one-shot-agent/HtmlElementEditAgent.ts',
])

// 逐站豁免（文件 → 允许的值 → 理由）。新增一处就要在这里给一句话。
const FONT_ALLOW = new Map<string, Map<string, string>>([
  // 文件芯片的水印字母（56px 装饰字，不是可读文本）。
  ['src/renderer/src/components/chat/FileRefChip.tsx', new Map([['56', '文件芯片的水印字母——装饰，不是文本']])],
])
const FONT_ALLOW_VALUES = new Set(['0']) // fontSize: 0 是隐藏文本的惯用法（WelcomeContent 的 logo 重复条）
const RADIUS_ALLOW = new Map<string, Map<string, string>>([
  // 0 = 直角语义（贴边、图表条目），不是圆角阶梯成员。
  // 2 = 1–2px 内联高亮（语音停止方块、搜索命中底、树行命中底），比 xs 再小一号。
  // 20 = Composer 胶囊壳（ant-sender 覆写，高度 ~52px 的自有一档）。
  ['src/renderer/src/components/form-assist/FormAssistColumn.tsx', new Map([['0', '贴边直角语义']])],
  ['src/renderer/src/components/layout/StatisticsPage.tsx', new Map([['0', 'echarts itemStyle 直角']])],
  ['src/renderer/src/components/preview/ZoomControls.tsx', new Map([['0', '输入框直角']])],
  ['src/renderer/src/components/chat/InputArea.tsx', new Map([['2', '语音停止方块（10px 内的微圆角）']])],
  ['src/renderer/src/components/workbench/SearchPanel.tsx', new Map([['2', '搜索命中高亮的微圆角']])],
  ['src/renderer/src/components/workbench/WorkspaceTree.tsx', new Map([['2', '树行命中高亮的微圆角']])],
  ['src/renderer/src/components/chat/Composer.tsx', new Map([['20', 'Composer 胶囊壳自有档']])],
])
const RADIUS_BARE = new Set(['50%', '999'])

function collectFiles(ext: RegExp, base: string): string[] {
  return walk(base).filter((f) => ext.test(f))
}

describe('扫描：字号字面量全部落在阶梯上', () => {
  const allowed = new Set(Object.values(FONT_SIZE).map(String))
  const files = collectFiles(/\.(ts|tsx)$/, join(SRC, 'renderer')).filter((f) => !SCAN_SKIP.has(rel(f)))
  const offenders: string[] = []
  const re = /font-?[sS]ize\s*[:=]\s*(['"`]?\$\{)?['"`]?(\d+(?:\.\d+)?)(px|em|rem|%)?(?=[\s,;}'"`)\]]|$)/g
  for (const f of files) {
    const r = rel(f)
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      for (const m of line.matchAll(re)) {
        if (m[1]) continue // 模板插值（动态字号）不扫描
        if (m[3] && m[3] !== 'px') continue // 非 px 单位不归本阶梯
        const v = m[2]
        if (allowed.has(v) || FONT_ALLOW_VALUES.has(v)) continue
        if (FONT_ALLOW.get(r)?.has(v)) continue
        offenders.push(`${r}:${i + 1} fontSize ${v}${m[3] ?? ''}`)
      }
    })
  }
  it('渲染端不存在阶梯外的字号（新增值先进 FONT_SIZE 或在本文件登记豁免）', () => {
    expect(offenders, offenders.slice(0, 20).join('\n')).toEqual([])
  })
})

describe('扫描：圆角字面量全部落在阶梯上', () => {
  const allowed = new Set(Object.values(RADIUS).map(String))
  const files = collectFiles(/\.(ts|tsx)$/, join(SRC, 'renderer')).filter((f) => !SCAN_SKIP.has(rel(f)))
  const offenders: string[] = []
  const re = /border-?[rR]adius\s*[:=]\s*(['"`]?\$\{)?['"`]?(\d+(?:\.\d+)?)(px|%)?(?=[\s,;}'"`)\]\s]|$)/g
  for (const f of files) {
    const r = rel(f)
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      for (const m of line.matchAll(re)) {
        if (m[1]) continue
        if (m[3] === '%') continue // '50%' 圆与动态百分比不归阶梯
        const v = m[2]
        if (allowed.has(v) || RADIUS_BARE.has(v)) continue
        if (RADIUS_ALLOW.get(r)?.has(v)) continue
        offenders.push(`${r}:${i + 1} borderRadius ${v}${m[3] ?? ''}`)
      }
    })
  }
  it('渲染端不存在阶梯外的圆角（2 是微圆角豁免档；圆形写 50%，胶囊写 999）', () => {
    expect(offenders, offenders.slice(0, 20).join('\n')).toEqual([])
  })
})

// ── 3. 幽灵 token：引用的 --pm-* 必须有定义 ──

describe('扫描：不存在幽灵 token（引用而未定义的 --pm-*）', () => {
  const defined = new Set(Object.keys(PALETTE.light))
  // 扩展面板在 Shadow DOM 里自带一张镜像表（ui/styles.css，「无 dark-mode 协议」
  // 的例外面，AGENTS「唯一的例外是浏览器插件的页面内浮层」）——它声明的
  // --pm-* 是那个命名空间的合法定义，一并预载。
  for (const m of readFileSync(join(SRC, 'extension/ui/styles.css'), 'utf8').matchAll(/(--pm-[a-z0-9-]+)\s*:/g)) {
    defined.add(m[1])
  }
  // 动态前缀（代码拼接变量名 / 组件经 inline style 注入的布局变量）：
  // verdict 调色板下标、工作区 tree 行 ink、正文列宽（MessageGroup 写、theme CSS 读）。
  const dynamicPrefixes = ['--pm-verdict-', '--pm-ws-', '--pm-chat-prose-', '--pm-scrollbar-gutter']
  // 各自独立的 --pm-* 命名空间（pptx 设计路线的 tokens.css；与 UI 调色板无关）。
  const skip = (r: string): boolean =>
    r.startsWith('src/main/office-export/') ||
    r === 'src/renderer/src/skills/built-in/office-references.ts' ||
    r === 'src/renderer/src/tools/tool-instructions.ts' ||
    r === 'src/renderer/src/tools/built-in-tools.ts'
  const offenders: string[] = []
  for (const dir of ['renderer/src', 'shared', 'main', 'extension']) {
    for (const f of collectFiles(/\.(ts|tsx|css)$/, join(SRC, dir))) {
      const r = rel(f)
      if (skip(r)) continue
      const text = readFileSync(f, 'utf8')
      // 本文件内声明过的自定义属性（style prop / CSS 模板）算局部定义——
      // Composer 的 --pm-send-accent 是「组件私有、随 prop 注入」的合法形态。
      const local = new Set<string>()
      // Also accept the typed computed-property spelling used in style objects:
      // ['--pm-foo' as string]: value.
      for (const m of text.matchAll(/['"`]?(--pm-[a-z0-9-]+)['"`]?(?:\s+as\s+string)?\s*[\]]?\s*:/g)) local.add(m[1])
      text.split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/var\((--pm-[a-z0-9-]+)/g)) {
          const name = m[1]
          if (defined.has(name) || local.has(name)) continue
          if (dynamicPrefixes.some((p) => name.startsWith(p))) continue
          offenders.push(`${r}:${i + 1} ${name}`)
        }
      })
    }
  }
  it('每个 var(--pm-*) 都落在 PALETTE、局部声明或登记的动态前缀里', () => {
    expect(offenders, offenders.slice(0, 20).join('\n')).toEqual([])
  })
})

// ── 4. 图标单源 + 字形当图标 ──

describe('扫描：图标只有 antd 一套', () => {
  it('src 下不再 import lucide-react（2026-12-07 迁移后依赖已摘）', () => {
    for (const f of collectFiles(/\.(ts|tsx)$/, SRC)) {
      expect(rel(f), `${rel(f)} 仍在用 lucide-react`).not.toContain("from 'lucide-react'")
    }
  })

  it('垃圾桶旋转 45° 当关闭钮的写法不再回来（那是 DeleteOutlined 的事）', () => {
    for (const f of collectFiles(/\.tsx$/, SRC)) {
      expect(readFileSync(f, 'utf8'), rel(f)).not.toContain("rotate(45deg)")
    }
  })
})

// ── 5. 悬停标签：纯图标按钮的标签是 antd Tooltip，原生 title 只留给
//    「披露被截断内容」与 antd 触发器（Dropdown/Popover/Popconfirm 的 child
//    不能再套 Tooltip，title 就是它们的悬停提示）。 ──

const TRIGGER_TAGS = new Set(['Tooltip', 'Dropdown', 'Popover', 'Popconfirm'])

describe('扫描：纯图标按钮的悬停标签走 antd Tooltip（原生 title 例外逐条登记）', () => {
  const offenders: string[] = []
  for (const f of collectFiles(/\.tsx$/, join(SRC, 'renderer'))) {
    const r = rel(f)
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const isIconTag = (tag: string): boolean => /[A-Z]\w*(Outlined|Filled|TwoTone)$/.test(tag)
    const visit = (node: ts.Node, insideLabelProvider: boolean): void => {
      const isTip = ts.isJsxElement(node) && node.openingElement.tagName.getText(sf) === 'Tooltip'
      const open = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null
      const tag = open ? open.tagName.getText(sf) : null
      if (open && /^(button|Button)$/.test(tag) && !insideLabelProvider) {
        const attrs = open.attributes.properties.filter(ts.isJsxAttribute)
        const attr = (name: string): ts.JsxAttribute | undefined => attrs.find((a) => a.name.getText(sf) === name)
        const title = attr('title')
        if (title) {
          let text = ''
          let icons = 0
          let other = 0
          const scan = (c: ts.Node): void => {
            if (ts.isJsxText(c)) {
              if (c.text.trim()) text += c.text.trim()
              return
            }
            if (ts.isJsxExpression(c) && c.expression && ts.isStringLiteral(c.expression)) {
              text += c.expression.text
              return
            }
            if (ts.isJsxExpression(c) && c.expression && !ts.isJsxElement(c.expression) && !ts.isJsxSelfClosingElement(c.expression)) {
              other += 1 // 动态 children（条件图标/文本）按非纯图标处理
              return
            }
            if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)) {
              const t = ((c as ts.JsxElement).openingElement ?? (c as ts.JsxSelfClosingElement)).tagName.getText(sf)
              if (isIconTag(t)) icons += 1
              else other += 1
            }
            if (ts.isJsxExpression(c) || ts.isJsxElement(c)) ts.forEachChild(c, scan)
          }
          if (ts.isJsxElement(node)) node.children.forEach(scan)
          const iconProp = attr('icon')
          const hasIconProp = !!iconProp && /Outlined|Filled|TwoTone/.test(iconProp.getText(sf))
          // 纯图标 + 原生 title + 不在 Tooltip/触发器里 = 违规。
          if (!text && (icons > 0 || hasIconProp) && other === 0) {
            const line = sf.getLineAndCharacterOfPosition(open.getStart(sf)).line + 1
            offenders.push(`${r}:${line} <${tag} ${title.getText(sf)} />`)
          }
        }
      }
      ts.forEachChild(node, (c) => visit(c, insideLabelProvider || isTip || (!!tag && TRIGGER_TAGS.has(tag))))
    }
    visit(sf, false)
  }
  it('渲染端没有「裸 title 的纯图标按钮」漏网（span/div 触发器与触发器 child 除外）', () => {
    expect(offenders, offenders.slice(0, 20).join('\n')).toEqual([])
  })
})
