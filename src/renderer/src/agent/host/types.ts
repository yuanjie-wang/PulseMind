import type { ElectronAPI } from '../../types/electron'

/**
 * The slice of the ElectronAPI surface that the agent graph actually touches
 * (engine, tool executors, prompt builder, caches, one-shot agents, adapter
 * non-stream fetch). Declaring it as an explicit seam lets the same agent code
 * run against:
 *   - the renderer bridge today  → createRendererHost(window.electronAPI)
 *   - the main-process host (M1.4, Node natives + direct fetch)
 *   - a mock host in tests
 * Keep keys in sync with actual usage; tsc fails loudly when a key drifts.
 */
export const HOST_METHOD_KEYS = [
  // LLM transport
  'apiFetchStream',
  'apiAbortStream',
  'apiFetch',
  'onApiStreamChunk',
  'onApiStreamError',
  'onApiStreamDone',
  'onApiStreamRetry',
  // terminal
  'executeCommand',
  'execCommandSync',
  'killCommand',
  // background process mode (PLAN-coding-contract P0-3) + session exec
  // allowlist (P0-2) + foreground promotion (PLAN-background-tasks A) —
  // main-host-only in practice, see main-host.ts
  'executeBackground',
  'execLogs',
  'execList',
  'execAlive',
  'execKill',
  'promoteToBackground',
  'getExecAllowlist',
  'addExecAllowlist',
  'onTerminalOutput',
  'onTerminalExit',
  'onTerminalError',
  // filesystem
  'readFile',
  // 分页文本读 / 工作区内容搜索 / 文件名搜索（2026-11-29 read/search/find
  // 去 shell 化）：agent 执行器的直连服务面，固定 argv + 主进程 fs。
  'readFilePage',
  'searchWorkspace',
  // 符号图三查询（2026-12-31 第二刀 code_index 工具的面）
  'codeIndexGraph',
  'findFiles',
  // 原生目录列举（2026-12-01 list_dir 去 shell 化）：旧 `ls -la`/PowerShell 臂退役。
  'listDirectory',
  'writeFile',
  'editFile',
  'getFileStat',
  'convertFileToMarkdown',
  'ocrImage',
  'copyFileToTmp',
  'saveBase64Image',
  // 图片 → 模型输入（PLAN-0.5.3 二）：ensureImageData 按 ImageBlock.path 补 data
  'prepareImageForModel',
  // git
  'gitInvoke',
  // spawn 软隔离（worktree parity，2026-12-16）：spawn-manager 建树后把子会话
  // 绑定 DB 行（stub-insert）+ 注册进父会话 sandbox ctx。setConversationWorkspaceDir
  // 走既有 IPC；registerSessionWorktree 是 agent-session 面（main-host 直连）。
  'setConversationWorkspaceDir',
  'registerSessionWorktree',
  // mcp
  'mcpListServers',
  'mcpStartServer',
  'mcpRegisterServer',
  'mcpUpdateServerSummary',
  'mcpCallTool',
  'onMcpServersChanged',
  // browser (A-M1)
  'browserRunCode',
  // 通用脚本执行模式（PLAN-code-mode）
  'scriptRunCode',
  // hosted page tools (browser extension reverse RPC, PLAN-browser-extension M0.2)
  'hostedToolCall',
  'onSkillsChanged',
  // skills / experience
  'getSkillPreferences',
  'setSkillPreferences',
  'updateSkillPreferences',
  'readSkillRaw',
  'installSkill',
  'writeSkillSource',
  // memory / knowledge / conversation store
  'saveMemory',
  'searchConversationsByKeyword',
  'getToolResult',
  'searchToolResults',
  'getConversation',
  // persistence
  'saveConversation',
  'appendConversationMessages',
  'saveForkSeed',
  'persistToolResults',
  'saveConversationPlan',
  'getConversationPlan',
  // misc
  'getSettings',
  // 逐请求诊断落 main.log（renderer console 不进该文件）——copyCalibration
  // 的 raw/wire 配对行走这条，主进程宿主与渲染桥各实现一次。
  'logDiagnostic',
  // knowledge (KnowledgeManager + engine knowledge tools)
  'knowledgeAddFile',
  'knowledgeAddFolder',
  'knowledgeAddUrl',
  'knowledgeApplyWikiChanges',
  'knowledgeClearAll',
  'knowledgeDelete',
  'knowledgeGetFile',
  'knowledgeGetRaw',
  'knowledgeGetRawPath',
  'knowledgeGetStats',
  'knowledgeListAdvanced',
  'knowledgeListFiles',
  'knowledgePrepareImport',
  'knowledgeReadWiki',
  'knowledgeRebuildIndex',
  'knowledgeScanFolder',
  'knowledgeSearchContent',
  'knowledgeSearchWiki',
  'knowledgeGetSchema',
  'knowledgeGetWikiDir',
  'knowledgeRebuildWiki',
  'knowledgeListBases',
  'knowledgeCreateBase',
  'knowledgeRenameBase',
  'knowledgeDeleteBase',
  'knowledgeSetFileBase',
  'knowledgeSetFilesBase',
  'knowledgeReextract',
  'editDocx',
  'editPptx',
  'editXlsx',
  'inspectOffice',
  'readOffice',
  'searchOffice',
  'exportDocument',
  'knowledgeWriteExperience',
  // memory store + conversation summary counters (MemoryManager)
  'countMemories',
  'deleteMemory',
  'getMemoryMd',
  'saveMemoryMd',
  'listMemories',
  'searchMemories',
  'updateMemory',
  'listConversationsForMemory',
  'conversationExists',
  'getConversationExperienceExtractedCount',
  'getConversationExtractedMsgCount',
  'updateConversationExperienceExtractedCount',
  'updateConversationExtractedMsgCount',
  'updateConversationKeywords',
  'updateConversationSummary',
  // memory pages（PLAN-memory-wiki）
  'listMemoryPages',
  // 经验文件真源（2026-11-12）：磁盘 EXPERIENCE.md，与 listMemoryPages 同形不同源
  'listExperienceFiles',
  'searchMemoryPages',
  'applyMemoryPageOps',
  // pick_skill 的经验选中记账（PLAN-experience-sop B5）
  'touchMemoryPage',
  // pick_skill 的技能选中记账（2026-10-27，技能卡「使用 N 次」）
  'recordSkillUse',
] as const

export type HostMethodKey = (typeof HOST_METHOD_KEYS)[number]

export type PulseHost = Pick<ElectronAPI, HostMethodKey>

export type { BackgroundTaskHostApi } from '../../../../shared/types/background-tasks'
