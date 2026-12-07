/**
 * Compaction LIVE probe (PLAN-compaction-fit-line 的实测证据).
 *
 * `probe-compaction-replay.mjs` 用 DB 里的真实转录回放 `directCut`，回答的是
 * 「给定这段历史，切割会怎么做」。它回答不了的另一半是：**在真模型、真请求
 * 路径上，拟合线/两级切割/冻结 epoch 这套东西会不会真的按设计触发，切割之后
 * 前缀真的能缩下去吗。** 这一支就是那半边的机器验收。
 *
 * 配方 = probe-script-mode-live.mjs 的活模型底座（临时 HOME、真
 * `AgentSessionManager`、真引擎栈、esbuild 自打包 `packages:'external'`），
 * 只改三处让它成为压缩实验台：
 *
 *   - **窗口被压到 y = 24 000、maxTokens = 4 096**（写进临时 HOME 的
 *     settings.json 里那个被选中的模型）。于是 ask = 6 144、
 *     T = 24 000 − 6 144 − 5 000 = **12 856**；floorLineOf(24 000) = 21 600
 *     高于 T，引擎按 `Math.min(line, floorLineOf(y))` 把它钳回 T——这个窗口
 *     上触发线与落点重合，十几轮就能把「越线即切」跑出来，真窗口（150K）跑
 *     一整个任务也未必触发一次。
 *   - `allowedTools: []`：没有工具结果、没有图片 ⇒ nano / 图片归档 / light
 *     都是空操作（`strategies.length === 0` ⇒ `cut:false`）⇒ **这里能出现的
 *     真实切割只会来自 thinking 剥离或 hard 截断**，两者都把 `deep` 置
 *     yes。不是缺陷，是把「一次切割压到落点」的阶梯钉在可观测区间里。
 *   - 每轮喂一段 ~3 000 字的中文技术材料、要求 ≤150 字总结：增长可控但真实。
 *
 * 判据（全部从真实运行里取）：
 *   1. 每条 `[AgentEngine] fit` 行的 y/ask/line 都等于 window-budget 的常数；
 *   2. `price ≤ line ⇒ cut=no`（ride 契约：没有可省的东西就不许叫切割）；
 *   3. 至少一次真实切割落地——三条证据任一即可（请求路径的 `fit … cut=yes` /
 *      `[AgentEngine] directCut:` / `epoch` 策略且 tokensAfter < tokensBefore 的
 *      compaction 事件）——**post-turn prewarm 先落地也算**；
 *   4. **每次**真实切割自己那一行的 price 都掉 ≥1 000 token（`→ after` 是切后
 *      副本定价；不能拿后续请求比——本探针每轮注水 ≈3K，一轮内就填回缺口）；
 *   5. 切割策略里出现 `epoch`（冻结基材的标记，`directCut` 在空操作门之后才
 *      push，出现即真切割）；
 *   6. 落库的 token_usage 既有 input 也有 cached（缓存维度真的在跑）；
 *   7. 全程无引擎 error 事件，所有回合都自然收口。
 *
 * ⚠️ 联网并消耗用户配额（默认 14 个请求级别的小回合，总计 ~150K prompt
 * tokens，命中缓存后实际计费远低）。活动模型从**真实** settings 读取
 * （PM_CM_SETTINGS）并只保留它所属的供应商/模型；运行期数据全部落在临时
 * HOME（PM_HOME），不碰用户 ~/.pulsemind。
 *
 * Usage: node scripts/probe-compaction-live.mjs
 *   PM_CM_PROFILE=model_…        被实验的模型 id（缺省 activeProfileId）
 *   PM_CM_TURNS=14               回合数上限
 *   PM_CM_KEEP_DIR=<abs path>    保留 summary（缺省随临时 HOME 删除）
 *   PM_CM_SETTINGS=<path>        真实 settings（缺省 ~/.pulsemind/settings.json）
 * 退出码：1 = 有 FAIL；0 = 全绿。
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const TURNS = Math.max(4, Number(process.env.PM_CM_TURNS ?? 14))
const CTX = 24_000
const MAX_TOKENS = 4_096
const EXPECTED_ASK = Math.floor(MAX_TOKENS * 1.5) // window-budget OUTPUT_HEADROOM
const EXPECTED_LINE = CTX - EXPECTED_ASK - 5_000 // window-budget EPOCH_TRIGGER_PAD

const results = []
const metrics = []

function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail })
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}
function info(line) {
  console.log(`ℹ ${line}`)
}

/** Temp-HOME settings: keep the real provider/model wiring, shrink the window. */
function buildSettingsClone(realSettingsPath, profileId) {
  const raw = JSON.parse(readFileSync(realSettingsPath, 'utf-8'))
  const providers = Array.isArray(raw.providers) ? raw.providers : []
  const owner = providers.find((p) => (p.models ?? []).some((m) => m.id === profileId))
  if (!owner) throw new Error(`profile ${profileId} not in providers[] of ${realSettingsPath} — set PM_CM_PROFILE`)
  if (/^enc:/.test(String(owner.apiKey ?? ''))) {
    throw new Error('apiKey is ciphertext (enc:v1:) — set encryptSecrets:false or pick a plaintext profile before running')
  }
  const model = owner.models.find((m) => m.id === profileId)
  const clone = {
    ...raw,
    activeProfileId: profileId,
    lastUsedProfileId: profileId,
    // 探针不写加密态：safeStorage 在 ELECTRON_RUN_AS_NODE 下不可用，任何
    // enc:v1: 值都会被丢弃并由 settings-store 打 warn。
    encryptSecrets: false,
    // 只要这个供应商 + 这个模型：少一份密钥就少一个被误用的机会。
    providers: [{ ...owner, models: [{ ...model, maxTokens: MAX_TOKENS, contextLength: CTX }] }],
  }
  // 旧扁平形态不得继续遮蔽 providers[]（读取侧会自动归组，探针不需要它）。
  delete clone.profiles
  return { clone, provider: owner.name ?? '(unnamed)', model: model.model ?? model.id }
}

// ── child phase ──
async function phaseMain() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  const { saveConversation } = await import('../src/main/storage/conversation.db')
  const { agentMessagesToConversation } = await import('../src/renderer/src/utils/message-utils')
  const { agentSessionManager } = await import('../src/main/agent/session-manager')

  ensureDataDir()
  await initializeDatabase()
  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME missing')
  if (!DATA_DIR.startsWith(home)) throw new Error('DATA_DIR outside PM_HOME — refusing to run')
  const REPORT_DIR = process.env.PM_CM_KEEP_DIR || join(DATA_DIR, 'tmp', 'cm-live-reports')
  const profileId = process.env.PM_CM_PROFILE ?? ''
  const turns = Math.max(4, Number(process.env.PM_CM_TURNS ?? TURNS))

  // ── engine log capture (renderer-side console.log; never in main.log) ──
  const fits = []
  const cuts = []
  const prewarms = []
  const origLog = console.log
  const parseFit = (text) => {
    const m =
      /\[AgentEngine\] fit price=(-?\d+) line=(-?\d+) floor=(-?\d+) y=(\d+) ask=(\d+) overshoot=(-?\d+) deep=(\S+) cut=(\w+)(?:\((\w+)\))? target=(-?\d+) → (-?\d+)(?: \[([^\]]+)\])?/.exec(
        text,
      )
    if (!m) return null
    return {
      at: Date.now(),
      price: Number(m[1]),
      line: Number(m[2]),
      floor: Number(m[3]),
      y: Number(m[4]),
      ask: Number(m[5]),
      overshoot: Number(m[6]),
      deep: m[7],
      cut: m[8],
      force: m[9] ?? null,
      target: Number(m[10]),
      after: Number(m[11]),
      strategies: m[12] ? m[12].split('+') : [],
      raw: text,
    }
  }
  // 只认「整行以 [AgentEngine] 开头」的生产日志。三道日志都是单参模板串、以该
  // 前缀起头；而 check()/info() 也走 console.log，它们的 detail 里会复述生产
  // 日志原文（「the cut carries the epoch marker」那条 detail 就是 cuts[0].raw），
  // 用 includes 会把**断言自己的回显**再吞一次——首轮 metrics 里 directCutLogs
  // 从 9 变 10、多出一条与首次切割同字节的幽灵记录，即此。startsWith 把检查输
  // 出行（✓/✗/ℹ 起头）挡在外面。
  console.log = (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')
    if (text.startsWith('[AgentEngine] fit ')) {
      const f = parseFit(text)
      if (f) fits.push(f)
    } else if (text.startsWith('[AgentEngine] directCut:')) {
      const m = /directCut: (\S+) — copy (\d+) → (\d+) \((.*)\)$/.exec(text)
      cuts.push({
        at: Date.now(),
        strategies: m ? m[1].split('+') : [],
        before: m ? Number(m[2]) : null,
        after: m ? Number(m[3]) : null,
        raw: text,
      })
    } else if (text.startsWith('[AgentEngine] prewarm (')) {
      const m = /prewarm \((\S+)\): (\S+) deep=(\S+) dropped (\d+), replays (\d+), tokens ~(\d+) → ~(\d+)/.exec(text)
      prewarms.push({
        at: Date.now(),
        source: m ? m[1] : '?',
        strategies: m ? m[2].split('+') : [],
        deep: m ? m[3] : '?',
        dropped: m ? Number(m[4]) : null,
        before: m ? Number(m[6]) : null,
        after: m ? Number(m[7]) : null,
        raw: text,
      })
    }
    origLog(...args)
  }

  const STAMP = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14)
  const sessionId = `conv_cm${STAMP}`

  const compactionEvents = []
  const errors = []
  const unsubscribe = agentSessionManager.onEvent((sid, data) => {
    if (sid !== sessionId) return
    if (data?.type === 'compaction' && data.event) compactionEvents.push({ ...data.event, at: Date.now() })
    if (data?.type === 'error') errors.push({ message: String(data.message ?? ''), at: Date.now() })
  })

  const created = await agentSessionManager.createSession(sessionId, {
    profileId,
    // 零工具 ⇒ 没有工具结果、没有图片 ⇒ 浅档必为空操作，真实切割只可能走深档。
    allowedTools: [],
    clientId: 'local',
  })
  check('session created on the real engine', !!created?.sessionId, `${created?.sessionId} · ${created?.workspaceDir ?? '(no workspace)'}`)

  const boot = await agentSessionManager.snapshot(sessionId)
  info(`boot status: ${boot?.status?.status ?? 'null'} · ctx=${CTX} · maxTokens=${MAX_TOKENS} · ask=${EXPECTED_ASK} · line=${EXPECTED_LINE}`)

  // ~3 000 字的中文技术材料；每轮换一批页号/项号，避免网关级去重把请求当成同一段。
  const turnText = (i) => {
    const parts = []
    for (let k = 0; k < 30; k++) {
      parts.push(
        `第 ${i + 1} 轮第 ${k + 1} 条：事务提交前，写前日志先把新的页号 P${i}_${k} 及其校验值写入持久化缓冲区，再从缓冲区刷到磁盘；` +
          `若中途断电，恢复流程会按最近的检查点回放所有已提交记录，并丢弃未提交事务留下的脏页。` +
          `这一条的重点是原子性与持久性之间的取舍：先记日志再改页，代价是多一次顺序写，换来的是崩溃后可重放的一致性保证。`,
      )
    }
    return `请阅读下面的技术材料，然后用不超过 150 字的中文总结要点。不要调用任何工具，也不要复述原文。\n\n${parts.join('\n')}`
  }

  const TERMINAL = new Set(['completed', 'error', 'idle'])
  const settleTurn = async (beforeLen, timeoutMs = 240_000) => {
    const start = Date.now()
    let sawBusy = false
    while (Date.now() - start < timeoutMs) {
      if (errors.length > 0) return 'error'
      const snap = await agentSessionManager.snapshot(sessionId).catch(() => null)
      const st = snap?.status?.status
      if (st && !TERMINAL.has(st)) sawBusy = true
      // 「旧的 completed + 新的用户消息」这一拍会骗过纯终态判定，sawBusy 把
      // 它挡掉（与 probe-script-mode-live 的等待同源）。
      if (sawBusy && st && TERMINAL.has(st) && (snap?.messages?.length ?? 0) > beforeLen) return st
      if (!snap) return 'lost'
      await sleep(500)
    }
    return 'timeout'
  }

  const perTurn = []
  for (let i = 0; i < turns; i++) {
    const beforeSnap = await agentSessionManager.snapshot(sessionId)
    const before = beforeSnap?.messages?.length ?? 0
    const marks = { fit: fits.length, cut: cuts.length, pre: prewarms.length, ev: compactionEvents.length, err: errors.length }
    await agentSessionManager.ask(sessionId, turnText(i))
    const status = await settleTurn(before)
    // post-turn prewarm 的摘要调用可能比回合本身更慢：给它一点时间把日志
    // 落到同一个窗口里（prewarmInFlight 会挡住下一轮并发的 prewarm）。
    await sleep(1_500)
    const afterSnap = await agentSessionManager.snapshot(sessionId)
    const after = afterSnap?.messages?.length ?? 0
    perTurn.push({
      turn: i + 1,
      status,
      before,
      after,
      fits: fits.slice(marks.fit).map((f) => ({ price: f.price, line: f.line, floor: f.floor, cut: f.cut, deep: f.deep, strategies: f.strategies, after: f.after })),
      cuts: cuts.slice(marks.cut).map((c) => ({ strategies: c.strategies, before: c.before, after: c.after })),
      prewarms: prewarms.slice(marks.pre).map((p) => ({ source: p.source, strategies: p.strategies, deep: p.deep, before: p.before, after: p.after })),
      events: compactionEvents
        .slice(marks.ev)
        .map((e) => ({
          source: e.source,
          strategies: e.strategies,
          tokensBefore: e.tokensBefore,
          tokensAfter: e.tokensAfter,
          droppedMessages: e.droppedMessages,
        })),
      errors: errors.slice(marks.err).map((e) => e.message),
    })
    const tailFit = perTurn[perTurn.length - 1].fits.at(-1)
    info(
      `turn ${i + 1}: ${status} · msgs ${before}→${after}` +
        (tailFit
          ? ` · price=${tailFit.price} line=${tailFit.line} cut=${tailFit.cut}${tailFit.strategies.length ? ` [${tailFit.strategies.join('+')}]` : ''}`
          : ' · (no fit line)'),
    )
    // 落库：token_usage 的缓存维度只有经过生产持久化路径才写得到。
    const h = await agentSessionManager.history(sessionId)
    saveConversation(agentMessagesToConversation(h.messages, sessionId, 'compaction live probe'))
    if (status === 'error' || status === 'timeout' || status === 'lost') break
  }
  unsubscribe()

  // ── assertions ──
  check('fit log observed', fits.length > 0, `${fits.length} request builds across ${perTurn.length} turns`)

  const badWindow = fits.filter((f) => f.y !== CTX || f.ask !== EXPECTED_ASK || f.line !== EXPECTED_LINE)
  check(
    'every fit line uses the profile window (y/ask/line constants)',
    badWindow.length === 0,
    badWindow.length ? badWindow[0].raw : `y=${CTX} ask=${EXPECTED_ASK} line=${EXPECTED_LINE}`,
  )

  const riding = fits.filter((f) => f.price <= f.line)
  const rideViolations = riding.filter((f) => f.cut !== 'no')
  check(
    'price ≤ line ⇒ ride (cut=no, byte-identical copy)',
    rideViolations.length === 0,
    `${riding.length} riding requests${rideViolations.length ? ` · ${rideViolations[0].raw}` : ''}`,
  )

  const fitCuts = fits.filter((f) => f.cut === 'yes')
  const eventCuts = compactionEvents.filter(
    (e) => e.source !== 'manual' && e.source !== 'tool' && Array.isArray(e.strategies) && e.strategies.includes('epoch') && e.tokensAfter < e.tokensBefore,
  )
  const realCut = fitCuts.length > 0 || cuts.length > 0 || eventCuts.length > 0
  check(
    'at least one real cut landed (request path, post-turn prewarm, or event)',
    realCut,
    `fitCuts=${fitCuts.length} directCutLogs=${cuts.length} epochEvents=${eventCuts.length} · peak price=${Math.max(...fits.map((f) => f.price))} line=${EXPECTED_LINE}`,
  )

  const epochSeen = fitCuts.some((f) => f.strategies.includes('epoch')) || cuts.some((c) => c.strategies.includes('epoch')) || eventCuts.length > 0
  check(
    'the cut carries the epoch marker (frozen base materialised)',
    epochSeen,
    cuts.length ? cuts[0].raw : fitCuts.length ? fitCuts[0].raw : `${eventCuts.length} epoch events`,
  )

  // 「切了没有」由切割自己那一行承重：fit 行的 `→ after` 就是切后副本定价，
  // 与同一行的 price 相减是这次切割的真实收缩量。**不能拿后来请求的 price 比**——
  // 本探针每回合注水一条 4 000 字用户消息（≈3K tokens），一轮内就把缺口吃掉，
  // price 是锯齿不是单调下降。首版按「后续请求低 1 000」写，实测 9 次切割每次
  // 缩 2.6–2.8K 却判红——那是断言在量 transcript 增长，不是量切割。
  // 请求路径没切（prewarm 臂）时回落到 directCut 行自己的 before/after。
  const cutRows = fitCuts.length
    ? fitCuts.map((f) => ({ before: f.price, after: f.after, raw: f.raw }))
    : cuts.map((c) => ({ before: c.before, after: c.after, raw: c.raw }))
  const tinyCuts = cutRows.filter((r) => !(r.after <= r.before - 1_000))
  check(
    'every real cut shrinks the copy it cut (its own price drops ≥1 000)',
    cutRows.length > 0 && tinyCuts.length === 0,
    cutRows.length
      ? `${cutRows.length} cuts · smallest drop ${Math.min(...cutRows.map((r) => r.before - r.after))} · first landing ${cutRows[0].after} (line ${EXPECTED_LINE})`
      : 'no cut to measure',
  )

  const db = getDb()
  const usage = db
    .prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cached_tokens),0) AS c FROM token_usage',
    )
    .get()
  const hitPct = usage.i > 0 ? Math.round((usage.c / usage.i) * 100) : 0
  check(
    'persisted token_usage carries the cache dimension',
    usage.i > 0 && usage.c > 0,
    `${usage.n} rows · input=${usage.i} cached=${usage.c} (${hitPct}%) output=${usage.o}`,
  )

  check('no engine error events', errors.length === 0, errors.length ? errors[0].message : '0 errors')
  check(
    'all turns settled naturally',
    perTurn.length === turns && perTurn.every((t) => t.status === 'completed' || t.status === 'idle'),
    perTurn.map((t) => `${t.turn}:${t.status}`).join(' '),
  )

  metrics.push({
    turns: perTurn.length,
    ctx: CTX,
    maxTokens: MAX_TOKENS,
    line: EXPECTED_LINE,
    requests: fits.length,
    ridingRequests: riding.length,
    fitCuts: fitCuts.length,
    directCutLogs: cuts.length,
    epochEvents: eventCuts.length,
    prewarms: prewarms.length,
    peakPrice: fits.length ? Math.max(...fits.map((f) => f.price)) : null,
    usage,
    perTurn,
    fits: fits.map((f) => ({
      at: f.at,
      price: f.price,
      line: f.line,
      overshoot: f.overshoot,
      deep: f.deep,
      cut: f.cut,
      strategies: f.strategies,
      after: f.after,
    })),
    cuts: cuts.map((c) => ({ at: c.at, strategies: c.strategies, before: c.before, after: c.after })),
    prewarmLogs: prewarms.map((p) => ({ at: p.at, source: p.source, strategies: p.strategies, deep: p.deep, before: p.before, after: p.after })),
    events: compactionEvents.map((e) => ({
      at: e.at,
      source: e.source,
      strategies: e.strategies,
      tokensBefore: e.tokensBefore,
      tokensAfter: e.tokensAfter,
      droppedMessages: e.droppedMessages,
    })),
    errors,
  })

  console.log('\n══ cut picture ══')
  for (const f of fits) {
    console.log(
      `  price=${String(f.price).padStart(6)} line=${f.line} floor=${f.floor} overshoot=${String(f.overshoot).padStart(6)} deep=${f.deep.padEnd(3)} cut=${f.cut}${f.strategies.length ? ` [${f.strategies.join('+')}]` : ''} → ${f.after}`,
    )
  }

  mkdirSync(REPORT_DIR, { recursive: true })
  writeFileSync(join(REPORT_DIR, 'summary-latest.json'), JSON.stringify({ checks: results, metrics }, null, 2))
}

// ── launcher (probe-script-mode-live recipe) ──
async function launcher() {
  const entry = process.argv[1]
  const require = createRequire(entry)
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) throw new Error('electron binary missing — run npm install')

  const settingsPath = process.env.PM_CM_SETTINGS ?? join(process.env.HOME ?? '', '.pulsemind', 'settings.json')
  if (!existsSync(settingsPath)) throw new Error(`settings not found: ${settingsPath}`)
  // profile：显式指定 > 真实 activeProfileId
  const realSettings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
  const profileId = process.env.PM_CM_PROFILE ?? realSettings.activeProfileId
  if (!profileId) throw new Error('no activeProfileId in real settings — set PM_CM_PROFILE')
  const { clone, provider, model } = buildSettingsClone(settingsPath, profileId)

  const work = mkdtempSync(join(tmpdir(), 'pm-cm-live-run-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // 仓库源码打包、node_modules 全部 external——运行期经 NODE_PATH 解析
    // （与 probe-script-mode-live 同一条：传递树太重，逐个列 externals 是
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

  const home = mkdtempSync(join(tmpdir(), 'pm-home-cm-'))
  mkdirSync(join(home, '.pulsemind'), { recursive: true })
  // 工作区也钉进临时 HOME：零工具用不到它，但绝不能指向用户真实工作区。
  clone.workspaceDir = join(home, 'workspace')
  writeFileSync(join(home, '.pulsemind', 'settings.json'), JSON.stringify(clone, null, 2))

  console.log(`▸ model ${provider} / ${model} (${profileId}) · window y=${CTX} ask=${EXPECTED_ASK} line=${EXPECTED_LINE} · ${TURNS} turns`)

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
      PM_CM_PROFILE: profileId,
      PM_CM_TURNS: String(TURNS),
      // 保留证据（诊断意外跑次）。空 → 子进程回落到临时 HOME 的 tmp 并随它消失。
      PM_CM_KEEP_DIR: process.env.PM_CM_KEEP_DIR ?? '',
      // 与 probe-script-mode 同款：降级运行时里持久 shell 的 fd3 哨兵不可靠。
      PM_PERSISTENT_SHELL: '0',
    },
  })
  let payload = { checks: [] }
  if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
  const failed = payload.checks.filter((c) => !c.pass).length + (res.status !== 0 ? 1 : 0)
  console.log(`\n${payload.checks.length - payload.checks.filter((c) => !c.pass).length}/${payload.checks.length} checks passed`)
  for (const m of payload.metrics ?? []) {
    console.log(
      `requests=${m.requests} riding=${m.ridingRequests} fitCuts=${m.fitCuts} directCutLogs=${m.directCutLogs} epochEvents=${m.epochEvents} prewarms=${m.prewarms} peak=${m.peakPrice} cached=${m.usage?.c}/${m.usage?.i}`,
    )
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
