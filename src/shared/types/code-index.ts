// ── 代码符号索引（2026-12-31 第一刀：outline / 跳转定义 / 查找引用）──
//
// 语法级（@lezer 提取，无类型推断）的符号索引契约。主进程持有 SQLite 索引
// 与解析器（六语言），渲染端只消费查询结果。所有 line 都是 1-based、col 是
// 0-based UTF-16 偏移——与 CodeMirror 6 / Lezer 的坐标天然同源，零转换。
//
// 诚实边界：无类型推断，`obj.method()` 的跳转只能按名字级候选；依赖目录
// （node_modules 等）不在索引内。

/** 索引支持的语言（与主进程 langs.ts 的解析器注册表一一对应）。 */
export type CodeIndexLang = 'typescript' | 'tsx' | 'javascript' | 'java' | 'python' | 'go' | 'rust' | 'cpp'

/** 归一化符号种类（大纲图标 / 跳转候选排序权重共用）。 */
export type CodeSymbolKind = 'class' | 'interface' | 'enum' | 'type' | 'method' | 'function' | 'property' | 'variable' | 'module'

export type CodeIndexState = 'idle' | 'scanning' | 'ready' | 'error'

/** 扫描阶段（进度可视化，2027-01-01）：walking = 枚举候选文件；scanning = 逐文件解析；
 *  resolving = 跨文件边解析（收尾）。非 scanning 态缺席。 */
export type CodeIndexScanPhase = 'walking' | 'scanning' | 'resolving'

/** 项目索引快照（ensure / status 通道共用）。 */
export interface CodeIndexStatus {
  root: string
  state: CodeIndexState
  /** 已索引文件数（当前库内行数） */
  filesIndexed: number
  /** 因上限/不支持被跳过的文件数（如实，不冒充全量） */
  filesSkipped: number
  /** 跳过原因分桶（2027-01-02 第五刀）：excludedDir/ignored/unsupported/oversize/unreadable/capped */
  skipStats?: {
    excludedDir: number
    ignored: number
    unsupported: number
    oversize: number
    unreadable: number
    capped: number
  }
  /** true = 触到 5000 文件上限（结果必然不含全部 first-party 源码） */
  capReached?: boolean
  /** 未支持代码语言（.vue/.svelte/.cs/.rb/…）的文件总数 */
  unsupportedCodeFiles?: number
  /** 未支持代码语言按扩展名计数（最多 6 项） */
  unsupportedCodeExts?: Array<{ ext: string; count: number }>
  /** 最近一次全量扫描完成时刻（epoch ms）；null = 尚未扫过 */
  lastScanAt: number | null
  /** 本轮扫描候选文件总数（walking 阶段为 0；完成后保留最后一次的值） */
  filesTotal?: number
  /** 本轮扫描已处理文件数 */
  filesDone?: number
  /** 扫描阶段（仅 scanning 时给出） */
  scanPhase?: CodeIndexScanPhase
  /** 当前正在处理的文件（相对项目根；仅 scanning 时给出，依赖解析阶段为 null） */
  currentFile?: string | null
  error?: string
}

/** 大纲节点。containerId 指向同数组内父符号的 id（-1 = 顶层），渲染端据它建缩进树。 */
export interface OutlineNode {
  id: number
  name: string
  kind: CodeSymbolKind
  line: number
  col: number
  endLine: number | null
  containerId: number
  signature: string | null
}

export interface OutlineResult {
  /** 项目索引状态（scanning 时大纲已是现解析的即时结果，可用） */
  status: CodeIndexState
  /** null = 该文件不在索引支持的语言内（渲染端出「非代码」空态） */
  lang: CodeIndexLang | null
  nodes: OutlineNode[]
}

export interface DefinitionCandidate {
  path: string
  line: number
  col: number
  name: string
  kind: CodeSymbolKind
  /** 所属容器名（如外层类名），候选列表展示用 */
  containerName: string | null
  signature: string | null
}

export interface DefinitionResult {
  /** 光标处解析出的标识符（空串 = 没读到可用词/文件不可读） */
  word: string
  candidates: DefinitionCandidate[]
}

export interface ReferenceHit {
  line: number
  col: number
  /** 该行截断文本（列表展示） */
  text: string
  role: 'declaration' | 'reference'
}

export interface ReferenceGroup {
  path: string
  hits: ReferenceHit[]
}

export interface HoverResult {
  /** 光标处解析出的标识符（空串 = 不在标识符上/文件不可读） */
  word: string
  /** 悬浮内容：TS 语义签名优先，语法层签名回落；null = 两档皆无 */
  content: string | null
  kind: CodeSymbolKind | null
  containerName: string | null
  /** 内容来源档位（semantic = TS 类型签名；syntax = Lezer 大纲签名） */
  source: 'semantic' | 'syntax' | null
}

export interface ReferencesResult {
  word: string
  /** 角色过滤后的命中数 */
  total: number
  /** rg 原始命中数（诚实对照） */
  rawTotal: number
  /** 因上限未做角色验证的文件数 */
  skippedFiles: number
  /** 结果来源档位（2027-01-01 第七刀）：semantic = TS 类型感知（同名异物不混）；
   *  syntax = rg 词边界 + 角色过滤（名字级）。空结果为 null。 */
  source: 'semantic' | 'syntax' | null
  groups: ReferenceGroup[]
}

/** 补全条目（2026-12-31 第六刀）：TS 语义层归一化后的最小集合。 */
export interface CompletionItem {
  label: string
  /** 归一化补全种类（class/interface/enum/type/method/function/property/
   *  variable/constant/keyword/module/text）——渲染端直接作 CM Completion.type */
  kind: string
  /** 插入文本（与 label 不同时；如括号/引号补全的 insertText） */
  insertText?: string
  /** 自动导入条目（2027-01-02 刀二）：来自其他模块、接受时需补 import。
   *  source/data 是 TS 的补全条目字段，选详情/接受时原样回传给 LS。 */
  autoImport?: boolean
  source?: string
  data?: unknown
}

export interface CompletionsResult {
  /** semantic = TS LS 类型感知条目（items 可能为空）；syntax = 非 TS 系或
   *  无 TS 引擎的本地/索引名字级回落；null = 无可用结果（渲染端返回 null，
   *  语言包自带补全源照常工作） */
  source: 'semantic' | 'syntax' | null
  items: CompletionItem[]
}

/** 文本编辑单元（2027-01-02 刀二）：坐标与 code-index 契约同源（line 1-based、
 *  col 0-based UTF-16）。格式化 / 重命名 / 快速修复 / 自动导入共用这一形态，
 *  渲染端按当前文档实时换算偏移（未落盘草稿不会错位）。 */
export interface TextEdit {
  line: number
  col: number
  endLine: number
  endCol: number
  newText: string
}

export interface TextEditFile {
  path: string
  edits: TextEdit[]
}

export interface CompletionInfoResult {
  /** 选中补全项的详情文本（TS 签名 + JSDoc，换行分隔）；null = 无 */
  content: string | null
  /** 自动导入的附加编辑（2027-01-02 刀二）：接受条目时由渲染端补 import */
  imports?: TextEditFile[]
}

/** 格式化参数（2027-01-02 刀三）：缺省 2 空格（与编辑器默认设置同源）。 */
export interface CodeFormatOptions {
  tabSize?: number
  insertSpaces?: boolean
  newLine?: string
}

/** 格式化（2027-01-02 刀二）：TS getFormattingEditsForDocument。 */
export interface FormatResult {
  /** semantic = TS LS 格式化；null = 非 TS 系/无 TS 引擎 */
  source: 'semantic' | null
  files: TextEditFile[]
}

/** 重命名（2027-01-02 刀二）：TS findRenameLocations，跨文件分组。 */
export interface RenameResult {
  canRename: boolean
  /** 不能重命名的原因码：unsupported / no-engine / invalid-name / cannot */
  reason?: string
  files: TextEditFile[]
}

/** 快速修复项（2027-01-02 刀二）：TS getCodeFixesAtPosition。 */
export interface CodeActionItem {
  description: string
  files: TextEditFile[]
}

export interface CodeActionsResult {
  source: 'semantic' | null
  actions: CodeActionItem[]
}

/** 主进程落盘文本编辑（2027-01-02 刀二）：非当前文件的跨文件重命名/修复。 */
export interface ApplyEditsResult {
  ok: boolean
  written: string[]
  error?: string
}

/** 单条诊断（2027-01-02 刀一：TS 类型/语法诊断 → 编辑器波浪线 + 问题条）。
 *  坐标与其余 code-index 契约同源：line 1-based、col 0-based UTF-16。 */
export interface DiagnosticItem {
  line: number
  col: number
  endLine: number
  endCol: number
  severity: 'error' | 'warning' | 'info'
  message: string
  /** TS 错误码（如 2322）；无则缺席 */
  code?: string
}

export interface DiagnosticsResult {
  /** semantic = TS LanguageService 诊断（items 可能为空 = 无错误）；
   *  null = 非 TS 系或 TS 引擎缺席（诚实降级，编辑器不画波浪线） */
  source: 'semantic' | null
  items: DiagnosticItem[]
}
