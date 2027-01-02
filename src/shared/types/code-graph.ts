// ── 代码符号图查询（2026-12-31 第二刀）契约 ──
//
// agent `code_index` 工具 + IPC 的共享载荷形状。名字级语义（语法级边，无类型
// 推断）：callers = 谁调用了 X、callees = X 调用了谁、hierarchy = 与 X 的
// extends/implements 关系（双向）。第四刀起行带 resolved/targetPath/targetLine
// （import 上下文解析到真实目标符号）；未解析行保持名字级语义、如实标 false。
//
// 2027-01-01 第七刀：`references` 动作（findReferences 的 agent 面——TS 系在项目
// 自带 TS 引擎时是类型感知的精确引用，其余 rg + 角色过滤）；`container` 限定同名
// 声明；`include`/`exclude` 路径 glob；callees `unique` 按目标折叠。resolved 的
// 证据规则同刀收口（service.computeEdgeUpdates 头注释）。
//
// 2027-01-01 第八刀（对齐 CodeGraph MCP 的前两项）：
// - `explore`：一次调用给「相关符号的逐字源码（与 read 同形 N<tab>line）+ 它们
//   之间的调用路径 + 依赖计数」，替代 grep/read 循环；`symbol` 字段即查询串。
// - `impact`：沿已解析入边做多级 BFS（calls/callback/prop/renders +
//   extends/implements），depth 默认 2；取代原来只有一跳的 callers/hierarchy。
// - 动态派发边（TS/JS）：callback（调用实参里的标识符/成员引用）、prop（JSX 属性
//   与子表达式引用）、renders（JSX 组件标签）——解析到声明的才进图查询。
//
// 2027-01-02 第三刀：TS 语义边补强——有 TS 引擎时 callers/callees/impact/explore
// 首次触碰的边经 checker 裁决并持久化 target_symbol_id（b.open() → ToolBox.open）；
// 无引擎/非 TS 文件保持名字级语义。

import type { CodeIndexLang } from './code-index'

export type CodeGraphAction = 'callers' | 'callees' | 'hierarchy' | 'references' | 'impact' | 'explore' | 'modules'

/** 聚合维度（2027-01-02 Netty 反馈刀）：file = 逐文件；dir = 根相对目录；
 *  module = 最近的 Maven pom.xml / Gradle build.gradle* 模块目录（无清单时回落顶层目录）。 */
export type CodeGraphGroupBy = 'file' | 'dir' | 'module'

export interface CodeGraphInput {
  action: CodeGraphAction
  /** 简单名（`toolRun`）；`explore` 时是自然语言问题或符号/文件名列表 */
  symbol: string
  /** impact 专用：BFS 层数（默认 2，钳 1–5） */
  depth?: number
  /** 容器限定：只看声明在同名容器（类/命名空间/对象）里的那一侧符号——
   *  `ToolBox` 把 `open` 限定到 `ToolBox.open`。callers/hierarchy 的未解析行
   *  保留作候选（unresolved 计数如实带出），解析到别的声明的行排除。 */
  container?: string
  /** 路径 glob，逗号分隔（`src/**`、`*.test.*`、`tests`）；语义见 path-glob.ts */
  include?: string
  exclude?: string
  /** callees 专用：按目标折叠，每个不同目标一行（count = 调用点数） */
  unique?: boolean
  /** 是否包含测试文件（默认 true；false 时 exclude 自动追加测试目录/命名模式） */
  tests?: boolean
  /** explore 专用：是否返回逐字源码块（默认 true；false 只回符号摘要（kind/name/位置/签名）） */
  include_source?: boolean
  /** explore 专用：brief 模式只给每组名字 + 一行位置（多符号查询每组只留首个候选），
   *  不返回签名/源码块。 */
  brief?: boolean
  /** 聚合视图（callers/callees/hierarchy/references/impact）：按文件/目录/模块分桶，
   *  只返回 groups 不逐行返回（下一层用 include 下钻）。 */
  group_by?: CodeGraphGroupBy
}

export interface CodeGraphRow {
  /** 关系另一端的符号名（callers=调用者 / callees=被调者 / hierarchy=对端 / references=被查符号） */
  name: string
  kind: string
  containerName: string | null
  /** 另一端符号所在文件 */
  path: string
  line: number
  /** 关系标签：calls（调用）/ callback（回调实参）/ prop（JSX 属性·子表达式引用）/
   *  renders（JSX 组件渲染）/ extends / implements / called-by / extended-by /
   *  implemented-by / references 动作：declaration / reference */
  relation: string
  lang: CodeIndexLang | null
  /** 跨文件解析（2026-12-31 第四刀）：边是否连到真实目标符号；false = 名字级未解析
   *  （接收者类型推不出 / 同名多候选 / 无 import 线索）——行是**候选**不是确认 */
  resolved: boolean
  /** 目标符号声明位置（解析成功时携带；callers/callees/hierarchy 同一含义：
   *  边指向的**目标**声明的文件与行） */
  targetPath: string | null
  targetLine: number | null
  /** callees `unique` 折叠后的调用点数（其余查询恒为 1） */
  count: number
  /** impact 动作：该行符号距离起点的 BFS 层数（1 = 直接依赖者；其余查询不带） */
  depth?: number
}

/** references 动作的同名声明候选（多于一个时让模型用 container 收窄） */
export interface CodeGraphDeclaration {
  path: string
  line: number
  kind: string
  containerName: string | null
}

/** explore 单文件的一个源码块（合并后的行区间；text 是不带行号的原文，executor
 *  按 startLine 起编号成 `N<tab>line`——与 read 同形，可直接 Edit） */
export interface CodeGraphExploreBlock {
  startLine: number
  endLine: number
  text: string
}

export interface CodeGraphExploreFile {
  path: string
  lang: CodeIndexLang | null
  /** 覆盖到的符号名（给模型看这一块是谁） */
  symbols: string[]
  /** 文件总行数（与 read 同口径：尾换行是终止符）。读台账据此判断
   *  explore 返回的块是否覆盖整文件（覆盖整文件才授权 overwrite/multi edit）。 */
  totalLines: number
  blocks: CodeGraphExploreBlock[]
}

/** explore 揭示出的符号之间的边（调用路径） */
export interface CodeGraphExploreLink {
  from: string
  fromContainer: string | null
  fromPath: string
  fromLine: number
  to: string
  relation: string
  path: string
  line: number
  resolved: boolean
}

/** explore 的依赖面：该符号有多少入边（谁依赖它）——blast radius 摘要 */
export interface CodeGraphExploreDependent {
  name: string
  count: number
  callers: string[]
}

/** explore 摘要层单符号（include_source=false 时的轻量输出：不含源码文本） */
export interface CodeGraphExploreSymbol {
  name: string
  kind: string
  containerName: string | null
  path: string
  line: number
  signature: string | null
}

export interface CodeGraphExplore {
  files: CodeGraphExploreFile[]
  links: CodeGraphExploreLink[]
  dependents: CodeGraphExploreDependent[]
  /** include_source=false 时填充：命中符号摘要（默认源码模式下不填） */
  symbols?: CodeGraphExploreSymbol[]
  /** 多符号查询：逐名候选组（不返回源码块，避免静默偏题答案） */
  groups?: CodeGraphExploreGroup[]
}

/** 聚合桶：count 是该桶命中的行数，files 是不同文件数，sample 是最早/首条位置。 */
export interface CodeGraphGroup {
  /** file=根相对路径 / dir=根相对目录 / module=模块目录（根模块为 `.`） */
  key: string
  count: number
  files: number
  unresolved: number
  sample: string
}

/** `modules` 动作的模块清单（Maven pom.xml / Gradle build.gradle*），dependsOn 是
 *  项目内被依赖模块的 key（模块目录；根模块为 `.`）。 */
export interface CodeGraphModule {
  key: string
  kind: 'maven' | 'gradle'
  manifest: string
  artifactId?: string
  dependsOn: string[]
}

/** explore 多符号查询的逐名候选组（不再静默选一个 container+symbol top match）。 */
export interface CodeGraphExploreGroup {
  query: string
  total: number
  candidates: CodeGraphExploreSymbol[]
}

export interface CodeGraphResult {
  action: CodeGraphAction
  symbol: string
  /** 过滤后的行数 */
  total: number
  rows: CodeGraphRow[]
  /** 查询前触发的索引快照（scanning 时结果可能不全——agent 要知道） */
  indexState: 'idle' | 'scanning' | 'ready' | 'error'
  truncated?: boolean
  error?: string
  /** 未解析（名字级候选）行数——container 限定下尤其要看 */
  unresolved?: number
  /** references 动作：true = 语义（类型感知）结果；false = 语法层（rg + 角色过滤，
   *  同名异物可能混入）；非 references 动作不带 */
  precise?: boolean
  /** references 动作：同名声明多于一个时的候选清单（rows 为空，等 container 收窄） */
  ambiguous?: CodeGraphDeclaration[]
  /** explore 动作：源码块 + 调用路径 + 依赖面（其余动作不带） */
  explore?: CodeGraphExplore
  /** 聚合视图（group_by 非空时）：rows 为空、groups 为分桶结果 */
  groups?: CodeGraphGroup[]
  groupBy?: CodeGraphGroupBy
  /** modules 动作：模块与内部依赖图 */
  modules?: CodeGraphModule[]
  /** 主进程给模型的一句话提示（歧义/空结果原因），executor 原样附在结果尾部 */
  note?: string
}
