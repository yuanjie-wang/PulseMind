export const IPC_CHANNELS = {
  // ── API ──
  API_FETCH: 'api:fetch',
  API_FETCH_STREAM: 'api:fetch-stream',
  API_ABORT_STREAM: 'api:abort-stream',
  API_STREAM_CHUNK: 'api:stream-chunk',
  API_STREAM_ERROR: 'api:stream-error',
  API_STREAM_DONE: 'api:stream-done',
  API_STREAM_RETRY: 'api:stream-retry',

  // ── App ──
  APP_GET_PLATFORM_INFO: 'app:get-platform-info',
  APP_GET_DATA_PATHS: 'app:get-data-paths',
  APP_SYSTEM_RESUMED: 'app:system-resumed',
  APP_SYSTEM_RESUMED_ACK: 'app:system-resumed-ack',
  // Renderer liveness heartbeat (renderer-health.ts): main pings, the preload
  // answers without touching React. A missing pong means the renderer can no
  // longer receive IPC at all — the post-sleep freeze where the process is
  // alive, the compositor keeps painting, and yet neither notifications nor a
  // `reload()` ever arrive.
  APP_RENDERER_PING: 'app:renderer-ping',
  APP_RENDERER_PONG: 'app:renderer-pong',
  APP_HOOKS_COMPLETED: 'app:hooks-completed',
  APP_SET_ACTIVE_CONVERSATION: 'app:set-active-conversation',
  APP_CONSUME_CRASH_RECOVERY: 'app:consume-crash-recovery',
  // Renderer → main.log, fire-and-forget. The renderer's console never reaches
  // main.log, so any diagnostic that must survive a packaged launch needs its
  // own sink (2026-11-22 copyCalibration audit: the raw/wire pair was
  // unrecoverable afterwards). Deliberately narrow: source + one line, no
  // payload bodies, no reply.
  APP_LOG_DIAGNOSTIC: 'app:log-diagnostic',
  // 原生菜单/加速键 → 渲染层动作（菜单点击或 before-input fallback 命中后推送）
  MENU_ACTION: 'app:menu-action',

  // ── Window chrome ──
  // 渲染层遮罩观察器上报「当前全屏遮罩的合成 alpha」→ 主进程把原生窗口按钮
  // 预混到同等暗度（OS 绘制的按钮在遮罩之上，遮罩盖不暗它们）
  WINDOW_SET_TITLE_BAR_MASK: 'window:set-title-bar-mask',

  // ── Conversation ──
  CONVERSATION_LIST: 'conversation:list',
  CONVERSATION_GET: 'conversation:get',
  CONVERSATION_SAVE: 'conversation:save',
  /** 消息级分叉（2026-12-13）：把 [0..upToMessageId] 复制进一条新会话。 */
  CONVERSATION_FORK: 'conversation:fork',
  CONVERSATION_DELETE: 'conversation:delete',
  /** 软删除撤销窗内的恢复（2026-12-12 Nielsen 审查 P0-2）：清回 deleted_at
   *  NULL；purge 过的行返回 false。 */
  CONVERSATION_RESTORE: 'conversation:restore',
  CONVERSATION_UPDATE_TITLE: 'conversation:updateTitle',
  CONVERSATION_UPDATE_SUMMARY: 'conversation:update-summary',
  CONVERSATION_UPDATE_KEYWORDS: 'conversation:update-keywords',
  CONVERSATION_GET_EXTRACTED_MSG_COUNT: 'conversation:get-extracted-msg-count',
  CONVERSATION_UPDATE_EXTRACTED_MSG_COUNT: 'conversation:update-extracted-msg-count',
  CONVERSATION_GET_EXPERIENCE_EXTRACTED_COUNT: 'conversation:get-experience-extracted-count',
  CONVERSATION_UPDATE_EXPERIENCE_EXTRACTED_COUNT: 'conversation:update-experience-extracted-count',
  CONVERSATION_LIST_FOR_MEMORY: 'conversation:list-for-memory',
  CONVERSATION_EXISTS: 'conversation:exists',
  /** 会话当前解析的工作区目录（侧栏「打开工作区」点击时现查）。 */
  CONVERSATION_GET_WORKSPACE_DIR: 'conversation:get-workspace-dir',
  CONVERSATION_TOKEN_STATS: 'conversation:token-stats',
  CONVERSATION_USAGE_ANALYTICS: 'conversation:usage-analytics',
  CONVERSATION_TOGGLE_PIN: 'conversation:toggle-pin',
  CONVERSATION_TOUCH: 'conversation:touch',
  CONVERSATION_SAVE_SYNC: 'conversation:save-sync',
  CONVERSATION_APPEND_MESSAGES: 'conversation:append-messages',
  /** ForkSeed 指针存储（M2）：主进程异步压缩落库共享前缀快照。 */
  CONVERSATION_SAVE_FORK_SEED: 'conversation:save-fork-seed',
  CONVERSATION_APPEND_MESSAGES_SYNC: 'conversation:append-messages-sync',
  CONVERSATION_UPDATE_MESSAGE_METADATA: 'conversation:update-message-metadata',
  CONVERSATION_SAVE_PLAN: 'conversation:save-plan',
  CONVERSATION_GET_PLAN: 'conversation:get-plan',
  CONVERSATION_HYDRATE: 'conversation:hydrate',
  CONVERSATION_GET_TOOL_RESULT: 'conversation:get-tool-result',
  CONVERSATION_SEARCH_TOOL_RESULTS: 'conversation:search-tool-results',
  CONVERSATION_REPLACE_MESSAGES: 'conversation:replace-messages',
  CONVERSATION_PERSIST_TOOL_RESULTS: 'conversation:persist-tool-results',
  CONVERSATION_SEARCH_KEYWORD: 'conversation:search-keyword',
  CONVERSATION_SEARCH_MESSAGES: 'conversation:search-messages',
  CONVERSATION_LAST_USER_MESSAGE: 'conversation:last-user-message',

  // ── Database ──
  DB_CHECK: 'db:check',

  // ── Dialog ──
  DIALOG_SHOW: 'dialog:show',
  DIALOG_SHOW_OPEN: 'dialog:show-open',
  DIALOG_SHOW_SAVE: 'dialog:show-save',

  // ── MCP ──
  MCP_LIST_SERVERS: 'mcp:list-servers',
  MCP_GET_SERVER: 'mcp:get-server',
  MCP_CALL_TOOL: 'mcp:call-tool',
  MCP_REGISTER_SERVER: 'mcp:register-server',
  MCP_UNREGISTER_SERVER: 'mcp:unregister-server',
  MCP_START_SERVER: 'mcp:start-server',
  MCP_STOP_SERVER: 'mcp:stop-server',
  MCP_RESTART_SERVER: 'mcp:restart-server',
  MCP_UPDATE_SERVER: 'mcp:update-server',
  MCP_RELOAD_SERVERS: 'mcp:reload-servers',
  MCP_SERVERS_CHANGED: 'mcp:servers-changed',
  MCP_UPDATE_SERVER_SUMMARY: 'mcp:update-server-summary',

  // ── Memory ──
  MEMORY_LIST: 'memory:list',
  MEMORY_SAVE: 'memory:save',
  MEMORY_COUNT: 'memory:count',
  MEMORY_UPDATE: 'memory:update',
  MEMORY_DELETE: 'memory:delete',
  MEMORY_SEARCH: 'memory:search',
  MEMORY_GET_MD: 'memory:get-md',
  MEMORY_SAVE_MD: 'memory:save-md',
  MEMORY_APPEND_MD: 'memory:append-md',

  // ── Memory pages（PLAN-memory-wiki，2026-10-25）── 旧 MEMORY_* 通道迁移期保持不动（旧表冻结只读）
  MEMORY_PAGE_LIST: 'memory-page:list',
  MEMORY_PAGE_GET: 'memory-page:get',
  MEMORY_PAGE_SEARCH: 'memory-page:search',
  MEMORY_PAGE_APPLY_OPS: 'memory-page:apply-ops',
  MEMORY_PAGE_TOUCH: 'memory-page:touch',
  MEMORY_PAGE_SET_ENABLED: 'memory-page:set-enabled',
  MEMORY_PAGE_DISTILL_SOP: 'memory-page:distill-sop',
  MEMORY_PAGE_DELETE: 'memory-page:delete',
  MEMORY_PAGE_CLEAR: 'memory-page:clear',
  MEMORY_PAGE_COUNT: 'memory-page:count',
  MEMORY_PAGE_CATALOG: 'memory-page:catalog',
  MEMORY_SWEEP_RUN: 'memory-sweep:run',

  // ── Experience 文件真源（经验 SKILL 化，2026-11-12）── 读 ~/.pulsemind/experience/<id>/EXPERIENCE.md
  EXPERIENCE_FILE_LIST: 'experience:list',

  // ── Settings ──
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  // Push to every window after a save: settings are per-process state (the
  // popout resolves its theme/locale from the same file), so a save in one
  // window must reach the others or their surfaces stay stale until reload.
  SETTINGS_CHANGED: 'settings:changed',

  // ── Shell ──
  SHELL_OPEN_FOLDER: 'shell:open-folder',
  SHELL_OPEN_EXTERNAL: 'shell:open-external',
  // 在文件管理器里定位并选中一项（shell.showItemInFolder）——预览 ⋯ 菜单的
  // 「打开所在文件夹」：目标是屏幕上的活动文件，Finder 打开其父目录并选中。
  SHELL_REVEAL_ITEM: 'shell:reveal-item',
  // 输入框右键的原生编辑菜单（剪切/复制/粘贴/全选 roles）。渲染端
  // installEditableContextMenu 是唯一调度者——只有右键落在可编辑元素上才发
  // 这条 IPC，主进程绝不按 webContents 'context-menu' 事件自动弹（转写里有
  // 选中文本时右键自定义菜单面会双开）。
  CONTEXT_MENU_EDIT: 'context-menu:edit',
  // 工作区代码选区右键菜单的「提问」回执：主进程把原生菜单的点击结果
  // （选中的代码原文）送回发起窗口的渲染端，再经 CustomEvent 交给 ChatBody。
  CONTEXT_MENU_EDIT_ASK: 'context-menu:edit-ask',

  // ── Skills ──
  SKILLS_GET_PREFERENCES: 'skills:get-preferences',
  SKILLS_SET_PREFERENCES: 'skills:set-preferences',
  SKILLS_UPDATE_PREFERENCES: 'skills:update-preferences',
  SKILLS_LIST_IMPORTED: 'skills:list-imported',
  SKILLS_DELETE_IMPORTED: 'skills:delete-imported',
  SKILLS_READ_RAW: 'skills:read-raw',
  SKILLS_WRITE: 'skills:write',
  SKILLS_WRITE_SOURCE: 'skills:write-source',
  SKILLS_IMPORT: 'skills:import',
  SKILLS_INSTALL: 'skills:install',
  SKILLS_ENSURE_BUILT_IN: 'skills:ensure-built-in',
  SKILLS_CHANGED: 'skills:changed',
  SKILLS_LIST_FILES: 'skills:list-files',
  SKILLS_READ_FILE: 'skills:read-file',
  // 技能使用计数（2026-10-27）：pick_skill 记账 + 技能中心卡片展示
  SKILL_USE_RECORD: 'skill-use:record',
  SKILL_USE_LIST: 'skill-use:list',

  // ── Chat slash commands (custom command files, 2026-12-17) ──
  CHAT_COMMANDS_LIST: 'chat-commands:list',

  // ── Template pack (2026-11-05 一次性导入：无密钥 welcome 引导卡上的
  // 「导入模板包」。zip = 整份 settings.json + 可选 skills/ + 可选 hooks/
  // + 可选 tools/，settings 整份替换语义) ──
  TEMPLATE_IMPORT: 'template:import',

  // ── Terminal ──
  TERMINAL_EXECUTE: 'terminal:execute',
  TERMINAL_EXEC_SYNC: 'terminal:exec-sync',
  TERMINAL_KILL: 'terminal:kill',
  // Background process mode (PLAN-coding-contract P0-3): spawn-now-return-pid,
  // pid-keyed log tail and reap. Agent-only in practice — the renderer bridge
  // implementations exist to satisfy the PulseHost shape.
  TERMINAL_EXECUTE_BACKGROUND: 'terminal:execute-background',
  TERMINAL_EXEC_LOGS: 'terminal:exec-logs',
  TERMINAL_EXEC_KILL: 'terminal:exec-kill',
  // Foreground → background promotion (PLAN-background-tasks A): the 运行中
  // 「转入后台」 button lands here through the engine's promoteToBackground
  // host call.
  TERMINAL_PROMOTE_BACKGROUND: 'terminal:promote-background',
  // Session exec allowlist (P0-2 #5): the 「本会话总是允许」 prefixes live in the
  // main-process session context; these carry reads/writes over the bridge.
  EXEC_ALLOWLIST_GET: 'exec:allowlist-get',
  EXEC_ALLOWLIST_ADD: 'exec:allowlist-add',
  TERMINAL_OUTPUT: 'terminal:output',
  TERMINAL_EXIT: 'terminal:exit',
  TERMINAL_ERROR: 'terminal:error',

  // ── Git ──
  GIT_INVOKE: 'git:invoke',

  // ── Tools ──
  TOOLS_GET_PREFERENCES: 'tools:get-preferences',
  TOOLS_SET_PREFERENCES: 'tools:set-preferences',

  // ── Utilities ──
  UTIL_READ_FILE: 'util:read-file',
  UTIL_READ_FILE_BINARY: 'util:read-file-binary',
  /** Fixed per-conversation task-start baseline for the preview review diff. */
  PREVIEW_GET_TASK_BASELINE: 'preview:get-task-baseline',
  UTIL_LIST_DIR: 'util:list-dir',
  UTIL_DELETE_PATH: 'util:delete-path',
  UTIL_EDIT_FILE: 'util:edit-file',
  UTIL_WRITE_FILE: 'util:write-file',
  UTIL_EDIT_DOCX: 'util:edit-docx',
  UTIL_EDIT_PPTX: 'util:edit-pptx',
  UTIL_EDIT_XLSX: 'util:edit-xlsx',
  UTIL_INSPECT_OFFICE: 'util:inspect-office',
  UTIL_READ_OFFICE: 'util:read-office',
  UTIL_SEARCH_OFFICE: 'util:search-office',
  UTIL_EXPORT_DOCUMENT: 'util:export-document',
  UTIL_SAVE_BASE64_IMAGE: 'util:save-base64-image',
  UTIL_SAVE_TEXT_PASTE: 'util:save-text-paste',
  /** 粘贴图片落盘（WYSIWYG markdown 编辑器）：原始字节存 tmp/paste-image/，
   *  回路径给 ![](path) 引用。 */
  UTIL_SAVE_PASTE_IMAGE: 'util:save-paste-image',
  UTIL_PREPARE_IMAGE_FOR_MODEL: 'util:prepare-image-for-model',
  UTIL_COPY_FILE_TO_TMP: 'util:copy-file-to-tmp',
  UTIL_COPY_FILE: 'util:copy-file',
  UTIL_CONVERT_TO_MARKDOWN: 'util:convert-to-markdown',
  UTIL_OCR_IMAGE: 'util:ocr-image',
  // ── 语音输入（PLAN-voice-input §3.6）：本地离线 ASR。转写吃 16k 单声道
  // Float32 PCM（重采样在渲染端完成）；模型管理只做导入（裁定 #7），广播
  // models-changed 让设置页与引导卡在导入/删除后自行刷新。
  ASR_GET_STATE: 'asr:get-state',
  ASR_TRANSCRIBE: 'asr:transcribe',
  /** 只预热引擎/模型（不转写）：快捷键按下时与录音并行，见 useVoiceInput。 */
  ASR_WARMUP: 'asr:warmup',
  ASR_IMPORT_MODEL: 'asr:import-model',
  ASR_REMOVE_MODEL: 'asr:remove-model',
  ASR_MODELS_CHANGED: 'asr:models-changed',
  // 工作区文件操作（PLAN-project-ide 刀三）：树的新建/重命名悬停动作。读同一
  // deny-root 语义的写门（guardFsTarget），无会话时即基线拒绝根。
  UTIL_CREATE_DIR: 'util:create-dir',
  UTIL_RENAME_PATH: 'util:rename-path',
  // 工作区内容搜索（PLAN-project-ide 刀二）：只读，随包 rg 流式收集到帽即杀。
  // 与 readFile 同类免确认——读在沙盒语义里本就到处可读。
  UTIL_SEARCH_WORKSPACE: 'util:search-workspace',
  // 分页文本读 + 文件名搜索（2026-11-29 agent read/find 去 shell 化）：只读，
  // 与 readFile 同类免确认。read 页读一次流式扫描顶掉 tail|head + wc -l 两次
  // spawn；find 是纯 Node walk（旧 shell find -iname + extra_args 退役）。
  UTIL_READ_FILE_PAGE: 'util:read-file-page',
  UTIL_FIND_FILES: 'util:find-files',
  // 原生目录列举（2026-12-01 agent list_dir 去 shell 化）：只读，与 readFile
  // 同类免确认。与 UTIL_LIST_DIR 不同——那条是工作台文件树的单层 name/path
  // 条目，这条带 mode/size/mtime 与 offset/limit/recursive（旧 ls -la 臂）。
  UTIL_LIST_DIRECTORY: 'util:list-directory',
  // Element-edit preview nonce (M10): the per-mount secret travels through a
  // main-process registry, never the frame URL (the edited page can read
  // location.search).
  UTIL_REGISTER_PREVIEW_NONCE: 'util:register-preview-nonce',
  // Preview-frame measurement: the sandboxed preview iframe's DOM is unreadable
  // from the renderer (opaque origin) — the main process reads it over
  // WebFrameMain instead (see main/preview/frame-measure.ts).
  UTIL_MEASURE_PREVIEW_FRAME: 'util:measure-preview-frame',
  // HTML artifact card → JPEG export: the card iframe is opaque-origin too, so
  // the export re-renders the card's tmp html copy in a hidden main-process
  // window and captures it (see main/preview/html-card-capture.ts).
  UTIL_EXPORT_HTML_CARD_IMAGE: 'util:export-html-card-image',
  FILE_STAT: 'file:stat',

  // ── Agent sessions (PLAN-0.3.5 M1.4④): engines hosted in main ──
  AGENT_SESSION_CREATE: 'agent-session:create',
  /** spawn 软隔离（worktree parity，2026-12-16）：渲染端 spawn-manager 把子
   *  代理的树注册进父会话的 sandbox ctx（ALS 在父层，git.service 的注册臂
   *  覆盖不到渲染端 IPC 路径）。 */
  AGENT_SESSION_REGISTER_WORKTREE: 'agent-session:register-worktree',
  AGENT_SESSION_ASK: 'agent-session:ask',
  AGENT_SESSION_CANCEL: 'agent-session:cancel',
  AGENT_SESSION_HISTORY: 'agent-session:history',
  AGENT_SESSION_EVENT: 'agent-session:event',
  SERVICE_GET_STATUS: 'service:get-status',
  SERVICE_SET_ENABLED: 'service:set-enabled',
  SERVICE_SET_PORT: 'service:set-port',
  SERVICE_RESET_TOKEN: 'service:reset-token',
  /** Zip the built browser extension and hand it to the user as a download. */
  EXTENSION_EXPORT_ZIP: 'extension:export-zip',
  AGENT_SESSION_HYDRATE: 'agent-session:hydrate',
  AGENT_SESSION_SNAPSHOT: 'agent-session:snapshot',
  AGENT_SESSION_ENGINE_CALL: 'agent-session:engine-call',
  AGENT_SESSION_REFRESH_OPTIONS: 'agent-session:refresh-options',
  // PLAN-background-tasks B: a background task finished in a conversation this
  // window is NOT watching — fire the OS notification (settings-gated).
  AGENT_SESSION_NOTIFY_BACKGROUND: 'agent-session:notify-background',
  // An ordinary chat turn finished while the user is NOT watching it (window
  // blurred/minimized or another conversation) — fire the OS notification
  // (settings.notifications.turnComplete, default on).
  AGENT_SESSION_NOTIFY_TURN_COMPLETE: 'agent-session:notify-turn-complete',
  // Main → renderer (2026-12-22): a desktop notification was clicked and asks
  // the main window to show a view (today: a task's run-history workspace).
  // The click always focuses the window first; this is the "open it" half.
  APP_NAVIGATE: 'app:navigate',
  // PLAN-background-tasks C: the delivery loop's idempotent entry — main
  // decides (gates) whether a pending notice becomes a synthetic turn now.
  AGENT_SESSION_DELIVER_BACKGROUND: 'agent-session:deliver-background',
  // ── Conversation popout (PLAN-conversation-popout 2026-10-30) ──
  /** Renderer → main: pop a conversation out into its own BrowserWindow. */
  POPOUT_OPEN: 'popout:open',
  /** Renderer → main: the conversations currently popped out (the main window
   *  re-syncs its registry on mount — a renderer reload rebuilds it empty). */
  POPOUT_LIST: 'popout:list',
  /** Renderer (popout boot) → main: fetch the donor's side-window seed (workbench
   *  open tab + preview file tabs) stashed at popoutOpen time. In-memory only —
   *  the entry dies with the popout window; nothing is persisted. */
  POPOUT_SEED: 'popout:seed',
  /** Main → every window: a popout opened/closed a conversation. The MAIN
   *  window consumes this (adopt the conversation for single-writer saves,
   *  clear its unread light); popout windows ignore it. */
  POPOUT_EVENT: 'popout:event',
  /** Main → every window: a conversation's title changed in the DB, so the
   *  other windows' in-memory sidebar lists can follow (title generation
   *  happens in whichever window drove the turn). */
  CONVERSATION_TITLE_CHANGED: 'conversation:title-changed',
  /** Main → every window（PLAN-extension-handoff）：一个扩展会话移交到了桌面端
   *  （origin 已重戳 'local'、扩展侧已解绑）。主窗消费（收养会话 + 内置浏览器
   *  打开移交的页面）；popout/项目沉浸窗口忽略。 */
  CONVERSATION_HANDOFF: 'conversation:handoff',
  // ── Project (immersive) window (2026-10-30) ──
  /** Renderer → main: open the immersive window for a project (idempotent —
   *  focuses the existing one). Project windows REUSE the popout window module
   *  and the POPOUT_EVENT channel; this invoke is the only new wire. */
  PROJECT_WINDOW_OPEN: 'project-window:open',
  /** Renderer → main: the conversation a secondary window is currently
   *  driving (null = none / a draft). Main resolves the sender window, records
   *  the watch and rebroadcasts POPOUT_EVENT itself, so the renderer never has
   *  to emit popout events. */
  SECONDARY_WATCH: 'secondary:watch',
  /** Renderer → main: focus the project's immersive window and switch it onto
   *  a conversation (main-window click on one of the project's conversations).
   *  Resolves false when the project has no open window — the caller then
   *  opens the conversation in-window as usual. */
  PROJECT_WINDOW_FOCUS_CONV: 'project-window:focus-conv',
  /** Main → the holding project window ONLY (targeted send, not a broadcast):
   *  switch the immersive window onto this conversation. The main window's
   *  POPOUT_EVENT handler must never see this — its else-branch would drop the
   *  conversation from the popped registry. */
  POPOUT_SWITCH: 'popout:switch',
  /** Renderer → main: the number of unsaved file drafts in this secondary
   *  window. Non-zero arms the main-side close guard; 0 disarms it. */
  SECONDARY_SET_DIRTY: 'secondary:set-dirty',
  /** Main → a secondary window asking it to resolve its unsaved drafts before
   *  closing (the window's close event was intercepted). */
  SECONDARY_CLOSE_REQUEST: 'secondary:close-request',
  /** Renderer → main: close this secondary window regardless of the guard
   *  (after save-all succeeded or the user chose discard). */
  SECONDARY_FORCE_CLOSE: 'secondary:force-close',
  /** Main → a project window: an intercepted immersive-window shortcut
   *  (before-input-event owns ⌘W/⌘B/… so DOM shortcuts stay predictable). */
  SECONDARY_SHORTCUT: 'secondary:shortcut',
  // ── Hosted (reverse-RPC) page tools (PLAN-browser-extension M0.2) ──
  HOSTED_TOOL_CALL: 'hosted:tool-call',

  // ── SubAgent ──

  // ── Knowledge Base ──
  KNOWLEDGE_LIST: 'knowledge:list',
  KNOWLEDGE_LIST_ADVANCED: 'knowledge:list-advanced',
  KNOWLEDGE_GET: 'knowledge:get',
  KNOWLEDGE_ADD_FILE: 'knowledge:add-file',
  KNOWLEDGE_PREPARE_IMPORT: 'knowledge:prepare-import',
  KNOWLEDGE_SCAN_FOLDER: 'knowledge:scan-folder',
  KNOWLEDGE_ADD_FOLDER: 'knowledge:add-folder',
  KNOWLEDGE_ADD_URL: 'knowledge:add-url',
  KNOWLEDGE_DELETE: 'knowledge:delete',
  KNOWLEDGE_REEXTRACT: 'knowledge:reextract',
  KNOWLEDGE_GET_RAW: 'knowledge:get-raw',
  KNOWLEDGE_GET_RAW_PATH: 'knowledge:get-raw-path',
  KNOWLEDGE_READ_WIKI: 'knowledge:read-wiki',
  KNOWLEDGE_WRITE_EXPERIENCE: 'knowledge:write-experience',
  KNOWLEDGE_WRITE_FAVORITE: 'knowledge:write-favorite',
  KNOWLEDGE_GET_STATS: 'knowledge:get-stats',
  KNOWLEDGE_APPLY_WIKI_CHANGES: 'knowledge:apply-wiki-changes',
  KNOWLEDGE_UPDATE_STATUS: 'knowledge:update-status',
  KNOWLEDGE_CLEAR_ALL: 'knowledge:clear-all',
  KNOWLEDGE_SEARCH_CONTENT: 'knowledge:search-content',
  KNOWLEDGE_REBUILD_INDEX: 'knowledge:rebuild-index',
  KNOWLEDGE_ABORT_IMPORT: 'knowledge:abort-import',
  KNOWLEDGE_SEARCH_WIKI: 'knowledge:search-wiki',
  KNOWLEDGE_GET_SCHEMA: 'knowledge:get-schema',
  KNOWLEDGE_GET_WIKI_DIR: 'knowledge:get-wiki-dir',
  KNOWLEDGE_REBUILD_WIKI: 'knowledge:rebuild-wiki',
  KNOWLEDGE_BASE_LIST: 'knowledge:base-list',
  KNOWLEDGE_BASE_CREATE: 'knowledge:base-create',
  KNOWLEDGE_BASE_RENAME: 'knowledge:base-rename',
  KNOWLEDGE_BASE_DELETE: 'knowledge:base-delete',
  KNOWLEDGE_SET_FILE_BASE: 'knowledge:set-file-base',
  KNOWLEDGE_SET_FILES_BASE: 'knowledge:set-files-base',

  // ── PLAN-0.4.0 M3: projects, sandbox, audit ──
  PROJECT_LIST: 'project:list',
  PROJECT_GET: 'project:get',
  PROJECT_CREATE: 'project:create',
  PROJECT_UPDATE: 'project:update',
  PROJECT_DELETE: 'project:delete',
  PROJECT_VALIDATE_DIR: 'project:validate-dir',
  PROJECT_REORDER: 'project:reorder',
  CONVERSATION_SET_PROJECT: 'conversation:set-project',
  // Worktree capability: binds a conversation to a git worktree by writing
  // conversations.workspace_dir — the first-priority arm of
  // resolveConversationWorkspace, so doCreateSession picks it up.
  CONVERSATION_SET_WORKSPACE_DIR: 'conversation:set-workspace-dir',
  CONVERSATION_SET_APPROVAL_MODE: 'conversation:set-approval-mode',
  CONVERSATION_SET_PROFILE: 'conversation:set-profile',
  CONVERSATION_SET_PLAN_MODE: 'conversation:set-plan-mode',
  CONVERSATION_SET_WORK_MODE: 'conversation:set-work-mode',

  // ── PLAN-0.4.0 M4: routines ──
  ROUTINE_LIST: 'routine:list',
  ROUTINE_GET: 'routine:get',
  ROUTINE_CREATE: 'routine:create',
  ROUTINE_UPDATE: 'routine:update',
  ROUTINE_DELETE: 'routine:delete',
  ROUTINE_TOGGLE: 'routine:toggle',
  ROUTINE_RUN: 'routine:run',
  /** 停止一次进行中的单笔运行（批量停止走 ROUTINE_BATCH_STOP）。 */
  ROUTINE_RUN_STOP: 'routine:run-stop',
  ROUTINE_RUNS: 'routine:runs',
  /** 手动清理运行历史（运行记录 + 它产生的对话）—— 见 routine-run-history。 */
  ROUTINE_RUN_DELETE: 'routine:run-delete',
  ROUTINE_RUNS_CLEAR: 'routine:runs-clear',
  ROUTINE_RUNS_PRUNE: 'routine:runs-prune',
  // ── PLAN-routine-batch: CSV 批量模式 ──
  ROUTINE_BATCH_RUN: 'routine:batch-run',
  ROUTINE_BATCH_STOP: 'routine:batch-stop',
  ROUTINE_BATCH_RESUME: 'routine:batch-resume',
  ROUTINE_BATCH_ITEMS: 'routine:batch-items',
  ROUTINE_CSV_PREVIEW: 'routine:csv-preview',
  /** PLAN-routine-triggers M1: the resolved loopback port of the webhook
   *  endpoint (0 = dormant), for the editor's fire-URL display. */
  ROUTINE_TRIGGERS_INFO: 'routine:triggers-info',

  // ── PLAN-workflow-engine: 工作流 + 流水线 ──
  PIPELINE_WORKFLOWS: 'pipeline:workflows',
  PIPELINE_RUN: 'pipeline:run',
  PIPELINE_STOP: 'pipeline:stop',
  PIPELINE_RERUN: 'pipeline:rerun',
  PIPELINE_RUNS: 'pipeline:runs',
  PIPELINE_BATCH_RUN: 'pipeline:batch-run',
  PIPELINE_BATCH_STOP: 'pipeline:batch-stop',

  // ── PLAN-share-import-export：日常任务/工作流的导入导出 ──
  SHARE_EXPORT: 'share:export',
  SHARE_IMPORT_PREVIEW: 'share:import-preview',
  SHARE_IMPORT_COMMIT: 'share:import-commit',

  // ── PLAN-0.4.0 M5: user tools (tool studio; presets per M5R) ──
  TOOL_LIST: 'tool:list',
  TOOL_GET: 'tool:get',
  TOOL_CREATE: 'tool:create',
  TOOL_UPDATE: 'tool:update',
  TOOL_DELETE: 'tool:delete',
  TOOL_DUPLICATE: 'tool:duplicate',
  TOOL_READ_HTML: 'tool:read-html',
  TOOL_WRITE_HTML: 'tool:write-html',
  TOOL_DELETED_PRESETS: 'tool:deleted-presets',
  TOOL_RESTORE_PRESETS: 'tool:restore-presets',
  TOOLBRIDGE_INVOKE: 'toolbridge:invoke',

  // ── Browser Use (A-M1): one channel for the whole capability ──
  BROWSER_RUN_CODE: 'browser:run-code',
  // ── 通用脚本执行模式（PLAN-code-mode）：模型写 JS 编排 agent.* facade，
  // 主进程 node:vm 沙盒执行，只回精简结果。 ──
  SCRIPT_RUN_CODE: 'script:run-code',
  // ── Browser pane (A-M5): in-app browser chrome ──
  BROWSER_PANE_STATE: 'browser:pane-state',
  BROWSER_PANE_WIDTH: 'browser:pane-width',
  /** 窗口大小与缩放（2026-11-28）：虚拟视口 + 缩放档的全局显示设置。 */
  BROWSER_PANE_DISPLAY: 'browser:pane-display',
  BROWSER_PANE_ACTION: 'browser:pane-action',
  BROWSER_PANE_UPDATE: 'browser:pane-update',
  // `<webview>` guest mirror (PLAN-webview-pivot wave 2): renderer owns the
  // elements, main owns tab identity + navigation authority.
  BROWSER_PANE_GUEST_MANIFEST: 'browser:pane-guest-manifest',
  BROWSER_PANE_GUEST_CREATED: 'browser:pane-guest-created',
  BROWSER_PANE_GUEST_ATTACHED: 'browser:pane-guest-attached',
  BROWSER_PANE_GUEST_DESTROYED: 'browser:pane-guest-destroyed',
  BROWSER_PANE_GUEST_ENSURE: 'browser:pane-guest-ensure',
  BROWSER_PANE_GUEST_REMOVE: 'browser:pane-guest-remove',
  // Address-bar history (PLAN-browser-pane-ux T3.3): manual navigation only,
  // globally shared, clearable from the suggestion dropdown's footer.
  BROWSER_HISTORY_QUERY: 'browser:history-query',
  BROWSER_HISTORY_CLEAR: 'browser:history-clear',
  BROWSER_FAVORITE_ADD: 'browser:favorite-add',
  BROWSER_FAVORITE_REMOVE: 'browser:favorite-remove',
  BROWSER_FAVORITE_LIST: 'browser:favorite-list',
  BROWSER_FAVORITE_QUERY: 'browser:favorite-query',
  BROWSER_FAVORITE_HAS: 'browser:favorite-has',
  // ── 代码符号索引（2026-12-31 第一刀）：@lezer 语法级提取 + 每项目 .pulsemind/codeindex/index.db。
  // outline / 跳转定义 / 查找引用；坐标 line 1-based、col 0-based UTF-16，
  // 与 CodeMirror/Lezer 同源。第二刀在此之上加边表与 code_index agent 工具。 ──
  CODE_INDEX_ENSURE: 'code-index:ensure',
  CODE_INDEX_STATUS: 'code-index:status',
  CODE_INDEX_OUTLINE: 'code-index:outline',
  CODE_INDEX_DEFINITION: 'code-index:definition',
  CODE_INDEX_REFERENCES: 'code-index:references',
  /** 符号图三查询（2026-12-31 第二刀）：callers / callees / hierarchy。 */
  CODE_INDEX_GRAPH: 'code-index:graph',
  /** 悬浮签名（2026-12-31 第三刀）：TS 语义签名优先、Lezer 大纲签名回落。 */
  CODE_INDEX_HOVER: 'code-index:hover',
  CODE_INDEX_COMPLETE: 'code-index:complete',
  CODE_INDEX_COMPLETION_INFO: 'code-index:completion-info',
  /** 诊断（2027-01-02 刀一）：TS 语法/语义错误 → 波浪线 + 问题条。 */
  CODE_INDEX_DIAGNOSTICS: 'code-index:diagnostics',
  /** 格式化 / 符号重命名 / 快速修复 / 跨文件编辑落盘（2027-01-02 刀二）。 */
  CODE_INDEX_FORMAT: 'code-index:format',
  CODE_INDEX_RENAME: 'code-index:rename',
  CODE_INDEX_CODE_ACTIONS: 'code-index:code-actions',
  CODE_INDEX_APPLY_EDITS: 'code-index:apply-edits',
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]
