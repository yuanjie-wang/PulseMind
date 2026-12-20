/**
 * Script-mode LIVE probe (PLAN-code-mode M4 的真模型验收).
 *
 * 离线探针（probe-script-mode.mjs）证明了「内核+装配能跑」；这一支回答另一个
 * 问题：**真模型在真实工具集里会不会、并且能不能用** `script` 模式。配方是
 * probe-coding-behavior.mjs 的活模型底座 + probe-script-mode.mjs 的生产装配：
 *
 *   - 真实 `buildSystemPrompt`（真 toolProtocols 通道）+ 真实 `script`/`pick_skill`
 *     工具 schema；`script` 的 `instructions` 自 2026-11-29 刀2 起自带核心
 *     facade 速查（首调不必先拉手册），`pick_skill(name='script')` 只剩高级
 *     形态通道，探针两条都照给——`script` 臂因此量的是「不付出前置调用也能
 *     不能直接写对」；
 *   - `script` 调用的 code 交给生产 `runScript`（真 kernel + 真 facade + 真
 *     svc*），包在真实 `sessionSandbox.run` 里，工作区是 throwaway fixture；
 *   - 对照组 = 同一任务、同一 prompt、去掉 `script` 与 `pick_skill` 的工具集：
 *     两者都跑，产物都校验，产出「轮次 / 工具调用数 / prompt+completion tokens」
 *     的对比——这就是 REVIEW 里交给用户手测的「token 对比」的机器版。
 *
 * 两个任务都是天然批处理（10 个文件的读→算→写、6 个日志的过滤→归组→去重），
 * 单工具循环要 10+ 轮，script 模式一两轮。
 *
 * 三臂（PM_SM_ARMS）：
 *   - `script`：生产形态——真 buildSystemPrompt 的 `[Possible skills: script]`
 *     关键词 hint 由 stub host 的 skillPreferences 喂进去（同一份 triggers），
 *     由模型**自行**决定用不用 `script`；
 *   - `script-instructed`：同一工具集，prompt 末尾追加「本次必须用 script 工具」
 *     ——这是「工具被真的用了之后，整链是否跑通」的硬验收臂；
 *   - `control`：去掉 `script`/`pick_skill` 的基线，只做 token/轮次对比。
 *
 * 判据分两层（对带 script 的两臂）：
 *   - **行为层是趋势指标**（`script` 臂）：是否自发选 script 只 info、不判红——
 *     模型行为概率性，同 probe-coding-behavior；每次跑同时记 `skillsHint`
 *     （state block 里有没有真的出现 `[Possible skills: …]`）——「没选」只有在
 *     hint 真的发出来时才说明模型行为，否则是探针接线 bug；
 *   - **产物层是硬判据**：一旦选了 script，调用必须无 error、产物必须真的对；
 *     脚本**自己写了文件**（writes[] 非空）时台账必须含产物，只读不写的跑法
 *     （产物交给外层 write）台账为空是合法形态、只 info；`script-instructed`
 *     臂还必须真的选了 script 且把写放进脚本里（明确要求了还不用 = 接线断了，判红）。
 *
 * ⚠️ 联网并消耗用户配额（每任务每臂 2-6 个小请求，总计约 10-35 次）。活动
 * profile 从**真实** settings 读取（PM_SM_SETTINGS），运行期数据全部落在临时
 * HOME（PM_HOME），不碰用户 ~/.pulsemind；只支持 openai 规范的 chat/completions。
 *
 * Usage: node scripts/probe-script-mode-live.mjs
 *   PM_SM_TASKS=batch-count,extract-errors        任务过滤
 *   PM_SM_ARMS=script,script-instructed,control   臂过滤
 *   PM_SM_RUNS=2                                  重复次数（趋势对比）
 *   PM_SM_KEEP_DIR=<abs path>                     保留转写（缺省随临时 HOME 删除）
 * 退出码：1 = 有 FAIL；0 = 全绿。
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const RUNS = Math.max(1, Number(process.env.PM_SM_RUNS ?? 1))
const TASK_FILTER = process.env.PM_SM_TASKS ? process.env.PM_SM_TASKS.split(',').map((s) => s.trim()) : null
const ARM_FILTER = process.env.PM_SM_ARMS ? process.env.PM_SM_ARMS.split(',').map((s) => s.trim()) : null

const results = []
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail) })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`)
}
function info(line) {
  console.log(`  ℹ ${line}`)
}

/** The live-run ledger — printed as a table and written into the report. */
const metrics = []

// ── fixtures (no trailing newline: line counts stay unambiguous) ──
const DOCS = {
  'docs/intro.md': '# Intro\nWelcome to the sample project.\nIt has a few documents.\nRead them in order.\nStart with setup.',
  'docs/setup.md': '# Setup\nRun npm install.\nThen npm test.',
  'docs/api.md': '# API\n## read\nReturns text.\n## write\nWrites text.\n## list\nLists entries.\nAll calls are async.',
  'docs/faq.md': '# FAQ\nWhy?\nBecause.\nAnything else?\nNo.',
  'docs/changelog.md': '# Changelog\n## 1.0\nInitial release.\n## 1.1\nBug fixes.\n## 1.2\nMore fixes.',
  'docs/notes.txt': 'not a markdown file\nignore me',
}
const DOCS_EXPECTED = Object.fromEntries(
  Object.entries(DOCS)
    .filter(([name]) => name.endsWith('.md'))
    .map(([name, text]) => [name.replace('docs/', ''), text.split('\n').length]),
)

const LOGS = {
  'logs/api.log': [
    '2026-11-28T10:00:01Z INFO request received path=/api/users',
    '2026-11-28T10:00:02Z ERROR connection reset by peer',
    '2026-11-28T10:00:03Z INFO retrying',
    '2026-11-28T10:00:04Z WARN error budget low',
    '2026-11-28T10:00:05Z ERROR connection reset by peer',
    '2026-11-28T10:00:06Z INFO done',
  ].join('\n'),
  'logs/worker.log': [
    '2026-11-28T11:00:01Z INFO worker started',
    '2026-11-28T11:00:02Z ERROR job 42 failed: timeout',
    '2026-11-28T11:00:03Z INFO worker idle',
    '2026-11-28T11:00:04Z ERROR job 43 failed: disk full',
    '2026-11-28T11:00:05Z INFO worker stopped',
  ].join('\n'),
  'logs/db.log': [
    '2026-11-28T12:00:01Z INFO connected',
    '2026-11-28T12:00:02Z ERROR deadlock detected on table orders',
    '2026-11-28T12:00:03Z INFO retry succeeded',
    '2026-11-28T12:00:04Z INFO closed',
  ].join('\n'),
}
const LOGS_EXPECTED = Object.fromEntries(
  Object.entries(LOGS).map(([name, text]) => {
    const lines = text.split('\n').filter((l) => l.includes('ERROR'))
    return [name.replace('logs/', ''), Array.from(new Set(lines))]
  }),
)

const TASKS = [
  {
    id: 'batch-count',
    files: DOCS,
    prompt:
      '请批量统计 docs/ 目录下每个 .md 文件的行数（以换行符分隔的文本行数，文件末尾没有换行），' +
      '写成 docs/line-counts.json，格式为 [{"file": "<文件名>", "lines": <数字>}]，按文件名升序排列。',
    output: 'docs/line-counts.json',
    verify(files) {
      let data
      try {
        data = JSON.parse(files['docs/line-counts.json'] ?? '')
      } catch {
        return { ok: false, why: 'line-counts.json missing or not JSON' }
      }
      if (!Array.isArray(data)) return { ok: false, why: 'not an array' }
      const got = Object.fromEntries(data.map((e) => [String(e?.file ?? ''), Number(e?.lines)]))
      const want = DOCS_EXPECTED
      const diffs = []
      for (const [name, n] of Object.entries(want)) if (got[name] !== n) diffs.push(`${name}: want ${n} got ${got[name]}`)
      for (const name of Object.keys(got)) if (!(name in want)) diffs.push(`unexpected ${name}`)
      if (data.length !== Object.keys(want).length) diffs.push(`entry count ${data.length} != ${Object.keys(want).length}`)
      return { ok: diffs.length === 0, why: diffs.join('; ') }
    },
  },
  {
    id: 'extract-errors',
    files: LOGS,
    prompt:
      '请批量处理：把 logs/ 下每个 .log 文件里含 "ERROR" 的行按文件分组，去重只按「整行完全相同」判，' +
      '写成 errors.md：每个文件一个 "## <文件名>" 小节，行原样输出（保留时间戳）。只含实际出现的行，不要编造。',
    output: 'errors.md',
    verify(files) {
      const text = files['errors.md']
      if (!text) return { ok: false, why: 'errors.md missing' }
      const sections = {}
      let current = null
      for (const line of text.split('\n')) {
        const m = line.match(/^##\s+(\S+)\s*$/)
        if (m) {
          current = m[1].replace(/^logs\//, '')
          sections[current] = []
          continue
        }
        // 代码块围栏不是内容行：模型常把日志行包进 ``` 里，数进去会把
        // 「2 行 + 两个围栏」判成 4 行（2026-11-29 实测的假红）。
        const t = line.trim()
        if (current && t && !/^```/.test(t)) sections[current].push(t)
      }
      const diffs = []
      for (const [name, want] of Object.entries(LOGS_EXPECTED)) {
        const got = sections[name]
        if (!got) {
          diffs.push(`missing section ${name}`)
          continue
        }
        if (got.length !== want.length) diffs.push(`${name}: want ${want.length} lines got ${got.length}`)
        for (const line of want) if (!got.includes(line)) diffs.push(`${name}: missing "${line.slice(0, 40)}"`)
      }
      for (const name of Object.keys(sections)) if (!(name in LOGS_EXPECTED)) diffs.push(`unexpected section ${name}`)
      return { ok: diffs.length === 0, why: diffs.slice(0, 4).join('; ') }
    },
  },
]

const ACTIVE_TASKS = TASK_FILTER ? TASKS.filter((t) => TASK_FILTER.includes(t.id)) : TASKS
if (TASK_FILTER && ACTIVE_TASKS.length !== TASK_FILTER.length) {
  console.warn(`[pm-sm] unknown PM_SM_TASKS ids ignored: ${TASK_FILTER.filter((id) => !TASKS.some((t) => t.id === id)).join(', ')}`)
}

// ── phase (runs under ELECTRON_RUN_AS_NODE) ──
async function phaseMain() {
  const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
  const toolsMod = await import('../src/renderer/src/tools/built-in-tools')
  const { buildToolProtocols } = await import('../src/renderer/src/agent/engine/tool-collection')
  const { SCRIPT_SKILL_PROMPT } = await import('../src/renderer/src/skills/built-in/script')
  const fileOps = await import('../src/main/services/file-ops')
  const terminal = await import('../src/main/services/terminal')
  const { runScript } = await import('../src/main/script/service')
  const { sessionSandbox } = await import('../src/main/sandbox/session-context')
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  const { initializeDatabase } = await import('../src/main/storage/database')
  const { setHost } = await import('../src/renderer/src/agent/host')
  const { ensureCache } = await import('../src/renderer/src/agent/mcp-cache')
  ensureDataDir()
  await initializeDatabase()

  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME is not set — refusing to run against the real ~/.pulsemind')
  if (!DATA_DIR.startsWith(home)) throw new Error('DATA_DIR outside PM_HOME — refusing')

  // The API key lives in the USER's real settings; runtime data stays sandboxed.
  const realSettings = JSON.parse(readFileSync(process.env.PM_SM_SETTINGS ?? join(process.env.HOME ?? '', '.pulsemind/settings.json'), 'utf8'))
  const activeId = realSettings.activeProfileId
  let profile = null
  for (const prov of realSettings.providers ?? []) {
    const model = (prov.models ?? []).find((m) => m.id === activeId)
    if (model) {
      profile = {
        model: model.model,
        baseURL: prov.baseURL,
        apiKey: prov.apiKey,
        apiFormat: prov.apiFormat,
        // Provider-level custom headers must ride every request (the OpenCode
        // gateway 400s without `x-opencode-session`). Same rule as
        // api-proxy's applyProfileHeaders, minus ${ENV} resolution — a
        // placeholder here fails loudly instead of silently sending nothing.
        headers: Object.fromEntries(
          Object.entries(prov.headers ?? {})
            .filter(([, v]) => String(v ?? '').trim() !== '')
            .map(([k, v]) => [k, String(v)]),
        ),
      }
      break
    }
  }
  if (!profile || (profile.apiFormat ?? 'openai') !== 'openai') {
    throw new Error('no OpenAI-compatible active profile in the real settings — nothing to probe')
  }
  if (String(profile.apiKey ?? '').startsWith('enc:')) {
    throw new Error(
      'active profile key is encrypted (enc:v1:) — this probe cannot decrypt under ELECTRON_RUN_AS_NODE; set encryptSecrets off or probe another profile',
    )
  }
  const url = profile.baseURL.replace(/\/+$/, '') + '/chat/completions'

  const ALL_NAMES = ['script', 'pick_skill', 'read', 'write', 'edit', 'list_dir', 'search', 'find', 'exec']
  const ARM_NAMES = {
    script: ALL_NAMES,
    'script-instructed': ALL_NAMES,
    control: ALL_NAMES.filter((n) => n !== 'script' && n !== 'pick_skill'),
  }
  const ARMS = (ARM_FILTER ?? ['script', 'script-instructed', 'control']).filter((a) => a in ARM_NAMES)

  // ── 生产触发漏斗（matchSkills）────────────────────────────────────
  // 生产里 `[Possible skills: script]` 由 matchSkills 产出，它读两处：
  // getCachedSkillPrefs()（mcp-cache 的模块级缓存，ensureCache 从 host 拉
  // 一次）+ opts.skillManager.getEnabledSkills()。mcp-cache 没有 setter，
  // 唯一入口就是 setHost(stub) + ensureCache()——不喂这两处，matchSkills
  // 恒返回 null，模型永远看不到关键词 hint，那才是最大的保真缺口。
  // 2026-11-29 刀2：描述随内置技能改口（pick_skill 不再是首用必经），
  // tests/script-mode-live-probe.test.ts 逐字钉住这份字节与定义同源。
  // 注意：定义侧是单引号串，串里出现撇号会被转义成 \'，而该测试的针取的是
  // 未反转义的原文——所以这条描述刻意不用撇号。
  const SCRIPT_SKILL_DESC =
    'The deeper manual for the script tool — batch/parallel patterns, background+logs polling, retry loops, the browser domain and the safety/approval semantics. Load it only for those advanced shapes: the tool protocol already carries the core facade.'
  const SCRIPT_TRIGGERS = ['脚本', '批量', '批处理', '并行', 'code mode', 'script']
  setHost({
    mcpListServers: async () => [],
    expertList: async () => [],
    getSkillPreferences: async () => ({ enabledSkills: ['script'], skillKeywords: { script: SCRIPT_TRIGGERS } }),
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
  })
  await ensureCache()
  // control 臂不给 skillManager：没有 script 工具时 hint 只会误导（matchSkills
  // 的 enabledSkills 为空即静默，正是生产里「技能没开」的等价形态）。
  const scriptSkillManager = {
    getEnabledSkills: () => [{ definition: { name: 'script', description: SCRIPT_SKILL_DESC }, enabled: true }],
  }

  // Transfers live under the temp HOME by default and die with it. PM_SM_KEEP_DIR
  // points them at a retained location (passed through by launcher()) so a
  // surprising run can be read back afterwards.
  const REPORT_DIR = process.env.PM_SM_KEEP_DIR || join(DATA_DIR, 'tmp', 'sm-live-reports')

  const toolDefsFor = (arm) => {
    const nameSet = new Set(ARM_NAMES[arm])
    const defs = toolsMod.BUILT_IN_TOOLS.filter((t) => nameSet.has(t.name))
    return {
      defs,
      schemas: defs.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      })),
      protocols: buildToolProtocols(defs),
    }
  }

  const call = async (schemas, messages) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + profile.apiKey, ...profile.headers },
      body: JSON.stringify({ model: profile.model, max_tokens: 2048, stream: false, tools: schemas, messages }),
    })
    const json = await res.json()
    if (!res.ok) throw new Error(`LLM ${res.status}: ${JSON.stringify(json).slice(0, 240)}`)
    return { msg: json.choices?.[0]?.message ?? {}, usage: json.usage ?? {} }
  }

  /** The production pick_skill envelope (formatSelectedSkill), minus the
   *  Location line: this probe has no skillsDir, and a wrong absolute path
   *  would be worse than none — production omits it in the same case. */
  const skillEnvelope = () =>
    `## Selected Skill: script\n\n**Description:** ${SCRIPT_SKILL_DESC}\n**Category:** script\n\n### Instructions\n${SCRIPT_SKILL_PROMPT}`

  const runTool = async (arm, fixture, name, args) => {
    const abs = (p) => (typeof p === 'string' && p && !p.startsWith('/') ? join(fixture, p) : p)
    try {
      if (name === 'pick_skill') {
        // Any name resolves to the only manual this probe carries; a wrong name
        // gets the same body so the run is not wasted on trivia.
        return skillEnvelope()
      }
      if (name === 'script') {
        const r = await sessionSandbox.run({ sessionId: 'probe-script-live', workspaceDir: fixture, execAllowlist: new Set(), backgroundPids: new Set() }, () =>
          runScript({
            code: String(args.code ?? ''),
            timeoutMs: args.timeoutMs != null ? Number(args.timeoutMs) : undefined,
            scopeId: 'probe-script-live',
          }),
        )
        return JSON.stringify(
          {
            result: String(r.result ?? '').slice(0, 6000),
            truncated: r.truncated,
            console: r.console.slice(-20),
            writes: r.writes,
            error: r.error ?? undefined,
          },
          null,
          2,
        )
      }
      if (name === 'read') {
        const text = await fileOps.svcReadFile(abs(args.file_path))
        return text == null ? 'File not found.' : text.slice(0, 8000)
      }
      if (name === 'write') {
        const r = await fileOps.svcWriteFile({ filePath: abs(args.file_path), content: String(args.content ?? '') })
        return r.success ? `written: ${abs(args.file_path)}` : `Error: ${r.error}`
      }
      if (name === 'edit') {
        const r = await fileOps.svcEditFile({
          filePath: abs(args.file_path),
          oldStr: String(args.old_str ?? ''),
          newStr: String(args.new_str ?? ''),
          multi: args.multi === true,
        })
        return r.success ? `edited: ${r.replacements} replacement(s)` : `Error: ${r.error}`
      }
      if (name === 'exec') {
        const r = await terminal.svcExecSync(
          String(args.command ?? ''),
          args.cwd ? abs(args.cwd) : fixture,
          args.timeout != null ? Number(args.timeout) * 1000 : undefined,
        )
        return `${r.output}\n[exit ${r.code}]`.slice(0, 8000)
      }
      if (name === 'list_dir') {
        const r = await terminal.svcExecSync(`ls -la '${abs(String(args.dir_path ?? '.'))}'`, fixture, 15_000)
        return `${r.output}\n[exit ${r.code}]`.slice(0, 4000)
      }
      if (name === 'search') {
        const r = await terminal.svcExecSync(`grep -rn -e '${String(args.query ?? '').replace(/'/g, `'\\''`)}' .`, fixture, 20_000)
        return `${r.output || '(no matches)'}\n[exit ${r.code}]`.slice(0, 8000)
      }
      if (name === 'find') {
        const r = await terminal.svcExecSync(`find . -name '${String(args.pattern ?? '*').replace(/'/g, `'\\''`)}'`, fixture, 15_000)
        return `${r.output || '(no matches)'}\n[exit ${r.code}]`.slice(0, 4000)
      }
      return `Tool ${name} is not available${arm === 'control' ? ' (script mode is disabled in this arm)' : ''}.`
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const runTask = async (task, arm, nonce) => {
    const fixture = mkdtempSync(join(tmpdir(), `pm-sm-${task.id}-${arm}-`))
    for (const [name, content] of Object.entries(task.files)) {
      mkdirSync(join(fixture, name.split('/').slice(0, -1).join('/')), { recursive: true })
      writeFileSync(join(fixture, name), content)
    }
    const { schemas, protocols } = toolDefsFor(arm)
    const instructedHint =
      arm === 'script-instructed'
        ? '\n\n【验收要求】本次必须使用 script 工具完成：把所有批量读/算/写放进一段 JS 里，只回精简结果。不要用 exec/read/write 逐个文件处理。'
        : ''
    const prompt = `${task.prompt}${instructedHint}\n\n工作区（绝对路径，所有路径都用它拼）：${fixture}`

    const { systemPrompt, sessionContext, stateBlock } = await buildSystemPrompt({
      opts: {
        apiKey: null,
        baseURL: profile.baseURL,
        model: profile.model,
        maxTokens: 4096,
        myName: 'Yuanjie',
        soul: `terse, technical [sm:${nonce}]`,
        yourName: 'Pulse',
        locale: 'zh',
        workspaceDir: fixture,
        // 生产里 AgentEngine 总会传 skillManager；只有带 script 工具的臂给
        // 有内容的那个——control 臂给空表等价于「技能全关」，hint 静默。
        skillManager: arm === 'control' ? { getEnabledSkills: () => [] } : scriptSkillManager,
        memoryManager: {
          getManualMemoryContext: async () => '# Manual Memories\n- probe fixture',
          getStableMemoryContext: async () => '# Memory Context\n## Manual Memories\n- probe fixture\n',
        },
      },
      messages: [{ id: 'u1', role: 'user', contentBlocks: [{ type: 'text', text: prompt }], createdAt: new Date().toISOString() }],
      plan: null,
      toolProtocols: protocols,
    })

    const messages = [
      { role: 'system', content: systemPrompt },
      ...(sessionContext ? [{ role: 'user', content: sessionContext }] : []),
      { role: 'user', content: prompt },
      ...(stateBlock ? [{ role: 'user', content: stateBlock }] : []),
    ]
    // Fidelity readout: did the production skill funnel actually emit
    // `[Possible skills: …]`? A spontaneous "no" is only interesting if the
    // hint was there; a missing hint is a probe wiring bug, not model behavior.
    const skillsHint = /\[Possible skills:[\s\S]*?\]/.exec(stateBlock ?? '')?.[0] ?? null
    const calls = []
    let finalText = ''
    let promptTokens = 0
    let completionTokens = 0
    let rounds = 0
    for (let round = 0; round < 10; round++) {
      rounds = round + 1
      const { msg, usage } = await call(schemas, messages)
      promptTokens += Number(usage.prompt_tokens ?? 0)
      completionTokens += Number(usage.completion_tokens ?? 0)
      const toolCalls = msg.tool_calls ?? []
      if (msg.content) finalText = String(msg.content)
      if (toolCalls.length === 0) break
      messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: toolCalls })
      for (const tc of toolCalls) {
        let args = {}
        try {
          args = JSON.parse(tc.function?.arguments || '{}')
        } catch {
          /* malformed args → the executor's error path */
        }
        const output = await runTool(arm, fixture, tc.function?.name, args)
        calls.push({ round, name: tc.function?.name, args, output: String(output).slice(0, 2000) })
        messages.push({ role: 'tool', tool_call_id: tc.id, content: output })
      }
    }

    // Snapshot outputs before the fixture dies.
    const files = {}
    try {
      files[task.output] = readFileSync(join(fixture, task.output), 'utf8')
    } catch {
      /* honest absence */
    }
    const verdict = task.verify(files)
    const m = {
      task: task.id,
      arm,
      nonce,
      rounds,
      toolCalls: calls.length,
      promptTokens,
      completionTokens,
      verdict,
      skillsHint,
      finalText: finalText.slice(0, 600),
    }
    metrics.push(m)

    // Transcript. PM_SM_KEEP_DIR retains it; otherwise it dies with the temp HOME.
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(join(REPORT_DIR, `${task.id}-${arm}-${nonce}.json`), JSON.stringify({ ...m, calls }, null, 2))
    rmSync(fixture, { recursive: true, force: true })
    return { calls, verdict, metrics: m }
  }

  for (let i = 0; i < RUNS; i++) {
    const nonce = Math.random().toString(36).slice(2, 8)
    console.log(`\n══ run ${i + 1}/${RUNS} (nonce ${nonce}) ══`)
    for (const task of ACTIVE_TASKS) {
      for (const arm of ARMS) {
        console.log(`\n── ${task.id} / ${arm} ──`)
        let r
        try {
          r = await runTask(task, arm, nonce)
        } catch (err) {
          check(`${task.id}/${arm}/completed`, false, err instanceof Error ? err.message : String(err))
          continue
        }
        const scriptCalls = r.calls.filter((c) => c.name === 'script')
        const picked = r.calls.some((c) => c.name === 'pick_skill')

        if (arm === 'control') {
          info(`${task.id}/control outcome: ${r.verdict.ok ? 'ok' : 'FAIL — ' + r.verdict.why}`)
        } else {
          const instructed = arm === 'script-instructed'
          const executed = scriptCalls.filter((c) => String(c.args?.code ?? '').trim().length > 0)
          const clean = executed.filter((c) => {
            try {
              return !JSON.parse(c.output).error
            } catch {
              return false
            }
          })
          const ledgerWrites = executed.flatMap((c) => {
            try {
              return JSON.parse(c.output).writes ?? []
            } catch {
              return []
            }
          })
          const writesHit = ledgerWrites.some((w) => String(w.path ?? '').endsWith(task.output.split('/').pop()))
          if (instructed) {
            // 明确要求了还不用 = 接线断了（工具没进 schema / 模型看不到手册）。
            check(`${task.id}/${arm}/chosen`, scriptCalls.length > 0, `calls: ${r.calls.map((c) => c.name).join(',') || '(none)'}`)
          } else {
            // 自发臂：选没选只记账——模型行为概率性（同 probe-coding-behavior）。
            info(
              `${task.id}/${arm}: script ${scriptCalls.length > 0 ? 'chosen' : 'NOT chosen'} (spontaneous — trend only): ${r.calls.map((c) => c.name).join(',') || '(none)'}`,
            )
          }
          if (scriptCalls.length > 0) {
            check(
              `${task.id}/${arm}/ran-clean`,
              executed.length > 0 && clean.length === executed.length,
              `${clean.length}/${executed.length} non-empty script calls clean`,
            )
            // writes-ledger 只对「脚本真的写了文件」的跑法成立；自发臂可能用
            // script 只做读/算、产物交给外层 write——此时台账空不是缺陷，
            // 有没有落盘由 outcome 硬判据兜。instructed 臂要求写进脚本里。
            if (ledgerWrites.length > 0) {
              check(`${task.id}/${arm}/writes-ledger`, writesHit, `writes[] names the output file (${ledgerWrites.length} entries)`)
            } else if (instructed) {
              check(`${task.id}/${arm}/writes-ledger`, false, 'script wrote nothing — instructed to write inside the script')
            } else {
              info(`${task.id}/${arm}: script wrote nothing (artifact came from another tool) — ledger N/A`)
            }
          } else if (instructed) {
            check(`${task.id}/${arm}/ran-clean`, false, 'no script call')
            check(`${task.id}/${arm}/writes-ledger`, false, 'no script call')
          } else {
            info(`${task.id}/${arm}: ran-clean/writes-ledger skipped (script unused)`)
          }
          // 产物硬判据对两条 script 臂都成立：不管怎么做的，产物必须真的对。
          check(`${task.id}/${arm}/outcome`, r.verdict.ok, r.verdict.why)
        }
        info(
          `${task.id}/${arm}: rounds=${r.metrics.rounds} toolCalls=${r.metrics.toolCalls} prompt=${r.metrics.promptTokens} completion=${r.metrics.completionTokens}${picked ? ' (pick_skill used)' : ''} skillsHint=${r.metrics.skillsHint ? 'yes' : 'no'}`,
        )
      }
    }
  }

  // ── comparison table ──
  console.log('\n══ script vs control (per run) ══')
  for (const m of metrics) {
    console.log(
      `  ${m.task.padEnd(15)} ${m.arm.padEnd(8)} rounds=${String(m.rounds).padEnd(3)} calls=${String(m.toolCalls).padEnd(4)} tokens=${m.promptTokens}+${m.completionTokens}=${m.promptTokens + m.completionTokens} hint=${m.skillsHint ? 'y' : 'n'} outcome=${m.verdict.ok ? 'ok' : 'FAIL'}`,
    )
  }

  mkdirSync(REPORT_DIR, { recursive: true })
  writeFileSync(join(REPORT_DIR, 'summary-latest.json'), JSON.stringify({ checks: results, metrics }, null, 2))
}

// ── launcher (probe-docx-edit / probe-script-mode recipe) ──
async function launcher() {
  const entry = process.argv[1]
  const require = createRequire(entry)
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) throw new Error('electron binary missing — run npm install')
  const work = mkdtempSync(join(tmpdir(), 'pm-sm-live-run-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // 仓库源码打包、node_modules 全部 external——运行期经 NODE_PATH 解析
    // （与 probe-script-mode.mjs 同一条：传递树太重，逐个列 externals 是
    // 打地鼠）。
    packages: 'external',
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'pm-electron-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'pm-electron-stub' }, () => ({
            contents: `module.exports = {
  app: { isPackaged: false, getAppPath: () => ${JSON.stringify(REPO_ROOT)}, getPath: () => ${JSON.stringify(work)} },
  safeStorage: { isEncryptionAvailable: () => false, decryptString: (v) => v, encryptString: (v) => v },
  BrowserWindow: class { static getAllWindows() { return [] } },
  ipcMain: { handle() {}, on() {} },
  shell: {}, nativeTheme: { shouldUseDarkColors: false }, clipboard: {}, session: {},
}`,
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })
  const home = mkdtempSync(join(tmpdir(), 'pm-home-sm-'))
  const report = join(work, 'main.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_HOME: home,
      PM_REPORT: report,
      HOME: home,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
      PM_SM_SETTINGS: join(process.env.HOME ?? '', '.pulsemind/settings.json'),
      // Retained transcripts (diagnosis after a surprising run). Empty → the
      // child falls back to the temp HOME's tmp dir and loses them with it.
      PM_SM_KEEP_DIR: process.env.PM_SM_KEEP_DIR ?? '',
      // 与 probe-script-mode 同款：降级运行时里持久 shell 的 fd3 哨兵不可靠。
      PM_PERSISTENT_SHELL: '0',
    },
  })
  let payload = { checks: [] }
  if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
  const failed = payload.checks.filter((c) => !c.pass).length + (res.status !== 0 ? 1 : 0)
  console.log(`\n${payload.checks.length - payload.checks.filter((c) => !c.pass).length}/${payload.checks.length} checks passed`)
  if (Array.isArray(payload.metrics) && payload.metrics.length) {
    const byArm = {}
    for (const m of payload.metrics) {
      const a = (byArm[m.arm] ??= { rounds: 0, calls: 0, tokens: 0, n: 0 })
      a.rounds += m.rounds
      a.calls += m.toolCalls
      a.tokens += m.promptTokens + m.completionTokens
      a.n++
    }
    for (const [arm, a] of Object.entries(byArm)) {
      console.log(`${arm}: avg rounds ${(a.rounds / a.n).toFixed(1)} · avg tool calls ${(a.calls / a.n).toFixed(1)} · avg tokens ${Math.round(a.tokens / a.n)}`)
    }
  }
  rmSync(home, { recursive: true, force: true })
  rmSync(work, { recursive: true, force: true })
  process.exit(failed === 0 ? 0 : 1)
}

if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  phaseMain()
    .then(() => {
      if (process.env.PM_REPORT) writeFileSync(process.env.PM_REPORT, JSON.stringify({ checks: results, metrics }, null, 2))
      process.exit(results.every((r) => r.pass) ? 0 : 1)
    })
    .catch((err) => {
      console.error('phase failed:', err)
      if (process.env.PM_REPORT) writeFileSync(process.env.PM_REPORT, JSON.stringify({ checks: results, metrics }, null, 2))
      process.exit(1)
    })
} else {
  launcher()
}
