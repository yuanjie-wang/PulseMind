export type LLMProvider = 'anthropic' | 'openai'

import type { ProjectSortMode } from './project'
import type { ShortcutActionId } from '../shortcuts'
import type { SandboxApprovalMode } from '../sandbox/policy'

/**
 * 模型配置分两层（供应商 → 模型）：一个供应商只有一份连接配置（接口规范 /
 * baseURL / apiKey / headers），名下挂多个模型条目，各自的模型名、maxTokens、
 * contextLength 独立设置。`LlmProfile` 是「某个模型连同它所属供应商」的解析
 * 视图 —— 设置存储读取时物化（providerId/providerName 与连接字段从供应商填
 * 入），写入时反向拆解，磁盘上永远不存这个扁平形态。
 */

/** 模型条目（模型层）：嵌在 LlmProviderConfig.models 里落盘。 */
export interface LlmModelConfig {
  id: string
  /** API 模型名，如 deepseek-chat / claude-sonnet-4-20250514 */
  model: string
  /** 展示名（模型选择器里优先显示；缺省回落 model） */
  name?: string
  maxTokens: number
  contextLength?: number
  /** 早停续跑守卫（2026-10-08，按模型 opt-in）：开启后引擎把「本回合已有工具
   *  活动、回合却以纯文本 end_turn 收场、且无 <<TASK_DONE>> 哨兵」判为早停，
   *  自动续跑一次/进展段（哨兵行由冻结核心的任务完成节教授，引擎侧剥离）。
   *  缺省 undefined = 守卫完全惰性，强模型零影响。 */
  earlyStopGuard?: boolean
  /** 按模型的 llm-request 钩子开关（2026-11-10）：该模型的 LLM 请求发出去前
   *  是否执行 ~/.pulsemind/hooks/llm-request.js（可改写 url/headers/body）。
   *  缺席/undefined = 执行（缺省开，升级已部署脚本的机器行为不变）；
   *  显式 false = 忽略脚本。 */
  llmHookEnabled?: boolean
  /** 视觉（图片输入）能力标记（2026-11-28，PLAN-0.5.3 二）：该模型能否消费
   *  随消息发送的图片。缺席/undefined = 支持（乐观发送——主流模型几乎都带
   *  视觉，缺省关闭会让多数用户图片永远发不出）；显式 false = 不产图片块，
   *  附件回落纯 [file:路径] 文本（模型仍可用 ocr 工具事后读图）。 */
  vision?: boolean
}

/** 供应商（连接层）：baseURL / apiKey / headers 被名下所有模型共享。 */
export interface LlmProviderConfig {
  id: string
  name: string
  /** API 规范 —— 旧 LlmProfile.provider 字段的语义：决定请求走 Anthropic
   *  还是 OpenAI 兼容适配器，与「哪家供应商」解耦。 */
  apiFormat: LLMProvider
  baseURL: string
  apiKey?: string
  headers?: Record<string, string>
  /** Anthropic 系显式前缀缓存开关（2026-11-14）：适配器给请求体打
   *  cache_control 断点（tools/system/末块），没有标记 Anthropic 不做任何
   *  隐式缓存。缺省/undefined = 打（缺省开）；显式 false = 不打 —— 逃生舱，
   *  给拒绝未知字段的严格 Anthropic 兼容网关。只在 anthropic 规范下有意义
   *  （OpenAI 系是自动前缀缓存，适配器本就不消费该参数）。 */
  promptCache?: boolean
  /** 缓存会话亲和（2026-12-13，Pi 对标第三刀）：给同会话请求带
   *  `x-session-id: <conversationId>` 头，让支持粘性路由的网关（腾讯云 GLM
   *  接入指南的 X-Session-ID、OpenRouter 等）把同会话请求路由到同一推理实例，
   *  提升供应商侧 KV / 前缀缓存命中。缺省/undefined = 开（2026-12-22 起缺省开，
   *  此前为 opt-in）：不识别该头的供应商会忽略它；显式 false 才不注入 —— 逃生舱，
   *  给拒绝未知请求头的严格网关，方向与 promptCache 相同。两种 apiFormat 都下发
   *  （头对两者都无害）。 */
  sessionAffinity?: boolean
  models: LlmModelConfig[]
}

/**
 * 解析视图 = 供应商连接 + 模型参数。所有消费方（引擎、代理、探针、选择器）
 * 读的都是这个形态；id 即模型条目 id —— conversations.profile_id、
 * lastUsedProfileId、插件面板的选中值引用的都是它。
 */
export interface LlmProfile {
  id: string
  name: string
  /** 所属供应商（物化字段，不落盘）。 */
  providerId?: string
  /** 供应商显示名（物化字段，不落盘），模型选择器分组/前缀用。 */
  providerName?: string
  /** API 规范（物化自所属供应商；旧扁平格式的存量字段）。 */
  provider?: LLMProvider
  baseURL: string
  model: string
  maxTokens: number
  contextLength?: number
  /** 物化自所属供应商名下模型条目的 earlyStopGuard。 */
  earlyStopGuard?: boolean
  /** 物化自所属供应商名下模型条目的 llmHookEnabled（缺席 = 执行 llm-request 钩子）。 */
  llmHookEnabled?: boolean
  /** 物化自所属供应商名下模型条目的 vision（缺席 = 模型支持图片输入）。 */
  vision?: boolean
  /** 物化自所属供应商的 promptCache（连接层字段；缺席 = Anthropic 系打缓存断点）。 */
  promptCache?: boolean
  /** 物化自所属供应商的 sessionAffinity（连接层字段；缺席 = 注入 x-session-id，显式 false 不注入）。 */
  sessionAffinity?: boolean
  apiKey?: string
  headers?: Record<string, string>
}

/** 代码编辑器按语言缩进覆盖（2027-01-02 刀三）：缺省字段继承全局。 */
export interface EditorLanguageSettings {
  tabSize?: number
  insertSpaces?: boolean
}

/** 代码编辑器设置（2027-01-02 刀三）：预览/工作区 CM 编辑器的缩进、字号、
 *  换行、保存时格式化；byLanguage 键为语言 id（typescript/tsx/javascript/
 *  python/go/rust/java/cpp/json/markup/css/markdown/...），缺省回落全局。 */
export interface EditorSettings {
  /** 缩进宽度（1–8），缺省 2 */
  tabSize?: number
  /** true = 空格缩进；false = Tab 字符；缺省 true */
  insertSpaces?: boolean
  /** 编辑区字号 px（10–24），缺省 12 */
  fontSize?: number
  /** 自动换行；缺省 false（与 2026-12-27 裁定「不要自动换行」一致） */
  wordWrap?: boolean
  /** 保存时自动格式化（TS/TSX/JS）；缺省 false */
  formatOnSave?: boolean
  byLanguage?: Record<string, EditorLanguageSettings>
}

export interface AppSettings {
  activeProfileId: string
  /** 权威形态：供应商及其名下模型。写入路径只认它（派生的 profiles 被忽略）。 */
  providers: LlmProviderConfig[]
  /** 派生只读视图（get() 物化）：每个模型一条、连接字段已从供应商填入。
   *  渲染端与主进程的大量消费方读它；写入时由存储层重算，不要手工维护。 */
  profiles: LlmProfile[]
  /** PLAN-dark-mode M1: 'system' follows the OS — the renderer resolves it via
   *  prefers-color-scheme, main via nativeTheme. Existing settings.json files
   *  carry an explicit 'light' and are untouched. */
  theme: 'light' | 'dark' | 'system'
  myName: string
  soul: string
  yourName: string
  workspaceDir?: string
  /** 历史会话数量上限（自动清理强制开启，不再提供开关；默认 500）：
   *  达到上限后新建会话会自动移除最旧的会话。 */
  maxConversations?: number
  locale?: 'zh' | 'en'
  /** Launch the app at OS login (applied via app.setLoginItemSettings; also toggled from the tray). */
  launchAtLogin?: boolean
  /** Local agent service (loopback WebSocket for browser extensions). Default on. */
  serviceEnabled?: boolean
  servicePort?: number
  git?: { contextInjection?: boolean }
  /** 项目命令注入（PLAN-coding-contract P1）：把工作区 package.json scripts /
   *  pyproject.toml / Makefile targets 的命令名字符串注入每轮状态块，模型
   *  自测时用现成命令而不是编造。默认关闭（fail-closed 归一化同 git）。 */
  commands?: { projectInjection?: boolean }
  /** 记忆系统总开关：会话后自动提取 + 记忆注入系统提示。默认开。手动记忆编辑不受影响。 */
  memoryEnabled?: boolean
  /** 经验系统总开关：会话后自动沉淀 + 经验索引注入系统提示。默认开。已有经验保留可查看。 */
  experienceEnabled?: boolean
  /** 运行期间阻止系统休眠总开关：有会话在干活时持有 powerSaveBlocker，
   *  全部结束/停止后自动恢复，屏幕仍可正常熄灭。默认关（高级面板的开关一律
   *  默认关闭）。保存即生效。 */
  keepAwakeEnabled?: boolean
  /** Chromium 拼写检查（Hunspell 常驻 + 输入逐词检查，2026-12-18）：缺省关
   *  ——中文场景高频误报纯烧 CPU，显式 true 才开。session 级生效（defaultSession
   *  覆盖主窗/popout/登录窗全部窗口），保存即生效。 */
  spellcheckEnabled?: boolean
  /** 运行历史自动清理策略：保留天数（未设 / 0 = 永久保留）。启动时按此清理已结束的运行记录。 */
  routineRunRetentionDays?: number
  /** 语音输入的转写语言 hint（PLAN-voice-input M2；未设/非法 = 'zh'，2026-11-22
   *  缺省裁定）。传给 SenseVoice 的 language 参数；'auto' 由模型自判（支持
   *  中/粤/英/日/韩），盘上显式写过的 'auto' 原样尊重。 */
  voiceLanguage?: 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'yue'
  /** PLAN-knowledge-base D7: 导入完成后自动把新源压入编译队列。默认关（手动编译为主）。 */
  knowledge?: { autoCompile?: boolean }
  /** 会话自动清理策略（对话管理 · 最长保留时长）：保留天数（未设 / 0 = 永久保留）。
   *  启动时及每次保存设置时按此清理过期的未置顶会话（置顶会话永不过期）。 */
  conversationRetentionDays?: number
  /** 侧边栏项目列表的排序方式（未设 = 'created'，即创建时间倒序）。 */
  projectSortMode?: ProjectSortMode
  /** 单次任务内 agent loop 的循环次数上限（每次 LLM 请求计一轮；达到上限会询问
   *  用户是否继续）。保存后从下一个回合生效。默认 200。 */
  maxLoopIterations?: number
  /** 同一会话内并行运行的子代理（专家）数量上限，超出的排队等待。保存后对
   *  下一次 spawn 生效。默认 5。 */
  maxParallelSubAgents?: number
  /** 全局同时运行的会话回合（agent loop）数量上限，超出的会话按「当前活跃回合数
   *  最少者优先」公平排队。保存后立即对后续排队/新回合生效。默认 2。 */
  maxConcurrentLoops?: number
  /**
   * 调试用：把每次 LLM 请求的完整报文原样写到 ~/.pulsemind/logs/llm-requests/。
   * 开发版默认开启；打包版需显式设为 true（读取按文件 mtime 缓存，改完下一次请求即生效）。
   */
  debugLlmRequests?: boolean
  /** LLM 请求自动重试的**附加** HTTP 状态码：服务端返回这些码时与 429/5xx 一样
   *  走重试退避（某些网关用自定义 4xx 表达瞬时限流/过载）。默认码表（429 + 5xx）
   *  永远生效，本配置是追加不是替换；缺失/空 = 只用默认码表。读取按文件 mtime
   *  缓存，改完对下一次请求生效（与 debugLlmRequests 同款）。归一化只保留
   *  400–599 的整数并去重（settings-store readRetryStatusCodes）。 */
  llmRetryStatusCodes?: number[]
  /** 调试用：主线程关键路径计时（src/main/perf/perf-log.ts 的 [perf] 行，
   *  现覆盖 emitMessages 与 saveConversation）。开关语义与 debugLlmRequests 相同。 */
  debugPerfLogs?: boolean
  /** 用户级 HTTP 代理地址（抓包调试，2026-10-27）：proxyEnabled 开启时主进程
   *  全部对外 HTTP 都走它 —— LLM 流/一次性调用与简单 fetch（api-proxy 的唯一
   *  fetch 点）、连接探针、webfetch（ipc 与 tool-runtime 两路）、MCP HTTP
   *  transport、例行 webhook，以及托管浏览器的启动参数（ManagedBackend 的
   *  Playwright proxy）。undici ProxyAgent 按 (proxyUrl, proxyStrictSSL) 缓存
   *  复用；读取走 mtime 缓存的 store，改完对下一次请求生效，无需重启。仅支持
   *  http/https 代理（Fiddler/Charles/mitmproxy 都是），socks 不支持。
   *  开关关闭或地址为空 = 直连。 */
  proxyUrl?: string
  /** 代理总开关（2026-10-30）：是否走代理由它决定，不再由「地址是否填写」
   *  推断——地址可以保留着随时重开。缺省 = 开（与 proxyStrictSSL 同款
   *  「只有显式 false 才关」），升级安装里已填地址的用户行为不变。 */
  proxyEnabled?: boolean
  /** 代理开启时的 HTTPS 证书校验开关（默认 true）：抓包工具解密 HTTPS 是用
   *  自签根证书重签目标站点的证书，而 undici 走 Node 内置 CA（不读系统
   *  钥匙串），不关它抓到的只有 CONNECT 隧道；关闭即跳过校验（requestTls/
   *  proxyTls rejectUnauthorized:false），仅调试场景使用。 */
  proxyStrictSSL?: boolean
  /** Browser runtime (A-M4). */
  browser?: {
    /** Default backend for conversations that never chose one ('managed'). */
    backend?: 'managed' | 'app-view'
    /** Launch the managed Chromium headless (default true). */
    headless?: boolean
    /** Per-call wall-clock budget in ms (default 60000, cap 300000). */
    timeoutMs?: number
    /** In-app pane width in px (A-M5) — remembered globally across sessions. */
    paneWidth?: number
    /** 面板页面的虚拟视口（2026-11-28，窗口大小与缩放）：页面按多大窗口
     *  渲染 + 显示框宽高比随之变化。absent = 1280×720（旧几何逐字节一致）。 */
    paneViewportW?: number
    paneViewportH?: number
    /** 面板页面的缩放档：null/absent = 自适应（按面板宽 fit 视口宽）；
     *  number = 绝对 zoom（1 = 页面按面板实际宽度 1:1 渲染）。 */
    paneZoom?: number | null
  }
  /** Rebound app-level shortcuts: action id → Electron accelerator. Only the
   *  overrides live here; defaults come from shared/shortcuts.ts, and both
   *  the native menu and the before-input fallback re-derive on save. */
  shortcuts?: Partial<Record<ShortcutActionId, string>>
  /** 上次使用的授权级别 / 模型 —— 「新建会话沿用上次选择」的那个全局变量。
   *  用户在任何会话上做的交互式修改（桌面 composer、welcome 页、插件面板、
   *  设置面板的默认模型）都会写到这里；新建会话把它落成自己的列作为初始值，
   *  之后每个会话各持各的配置，不再跟随。未设 = 沿用旧规则
   *  （DEFAULT_APPROVAL_MODE / activeProfileId），也是首次安装的初始态。 */
  lastUsedApprovalMode?: SandboxApprovalMode
  lastUsedProfileId?: string
  /** 备份保留天数（PLAN-security-hardening P3-a）：db/ 下形如
   *  `pulsemind.backup_*.db` / `pulsemind.db.bak_*.db` 的备份超过该天数即删。
   *  缺失/非法 = 默认 30；显式 0 = 永久保留。UI 暂不暴露（debugLlmRequests
   *  先例），settings.json 手工编辑即生效。 */
  backupRetentionDays?: number
  /** 密钥静态加密开关（PLAN-security-hardening P1，2026-09-25 改为 opt-in）：
   *  true = 非 ${VAR} 占位符的 apiKey/headers 以 enc:v1: 密文落盘（走
   *  safeStorage/钥匙串——macOS 首次会弹一次授权密码）。缺省/false = 明文
   *  落盘，由 P0 的 umask+0600 权限承担防护，完全不触碰钥匙串。已有密文
   *  在开关关闭后读取仍解密（兼容），下次保存自然回落明文。 */
  encryptSecrets?: boolean
  /** 记忆合并层水位（PLAN-memory-extraction-dedup P2）：上次增量合并的时间与
   *  当时提取类记忆总数。触发 = 水位后新增 ≥5 条或总量 >50，且距上次 ≥24h。
   *  lastAttemptAt 是失败/空结果的尝试时钟（2h 重试）——空转修复（2026-09-26）
   *  靠它跨重启仍然有效。主进程的 session-manager 在合并后回写这里，重启后
   *  水位不丢。 */
  memoryMergeWatermark?: { lastRunAt?: string; lastCount?: number; lastAttemptAt?: string }
  /** 记忆提取定时清扫间隔（小时）；0 = 关闭定时仅手动（PLAN-memory-wiki M2c）。 */
  memoryExtractIntervalHours?: number
  /** 记忆 wiki 化一次性迁移完成时刻（ISO）；存在即不再跑（PLAN-memory-wiki M5）。 */
  memoryPagesMigratedAt?: string
  /** 上次记忆提取清扫完成时刻（ISO）。主进程每轮 sweep 跑完落笔（定时与手动
   *  同源）；渲染端整存时由 SETTINGS_SET 保留——运行态字段，渲染端快照必旧。 */
  memoryLastSweepAt?: string
  /** 页面编译 watermark（PLAN-memory-wiki M6）。lastCursorAt（2026-10-27 分区
   *  整理）：选页游标（ISO）——下轮从 createdAt 晚于它的页起转，是位置不是成绩。 */
  memoryCompileWatermark?: { lastRunAt?: string; lastCount?: number; lastAttemptAt?: string; lastCursorAt?: string }
  /** 例行任务结算的 webhook 触达（PLAN-routine-triggers M1）：run 结算时向
   *  webhookUrl POST 一条 JSON 摘要（HMAC 签名，fire-and-forget，失败只落
   *  日志）。payload 只含 ids 与状态，不含转写正文。secret 支持 ${ENV}
   *  占位符（与供应商密钥同惯例，发送时解析）。桌面通知不受本节控制。 */
  notifications?: {
    webhookUrl?: string
    webhookSecret?: string
    /** Default true. */
    onSettled?: boolean
    /** PLAN-background-tasks B: a background task of a conversation the user is
     *  NOT watching fires an OS notification. Default true. */
    backgroundComplete?: boolean
    /** An ordinary chat turn that finishes while the user is NOT watching
     *  (window blurred/minimized, or another conversation) fires an OS
     *  notification. Default true. */
    turnComplete?: boolean
  }
  /** 代码编辑器设置（2027-01-02 刀三）：缩进/字号/换行/保存时格式化/按语言覆盖。 */
  editor?: EditorSettings
}
