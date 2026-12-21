// ── Chat slash commands (single source of truth) ──
// Pure data + pure functions — no I/O, no renderer/main dependencies. The
// composer's `/` popup, the send-path dispatcher and the main-process file
// loader all read the shapes below, so a command's name, its description and
// its runtime behavior can never drift apart.
//
// Two kinds share one registry:
//   - builtin: fixed actions implemented by the send path (init/compact/new);
//   - prompt: user/project Markdown files under ~/.pulsemind/commands/ and
//     <workspace>/.pulsemind/commands/, expanded into an ordinary user turn.
// Prompt commands are template expansion ONLY — no shell execution, no
// permission elevation. Project files are repository content, not a way to
// widen the approval level.

export type ChatCommandScope = 'builtin' | 'user' | 'project'
export type ChatCommandKind = 'builtin' | 'prompt'

export interface ChatCommand {
  /** Literal token after `/`, as the user types it (`init` → `/init`; a
   *  namespaced file `git/commit.md` → `/git:commit`). Always lowercase for
   *  file-defined commands. */
  name: string
  scope: ChatCommandScope
  kind: ChatCommandKind
  /** Built-in commands only: i18n key of the one-line description the popup
   *  shows under the token. */
  descKey?: string
  /** Prompt commands only: literal description from the file's frontmatter. */
  description?: string
  /** Optional argument usage hint shown beside the description. */
  argumentHint?: string
  /** True = the command acts on the CURRENT conversation and warns when none
   *  is open (compact). False/absent = it may open one (init / prompt commands
   *  materialize like any first send). */
  requiresConversation?: boolean
  /** Prompt command body template (with $ARGUMENTS / $N placeholders). */
  template?: string
  /** Absolute path the prompt command was loaded from (for diagnostics). */
  sourcePath?: string
}

/** Reserved built-in command names: custom files may not shadow these. */
export const BUILTIN_CHAT_COMMANDS: readonly ChatCommand[] = [
  {
    name: 'init',
    scope: 'builtin',
    kind: 'builtin',
    descKey: 'chatView.command.initDesc',
    requiresConversation: false,
  },
  {
    name: 'compact',
    scope: 'builtin',
    kind: 'builtin',
    descKey: 'chatView.command.compactDesc',
    requiresConversation: true,
  },
  {
    // Opens a fresh conversation of the SAME kind as the current one (browser
    // task / project / plain chat) — the sidebar's 新建任务「与当前模式相同」
    // rule, reached from the keyboard. Text after the token becomes that new
    // conversation's first message.
    name: 'new',
    scope: 'builtin',
    kind: 'builtin',
    descKey: 'chatView.command.newDesc',
    requiresConversation: false,
  },
]

/** Back-compat alias for the built-in list (the popup / tests used this name). */
export const CHAT_COMMANDS = BUILTIN_CHAT_COMMANDS

export const RESERVED_COMMAND_NAMES: ReadonlySet<string> = new Set(BUILTIN_CHAT_COMMANDS.map((c) => c.name))

export function isReservedCommandName(name: string): boolean {
  return RESERVED_COMMAND_NAMES.has(name)
}

// ── Matching ──

/** Resolve the command a message invokes: the text must START with
 *  `/<name>` followed by whitespace or end-of-text — `/init extra` matches,
 *  `/inits` and `x /init` do not. Returns null for non-command text. When two
 *  registered names share a prefix (`git` and `git:commit`) the LONGEST name
 *  wins, so `/git:commit x` never resolves to `/git`. */
export function matchChatCommand(text: string, commands: readonly ChatCommand[] = BUILTIN_CHAT_COMMANDS): ChatCommand | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  let best: ChatCommand | null = null
  for (const c of commands) {
    if (!c.name || !trimmed.startsWith(`/${c.name}`)) continue
    const rest = trimmed.slice(1 + c.name.length)
    if (rest !== '' && !/^\s/.test(rest)) continue
    if (!best || c.name.length > best.name.length) best = c
  }
  return best
}

/** Split a slash-command invocation into the literal token (`/git:commit`) and
 *  its trimmed trailing arguments. Used by the transcript's compact command
 *  chip so the expanded prompt template is never shown. */
export function parseCommandInvocation(invocation: string): { name: string; args: string } {
  const trimmed = invocation.trim()
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  return {
    name: match?.[1] ?? trimmed,
    args: match?.[2]?.trim() ?? '',
  }
}

/** The `rest` after the command token, trimmed (`/init 重点测试` → '重点测试'). */
export function commandArgument(text: string, name: string): string {
  return text
    .trim()
    .slice(1 + name.length)
    .trim()
}

// ── Prompt command argument expansion ──

/** Shell-like word splitting for `$1` / `$ARGUMENTS[N]`: whitespace separates
 *  words, single/double quotes group words (quotes stripped), backslash escapes
 *  the next character outside single quotes. */
export function parseCommandArguments(raw: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let has = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]
        has = true
      } else {
        cur += ch
        has = true
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (/\s/.test(ch)) {
      if (has) {
        out.push(cur)
        cur = ''
        has = false
      }
    } else if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[++i]
      has = true
    } else {
      cur += ch
      has = true
    }
  }
  if (has) out.push(cur)
  return out
}

/** Where a prompt template has a usable argument placeholder:
 *  `$ARGUMENTS`, `$ARGUMENTS[N]`, or `$N` (1-based). `\$` is an escaped literal
 *  dollar. Returns the expanded template; a template with NO placeholder and
 *  non-empty user arguments gets `ARGUMENTS: <raw>` appended after a blank
 *  line (the industry convention: Claude Code / OpenCode / Codex). */
export function expandCommandTemplate(template: string, rawArgs: string): string {
  const raw = rawArgs.trim()
  const args = parseCommandArguments(raw)
  let usedPlaceholder = false
  const expanded = template.replace(/\\(\$)|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS\b|\$(\d+)/g, (_m, escaped: string | undefined, indexed: string | undefined, positional: string | undefined) => {
    if (escaped) return '$'
    usedPlaceholder = true
    if (indexed !== undefined) {
      const idx = Number(indexed)
      return idx >= 1 ? args[idx - 1] ?? '' : ''
    }
    if (positional !== undefined) {
      const idx = Number(positional)
      return idx >= 1 ? args[idx - 1] ?? '' : ''
    }
    return raw
  })
  if (!usedPlaceholder && raw) return `${expanded}\n\nARGUMENTS: ${raw}`
  return expanded
}

// ── Command file parsing ──

export const MAX_COMMAND_TEMPLATE_CHARS = 32_000
const MAX_COMMAND_DESCRIPTION_CHARS = 200
const MAX_COMMAND_ARGUMENT_HINT_CHARS = 120

export interface ParsedCommandMarkdown {
  description?: string
  argumentHint?: string
  template: string
}

function stripQuotedScalar(raw: string): string {
  const v = raw.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string
    } catch {
      return v.slice(1, -1)
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'")
  }
  return v
}

function parseSimpleFrontmatter(chunk: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of chunk.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!m) continue
    out[m[1].toLowerCase()] = stripQuotedScalar(m[2])
  }
  return out
}

/** Parse a command Markdown file: optional YAML-ish frontmatter (`description`,
 *  `argument-hint` / `argumentHint`) plus a required prompt body. Returns null
 *  for an empty body, an unclosed frontmatter block, or an oversized body the
 *  loader should skip with a warning rather than silently truncate. */
export function parseCommandMarkdown(content: string): ParsedCommandMarkdown | null {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  let frontmatter: Record<string, string> = {}
  let bodyStart = 0
  if (lines[0]?.trim() === '---') {
    let end = -1
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') {
        end = i
        break
      }
    }
    if (end === -1) return null
    frontmatter = parseSimpleFrontmatter(lines.slice(1, end).join('\n'))
    bodyStart = end + 1
  }
  const template = lines.slice(bodyStart).join('\n').trim()
  if (!template || template.length > MAX_COMMAND_TEMPLATE_CHARS) return null
  const description = frontmatter.description?.trim() || undefined
  const rawHint = (frontmatter['argument-hint'] ?? frontmatter.argumenthint ?? '').trim()
  return {
    description: description ? description.slice(0, MAX_COMMAND_DESCRIPTION_CHARS) : undefined,
    argumentHint: rawHint ? rawHint.slice(0, MAX_COMMAND_ARGUMENT_HINT_CHARS) : undefined,
    template,
  }
}

/** Normalize one path segment to a command-name segment: lowercase, ASCII
 *  letters/digits/underscore/hyphen, must start alphanumeric, ≤40 chars. */
export function normalizeCommandSegment(segment: string): string | null {
  const lower = segment.trim().toLowerCase()
  if (!lower || lower.length > 40) return null
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(lower)) return null
  return lower
}

/** Derive a command name from a file path relative to its commands dir:
 *  `deploy.md` → `deploy`; `git/commit.md` → `git:commit` (subdirectories
 *  become `:`-separated namespaces, matching Claude Code / Gemini CLI). Only
 *  `.md` files are accepted; up to three path segments. */
export function commandNameFromRelPath(relPath: string): string | null {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0 || parts.length > 3) return null
  const last = parts[parts.length - 1]
  if (!last.toLowerCase().endsWith('.md')) return null
  parts[parts.length - 1] = last.slice(0, -3)
  const segments: string[] = []
  for (const part of parts) {
    const seg = normalizeCommandSegment(part)
    if (!seg) return null
    segments.push(seg)
  }
  const name = segments.join(':')
  return name.length <= 64 ? name : null
}

// ── Registry merge ──

/** Merge loaded prompt commands over the built-ins. Precedence: project >
 *  user; built-in names are reserved (a custom file cannot shadow init /
 *  compact / new). Output order: built-ins in their declared order, then
 *  custom commands sorted by name so the popup is stable. */
export function mergeChatCommands(
  userCommands: readonly ChatCommand[],
  projectCommands: readonly ChatCommand[],
): ChatCommand[] {
  const custom = new Map<string, ChatCommand>()
  const put = (cmd: ChatCommand): void => {
    if (!cmd.name || isReservedCommandName(cmd.name)) return
    custom.set(cmd.name, cmd)
  }
  for (const c of userCommands) put({ ...c, scope: 'user', kind: 'prompt' })
  for (const c of projectCommands) put({ ...c, scope: 'project', kind: 'prompt' })
  const sorted = [...custom.values()].sort((a, b) => a.name.localeCompare(b.name))
  return [...BUILTIN_CHAT_COMMANDS, ...sorted]
}

// ── Built-in /init prompt ──

/** The model-facing turn text `/init` becomes. English, like every other
 *  canned prompt in the engine (system-prompt-builder conventions). The file
 *  contract it teaches mirrors buildProjectInstructionsSection exactly: the
 *  .pulsemind/AGENTS.md is PulseMind's own instruction surface, a root
 *  AGENTS.md is shared context other tools also read, and existing lines are
 *  never deleted or reworded. The survey checklist (2026-11-09) names the four
 *  dimensions a README usually lacks — layering, comment conventions, testing
 *  habits, external-dependency wrapping — each grounded in files actually read
 *  and depth-budgeted, because the output rides every request. */
export function buildInitPrompt(focus?: string): string {
  const lines = [
    "Initialize this workspace's standing-instructions file (.pulsemind/AGENTS.md).",
    '',
    '1. Survey the workspace first — read real files, not just directory names:',
    '   - Structure & commands: manifests, README / CONTRIBUTING, any existing root AGENTS.md → the build / test / lint commands and when to run them.',
    '   - Code layering: the architecture layers (e.g. UI / state / domain / data / integration), each with its path and a ONE-line responsibility — a small table, one row per layer, only layers that actually exist.',
    '   - Comment conventions: the language comments are written in and the house style (rationale-comments vs doc-blocks, TODO markers), grounded in 1-2 real excerpts you read.',
    '   - Testing habits: framework, test file locations & naming, run commands, mocking / fixture patterns, coverage gates if configured.',
    '   - External dependencies: how third-party services are wrapped — API clients, DB / ORM access, queues / caches — each with its wrapper module and the house rules (retry / timeout / error handling).',
    '   If the workspace is large, sample one or two representative files per layer. Omit any topic the workspace does not have.',
    '2. Write `.pulsemind/AGENTS.md` at the workspace root — concise standing instructions for FUTURE work here: a 2-3 line project overview, the commands, the layering table, then the conventions above. Keep it tight — a few lines per topic, each claim anchored to a real path; this file rides every request.',
    '3. If a root AGENTS.md already exists, treat it as shared context that other coding tools also read — record PulseMind-specific notes in .pulsemind/AGENTS.md. If .pulsemind/AGENTS.md itself already exists, propose ADDITIONS instead of overwriting — never delete or reword its existing lines.',
    '4. When done, summarize what you recorded and point me at the file.',
  ]
  const trimmedFocus = focus?.trim()
  if (trimmedFocus) lines.push('', `Additional focus from the user: ${trimmedFocus}`)
  return lines.join('\n')
}
