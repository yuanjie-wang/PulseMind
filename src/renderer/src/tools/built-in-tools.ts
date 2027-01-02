import type { ToolDefinition } from './types'
import { toolInstructions } from './tool-instructions'

/**
 * Built-in tools compatible with Claude Code / OpenClaw tool ecosystems.
 *
 * Each tool has:
 * - A JSON Schema input_schema (used as Anthropic tool_use parameters)
 * - Markdown instructions injected into the system prompt
 */
export const BUILT_IN_TOOLS: ToolDefinition[] = [
  // ── read ──────────────────────────────────────────────────────────
  {
    name: 'read',
    description:
      'Read a file. Lines carry absolute line-number prefixes ("N\\t", cat -n style) — coordinates for referencing, never part of the file; a --- File Metadata --- header shows path/size/range. Page large files with offset/limit, or jump to a pattern with context. PDF/DOCX/XLSX and other document formats auto-convert to markdown.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path to the file to read.',
        },
        offset: {
          type: 'integer',
          description: 'Start line (1-based). Ignored when pattern is set.',
        },
        limit: {
          type: 'integer',
          description: 'Max lines (default 500, hard cap 1000); in pattern mode: total across matches.',
        },
        pattern: {
          type: 'string',
          description: 'Jump-read: fixed-string, case-insensitive — matching lines + context with absolute line numbers; avoids paging.',
        },
        context: {
          type: 'integer',
          description: 'Lines of context around each pattern hit (0-5, default 0). Pattern mode only.',
        },
        binary: {
          type: 'boolean',
          description: 'Output hex dump via xxd instead of text.',
        },
      },
      required: ['file_path'],
    },
    instructions: toolInstructions.read,
    builtIn: true,
  },

  // ── ocr ───────────────────────────────────────────────────────────
  {
    name: 'ocr',
    description:
      'Recognize text in an IMAGE (screenshot / photo / scan) with a bundled PP-OCRv4 model — fully offline, no network or API key. Returns text plus per-line confidence in reading order; include_layout adds pixel boxes. Use for image files on disk (`read` refuses images and points here). Images the user attached are already visible — OCR only when exact text/coordinates/confidence matter. NOT for PDFs: text PDFs go through `read`; a scanned PDF must be turned into images first.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the image. Exactly one of file_path / files.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Batch: up to 10 image paths, one section each; a failed file is [FAILED] without affecting the rest.',
          maxItems: 10,
        },
        include_layout: {
          type: 'boolean',
          description: 'Also return per-line bounding boxes [x0,y0,x1,y1] in image pixels.',
        },
        crop: {
          type: 'object',
          description: 'Recognize only this region, in FULL-image pixel coordinates (same system as include_layout boxes — feed a line\'s box to re-read it). Clamped; returned boxes stay full-image.',
          properties: {
            x0: { type: 'number' }, y0: { type: 'number' },
            x1: { type: 'number' }, y1: { type: 'number' },
          },
          required: ['x0', 'y0', 'x1', 'y1'],
        },
        det_limit: {
          type: 'number',
          description: 'Detection resolution cap (longest side, default 960, max 2000). Raise only for native high-res sources; upscaling a compressed screenshot reads WORSE.',
        },
        tile: {
          type: 'boolean',
          description: 'Split a tall image into horizontal bands at ~1:1 scale — for LONG screenshots where the whole-image pass downscales text. Boxes stay full-image. Mutually exclusive with crop.',
        },
        include_dropped: {
          type: 'boolean',
          description: 'Also list lines filtered out as interface noise.',
        },
      },
      required: ['file_path'],
    },
    // PLAN-lazy-tool-call（2026-12-20，第一批裁定 5）：转懒加载——schema 与手册经
    // pick_tool 的 help 结果进会话，调用走 call。行为约束在 pick_tool 描述的索引行
    // 上留一句（builtin-gate.ts 的 BUILTIN_LAZY_NOTES），默认可见。
    instructions: toolInstructions.ocr,
    builtIn: true,
    availability: 'gated',
  },

  // ── write ─────────────────────────────────────────────────────────
  {
    name: 'write',
    description:
      'Write content to a file. Overwrites by default; append:true appends. Content >10KB auto-splits into chunks. Prefer edit for targeted changes. ALWAYS create files with this tool, never shell redirection/heredoc — the app auto-previews files written this way, and shell-written files bypass workspace isolation.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path to the target file.',
        },
        content: {
          type: 'string',
          description: 'The text content to write.',
        },
        append: {
          type: 'boolean',
          description: 'Append instead of overwrite.',
        },
      },
      required: ['file_path', 'content'],
    },
    instructions: toolInstructions.write,
    builtIn: true,
  },

  // ── edit ──────────────────────────────────────────────────────────
  {
    name: 'edit',
    description:
      'Apply an exact text replacement to one file. Supply file_path plus old_str and new_str; old_str must match exactly (uniquely unless multi: true).',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute path of the file to edit.',
        },
        old_str: {
          type: 'string',
          description: 'Exact text to replace; must match uniquely (or set multi: true).',
        },
        new_str: {
          type: 'string',
          description: 'Replacement text (empty string deletes).',
        },
        multi: {
          type: 'boolean',
          description: 'Replace ALL occurrences of old_str.',
        },
      },
    },
    instructions: toolInstructions.edit,
    builtIn: true,
  },

  // ── list_dir ──────────────────────────────────────────────────────
  {
    name: 'list_dir',
    description: 'List directory contents with optional recursion (excludes hidden files).',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        dir_path: {
          type: 'string',
          description: 'Absolute path to the directory to list.',
        },
        recursive: {
          type: 'boolean',
          description: 'List recursively (depth 2); call again on a subdirectory to go deeper.',
        },
        limit: {
          type: 'integer',
          description: 'Max entries (default first 100); use with offset to paginate. A count equal to limit means there may be more — raise offset by limit.',
        },
        offset: {
          type: 'integer',
          description: 'Entries to skip (use with limit for pagination).',
        },
      },
      required: ['dir_path'],
    },
    builtIn: true,
  },

  // ── search ────────────────────────────────────────────────────────
  {
    name: 'search',
    description: 'Search for a pattern in files using ripgrep.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query or regex pattern.',
        },
        search_dir: {
          type: 'string',
          description: 'Directory or single file to search in (a file searches just that file).',
        },
        include: {
          type: 'string',
          description: 'Glob(s) to include, comma-separated (e.g. "*.ts").',
        },
        exclude: {
          type: 'string',
          description: 'Glob(s) to exclude, comma-separated (e.g. "*.test.ts" or "node_modules").',
        },
        output_mode: {
          type: 'string',
          enum: ['content', 'files_with_matches', 'count'],
          description: 'content (default) | files_with_matches: paths only — cheapest way to learn WHICH files to read | count: matches per file.',
        },
        context: {
          type: 'integer',
          description: 'Context lines around each match (0-5, default 0). Content mode only.',
        },
      },
      required: ['query'],
    },
    instructions: toolInstructions.search,
    builtIn: true,
  },

  // ── code_index（2026-12-31 第二刀；2027-01-01 第七刀加 references 与范围参数；
  // 同日第八刀加 impact / explore）──
  // wire 预算（browser-context-budget 钉）：参数协议细节全在不进 wire 的
  // instructions 里，description / 参数描述只留一句。
  {
    name: 'code_index',
    description:
      'Query the workspace symbol graph: callers, callees, hierarchy, references, impact (transitive dependents), explore (query -> source of relevant symbols + call paths), modules (Maven/Gradle module dependency graph). Rows carry file:line — confirm with read.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['callers', 'callees', 'hierarchy', 'references', 'impact', 'explore', 'modules'],
          description: 'Query kind. modules takes no symbol.',
        },
        symbol: {
          type: 'string',
          description: 'Symbol name, or query text for `explore` (omit for `modules`).',
        },
        container: {
          type: 'string',
          description: 'Enclosing class/namespace when names collide.',
        },
        include: {
          type: 'string',
          description: 'Path glob(s), comma-separated.',
        },
        exclude: {
          type: 'string',
          description: 'Path glob(s) to exclude, comma-separated.',
        },
        tests: {
          type: 'boolean',
          description: 'Set false to exclude test files (default true).',
        },
        unique: {
          type: 'boolean',
          description: 'callees: fold per target with count.',
        },
        depth: {
          type: 'number',
          description: 'impact: BFS levels (default 2).',
        },
        include_source: {
          type: 'boolean',
          description: 'explore: false returns symbol summary without source (default true).',
        },
        brief: {
          type: 'boolean',
          description: 'explore: true returns one concise location line per name (multi-symbol groups keep only the first candidate), no source.',
        },
        group_by: {
          type: 'string',
          enum: ['file', 'dir', 'module'],
          description: 'Aggregate graph rows into file/dir/module buckets instead of listing rows.',
        },
      },
      required: ['action'],
    },
    instructions: toolInstructions.code_index,
    builtIn: true,
  },

  // ── find ─────────────────────────────────────────────────────────
  {
    name: 'find',
    description:
      'Search for files by name pattern using glob (e.g. "*.ts"). Auto-excludes node_modules, .git and .pulsemind; includes hidden files. For content search, use search tool. Prefer over shell find.',
    category: 'file',
    input_schema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern (case-insensitive). Omit to match all files (useful with type).',
        },
        search_dir: {
          type: 'string',
          description: 'Directory to search in, or a single file to match its own name.',
        },
        max_depth: {
          type: 'integer',
          description: 'Max directory depth (default 10, hard cap 10).',
        },
        type: {
          type: 'string',
          description: 'File type filter: "f" for files only, "d" for directories only. Omit for both.',
        },
      },
      required: [],
    },
    builtIn: true,
  },

  // ── ask_user ──────────────────────────────────────────────────────
  {
    name: 'ask_user',
    description: 'Present fixed options for user selection. Must be used for 2+ choices.',
    category: 'session',
    input_schema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The question or prompt shown to the user',
        },
        choices: {
          type: 'array',
          items: {
            type: 'string',
          },
          description: 'List of available options as string array, cannot be empty',
        },
        multi: {
          type: 'boolean',
          description: 'Allow multiple selections; default false for single choice',
          default: false,
        },
      },
      required: ['prompt', 'choices'],
    },
    instructions: toolInstructions.ask_user,
    builtIn: true,
  },

  // ── exec ──────────────────────────────────────────────────────────
  {
    name: 'exec',
    description: 'Execute a shell command on the local machine.',
    category: 'shell',
    input_schema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command; pipes and chaining OK. Never write files via redirection/heredoc — use the write tool.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory.',
        },
        timeout: {
          type: 'integer',
          description: 'Foreground: idle timeout in seconds (killed if silent that long). With background:true: wall-clock limit in seconds (killed when exceeded; omitted = no limit).',
        },
        background: {
          type: 'boolean',
          description: 'Run in the background: returns a pid IMMEDIATELY — watch with exec_logs(pid), stop with exec_kill(pid). Use for dev servers and anything taking minutes. Optional timeout caps its wall-clock lifetime.',
        },
        name: {
          type: 'string',
          description: 'A short human task name (≤20 chars, e.g. "前端构建") shown on the task panel; REQUIRED with background:true.',
        },
        sudo: {
          type: 'boolean',
          description: 'Run with admin/root privileges (sudo/UAC).',
        },
      },
      required: ['command'],
    },
    instructions: toolInstructions.exec,
    builtIn: true,
  },

  // ── background-process channels (PLAN-coding-contract P0-3) ──
  {
    name: 'exec_logs',
    description: 'Read the output log of a background process (exec with background:true). Pass its pid; call again to follow progress. Ends with "[exited code=N]" once the process has ended.',
    category: 'shell',
    input_schema: {
      type: 'object',
      properties: {
        pid: {
          type: 'integer',
          description: 'The pid returned by the background exec result.',
        },
        tail: {
          type: 'integer',
          description: 'How many bytes of the log tail to return (default 8KB, max 64KB).',
        },
      },
      required: ['pid'],
    },
    instructions: toolInstructions.exec_logs,
    builtIn: true,
  },

  {
    name: 'exec_kill',
    description:
      'Stop a background process (exec with background:true) by its pid. Only pids from this session are accepted; confirm exit with exec_logs(pid).',
    category: 'shell',
    input_schema: {
      type: 'object',
      properties: {
        pid: {
          type: 'integer',
          description: 'The pid returned by the background exec result.',
        },
      },
      required: ['pid'],
    },
    builtIn: true,
  },

  {
    name: 'exec_list',
    description: 'List this conversation\'s background tasks (most recent first): pid, name, status (running / ended with exit code / killed), start time, command. Use after a context compaction or restart, or before polling a long build.',
    category: 'shell',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
    builtIn: true,
  },

  {
    name: 'install',
    description:
      'Install a skill or register an MCP server. type="skill" with "content" (complete SKILL.md) writes+registers+enables in one step, never overwriting; with only "name", registers an already-written ~/.pulsemind/skills/<name>/SKILL.md. type="mcp" with "config" registers and starts the server. Skills are editable on disk — the next pick_skill serves the new text. Activate the create_skill or create_mcp skill first for the authoring formats.',
    category: 'skills',
    input_schema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['skill', 'mcp'],
          description:
            '"skill" — register from SKILL.md text in "content", or an existing file via "name". "mcp" — register a server from "config".',
        },
        content: {
          type: 'string',
          description:
            'type="skill" only: the COMPLETE SKILL.md — YAML frontmatter (name/description/category/triggers) plus body; frontmatter "name" becomes the directory name. Never overwrites — edit the file directly for revisions. Optional "name" must equal the frontmatter name.',
        },
        config: {
          type: 'object',
          description:
            'type="mcp" only: { name, command, args, env } for stdio, { name, url, headers } for sse / streamable-http, optional requireApproval. Optional "name" must equal config.name.',
        },
        name: {
          type: 'string',
          description:
            'For "skill" without "content": the directory under ~/.pulsemind/skills/ to register and enable. Otherwise optional and must match the frontmatter name / config.name.',
        },
      },
      required: ['type'],
    },
    // PLAN-lazy-tool-call（2026-12-20，第一批裁定 5）：转懒加载——schema 与手册经
    // pick_tool 的 help 结果进会话，调用走 call。
    instructions: toolInstructions.install,
    builtIn: true,
    availability: 'gated',
  },

  // ── webfetch ───────────────────────────────────────────────────────
  {
    name: 'webfetch',
    description: 'Fetch a URL and return its content as text. Supports GET and POST requests. Set raw:true for JSON/API payloads you will parse — the body comes back as-is, without the metadata header.',
    category: 'web',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch.' },
        method: { type: 'string', enum: ['GET', 'POST'], description: 'HTTP method (GET or POST).' },
        headers: { type: 'object', description: 'Optional HTTP headers as key-value pairs (e.g. {"Authorization": "Bearer xxx"}).' },
        body: { type: 'string', description: 'Request body for POST requests.' },
        raw: {
          type: 'boolean',
          description: 'Return the body exactly as received, no header — for JSON/API payloads you will parse. Default false.',
        },
        maxLength: {
          type: 'integer',
          description: 'Clip the body to this many characters (a trailing note states the original size); default no clip (the engine-wide guardrail still saves oversized results under ~/.pulsemind/tmp/trunc/).',
        },      },
      required: ['url'],
    },
    // PLAN-lazy-tool-call（2026-12-20，第一批裁定 5）：转懒加载——schema 与手册经
    // pick_tool 的 help 结果进会话，调用走 call。
    instructions: toolInstructions.webfetch,
    builtIn: true,
    availability: 'gated',
  },

  // ── recall（PLAN-recall-unification，2026-10-25）──
  // 联邦检索一元化：memory_search / conversation_search / knowledge_search 三合
  // 一（用户裁定：数据源类型对模型无意义，能提供相关信息就行）。无 sources/type
  // 参数；源只出现在结果信封的标签里（后续动作说明书）。always —— 采纳率是本
  // 工具的存在理由，不做激活门。
  {
    name: 'recall',
    description: 'Search EVERYTHING local in one call — memory pages (preferences, decisions, facts), past conversation records, and the knowledge base (compiled wiki + raw documents). Nothing is injected automatically; this is the only view — on a task-bearing turn, recall BEFORE acting.',
    category: 'memory',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword query across all stores (Chinese supported, 2-4 char terms work).',
        },
        limit: {
          type: 'integer',
          description: 'Max results to return.',
        },
      },
      required: ['query'],
    },
    instructions: toolInstructions.recall,
    builtIn: true,
    availability: 'always',
  },

  // ── memory_save ────────────────────────────────────────────────────
  // Lazy（PLAN-lazy-tool-call，2026-12-20 第一批裁定 5，翻转 2026-10-10 的
  // 「读写都常驻」）：recall 仍直出——检索是每回合都可能用到的读；写入是长尾，
  // schema 与手册随 pick_tool 的 help 进会话一次，调用走 call。它的关键约束
  // （只存关于用户的知识、fact/preference 一句话 ≤100 字符）在 pick_tool 描述的
  // 索引行上留一句（builtin-gate.ts 的 BUILTIN_LAZY_NOTES），默认可见；长度那条
  // 引擎本来就强制（executors/domain-tools.ts）。
  {
    // v3（2026-11-16，与 SessionReviewAgent A 节对齐）：memory_save 只维护记忆页
    // （preference/decision/fact，类型定义与「关于用户」导向同提取协议），经验页
    // 是提取协议的专属写者——枚举不带 experience，撞上经验页的回落 update 由执行
    // 器拒绝（无模板覆盖会弄坏磁盘上的 EXPERIENCE.md）。写面语义：title 命中既有
    // 记忆页 → update（content = 完整修订稿，type 沿用旧页）；未命中 → create。
    name: 'memory_save',
    description: "Save or update a memory page about THE USER. Types (same bar as automatic extraction): preference (how they want things done), decision (a choice they made or ratified), fact (durable truth about who they are — never tooling/codebase/environment behavior). A matching `title` UPDATES that page (content = full revised body; the page's type is kept); otherwise a new page is created. fact/preference: ONE sentence; decision: full structured content.",
    category: 'memory',
    input_schema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Unique topic name. Reusing an existing title updates that page.',
        },
        content: {
          type: 'string',
          description: 'Page body. For fact/preference: ONE sentence, at most 100 characters. For decision: full structured content.',
        },
        type: {
          type: 'string',
          description: 'Page type. Experiences are NOT a type here — session review distills them automatically.',
          enum: ['fact', 'decision', 'preference'],
        },
        summary: {
          type: 'string',
          description: 'ONE-sentence conclusion, max 50 chars (required for decision pages).',
        },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Likely search terms (optional, 2-4).',
        },
      },
      required: ['title', 'content'],
    },
    instructions: toolInstructions.memory_save,
    builtIn: true,
    availability: 'gated',
  },

  // ── tool_result_search ────────────────────────────────────────────────
  // 压缩结果的取回是上下文治理的取回半边。availability 是 'always' 而非
  // gated——占位符出现在对话中段时模型必须能立即取回，不能先经 pick_tool
  // 取一次（2026-10-26 修正本注释：旧文说「仍 gated」与代码相悖；该工具当天
  // 还被发现从未接过执行器，模型调用落到 shell 兜底路径以 exit 0 假成功收场）。
  // 2026-12-20 PLAN-lazy-tool-call 第二批裁定 ①：其余长尾转懒加载时它仍直出。
  {
    name: 'tool_result_search',
    description: 'Look up compressed/archived tool results by tool_result_id, or find them by keyword, file path or tool name.',
    category: 'memory',
    input_schema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more tool_result_id values to look up (full original content).',
        },
        query: {
          type: 'string',
          description: 'Keyword(s) to search inside archived tool results (space-separated terms are ANDed). Use when the id was lost to compaction.',
        },
        path: {
          type: 'string',
          description: 'File path substring to find archived results that mention it (read results carry their Path: header).',
        },
        tool: {
          type: 'string',
          description: 'Restrict the search to one tool name (e.g. read, exec, edit).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum search hits to list (default 10, max 50).',
        },
      },
    },
    instructions: toolInstructions.tool_result_search,
    builtIn: true,
    // Always available: compacted tool_results surface as ⟨archived: xxx⟩
    // placeholders mid-conversation, and the model must be able to resolve them
    // on the spot — no pick_tool round trip first.
    availability: 'always',
  },

  // ── pick_skill ──────────────────────────────────────────────────────
  {
    name: 'pick_skill',
    description: 'Select and activate the most relevant skill — an installed skill or an experience learned from past conversations — by intent or name.',
    category: 'skills',
    input_schema: {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          description: 'What the user wants to accomplish; used to select the most relevant skill or experience. Ignored if "name" is provided.',
        },
        name: {
          type: 'string',
          description:
            'The exact name of a skill, or the exact title (or an alias) of an experience, to activate directly. When provided, the entry is looked up by name instead of using LLM-based intent matching.',
        },
      },
      oneOf: [{ required: ['intent'] }, { required: ['name'] }],
    },
    instructions: toolInstructions.pick_skill,
    builtIn: true,
  },

  // ── pick_tool ──────────────────────────────────────────────────────
  {
    name: 'pick_tool',
    description: 'Load the schema and manual of a lazy tool — MCP tools or gated built-in categories that are not in your tool list — by exact names, server/category, or intent, then invoke it with `call`. Call with NO arguments to list every lazy tool and which ones you already loaded — do this instead of guessing whether a tool exists.',
    category: 'skills',
    input_schema: {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          description:
            'What you want to accomplish; used to select the most relevant lazy tools. Ignored if "names" or "serverName" is provided.',
        },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact lazy tool names to load. When provided, intent is ignored.',
        },
        serverName: {
          type: 'string',
          description:
            'An MCP server id or a built-in category: loads all its tools. Ignored if "names" is provided.',
        },
      },
    },
    builtIn: true,
  },

  // ── office_edit (PLAN-office-editing, merged 2026-10-04) ───────────
  // One tool for all three OOXML formats: the file's extension picks the
  // service, the op vocabulary is the union below. Write-only by design —
  // the read ops (docx/pptx outline, xlsx inspect) moved to office_read.
  // The old docx_edit/xlsx_edit/pptx_edit names stay in deliverables'
  // writer sets so persisted transcripts keep counting.
  {
    name: 'office_edit',
    description: "Edit a .docx/.xlsx/.pptx file in place through structured operations — the file's extension picks the editor. Byte-faithful: untouched parts are preserved exactly. Write-only: read content and get coordinates (paragraph indexes, cell addresses, shape ids) with office_read first, then send edits. Batches are atomic — any failed op writes nothing. Receipts carry deterministic delivery checks (fidelity/conservation/hygiene) and advisory warnings (docx text budget, pptx text-box overflow, placeholder residue); set dry_run to preview everything without writing.",
    category: 'office',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx/.xlsx/.pptx file (absolute or workspace-relative).' },
        dry_run: { type: 'boolean', description: 'Preview only: run every engine gate and return the predicted per-op results, delivery checks and warnings WITHOUT writing the file, minting a backup or snapshotting the workspace. Use before a risky batch to confirm hit counts and layout risks.' },
        ops: {
          type: 'array',
          description: 'Write ops applied in order; indexes/addresses come from office_read and refer to the CURRENT state. replace_text/find match the VISIBLE text (crosses style runs automatically); deleted-revision text is never matched. docx ops: replace_text / insert_paragraph / delete_paragraph / set_paragraph_style / format_text / set_paragraph_format / insert_image / insert_table_row / delete_table_row / set_table_column_width / merge_table_cells / unmerge_table_cells / set_table_borders / set_cell_shading / set_table_header_row / set_page_setup / set_default_font / set_style. xlsx ops: set_cell / find_replace / add_row / delete_row / set_style / set_column_width / freeze_panes / add_sheet / rename_sheet / delete_sheet / move_sheet. pptx ops: replace_text / set_shape_text / format_text / set_shape_fill / set_slide_background / set_shape_geometry. See the Usage Protocols for each op\'s parameters and refusals.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['replace_text', 'insert_paragraph', 'delete_paragraph', 'set_paragraph_style', 'format_text', 'set_paragraph_format', 'insert_image', 'insert_table_row', 'delete_table_row', 'set_table_column_width', 'merge_table_cells', 'unmerge_table_cells', 'set_table_borders', 'set_cell_shading', 'set_table_header_row', 'set_page_setup', 'set_default_font', 'set_style', 'set_cell', 'find_replace', 'add_row', 'delete_row', 'set_column_width', 'freeze_panes', 'add_sheet', 'rename_sheet', 'delete_sheet', 'move_sheet', 'set_shape_text', 'set_shape_fill', 'set_slide_background', 'set_shape_geometry'] },
              find: { type: 'string' }, replace: { type: 'string' },
              expected_count: { type: 'number', description: 'How many hits the op must see (default 1) — a mismatch refuses the batch.' },
              paragraph: { type: 'number', description: 'docx: 0-based paragraph index — the SAME index office_read reports (insert/delete/style/format target; replace_text/format_text scope).' },
              slide: { type: 'number', description: 'pptx: 1-based slide number in presentation order (default 1 for text ops).' },
              shape_id: { type: 'string', description: 'pptx: the p:cNvPr id from office_read (table cells use cell:r:c).' },
              sheet: { type: 'string', description: 'xlsx: sheet name (defaults to first).' },
              cell: { type: 'string', description: 'xlsx set_cell/freeze_panes: e.g. "B3".' },
              track_changes: { type: 'boolean', description: 'docx replace_text: wrap replacement in <w:del>/<w:ins> revision marks (Word/WPS shows as tracked changes). Default false (direct replacement).' },
              position: { type: 'string', enum: ['before', 'after'] },
              text: { type: 'string', description: 'insert_paragraph: the paragraph text; pptx set_shape_text: the full new text, one paragraph per line.' },
              style: { type: 'string', description: 'docx set_paragraph_style / insert_paragraph: style name (e.g. "Heading1").' },
              bold: { type: 'boolean' }, italic: { type: 'boolean' }, underline: { type: 'boolean' },
              strike: { type: 'boolean', description: 'pptx format_text only.' },
              color: { type: 'string', description: 'format_text / set_style: run colour; set_shape_fill: shape fill. 6-hex RRGGBB, or the literal none.' },
              font_size: { type: 'number', description: 'format_text / set_default_font / set_style: size in points (4–96).' },
              font: { type: 'string', description: 'format_text / set_default_font / set_style: font family. One name applies to all four w:rFonts slots; "Times New Roman | 宋体" splits Latin from East-Asian faces (same grammar as the docx generation frontmatter font/heading-font).' },
              style_id: { type: 'string', description: 'docx set_style: the styleId to update, or the id of the new paragraph style to create (≤64 chars, visible to Word/WPS as a custom style).' },
              name: { type: 'string', description: 'docx set_style: display name (defaults to style_id; omitted on an update keeps the current name). xlsx add_sheet / rename_sheet: the sheet name (1–31 chars, none of [ ] : * ? / \\, not "History").' },
              based_on: { type: 'string', description: 'docx set_style: w:basedOn styleId — the style this one inherits from (e.g. "Normal" or "Heading1").' },
              value: { type: ['string', 'number', 'boolean', 'null'], description: 'xlsx set_cell: the cell value (use formula instead for computed cells).' },
              formula: { type: 'string', description: 'xlsx set_cell: the formula (with or without leading =).' },
              number_format: { type: 'string', description: 'xlsx set_cell: e.g. "0.00%", "yyyy-mm-dd".' },
              include_formulas: { type: 'boolean', description: 'xlsx find_replace: also replace inside formula cells\' cached RESULTS (the expression itself is never rewritten).' },
              after_row: { type: 'number', description: 'xlsx add_row: 0-based row index after which to insert; existing rows shift down.' },
              count: { type: 'number', description: 'xlsx delete_row: how many rows to drop (default 1); rows below shift up.' },
              index: { type: 'number', description: 'xlsx add_sheet / move_sheet: 0-based position in the sheet list (add_sheet defaults to append).' },
              values: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] }, description: 'xlsx add_row: cell values for the new row.' },
              cells: { type: 'string', description: 'xlsx set_style: "B3" or "A1:C10".' },
              fill: { type: 'string', description: 'xlsx set_style: 6-digit RRGGBB without #. docx set_cell_shading: 6-hex RRGGBB (with or without #), or none to clear.' },
              align: { type: 'string', enum: ['left', 'center', 'right', 'justify'], description: 'docx set_paragraph_format / set_style: left/center/right/justify (justify writes w:jc="both"). xlsx set_style: left/center/right only — justify is refused there.' },
              line_spacing: { type: ['number', 'string'], description: 'docx set_paragraph_format / set_style: a number 0.5–5 means a multiple of a single line (1.5 = one and a half lines); a string with a unit means a FIXED height — "28pt" exactly 28pt (Word 固定值), ">=20pt" at least 20pt (最小值).' },
              spacing_before: { type: 'number', description: 'docx set_paragraph_format / set_style: space before the paragraph, in points (0–200).' },
              spacing_after: { type: 'number', description: 'docx set_paragraph_format / set_style: space after the paragraph, in points (0–200).' },
              first_line_chars: { type: 'number', description: 'docx set_paragraph_format / set_style: first-line indent in characters (0–8); clears any hanging indent.' },
              hanging_chars: { type: 'number', description: 'docx set_paragraph_format / set_style: hanging indent in characters (0–8) — the first line outdents left of the rest; clears any first-line indent.' },
              left_indent: { type: 'string', description: 'docx set_paragraph_format / set_style: left indent as a length — "2cm" / "28pt" / "0.3in"; a bare number means cm. Refused outside 0–35cm.' },
              right_indent: { type: 'string', description: 'docx set_paragraph_format / set_style: right indent, same grammar as left_indent.' },
              preset: { type: 'string', enum: ['three-line', 'grid', 'none'], description: 'docx set_table_borders: three-line = 1.5pt top/bottom + 0.75pt under the header row (中文论文/公文三线表); grid = 0.5pt on every side and inside; none removes every border. Mutually exclusive with borders.' },
              header_row: { type: 'number', description: 'docx set_table_borders: 0-based header row for the three-line preset (default 0) — its cell bottoms get the thin rule. Add set_table_header_row separately to repeat it across pages.' },
              borders: {
                type: 'object',
                description: 'docx set_table_borders: per-side custom borders instead of a preset. Omitted sides are cleared.',
                properties: Object.fromEntries(
                  ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) => [
                    side,
                    {
                      type: 'object',
                      properties: {
                        style: { type: 'string', enum: ['single', 'double', 'dashed', 'dotted', 'none'] },
                        size_pt: { type: 'number', description: '0.25–6 pt (default 0.5).' },
                        color: { type: 'string', description: '6-hex RRGGBB, or auto (default).' },
                      },
                    },
                  ]),
                ),
              },
              enabled: { type: 'boolean', description: 'docx set_table_header_row: true (default) marks the row to repeat at the top of every page; false removes the repeat flag.' },
              page: { type: 'string', enum: ['a4', 'a5', 'letter', 'legal'], description: 'docx set_page_setup: paper size. Omit to keep the current paper.' },
              orientation: { type: 'string', enum: ['portrait', 'landscape'], description: 'docx set_page_setup: page orientation. Omit to keep the current one.' },
              margin: { type: 'string', description: 'docx set_page_setup: one value for all sides or four (top, right, bottom, left) — e.g. "2.5cm" or "2.5cm, 2cm, 2.5cm, 2cm". Units cm/mm/pt/in; a bare number means cm.' },
              column_count: { type: 'number', description: 'docx set_page_setup: 1–3 equal-width text columns; 1 removes an existing multi-column layout.' },
              wrap_text: { type: 'boolean' },
              columns: { type: 'string', description: 'xlsx set_column_width: "A" or "A:C".' },
              width: { type: 'number', description: 'xlsx set_column_width: column width.' },
              image: { type: 'string', description: 'docx insert_image: a WORKSPACE image path (png/jpg/jpeg/gif; http(s)/data: are not embedded).' },
              width_px: { type: 'number' }, height_px: { type: 'number' },
              table: { type: 'number', description: 'docx: body-level table index (the 表 N office_read lists) — insert_table_row / delete_table_row / set_table_column_width / set_table_borders / set_cell_shading / set_table_header_row / merge_table_cells / unmerge_table_cells.' },
              row: { type: 'number', description: 'docx: 0-based row index (delete_table_row; set_cell_shading; the merge top-left row for merge_table_cells; any cell of the merge for unmerge_table_cells). xlsx delete_row: the 1-based row to drop.' },
              col: { type: 'number', description: 'docx set_cell_shading / merge_table_cells / unmerge_table_cells: 0-based GRID column — the cell to shade (any cell of a merge), the merge top-left, or any cell inside the merge to split.' },
              rows: { type: 'number', description: 'docx merge_table_cells: merge height in rows (default 1; must be ≥1 and rows × cols > 1).' },
              cols: { type: 'number', description: 'docx merge_table_cells: merge width in grid columns (default 1).' },
              widths: { type: 'string', description: 'docx set_table_column_width: comma-separated column widths, one per column and never mixed — percentages "20%, 30%, 50%" (or bare "2, 3, 5", which means the same), or absolute units "2cm, 4cm, 3.5cm" (cm/mm/pt/in; a bare number means cm). The count must equal the table\'s column count.' },
              line_color: { type: 'string', description: 'pptx set_shape_fill only: outline colour (6-hex RRGGBB).' },
              x: { type: 'number', description: 'pptx set_shape_geometry: INCHES from the left edge.' },
              y: { type: 'number', description: 'pptx set_shape_geometry: inches from the top.' },
              w: { type: 'number', description: 'pptx set_shape_geometry: width in inches.' },
              h: { type: 'number', description: 'pptx set_shape_geometry: height in inches.' },
            },
          },
        },
      },
      required: ['file_path', 'ops'],
    },
    instructions: toolInstructions.office_edit,
    builtIn: true,
    availability: 'gated',
  },
  // ── office_inspect (PLAN-office-editing §P1) ─────────────────────
  {
    name: 'office_inspect',
    description: 'Edit-time triage for an Office file (.docx/.xlsx/.pptx): structural inventory (paragraph/sheet/slide list with text previews, text budget, formulas, charts, images) — NOT a full-content reader. To read or summarize the file, use `read` (auto-converts to markdown). Read-only — no modification.',
    category: 'office',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the Office file (absolute or workspace-relative).' },
      },
      required: ['file_path'],
    },
    instructions: toolInstructions.office_inspect,
    builtIn: true,
    availability: 'gated',
  },
  // ── office_read (PLAN-office-read) ───────────────────────────────
  {
    name: 'office_read',
    description: "Read .docx/.xlsx/.pptx content in the file's own address space: docx paragraphs with FULL text + style + index (and table cell text), xlsx cell values by sheet/range (formulas shown as =expression → result), pptx shapes with shape ids and full text. The read to use before editing — `read` gives reflowed markdown for humans; office_read gives the exact indices/coordinates that office_edit consumes. Paged; the result states the next offset. Large files: start with outline: true (docx heading paragraphs / pptx slide titles), then page into the section you actually need.",
    category: 'office',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx/.xlsx/.pptx file (absolute or workspace-relative).' },
        offset: { type: 'number', description: 'docx: 1-based first paragraph of the page; xlsx: 1-based first row. The previous result states the next offset.' },
        limit: { type: 'number', description: 'docx: paragraphs per page (default 40, max 200); xlsx: rows per page (default 50, max 500).' },
        tables: { type: 'boolean', description: 'docx only: also return body-level tables with per-cell text (rows "R1: c0 | c1 | ...").' },
        sheet: { type: 'string', description: 'xlsx only: sheet name. Omit it to get the sheet inventory (names + sizes) first.' },
        range: { type: 'string', description: 'xlsx only: explicit range "A1:J50" or single cell "B3" (overrides offset/limit).' },
        slide: { type: 'number', description: 'pptx only: 1-based slide in presentation order; omit to read every slide.' },
        outline: { type: 'boolean', description: 'docx/pptx only: heading outline instead of content — docx heading paragraphs (same indexes the editor consumes), pptx per-slide titles. Read this first on large files, then page into the section you need.' },
      },
      required: ['file_path'],
    },
    instructions: toolInstructions.office_read,
    builtIn: true,
    availability: 'gated',
  },

  // ── office_search (2026-10-12) ─────────────────────────────────────
  {
    name: 'office_search',
    description: "Content search inside a .docx/.xlsx/.pptx WITHOUT reading it whole: docx hits are paragraph indexes + snippets (the same index space office_read pages and office_edit edits), xlsx hits are cell addresses + the hit row's leading cells, pptx hits are slide + shape id. How you find key rows/columns in a big sheet or locate a section in a long document — read only the hits afterwards with office_read.",
    category: 'office',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the .docx/.xlsx/.pptx file (absolute or workspace-relative).' },
        query: { type: 'string', description: 'Substring (case-insensitive by default); a regular expression when regex is true.' },
        regex: { type: 'boolean', description: 'Interpret query as a regular expression.' },
        case_sensitive: { type: 'boolean', description: 'Keep case sensitivity (default insensitive).' },
        sheet: { type: 'string', description: 'xlsx only: sheet name; omit to scan every sheet.' },
        slide: { type: 'number', description: 'pptx only: 1-based slide; omit to scan every slide.' },
      },
      required: ['file_path', 'query'],
    },
    instructions: toolInstructions.office_search,
    builtIn: true,
    availability: 'gated',
  },
  // ── export_document (PLAN-office-export) ───────────────────────────
  {
    name: 'office_export',
    description: 'Export content as a real deliverable file: .docx (Word — PREFER structured `blocks` + optional `design`, not Markdown syntax; legacy markdown via `content`), .xlsx (Excel, one sheet per `## ` heading), .csv, .pptx (PowerPoint slides — ALWAYS via the HTML design route `htmlPath`: align style with the user first, then tokens.css + deck.html + convert; a markdown outline via `content` is only a plain-text fallback), or .pdf (converted from docx — blocks/content, or sourcePath pointing at an existing .docx). For ANY make-a-PPT request use format pptx — never shell out to python-pptx. Give `blocks` (+ optional `design`), inline `content`, a workspace `htmlPath` (pptx design route), or a workspace `sourcePath` — exactly one. The file lands in the conversation workspace and opens in the preview pane.',
    category: 'office',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['docx', 'xlsx', 'csv', 'pptx', 'pdf'], description: 'Target format.' },
        content: { type: 'string', description: 'Inline source: full markdown for docx/pptx/pdf (docx/pdf may open with a `---` frontmatter block for the document-level design: cover title/author/date, toc, header/footer/page numbers, first-line indent, accent theme, fonts (`font`/`heading-font`, one name or "Latin | 中文"), page setup (`page`/`orientation`/`margin`/`columns`), paragraph spacing (`line-spacing`/`spacing-before`/`spacing-after`/`align`), and table column widths (`table-widths`) — key table in office skill references/docx.md; charts ride ```chart fences in the same data-chart JSON dialect, embedded as images); a markdown table (or `## Sheet` sections) or CSV data for xlsx/csv. Soft cap 100KB — larger sources go through sourcePath.' },
        blocks: {
          type: 'array',
          description: 'docx/pdf 结构化文档（推荐）：块数组，直接写结构而非 Markdown 语法——字符原样保留，无 `#`/`---`/`**` 解析。块类型：title{text,align?}（文档标题，默认居中、不入目录）、heading{level 1-6,text,align?}、paragraph{text,align?}、list{ordered?,items[]}、table{header?,rows[][]}、blockquote{text|blocks}、code{text,language?}、chart{data}、image{src,alt?,width?,height?,align?}、divider、pageBreak。text/单元格/list 项支持富文本 span 数组 [{text,bold?,italic?,strike?,code?,link?,footnote?}]；list 项可为文本或 {text,children?:块[]}。与 content/sourcePath/htmlPath 四选一。',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['title', 'heading', 'paragraph', 'list', 'table', 'blockquote', 'code', 'chart', 'image', 'divider', 'pageBreak'] },
              level: { type: 'integer', minimum: 1, maximum: 6 },
              text: { description: '文本：string 或行内 span 数组（title/heading/paragraph/blockquote/code 必填）' },
              align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
              ordered: { type: 'boolean' },
              items: { type: 'array', description: 'list 项数组：文本/span 数组，或 { text?, children?: 同格式块[] }', items: {} },
              header: { type: 'array', description: 'table 表头单元格（rich text 数组）', items: {} },
              rows: { type: 'array', description: 'table 行数组（每行是 rich text 单元格数组）', items: { type: 'array', items: {} } },
              blocks: { type: 'array', description: 'blockquote 嵌套块（与 text 二选一）', items: { type: 'object' } },
              language: { type: 'string' },
              data: { type: 'object', description: 'chart 数据（同 data-chart JSON：type/categories/series）' },
              src: { type: 'string', description: 'image 工作区图片路径（png/jpg/gif）' },
              alt: { type: 'string' },
              width: { type: 'number' },
              height: { type: 'number' },
            },
            required: ['type'],
          },
        },
        design: {
          type: 'object',
          description: '文档级设计（frontmatter 等价物，仅与 blocks 搭配）：title/subtitle/author/date/toc/tocDepth/header/footer/indent/hangingIndent/leftIndent/rightIndent/accent/lineSpacing/spacingBefore/spacingAfter/align/page/orientation/margin/columns/font/headingFont/tableWidths/titleAlign，取值语法同 docx frontmatter（titleAlign 控制封面标题与正文 title 块，默认 center，不受 align 影响）。',
        },
        htmlPath: { type: 'string', description: '(pptx only) 设计路线：工作区 deck.html 的路径（与 content/sourcePath 互斥）。从零做 PPT 唯一生成路线——流程：①先与用户对齐风格（给 1–3 个方向：主色/明暗/字体/气质，确认后才动手，不跳过）→ ②write tokens.css（14 个主题变量：7 色 + font-zh/latin/mono + 字号阶 fs-cover/title/body/note，落定即锁）→ ③write deck.html（每页一个 960×540 的 .slide，受限 profile；font-size 引用 var(--pm-fs-*)，font-family 只许 var(--pm-font-*)）→ ④传 htmlPath 转换。图表用 <div data-chart=\'{"type":…}\'> 标注（引擎画成原生可编辑形状），禁 @font-face/渐变/网络资源。profile 全文见 office 技能 references/pptx.md 设计路线节。' },
        sourcePath: { type: 'string', description: 'Path to an existing workspace file to convert instead of inline content: .md/.csv for the generators, .docx for format pdf.' },
        fontSize: { type: 'number', description: '(docx/pdf only) 正文基准字号，单位磅，6–72 可带 0.5（10.5=五号、12=小四、16=三号）——标题与代码块按比例缩放。只调局部字号：先导出，再用 office_edit 的 format_text 改。' },
        file_path: { type: 'string', description: 'Relative target path (default: export-<timestamp>.<format> in the workspace root). Existing files are never overwritten — a -2 suffix is added.' },
      },
      required: ['format'],
    },
    instructions: toolInstructions.office_export,
    builtIn: true,
    availability: 'gated',
  },


  // ── spawn_agent ────────────────────────────────────────────────────
  {
    name: 'spawn_agent',
    description: 'Delegate a task to a sub-agent (main agent only; sub-agents see this tool but calling it fails). Shares the same system prompt and tool table as the main agent. When a plan is active, ALWAYS pass planNode so the delegation links to the plan node it implements.',
    category: 'plan',
    input_schema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'Detailed description: what to accomplish, which context to use, what format the results should take.',
        },
        planNode: {
          type: 'string',
          description:
            'The plan node this task implements: its 1-based number ("2") or id ("n2"). Pass it whenever the task executes a node of the active plan — only a READY node (pending, all dependencies completed) and never one with a live attempt is accepted. Settling is automatic.',
        },
        preset: {
          type: 'string',
          enum: ['explore'],
          description:
            "'explore' = READ-ONLY reconnaissance: toolset restricted to search/find/read/list_dir/office_read/recall; reports a path:line map instead of editing. Cannot combine with planNode.",
        },
        agentId: {
          type: 'string',
          description:
            "Optional FOLLOW-UP: a previous Sub-Agent Result's agentId (its sub_xxx conversation id) — that agent wakes with full prior context, so follow-ups cost no re-discovery. Omit to spawn fresh. Cannot combine with preset / planNode.",
        },
        worktree: {
          type: 'boolean',
          description:
            'Run this sub-agent in its OWN git worktree (fresh dispatch only): file changes land on a separate branch for isolated review/merge, and it cannot collide with sibling sub-agents editing the same files. Use for code tasks that write files; merge/remove stays a user action.',
        },
        mode: {
          type: 'string',
          enum: ['isolated', 'fork'],
          description:
            "'isolated' (default) = fresh context with the same system prompt/tool prefix and session context; 'fork' = inherit the parent's current context prefix (same system prompt + tools + session-context + history) for maximum prompt-cache reuse. Ignored/forbidden when continuing with agentId.",
        },
        background: {
          type: 'boolean',
          description:
            'Run this sub-agent in the background: return immediately with an agentId/title/status envelope and wake the main agent when it finishes. Cannot combine with planNode.',
        },
      },
      required: ['task'],
    },
    instructions: toolInstructions.spawn_agent,
    builtIn: true,
  },

  // ── create_plan ──────────────────────────────────────────────────
  {
    name: 'create_plan',
    description:
      'Create an execution DAG for multi-step tasks that will be DELEGATED to parallel sub-agents (main agent only; sub-agents see this tool but calling it fails): independent nodes run in PARALLEL, nodes with depends_on wait for their prerequisites. Array order never implies order — a step without depends_on starts immediately, so dependent steps MUST name their prerequisites. Once created, the scheduler runs the plan: READY nodes dispatch automatically, each delivery settles automatically. You are consulted only when a node FAILED (re-dispatch, or advance_plan fail/skip) and at completion (write the final answer). For work you execute YOURSELF, use todo_write instead.',
    category: 'plan',
    input_schema: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'A concise statement of what the plan aims to achieve.',
        },
        background: {
          type: 'boolean',
          description:
            'Run the plan DAG in the background: return the plan snapshot immediately and do not take over the current turn; the scheduler keeps dispatching nodes and wakes the main agent only on plan completion or when a decision is needed.',
        },
        mode: {
          type: 'string',
          enum: ['isolated', 'fork'],
          description: "Default context mode for steps that omit mode ('isolated' default; 'fork' inherits the parent's latest request prefix).",
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: {
                type: 'string',
                description: 'Clear, actionable description of this node.',
              },
              mode: {
                type: 'string',
                enum: ['isolated', 'fork'],
                description: "'isolated' (default) or 'fork' context mode for this node's sub-agent.",
              },
              depends_on: {
                type: 'array',
                items: { type: 'integer' },
                description: "1-based indexes of nodes that must finish before this one can start (e.g. [1, 3]). Nodes WITHOUT depends_on all start immediately, in parallel — array order never sequences them. List any node whose output this one consumes.",
              },
              report_spec: {
                type: 'string',
                description: 'Optional extra report-format requirements, injected on top of the standard report skeleton (状态/结论/关键数据/产物清单) its sub-agent writes to the plan exchange area — use when downstream nodes need specific fields.',
              },
            },
            required: ['description'],
          },
          description: 'The plan nodes. Array order is preserved for numbering (node 1..N referenced by depends_on and advance_plan) — it does NOT imply execution order. A plain string item is also accepted and chains to the previous step.',
        },
      },
      required: ['objective', 'steps'],
    },
    instructions: toolInstructions.create_plan,
    builtIn: true,
  },

  // ── advance_plan ─────────────────────────────────────────────────
  {
    name: 'advance_plan',
    description:
      'The plan\'s decision tool — the scheduler settles successful deliveries and dispatches READY nodes on its own, so do NOT report those. Use it when a node FAILED (action="fail" or "skip"; re-dispatching it yourself retries it), to correct a status by hand, or action="finish" to close the plan early. The final answer is written as your message, not via this tool.',
    category: 'plan',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['complete', 'fail', 'skip', 'finish'],
          description:
            '"complete" — the node is done (completing a failed node = retry). "fail" — dependents block until retried or skipped. "skip" — abandon the node. "finish" — force-complete everything and close the plan.',
        },
        node: {
          type: 'string',
          description: 'Which node: its 1-based number ("2") or id ("n2"). Required unless exactly one node is ready.',
        },
        notes: {
          type: 'string',
          description: 'Optional one-line outcome. Stored on the node and shown in the plan panel.',
        },
      },
      required: ['action'],
    },
    builtIn: true,
  },

  // ── create_sub_plan（共享工具表 + 执行期能力守卫）──────────────────
  // Visible to every role so the tool table stays byte-identical; only a
  // splittable plan-node sub-agent (opts.spawnPlanSplit) may execute it.
  {
    name: 'create_sub_plan',
    description:
      'Split YOUR plan node\'s remaining work back into the parent plan when it clearly exceeds one sub-agent (only executable by a sub-agent executing a splittable plan node; the main agent sees this tool but calling it fails). Call it the moment you know: before starting, or mid-way when the remainder has outgrown you — never after finishing your scope. The parent\'s scheduler dispatches the new nodes once your node settles; they are NOT yours to execute.',
    category: 'plan',
    input_schema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'One line: why one sub-agent cannot do this (or the remainder of it).',
        },
        subtasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              description: {
                type: 'string',
                description: 'Self-contained sub-task description — its reader sees only this text plus its dependencies\' outputs.',
              },
              depends_on: {
                type: 'array',
                items: { type: 'integer' },
                description: '1-based indexes of EARLIER subtasks in this list whose output this one consumes. Omit for independent subtasks; forward references are rejected.',
              },
              report_spec: {
                type: 'string',
                description: 'Optional extra report-format requirements for this subtask, injected on top of the standard report skeleton it must write to the plan exchange area.',
              },
            },
            required: ['description'],
          },
          description: '2–5 sub-tasks, in list order. Array order does not sequence them — without depends_on they run in parallel.',
        },
      },
      required: ['subtasks'],
    },
    instructions: toolInstructions.create_sub_plan,
    builtIn: true,
  },

  // ── todo_write（direct-mode plan = todo list）──────────────────────
  // The self-execution channel: the plan system's direct mode carries a flat
  // mutable list the main agent works through itself. Deliberately a SEPARATE
  // tool from create_plan (never a mode param): weak models route by tool
  // NAME, and the two contracts must not blur — create_plan always delegates,
  // todo_write never spawns anything.
  {
    name: 'todo_write',
    description:
      'Maintain a progress checklist for multi-step work you execute YOURSELF (no sub-agents — delegate via create_plan instead). Send the FULL list every time; keep exactly ONE step in_progress; mark steps waiting on something outside your control as blocked; update immediately after each step settles. Optional for trivial tasks (1-2 steps).',
    category: 'plan',
    input_schema: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'What the list as a whole aims to achieve; required on the first call.',
        },
        fresh: {
          type: 'boolean',
          description: 'Start an UNRELATED list, discarding the current one (numbering restarts at n1). Omit to CONTINUE the existing list — a settled one keeps counting on.',
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'The entry\'s number ("n2" — every snapshot row shows it). REQUIRED to update an existing entry: reword, change status, or revive; omit to append a NEW entry.',
              },
              description: {
                type: 'string',
                description: 'One actionable step; with an id, this replaces the entry\'s wording.',
              },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed', 'blocked'],
                description: '"in_progress" — the one step you are on now; "completed" — finished; "blocked" — waiting on something outside your control; omit for not started.',
              },
              note: {
                type: 'string',
                description: 'One-line context: what a blocked step waits on, a key result, a pointer.',
              },
            },
            required: ['description'],
          },
          description: 'The complete list, in the order you want it tracked.',
        },
      },
      required: ['items'],
    },
    instructions: toolInstructions.todo_write,
    builtIn: true,
  },

  // ── git_status ────────────────────────────────────────────────────
  {
    name: 'git_status',
    description: 'Check the current state of a git repository: branch, ahead/behind, staged/unstaged/untracked files, and conflicts.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory to run git in (default: workspace). Must be inside a git repo.',
        },
      },
      required: [],
    },
    builtIn: true,
    availability: 'gated',
  },

  // ── git_diff ──────────────────────────────────────────────────────
  {
    name: 'git_diff',
    description:
      'Show the diff of a git repository — staged, unstaged, or both — with optional path filters and stat-only mode. Use after edits to verify changes; statOnly gives a quick impact overview.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory to run git in.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of paths to restrict the diff to.',
        },
        staged: {
          type: 'boolean',
          description: 'If true, show only staged (index) changes.',
        },
        statOnly: {
          type: 'boolean',
          description: 'If true, show only a --stat summary instead of the full diff.',
        },
      },
      required: [],
    },
    builtIn: true,
    availability: 'gated',
  },

  // ── git_log ───────────────────────────────────────────────────────
  {
    name: 'git_log',
    description: 'Show recent commit history, one line per commit (short hash + subject).',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory to run git in.',
        },
        n: {
          type: 'integer',
          description: 'Number of commits to show (default 20).',
        },
      },
      required: [],
    },
    builtIn: true,
    availability: 'gated',
  },

  // ── git_commit ────────────────────────────────────────────────────
  {
    name: 'git_commit',
    description:
      'Create a commit in the git repository. Stages the given files (or the current staged changes) and commits with a Conventional Commits message. One commit per logical change; the author is the user\'s configured git identity — never override it.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory to run git in.',
        },
        message: {
          type: 'string',
          description: 'Commit message following Conventional Commits (feat:, fix:, refactor:, docs:, chore:).',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of paths to stage and commit. If omitted, commits the currently staged changes.',
        },
      },
      required: ['message'],
    },
    builtIn: true,
    availability: 'gated',
  },

  // ── git_restore ───────────────────────────────────────────────────
  {
    name: 'git_restore',
    description:
      'Revert tracked files back to their state at HEAD. By default returns a preview; pass confirm: true to execute. Never restore more files than necessary; untracked files are unaffected.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory to run git in.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paths to restore (required).',
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true to actually execute. Without it, returns a preview of what would be restored.',
        },
      },
      required: ['files'],
    },
    builtIn: true,
    availability: 'gated',
  },

  // ── git_worktree_list ─────────────────────────────────────────────
  {
    name: 'git_worktree_list',
    description: 'List the git worktrees of a repository: path, branch, dirty count and ahead/behind vs the main checkout.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory inside the repository (default: workspace).',
        },
      },
      required: [],
    },
    instructions: toolInstructions.git_worktree_list,
    builtIn: true,
    availability: 'gated',
  },

  // ── git_worktree_add ──────────────────────────────────────────────
  {
    name: 'git_worktree_add',
    description:
      'Create a git worktree on a NEW branch at the repo\'s default base dir, so experimental or large changes stay isolated from the user\'s checkout. Deletion/merging is a user action in the worktree manager.',
    category: 'git',
    input_schema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Directory inside the repository (default: workspace).',
        },
        branch: {
          type: 'string',
          description: 'Name of the NEW branch to create and check out in the tree (required).',
        },
        baseRef: {
          type: 'string',
          description: 'Optional starting point (branch/commit). Default: current HEAD.',
        },
      },
      required: ['branch'],
    },
    instructions: toolInstructions.git_worktree_add,
    builtIn: true,
    availability: 'gated',
  },

  // The page_* family used to live in this array; it is extension-only now
  // (user ruling 2026-09-20: 「页面系列工具是仅给插件用的，不用在这里管理」) and
  // is exported separately as PAGE_BUILT_IN_TOOLS at the foot of this file —
  // the desktop registry neither lists it in the capability center nor carries
  // it in a desktop toolset.

  // ── browser (Browser Use A-M1) ─────────────────────────────────────
  // One tool for the whole browser capability: `code` runs against the
  // host-side facade (agent.browsers). The model bootstraps by reading the
  // returned documentation() and this tool's slim `instructions` pointer,
  // never by guessing member names.
  // MANUAL AS SKILL (2026-10-26, user: 系统提示词瘦身 — supersedes the
  // half-applied 2026-10-25 "gate it" sketch): the 5.4K manual was the single
  // largest non-office protocol and rode EVERY conversation via
  // buildToolProtocols. It now lives in the `browser` BUILT_IN_SKILL
  // (skills/built-in/browser.ts), loaded on demand via pick_skill; the slim
  // instructions pointer and the tool description both route there. The tool
  // itself is gated since PLAN-lazy-tool-call (2026-12-20): its schema and
  // slim pointer arrive through pick_tool, and call invokes it. The settings
  // toggle still removes it outright.
  {
    name: 'browser',
    description:
      'Drive a real web browser in one `code` param (JS): pages, ARIA domSnapshot(), click/type/fill, screenshots, page JS — observe → decide → act per call. Locate elements ONLY from domSnapshot() facts. Browser last: static read-only → webfetch; open-page prose → tab.readText(); browser for login state, interaction, or visual judgment. Lazy tool (schema via pick_tool). Full manual: pick_skill(name=\'browser\'). Self-check: omit `code` to dump the live capability manifest.',
    category: 'browser',
    input_schema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'JS to run against `agent.browsers` (tabs, domSnapshot, playwright ops, screenshots via emitImage). Fresh scope per call — rebind tabs every call. Omit or empty: returns the live capability manifest instead of running code.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Wall-clock budget for this call (default 60000, max 300000).',
        },
      },
    },
    // PLAN-lazy-tool-call（2026-12-20，第一批裁定 5）：转懒加载——schema 与手册经
    // pick_tool 的 help 结果进会话，调用走 call。行为约束在 pick_tool 描述的索引行
    // 上留一句（builtin-gate.ts 的 BUILTIN_LAZY_NOTES），默认可见。
    instructions: toolInstructions.browser,
    builtIn: true,
    availability: 'gated',
  },

  // ── 通用脚本执行模式（PLAN-code-mode，2026-11-28）──
  // 模型把多步工具循环打包成一段 JS：主进程 node:vm 沙盒执行，脚本经 agent.*
  // facade 直调既有工具服务（路径监狱/审计/白名单全部继承），中间数据留在脚本
  // 内，只回精简结果。始终 always-on（schema ~0.6K 不值得 gated；browser 已于
  // PLAN-lazy-tool-call 转 gated）；核心手册自足在 instructions（2026-11-29 刀2：旧的「先 pick_skill」把首用
  // 变成三步、成本先付，实测几乎无人用），内置技能 script 只剩高级形态（background
  // 轮询/重试/browser 域/安全细节）。审批按 exec 档整脚本一次（tierOfTool 未命中
  // 回落），_allowKey='script-mode' 解锁第三键。
  // 空 code = 活能力清单自检（live walk 派生，永不漂移——browser A4-r 同款）。
  {
    name: 'script',
    description:
      'Run ONE JavaScript program that orchestrates the agent tools (agent.workspace / agent.shell / agent.git / agent.mcp / agent.browsers) in a local sandbox: batching, parallel calls, retries and output filtering happen INSIDE the script — only the distilled return value enters the conversation. Use it when a task needs many tool calls; prefer single tools for one small step. Calling convention: this tool\'s own protocol — no setup call. pick_skill(name=\'script\') only for advanced patterns (background polling, browser domain). Signatures on demand: agent.help(\'domain.method\'). Self-check: omit `code` to dump the live capability manifest.',
    category: 'script',
    input_schema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            'JS to run against `agent` — facade: workspace read/write/edit/listDir/stat/searchContent, shell exec/logs/kill/list, git, mcp, browsers, sleep. Top-level await/return work. Omit or empty: returns the live capability manifest instead of running code.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Wall-clock budget for this call (default 120000, max 600000). Long jobs: shell.background + poll logs.',
        },
      },
    },
    instructions: toolInstructions.script,
    builtIn: true,
  },
]

// ── page_* (browser extension, PLAN-browser-extension M2.2) ───────────
// These act on the tab the user is LOOKING AT — real login state, real
// session — through the extension's content script. Deliberately a separate
// family from `browser` (decision D2): that one drives its own Playwright
// browser with no user session, and the two answer different questions.
//
// NOT registered in the desktop tool registry (2026-09-20 ruling): the
// capability center has nothing to toggle and a desktop session never carries
// them. `collectEnabledTools` (tool-collection.ts) is the ONE door they enter
// a toolset through, and it opens only while the session's browser-extension
// client is bound (`opts.hostedAvailable`) — "the model must not see browser
// tools while the extension is offline".
//
// Cross-tab (2026-12-18): `page_list_tabs` discovers other open tabs; every
// other page tool takes an optional `tabId` to target one of them. Omitted =
// the panel's own tab, so existing behaviour is unchanged.
const PAGE_TAB_ID_PROPERTY = {
  type: 'integer',
  description: "Target another open tab by id from page_list_tabs (omit for this panel's tab).",
}

export const PAGE_BUILT_IN_TOOLS: ToolDefinition[] = [
  {
    name: 'page_list_tabs',
    description:
      "List the browser's open web tabs with their tabId, title, URL, active flag, and which tab this panel is bound to. Use it to find another tab, then pass that tabId to other page_* tools.",
    category: 'page',
    input_schema: { type: 'object', properties: {}, required: [] },
    instructions: toolInstructions.page_list_tabs,
    builtIn: true,
  },
  {
    name: 'page_get_content',
    description:
      'Read the current page as compact text with [index] markers on interactive elements. Call this FIRST. Indices are stable while the page lives — you do not need to re-read before acting on an index you already hold. Follow-up reads can pass delta:true to return only what changed.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        viewportExpansion: {
          type: 'integer',
          description:
            'Extra pixels around the viewport to include (default 0). Set -1 to analyze the whole page instead of just the visible part.',
        },
        delta: {
          type: 'boolean',
          description:
            'Return only the changes since the previous read (added/changed/removed elements, new text); unchanged elements keep their valid indices. Falls back to the full view on the first call, after navigation, or when the changes are too large.',
        },
      },
      required: [],
    },
    instructions: toolInstructions.page_get_content,
    builtIn: true,
  },
  {
    name: 'page_scroll',
    description:
      'Scroll the page or a scrollable container. Content far down a long page does not appear in page_get_content until you scroll to it.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        down: { type: 'boolean', description: 'Scroll down (default true). Set false to scroll up.' },
        pages: { type: 'number', description: 'How many viewport heights to scroll (default 1).' },
        pixels: { type: 'number', description: 'Exact pixel distance; overrides `pages` when set.' },
        index: {
          type: 'integer',
          description: 'Scroll this container instead of the window (an element flagged data-scrollable in page_get_content). Index from the latest page_get_content.',
        },
      },
      required: [],
    },
    builtIn: true,
  },
  {
    name: 'page_wait',
    description: 'Wait for asynchronous rendering to finish before reading the page again. Pass selector to wait for a concrete element instead of a fixed sleep.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        seconds: { type: 'integer', description: 'Seconds to wait, 1–10 (default 2).' },
        selector: {
          type: 'string',
          description:
            'CSS selector to wait for. Polls the page and returns the moment the element appears; reports honestly if the budget runs out first. Prefer over a fixed sleep when you know what to wait for.',
        },
      },
      required: ['seconds'],
    },
    instructions: toolInstructions.page_wait,
    builtIn: true,
  },
  {
    name: 'page_click',
    description: 'Click an element on the current page, by its index from the latest page_get_content.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        index: { type: 'integer', description: 'Element index from the latest page_get_content.' },
      },
      required: ['index'],
    },
    instructions: toolInstructions.page_click,
    builtIn: true,
  },
  {
    name: 'page_input',
    description: 'Type text into an input or textarea on the current page. Replaces the existing value.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        index: { type: 'integer', description: 'Element index from the latest page_get_content.' },
        text: { type: 'string', description: 'The text to enter. Replaces whatever is in the field.' },
      },
      required: ['index', 'text'],
    },
    instructions: toolInstructions.page_input,
    builtIn: true,
  },
  {
    name: 'page_select',
    description:
      'Choose an option in a native <select> dropdown on the current page. A miss returns the available options — pick from those. Custom listboxes are driven with page_click instead.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        index: { type: 'integer', description: 'Element index of the <select> from the latest page_get_content.' },
        option: { type: 'string', description: 'Option to select, matched against its value, text or label.' },
      },
      required: ['index', 'option'],
    },
    builtIn: true,
  },
  {
    name: 'page_navigate',
    description:
      'Navigate this tab to an http/https URL. A click on a link or submit already navigates — use this when there is no element to click (the user gave an address, or a redirect landed somewhere useless).',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        url: { type: 'string', description: 'Complete http/https address to open.' },
      },
      required: ['url'],
    },
    instructions: toolInstructions.page_navigate,
    builtIn: true,
  },
  {
    name: 'page_back',
    description:
      'Go back to the previous page in this tab. The page changes, so re-read with page_get_content before acting.',
    category: 'page',
    input_schema: { type: 'object', properties: { tabId: PAGE_TAB_ID_PROPERTY }, required: [] },
    builtIn: true,
  },
  {
    name: 'page_execute_js',
    description:
      'Run JavaScript in the current page and get the result back — the escape hatch for what the other page tools cannot express.',
    category: 'page',
    input_schema: {
      type: 'object',
      properties: {
        tabId: PAGE_TAB_ID_PROPERTY,
        script: {
          type: 'string',
          description:
            'Function body or arrow function, e.g. "return document.title" or "() => document.querySelectorAll(\'a\').length". May await. `args` holds the values passed in `args`.',
        },
        args: { type: 'object', description: 'Values exposed to the script as `args`.' },
      },
      required: ['script'],
    },
    instructions: toolInstructions.page_execute_js,
    builtIn: true,
  },
]

// ── create_sub_plan compatibility export ──────────────────────────────
// The definition now lives in BUILT_IN_TOOLS (shared tool table). Kept as an
// export for callers/tests that reference the historical sub-plan family; it
// is no longer appended conditionally by collectEnabledTools.
export const SUB_PLAN_BUILT_IN_TOOLS: ToolDefinition[] = BUILT_IN_TOOLS.filter((t) => t.name === 'create_sub_plan')

// ── 子代理工具边界（PLAN-plan-split v2 R2，用户裁定 2026-09-29）──────────
// A spawned sub-agent plans nothing, settles nothing and delegates nothing:
// these three are REMOVED from every spawned toolset. This supersedes the
// PLAN-plan-scheduler S11 premise (「子代理内建图维持模型驱动」assumed the
// tools existed); the scheduler gate and the nested-spawn slot guard stay as
// defense in depth. The one legitimate growth channel left is
// create_sub_plan — which writes the PARENT plan through a narrow bridge,
// where the structure is visible, scheduled and bounded.
// todo_write left the list 2026-10-26 (user: 允许子代理用todo_write)：子代理
// 可以维护自己的直接清单（execTodoWrite 只动引擎自己的 PlanManager，父子
// 各一份互不可见），建图/结算/派生的边界不变。
export const SUB_AGENT_DENY_TOOLS = ['create_plan', 'advance_plan', 'spawn_agent'] // historical name list; schema no longer drops these — execution guards enforce MAIN_ONLY_TOOLS
