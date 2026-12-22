// ── Routine editor's form-assist spec ──
// The domain half of the shared form-assist protocol
// (components/form-assist): which fields the assistant may propose, the 口径
// it must follow, and how a parsed patch is sanitized. Session mechanics live
// in useFormAssistSession, merging in routine-form-model.applyAssistantPatch,
// the views in RoutineForm / RoutineEditorPage.

import type { RoutineParam } from '../../../../shared/types/routine'
import { clampUrlIntervalMinutes, normalizeUrlTriggerUrl } from '../../../../shared/task/url-trigger'
import type { ExpertProfile } from '../../../../shared/types/expert'
import type { FormAssistSpec } from '../form-assist/form-assist'

/** Event triggers the assistant may propose for a 「当…就…」 request (2026-12-22).
 *  One shape per kind the form offers; a webhook proposal carries no token —
 *  the store mints one at save, exactly as if the user had flipped the switch. */
export type RoutineAssistantTrigger =
  | { type: 'file'; paths: string[]; debounceMs?: number }
  | { type: 'url'; url: string; intervalMinutes?: number }
  | { type: 'webhook' }

/** What the assistant may propose — mirrors the form fields it can fill. */
export interface RoutineAssistantPatch {
  name?: string
  description?: string
  prompt?: string
  /** 5-field cron expression; absent = leave the schedule untouched. */
  cron?: string
  params?: RoutineParam[]
  /** Event triggers; each proposed kind REPLACES the draft's trigger of that
   *  kind, other kinds stay. */
  triggers?: RoutineAssistantTrigger[]
  /** Whole minutes, 0–120 (0 = never time out). */
  timeoutMinutes?: number
  /** 负责的同事: an expert's display name — the wizard resolves it to an id
   *  against the expert list; an unknown name is dropped, never guessed. */
  expert?: string
}

/** Caps for proposals: the form manages one trigger of each kind and a file
 *  trigger's path list is user-picked in practice. */
const ASSIST_MAX_TRIGGERS = 3
const ASSIST_MAX_FILE_PATHS = 5

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function sanitizeTriggers(raw: unknown): RoutineAssistantTrigger[] {
  if (!Array.isArray(raw)) return []
  const out: RoutineAssistantTrigger[] = []
  for (const item of raw.slice(0, ASSIST_MAX_TRIGGERS)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'file') {
      const paths = (Array.isArray(rec.paths) ? rec.paths : [])
        .map((p) => asString(p).trim())
        .filter((p) => p.length > 0)
        .slice(0, ASSIST_MAX_FILE_PATHS)
      if (paths.length === 0) continue
      const debounceMs = Number.isFinite(rec.debounceMs) ? Math.min(60_000, Math.max(1_000, Number(rec.debounceMs))) : undefined
      out.push({ type: 'file', paths, ...(debounceMs !== undefined ? { debounceMs } : {}) })
    } else if (rec.type === 'url') {
      // The same rule the store normalizes with: a credential-free public
      // http(s) page, or nothing.
      const url = normalizeUrlTriggerUrl(rec.url)
      if (url) out.push({ type: 'url', url, intervalMinutes: clampUrlIntervalMinutes(rec.intervalMinutes) })
    } else if (rec.type === 'webhook') {
      out.push({ type: 'webhook' })
    }
  }
  // One proposal per kind: a repeated kind would otherwise ping-pong the form.
  const seen = new Set<string>()
  return out.filter((t) => {
    if (seen.has(t.type)) return false
    seen.add(t.type)
    return true
  })
}

/** Sanitize a parsed proposal: only known string fields survive, params are
 *  rebuilt item-by-item (a param without a key is dropped), and a proposal
 *  with nothing usable is null. */
export function sanitizeRoutinePatch(parsed: Record<string, unknown> | null): RoutineAssistantPatch | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const name = asString(parsed.name)
  const description = asString(parsed.description)
  const prompt = asString(parsed.prompt)
  const cron = asString(parsed.cron)
  const params = Array.isArray(parsed.params)
    ? parsed.params
        .filter((p) => !!p && typeof p === 'object')
        .map((p) => {
          const rec = p as unknown as Record<string, unknown>
          return {
            key: asString(rec.key),
            label: asString(rec.label),
            ...(typeof rec.required === 'boolean' ? { required: rec.required } : {}),
            ...(rec.default != null ? { default: asString(rec.default) } : {}),
          }
        })
        .filter((p) => p.key !== '')
    : []
  const triggers = sanitizeTriggers(parsed.triggers)
  const rawTimeout = parsed.timeoutMinutes
  const timeoutMinutes = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 0 && rawTimeout <= 120
    ? Math.round(rawTimeout)
    : undefined
  const expert = asString(parsed.expert).trim()
  if (!name && !description && !prompt && !cron && params.length === 0 && triggers.length === 0 && timeoutMinutes === undefined && !expert) return null
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(cron ? { cron } : {}),
    ...(params.length > 0 ? { params } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
    ...(expert ? { expert } : {}),
  }
}

export const ROUTINE_ASSIST_SPEC: FormAssistSpec<RoutineAssistantPatch> = {
  conversationPrefix: 'routine',
  clientId: 'routine-assist',
  domain: '任务中心',
  domainEn: 'task center',
  fields: [
    { key: 'name', label: '任务名称（简短）', labelEn: 'task name (short)' },
    { key: 'description', label: '一句话描述（可选）', labelEn: 'one-line description (optional)' },
    {
      key: 'prompt',
      label: '提示词——独立可执行的指令，用 {{变量名}} 引用变量',
      labelEn: 'prompt — a standalone executable instruction; reference variables as {{var}}',
    },
    {
      key: 'cron',
      label: '定时，5 字段标准 crontab 表达式（本地时间），不需要定时就省略',
      labelEn: 'schedule as a 5-field standard crontab expression (local time); omit when no schedule is needed',
    },
    {
      key: 'params',
      label: '可选变量列表，每项为 {"key","label","required","default"}',
      labelEn: 'optional variable list, each item {"key","label","required","default"}',
    },
    {
      key: 'triggers',
      label:
        '事件触发器列表，每项为 {"type":"file","paths":["绝对路径"],"debounceMs":5000}（文件夹内容变化）、{"type":"url","url":"https://…","intervalMinutes":60}（网页内容变化）或 {"type":"webhook"}（收到本机 webhook 调用）；不需要就省略',
      labelEn:
        'event trigger list, each item {"type":"file","paths":["/absolute/path"],"debounceMs":5000} (folder changed), {"type":"url","url":"https://…","intervalMinutes":60} (page content changed) or {"type":"webhook"} (loopback webhook call); omit when none is needed',
    },
    {
      key: 'timeoutMinutes',
      label: '单次运行最长执行时长（分钟，0–120，0 表示不限），不需要就省略',
      labelEn: 'longest run time in minutes (0–120, 0 = no limit); omit when not needed',
    },
    {
      key: 'expert',
      label: '负责这项任务的同事名字——必须是 [当前表单] experts 名单里已有的名字；不指定就省略',
      labelEn: 'the colleague who owns the task — must be a name from the [当前表单] experts list; omit to leave it unassigned',
    },
  ],
  rules: [
    '任务有两种模式：**对话式**（本表单：单个会话按计划从头跑到尾）与**工作流**（「任务类型」单选切换：一张节点有向图，每个节点由独立会话执行、按结果状态调度）。用户要创建一个新任务、而诉求可能有多阶段流程、分支或多个中间产出时，先用 ask_user 确认用哪种模式再动手（对话式 / 工作流）；明显单阶段的定期任务直接按对话式设计，不必反复追问。用户选了工作流时，引导他到左侧「任务类型」单选切到工作流，那一翼的助手会接着设计——不要把多阶段流程硬塞进单提示词。',
    'prompt 必须是独立可执行的指令（脱离当前对话也能运行），保留关键上下文与步骤；用 {{变量名}} 引用变量。',
    'params 里每项是一个变量：key 用英文标识符，label 是界面显示名，default 是默认值。',
    'cron 是 5 字段标准 crontab 表达式（本地时间），例如每天九点是 "0 9 * * *"。',
    '「当…就…」的诉求用 triggers 表达：文件放进某个文件夹 → file（paths 必须是用户给出的绝对路径；用户没有给出具体路径就先问，不要编造）；某个网页的内容有更新 → url；外部系统调用本机 webhook → webhook。定时与触发器可以同时给；只有事件触发、不定时的任务省略 cron。',
    '由文件或网页变化触发的任务，提示词里要写明如何使用事件内容：文件触发时读取触发文件夹里的新文件；网页触发时根据附带的事件内容（<event-context>）里的变化摘要处理，必要时再访问该网页。',
    '用户点名了某位同事负责、或当前表单已选了同事时，prompt 的口吻与流程可以贴合该同事的职责；expert 只能填 [当前表单] experts 名单里的名字。',
    'name、description、prompt 默认用中文书写。',
    '需要用户在明确的选项之间做选择时（比如定时方式、要不要变量），用 ask_user 工具给出可点选的选项，不要在正文里罗列让用户打字。',
  ],
  rulesEn: [
    'Tasks come in two modes: **conversational** (this form: a single session runs the whole thing on a schedule) and **workflow** (switch via the 任务类型 radio: a node graph where each node runs as its own one-shot session, routed by result state). When the user asks you to create a new task whose need may involve multiple phases, branches or intermediate artifacts, confirm the mode with ask_user before designing (conversational vs workflow); obviously single-stage scheduled tasks can be designed straight away as conversational. If the user picks workflow, guide them to switch the 任务类型 radio — the workflow-side assistant takes over there; never cram a multi-phase flow into a single prompt.',
    'The prompt must be a standalone executable instruction (it runs outside this conversation); keep the key context and steps, and reference variables as {{var}}.',
    'Each entry in params is one variable: key is an English identifier, label is the display name and default is the default value.',
    'cron is a 5-field standard crontab expression in local time — e.g. daily at nine is "0 9 * * *".',
    'Express "when X, do Y" requests with triggers: a file dropped into a folder → file (paths must be absolute paths the user gave you — ask when they did not, never invent one); a watched page whose content changed → url; an external system calling the loopback webhook → webhook. A schedule and triggers may be combined; a task that only reacts to events omits cron.',
    'For a file- or page-triggered task, the prompt must say how to use the event: read the new files in the watched folder; for a page trigger, act on the change summary inside the attached <event-context> block and visit the page only when needed.',
    'When the user names a colleague, or the form already has one, the prompt may take that colleague\'s role into account; expert must be a name from the [当前表单] experts list.',
    "Write name, description and prompt in the user's language.",
    'When the user must choose between clear options (schedule style, whether to add a variable), present clickable choices with the ask_user tool instead of listing options in prose.',
  ],
  // Transcripts persisted before the shared protocol still propose through
  // their old fence (a full-form draft merges field-level, so it is
  // patch-compatible).
  legacyFence: 'routine-draft',
  sanitizePatch: sanitizeRoutinePatch,
}

// ── 内部专家包（D15/D16）──
// 代码常量、不进 expertStore：面板网格、召唤名册、会话绑定下拉、expertReset、
// 经验管线没有任何代码路径能看见不在 DB 里的东西——「隐藏」是构造性的。身份
// 四段式只讲领域与人设，协议（form-patch 围栏、[当前表单] 注记）归 spec 层，
// built-in 工具集归宿主 create options（D17 分工线），两边互不越界。
// 白名单必须显式给数组——「缺省 = 不限制」的语义对内部包禁用（D15）。

/** Built-in tools the assistant's session may use. ask_user only: 填表不需要
 *  文件/shell/委派；白名单钉定即隐含 MCP=0（pick_tool 被滤除，MCP 工具是激活
 *  制、永远无法激活），无需再单独关。 */
export const ROUTINE_ASSIST_ALLOWED_TOOLS = ['ask_user']

export const ROUTINE_ASSISTANT_PROFILE: ExpertProfile = {
  id: 'internal-routine-assistant',
  name: '任务创建助手',
  basePrompt: '你是用户的「自动化搭子」：用户描述一件想定期做、或想在某种情况发生时让 AI 替自己做的事，你把它设计成一条可靠、可复用的任务——独立可执行的提示词、合理的定时或事件触发器、必要的变量，以及合适的负责同事。',
  methodology: '先弄清做什么、什么时候做（按时间，还是「当某件事发生时」）、需要什么输入，再动手；提示词必须脱离当前对话也能执行，关键上下文与步骤写全；可变的部分（仓库名、收件人之类）提成变量，不要硬编码进提示词。',
  outputSpec: '交付的内容应当完整、自洽、可直接保存；每次回复用一到三句话说明你填了什么、或还需要用户补充什么。',
  constraints: '信息不足先问（最多两个简短问题），不凭空编造任务内容；只做填表相关的事，不闲聊跑题、不主动执行任务；你的结论会直接填入表单（用户可以撤销），所以只写用户要的内容，不要一次塞满所有字段。',
  skillNames: [],
  mcpServerIds: [],
}
