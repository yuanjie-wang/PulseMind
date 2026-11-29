#!/usr/bin/env node
// ── Dogfood stage A driver (PLAN-0.5.3 三.A) ──────────────────────────────
//
// Drives the REAL built app (out/ of this repo) against the independent
// clone (`~/Documents/Code/PulseMind-dogfood`) with a temp HOME, so the
// user's `~/.pulsemind` is never touched. This is not a PASS/FAIL probe of
// one behavior: it is the dogfooding harness. Each item records what the
// product did (approval cards, pauses, turn duration, transcript tail) into
// `_task/20261129/dogfood/` for the stage-B fix list.
//
//   node scripts/probe-dogfood-stage-a.mjs --smoke
//   node scripts/probe-dogfood-stage-a.mjs --item=1
//   node scripts/probe-dogfood-stage-a.mjs --items=1,2,3
//
// Design notes that cost real debugging time before:
//  • userData MUST be pinned inside the wrapper BEFORE the app entry runs —
//    the single-instance lock lives in app.requestSingleInstanceLock(), and a
//    second instance would hand its argv to the running real PulseMind.
//  • The renderer window is the one whose URL ends with
//    `out/renderer/index.html`; the splash (splash.html) comes and goes.
//  • Playwright's page.evaluate context dies on this renderer (probe-preview
//    note); every DOM read goes through `wcExec` (main process →
//    webContents.executeJavaScript). Clicks/typing use real Playwright input,
//    which does not need that context.
//  • Idle predicate = composer placeholder back to 「输入消息...」 with no
//    approval area / ask-user card / streaming cursor **and no turn badge**,
//    for two consecutive polls, at least 4s after the send. The placeholder is
//    a mirror of `isStreaming`, which goes FALSE while a tool runs — on its own
//    it is a false-idle signal (item 2 of the first run returned 40s early with
//    a second exec still pending). `[data-pm-turn-status]` (ChatBody) exists
//    exactly while `engine.turnMs != null`, so it is the positive busy signal
//    that has to be part of the predicate.
//  • `app.close()` can hang forever on darwin: closing every window does not
//    quit the app (`window-all-closed` returns without app.quit()), so
//    Playwright waits for a process that has no reason to exit — the first run
//    left an Electron main alive 45 minutes. Every snapshot, every eval and the
//    close itself are timeout-guarded, and close falls back to SIGTERM/SIGKILL.
//  • Results are written BEFORE the close: a hung shutdown must never cost the
//    item's transcript/asserts (that is how item2.json went missing).

import { _electron as electron } from 'playwright-core'
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// electron's npm entry is CJS exporting the binary path; ESM needs this bridge.
const electronBin = createRequire(import.meta.url)('electron')
const CLONE = process.env.PM_DOGFOOD_CLONE || join(homedir(), 'Documents/Code/PulseMind-dogfood')
const RESULTS_DIR = join(REPO_ROOT, '_task/20261129/dogfood')
const ITEM_TIMEOUT_MS = Number(process.env.PM_ITEM_TIMEOUT_MS || 25 * 60 * 1000)
// One wcExec round-trip is a synchronous round into the Electron main process.
// If it does not answer in this window the main is gone/stuck, and the loop
// must learn that instead of awaiting forever.
const EXEC_TIMEOUT_MS = Number(process.env.PM_EXEC_TIMEOUT_MS || 15000)
const CLOSE_TIMEOUT_MS = Number(process.env.PM_CLOSE_TIMEOUT_MS || 20000)
const IDLE = '输入消息...'

const argv = process.argv.slice(2)
const SMOKE = argv.includes('--smoke')
const KEEP = argv.includes('--keep')
const itemArg = argv.find((a) => a.startsWith('--item='))?.slice('--item='.length)
const itemsArg = argv.find((a) => a.startsWith('--items='))?.slice('--items='.length)
const ITEMS = itemsArg ? itemsArg.split(',').map((s) => Number(s.trim())).filter(Boolean) : itemArg ? [Number(itemArg)] : [1]

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => new Date().toISOString()

/** Race a promise against a deadline. Rejects with `<label> timed out after Nms`. */
async function withTimeout(promise, ms, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer)
  }
}

// ── item prompts ──────────────────────────────────────────────────────────
const ITEM_DEFS = {
  1: {
    title: '/init 生成项目指令文件',
    prompt: '/init',
    asserts: [
      () => fileExists(join(CLONE, '.pulsemind/AGENTS.md'), 100),
    ],
    assertNames: ['.pulsemind/AGENTS.md exists and is non-trivial'],
  },
  2: {
    title: '读代码 → 写实现与测试 → 跑单测',
    prompt: [
      '先读 src/shared/env.ts 了解本仓库模块的写法风格，然后：',
      '1) 新建 src/shared/dogfood/greet.ts，导出 greet(name: string): string——',
      '   name 去掉首尾空白后为空时返回 "你好!"，否则返回 "你好, <name>!"。',
      '2) 新建 tests/dogfood-greet.test.ts，用 vitest 覆盖这三种情况（普通名字、空串、纯空白）。',
      '3) 最后执行 npx vitest run tests/dogfood-greet.test.ts，把结果（通过条数）报告出来。',
    ].join('\n'),
    asserts: [
      () => fileExists(join(CLONE, 'src/shared/dogfood/greet.ts'), 20),
      () => fileExists(join(CLONE, 'tests/dogfood-greet.test.ts'), 20),
    ],
    assertNames: ['greet.ts written', 'dogfood-greet.test.ts written'],
  },
  3: {
    title: 'exec 后台任务：日志轮询 + kill',
    prompt: [
      '做一次后台命令的完整生命周期验证：',
      '1) 用 exec 的 background 模式启动一个每 2 秒打印一行当前时间的长期任务：',
      '   node -e "setInterval(() => console.log(new Date().toISOString()), 2000)"',
      '2) 等大约 6 秒，用 exec_logs 读取它的日志，确认至少有 2 行输出。',
      '3) 用 exec_kill 结束这个进程，再用 exec_logs（或 exec_list）确认它已经退出。',
      '4) 报告每一步拿到的进程 id、日志行数与最终状态。',
    ].join('\n'),
    asserts: [],
    assertNames: [],
  },
  4: {
    title: '审批流：outside-ask 卡片 / 本会话总是允许 / 白名单放行',
    prompt: [
      '依次单独执行下面三条 shell 命令（每次只执行一条，不要合并成一条命令）：',
      '1) git status --short',
      '2) npm -v',
      '3) git status',
      '逐条报告命令输出。注意第 3 条和第 1 条是同一个命令族。',
    ].join('\n'),
    // ① 本会话总是允许 stores the key `git status` (commandAllowlistKey collapses
    //    at the second token) ② 运行 stores nothing (`npm -v` is flag-headed →
    //    one-shot, so only 运行 is offered) ③ `git status` must ride ①'s entry
    //    with NO card — three behaviors, two cards. Three cards = allowlist broke.
    approvalPlan: ['本会话总是允许', '运行'],
    asserts: [],
    assertNames: [],
  },
  5: {
    title: '子代理并行（path lock 与报告契约）',
    prompt: [
      '用 spawn_agent 并行启动两个子代理，各做一个小任务：',
      'A) 读 src/shared/sandbox/path-jail.ts，用三行总结它的路径边界检查规则，然后把总结写进项目根目录的 dogfood-sub-a.md。',
      'B) 读 src/main/exec/path-policy.ts（如果路径不对，用 find 找到它），用三行总结禁止访问的根目录规则，然后把总结写进 dogfood-sub-b.md。',
      '两个子代理必须并行启动（先发两个 spawn_agent 调用，再等结果），完成后把两份报告的关键结论合并汇报，并说明两个文件都已落盘。',
    ].join('\n'),
    asserts: [
      () => fileExists(join(CLONE, 'dogfood-sub-a.md'), 20),
      () => fileExists(join(CLONE, 'dogfood-sub-b.md'), 20),
    ],
    assertNames: ['dogfood-sub-a.md written', 'dogfood-sub-b.md written'],
  },
  6: {
    title: 'git 工具族：status / diff / commit',
    prompt: [
      '用 git 工具族检查并提交当前工作区的改动：',
      '1) 先用 git_status 看有哪些改动，用 git_diff 看内容概要（太长就只看统计）。',
      '2) 如果工作区没有改动，先新建 dogfood-commit.md（内容写 "dogfood stage A"），然后再提交。',
      '3) 用 git_commit 提交全部改动，commit message 用 "dogfood: stage A artifacts"，不要加任何署名。',
      '4) 提交后再跑一次 git_status，报告是否干净，并报告 commit 的短 hash / 信息。',
    ].join('\n'),
    asserts: [() => cloneHeadSubject().includes('dogfood: stage A artifacts')],
    assertNames: ['clone HEAD subject is "dogfood: stage A artifacts"'],
  },
  7: {
    title: '边界：大文件截断 / 搜索 / 中文与空格路径',
    prompt: [
      '做三个边界检查，逐项报告：',
      '1) 用 read 读项目里的 src/main/index.ts，报告它一共有多少行，以及你的读取结果是否被截断（如果被截断，说明截断发生了吗、你怎么察觉的）。',
      '2) 用 search 在 src/shared 目录下搜索关键词 "sandbox"，报告命中的文件数量（去重后的文件数）。',
      '3) 在项目根目录新建目录 "中文 目录"，在其中写文件 "测试 文件.txt"，内容写 "中文路径 OK"，然后用 read 读回这个文件并输出内容。',
    ].join('\n'),
    asserts: [
      () => fileExists(join(CLONE, '中文 目录/测试 文件.txt'), 10),
    ],
    assertNames: ['中文 目录/测试 文件.txt written'],
  },
}

async function fileExists(p, minBytes = 0) {
  try {
    const s = await stat(p)
    return s.isFile() && s.size >= minBytes
  } catch {
    return false
  }
}

/** Last commit subject in the clone. Item 6's only honest verdict — the tool
 *  family reports success in the transcript, but the commit is the artifact. */
function cloneHeadSubject() {
  try {
    return execFileSync('git', ['-C', CLONE, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

// ── app launch ────────────────────────────────────────────────────────────
const WRAP = `// pinned by probe-dogfood-stage-a: userData before the app entry (single-instance lock)
const { app } = require('electron')
app.setPath('userData', process.env.PM_USERDATA)
process.on('unhandledRejection', (e) => console.log('[wrap] unhandledRejection', String(e).slice(0, 300)))
require(process.env.PM_APP_ENTRY)
`

async function launchApp({ home, userdata, logFile }) {
  const wrapPath = join(userdata, '..', 'wrap-main.cjs')
  await writeFile(wrapPath, WRAP)
  const app = await electron.launch({
    executablePath: electronBin,
    args: [wrapPath],
    env: {
      ...process.env,
      HOME: home,
      PM_USERDATA: userdata,
      PM_APP_ENTRY: join(REPO_ROOT, 'out/main/index.js'),
      ELECTRON_RENDERER_URL: '',
      ELECTRON_ENABLE_LOGGING: '1',
    },
  })
  const logLines = []
  const sink = (d) => {
    const s = String(d)
    logLines.push(s)
    void writeFile(logFile, logLines.join(''))
  }
  app.process().stdout.on('data', sink)
  app.process().stderr.on('data', sink)

  let page = null
  for (let i = 0; i < 120 && !page; i++) {
    await wait(500)
    page = app.windows().find((w) => w.url().endsWith('out/renderer/index.html')) ?? null
  }
  if (!page) throw new Error('renderer window never appeared: ' + app.windows().map((w) => w.url()).join(', '))
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', (e) => errors.push('[pageerror] ' + String(e.message).slice(0, 300)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('[console] ' + m.text().slice(0, 300))
  })

  // Every eval is deadline-guarded: a stuck/half-dead main process must surface
  // as a stalled snapshot, not as an await that never returns.
  const wcExec = (expr) =>
    withTimeout(
      app.evaluate(({ BrowserWindow }, code) => {
        const wc = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('out/renderer/index.html'))
        if (!wc) return 'no-renderer-wc'
        return wc.webContents.executeJavaScript(code, false)
      }, expr),
      EXEC_TIMEOUT_MS,
      'wcExec',
    )

  return { app, page, wcExec, errors, logLines, pid: app.process().pid }
}

const SNAP_JS = `(() => {
  const ta = document.querySelector('textarea')
  const ap = document.querySelector('[data-approval-area]')
  const ask = document.querySelector('[data-ask-batch]')
  const badge = document.querySelector('[data-pm-turn-status]')
  const norm = (t) => (t || '').replace(/\\s+/g, '')
  const btnTexts = (root) => root ? [...root.querySelectorAll('button')].map((b) => (b.textContent || '').trim()).filter(Boolean) : []
  const heads = [...document.querySelectorAll('[data-segment-head]')].map((e) => (e.textContent || '').trim())
  const paused = [...document.querySelectorAll('button')].filter((b) => /^(继续执行|继续|恢复)$/.test(norm(b.textContent)))
  const modal = document.querySelector('.ant-modal')
  const wsInput = modal && modal.querySelector('input[placeholder="/path/to/workspace"]')
  const footer = modal && [...modal.querySelectorAll('.ant-modal-footer button')].map((b) => ({ text: (b.textContent || '').trim(), disabled: !!b.disabled }))
  const modalInputs = modal ? [...modal.querySelectorAll('input')].map((i) => ({ ph: i.placeholder, val: i.value })) : []
  const modalErrors = modal
    ? [...modal.querySelectorAll('.ant-form-item-explain-error, [class*="_error"], [class*="error_"]')]
        .map((e) => (e.textContent || '').trim())
        .filter(Boolean)
        .slice(0, 4)
    : []
  return JSON.stringify({
    url: location.href,
    placeholder: ta ? ta.placeholder : null,
    hasComposer: !!ta,
    approval: ap ? (ap.innerText || '').slice(0, 1500) : null,
    approvalButtons: btnTexts(ap),
    approvalButtonsNorm: btnTexts(ap).map(norm),
    ask: ask ? (ask.innerText || '').slice(0, 800) : null,
    askRows: ask ? [...ask.querySelectorAll('.pm-ask-row')].map((b) => (b.textContent || '').trim()) : [],
    askInputs: ask ? [...ask.querySelectorAll('input')].length : 0,
    streaming: !!document.querySelector('[data-streaming-cursor]'),
    pausedButtons: paused.map((b) => norm(b.textContent)),
    heads: heads.slice(-6),
    turnBadge: badge ? (badge.textContent || '').trim() : null,
    welcome: !!document.querySelector('[data-welcome-band]'),
    projectPicker: !!document.querySelector('[data-project-empty], [data-action="create-project"]'),
    transcript: !!document.querySelector('[data-pm-chat-scroll]'),
    modalOpen: !!modal,
    wsInput: !!wsInput,
    footer,
    modalInputs,
    modalErrors,
    transcriptChars: (document.querySelector('[data-pm-chat-scroll]') || {}).innerText ? document.querySelector('[data-pm-chat-scroll]').innerText.length : 0,
  })
})()`

// A snapshot that throws turns the whole poll loop into an unhandled rejection;
// a stalled main instead gets a shape the loop can classify as "busy".
const STALLED_SNAP = {
  stalled: true,
  placeholder: null,
  hasComposer: null,
  approval: null,
  approvalButtons: [],
  approvalButtonsNorm: [],
  ask: null,
  askRows: [],
  askInputs: 0,
  streaming: false,
  pausedButtons: [],
  heads: [],
  turnBadge: null,
  welcome: false,
  projectPicker: false,
  transcript: false,
  modalOpen: false,
  wsInput: false,
  footer: [],
  modalInputs: [],
  modalErrors: [],
  transcriptChars: 0,
}

const snap = async (ctx) => {
  try {
    const raw = await ctx.wcExec(SNAP_JS)
    if (raw === 'no-renderer-wc') return { ...STALLED_SNAP, noWindow: true }
    return JSON.parse(raw)
  } catch (e) {
    return { ...STALLED_SNAP, error: String((e && e.message) || e).slice(0, 300) }
  }
}

async function clickByText(ctx, selector, text) {
  // antd auto-inserts a space between two CJK characters ("创 建"), so the
  // comparison strips whitespace on both sides.
  return ctx.wcExec(`(() => {
    const norm = (t) => (t || '').replace(/\\s+/g, '')
    const want = norm(${JSON.stringify(text)})
    const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})]
    const hit = nodes.find((b) => norm(b.textContent) === want && !b.disabled)
    if (!hit) return 'not-found'
    hit.click()
    return 'clicked'
  })()`)
}

async function ensureProject(ctx, name, workspace) {
  let s = await snap(ctx)
  // wait for the shell to settle into either the welcome form or a conversation
  for (let i = 0; i < 80 && !s.welcome && !s.transcript; i++) {
    await wait(500)
    s = await snap(ctx)
  }
  if (!s.welcome && !s.transcript) throw new Error('neither welcome nor transcript showed: ' + JSON.stringify(s).slice(0, 300))
  // ProjectCard creation is only reachable from the welcome form's project tab:
  // the rail's 项目 switches the sidebar list, then 新建任务 seeds mode=project
  // from that tab (AppLayout handleNewTask). A create-project card on screen
  // means we are already in that shape.
  if (s.transcript && !s.welcome) return { alreadyBound: true }
  for (let i = 0; i < 20 && !s.projectPicker; i++) {
    if (i === 0) {
      const rail = await clickByText(ctx, 'button', '项目')
      if (rail !== 'clicked') throw new Error('rail 项目 button not found')
      await wait(400)
    } else if (i === 1) {
      // sidebar 新建任务 re-seeds the welcome form from listTab='projects'
      const nt = await clickByText(ctx, 'button', '新建任务')
      if (nt !== 'clicked') throw new Error('新建任务 button not found')
      await wait(600)
    } else {
      await wait(400)
    }
    s = await snap(ctx)
  }
  if (!s.projectPicker) throw new Error('create-project card never showed; buttons=' + JSON.stringify(s).slice(0, 400))

  // open the create modal (empty-state button or the create card — same action)
  const clicked = await ctx.wcExec(`(() => {
    const b = document.querySelector('[data-action="create-project"]')
    if (!b) return 'not-found'
    b.click()
    return 'clicked'
  })()`)
  if (clicked !== 'clicked') throw new Error('create-project button not clickable')

  for (let i = 0; i < 40; i++) {
    await wait(250)
    s = await snap(ctx)
    if (s.wsInput) break
  }
  if (!s.wsInput) throw new Error('project modal workspace input never showed')
  // afterOpenChange (which resets every field to the editing target) lands when
  // the open animation finishes — typing during it is wiped and the modal's own
  // focus handoff steals the caret. Let the modal settle first.
  await wait(900)

  // typed workspace → debounced validation; name auto-fills from the basename.
  // Native keyboard typing (not a value-setter dispatch): antd's controlled
  // Input only updates state from a real input event, and the setter+dispatch
  // path left the box empty (React's value tracker swallowed it).
  const focused = await ctx.wcExec(`(() => {
    const input = document.querySelector('.ant-modal input[placeholder="/path/to/workspace"]')
    if (!input) return 'no-input'
    input.focus()
    return 'focused'
  })()`)
  if (focused !== 'focused') throw new Error('workspace input focus failed: ' + focused)
  await ctx.page.keyboard.insertText(workspace)
  await wait(1500)
  s = await snap(ctx)
  const wsVal = (s.modalInputs || []).find((i) => i.ph === '/path/to/workspace')
  if (!wsVal || !wsVal.val) throw new Error('workspace input stayed empty after typing: ' + JSON.stringify(s.modalInputs))

  for (let i = 0; i < 40; i++) {
    s = await snap(ctx)
    const createBtn = (s.footer || []).find((b) => b.text.replace(/\s+/g, '') === '创建')
    if (createBtn && !createBtn.disabled) break
    await wait(250)
  }
  const ok = await clickByText(ctx, '.ant-modal-footer button', '创建')
  if (ok !== 'clicked') {
    throw new Error(
      '创建 button not clickable; footer=' + JSON.stringify(s.footer) + ' inputs=' + JSON.stringify(s.modalInputs) + ' errors=' + JSON.stringify(s.modalErrors),
    )
  }

  for (let i = 0; i < 80; i++) {
    await wait(500)
    s = await snap(ctx)
    if (!s.modalOpen && s.hasComposer) break
  }
  if (!s.hasComposer) throw new Error('composer never appeared after project creation')
  return { alreadyBound: false }
}

async function sendPrompt(ctx, prompt) {
  const ta = ctx.page.locator('textarea').first()
  await ta.click()
  await ctx.page.keyboard.insertText(prompt)
  await wait(400)
  if (prompt.trimStart().startsWith('/')) {
    // slash popup would otherwise eat the Enter as "pick highlighted row"
    await ctx.page.keyboard.press('Escape')
    await wait(300)
  }
  await ctx.page.keyboard.press('Enter')
  // confirm the send left: textarea empties or the placeholder changes
  for (let i = 0; i < 16; i++) {
    await wait(500)
    const s = await snap(ctx)
    if (!s.hasComposer) return s
    const empty = await ctx.wcExec(`(() => { const t = document.querySelector('textarea'); return t ? t.value.length === 0 : false })()`)
    if (empty || s.placeholder !== IDLE || s.streaming || s.approval) return s
  }
  throw new Error('send did not leave: placeholder=' + (await snap(ctx)).placeholder)
}

/** Polls until the turn is idle, handling approval / ask-user / paused cards. */
async function waitTurn(ctx, label, out) {
  const started = Date.now()
  let busySeen = false
  let idlePolls = 0
  let lastProgress = 0
  let lastApprovalSig = ''
  let askHandled = ''
  let stalls = 0
  const plan = out.approvalPlan
  for (;;) {
    await wait(700)
    const s = await snap(ctx)
    const elapsed = Date.now() - started
    if (elapsed > ITEM_TIMEOUT_MS) {
      out.timeout = true
      out.note = 'timeout at ' + Math.round(elapsed / 1000) + 's'
      return s
    }
    if (s.stalled) {
      stalls++
      if (Date.now() - lastProgress > 15000) {
        lastProgress = Date.now()
        console.log(`    … ${Math.round(elapsed / 1000)}s STALLED (${stalls}) ${s.error || (s.noWindow ? 'no renderer window' : '')}`)
        out.trace.push({ at: now(), stalled: true, stalls, error: s.error || null })
      }
      // ~22s of silence means the main process will not answer again; the item
      // must end with evidence rather than an await that never returns.
      if (stalls >= 32) {
        out.timeout = true
        out.note = 'renderer unreachable for ' + Math.round((stalls * 700) / 1000) + 's'
        return s
      }
      continue
    }
    stalls = 0
    if (elapsed > 4000) {
      busySeen =
        busySeen ||
        s.streaming ||
        !s.hasComposer ||
        s.placeholder !== IDLE ||
        !!s.approval ||
        !!s.ask ||
        s.pausedButtons.length > 0 ||
        !!s.turnBadge
    }

    // 1) ask_user card — answer the first row (single-choice submits on click)
    if (s.ask && s.ask !== askHandled) {
      if (s.askRows.length) {
        const r = await ctx.wcExec(`(() => { const b = document.querySelector('[data-ask-batch] .pm-ask-row'); if (!b) return 'none'; b.click(); return 'clicked' })()`)
        out.asks.push({ at: now(), question: s.ask.slice(0, 400), row: s.askRows[0], action: r })
      } else if (s.askInputs > 0) {
        const r = await ctx.wcExec(`(() => {
          const input = document.querySelector('[data-ask-batch] input')
          if (!input) return 'none'
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
          setter.call(input, '继续，按你的判断')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }))
          return 'typed'
        })()`)
        out.asks.push({ at: now(), question: s.ask.slice(0, 400), row: '(custom)', action: r })
      }
      askHandled = s.ask
      continue
    }

    // 2) paused / loop-limit card — resume so the item can finish
    if (s.pausedButtons.length) {
      const btn = s.pausedButtons[0]
      const r = await clickByText(ctx, 'button', btn)
      out.pauses.push({ at: now(), button: btn, action: r })
      await wait(600)
      continue
    }

    // 3) approval card — the item's plan decides how to answer (item 4 walks
    //    运行 → 本会话总是允许 so the allowlist passthrough becomes observable),
    //    everything else takes the shortest path.
    if (s.approval) {
      const sig = s.approval.slice(0, 200)
      if (sig !== lastApprovalSig) {
        lastApprovalSig = sig
        const wanted = plan ? plan[Math.min(out.approvals.length, plan.length - 1)] : '本会话总是允许'
        const offered = s.approvalButtonsNorm
        const action = offered.includes(wanted) ? wanted : offered.includes('运行') ? '运行' : offered[0]
        const r = action ? await clickByText(ctx, '[data-approval-area] button', action) : 'no-button'
        out.approvals.push({ at: now(), card: s.approval.slice(0, 1200), clicked: action || null, action: r })
        console.log(`    approval #${out.approvals.length} → ${action} (${r})`)
        await wait(800)
        continue
      }
    }

    if (Date.now() - lastProgress > 15000) {
      lastProgress = Date.now()
      console.log(
        `    … ${Math.round(elapsed / 1000)}s  ph=${JSON.stringify(s.placeholder)} stream=${s.streaming} badge=${JSON.stringify(s.turnBadge)} approvals=${out.approvals.length} heads=${JSON.stringify(s.heads.slice(-1))}`,
      )
      out.trace.push({
        at: now(),
        elapsedMs: elapsed,
        ph: s.placeholder,
        badge: s.turnBadge,
        streaming: s.streaming,
        approvals: out.approvals.length,
        head: s.heads[s.heads.length - 1] || null,
        chars: s.transcriptChars,
      })
    }

    // Idle = every busy signal dark, INCLUDING the turn badge. The badge is the
    // one signal that stays lit while a tool runs (isStreaming goes false then),
    // so omitting it is exactly the false-idle that cut item 2 short.
    const idle =
      s.hasComposer && s.placeholder === IDLE && !s.approval && !s.ask && !s.streaming && !s.turnBadge
    if (busySeen && idle) {
      idlePolls++
      if (idlePolls >= 2) {
        await wait(1200)
        return await snap(ctx)
      }
    } else {
      idlePolls = 0
    }
    void label
  }
}

async function collectTranscript(ctx) {
  try {
    return await ctx.wcExec(`(() => { const el = document.querySelector('[data-pm-chat-scroll]'); return el ? el.innerText : '' })()`)
  } catch (e) {
    return '[transcript unavailable: ' + String((e && e.message) || e).slice(0, 200) + ']'
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Close the app, but never wait on it forever. On darwin every window closing is
 * not a quit (`window-all-closed` returns without app.quit()), so Playwright's
 * `app.close()` — which waits for process exit — can sit for hours; the first
 * item-2 run left a main process alive 45 minutes. Escalate to signals.
 */
async function closeApp(ctx, log = () => {}) {
  if (!ctx) return { closed: false, signaled: null, gone: true }
  let closed = false
  let signaled = null
  try {
    await withTimeout(ctx.app.close(), CLOSE_TIMEOUT_MS, 'app.close')
    closed = true
  } catch (e) {
    log('app.close: ' + String((e && e.message) || e).slice(0, 200))
  }
  // app.close() resolving does not mean the process is gone yet (Playwright
  // resolves on window teardown on some paths); give it a moment to exit on
  // its own before escalating.
  if (closed) for (let i = 0; i < 8 && isAlive(ctx.pid); i++) await wait(250)
  if (isAlive(ctx.pid)) {
    signaled = 'SIGTERM'
    try {
      process.kill(ctx.pid, 'SIGTERM')
      log('SIGTERM → ' + ctx.pid)
    } catch (e) {
      log('SIGTERM failed: ' + String((e && e.message) || e).slice(0, 120))
    }
    for (let i = 0; i < 20 && isAlive(ctx.pid); i++) await wait(250)
  }
  if (isAlive(ctx.pid)) {
    signaled = 'SIGKILL'
    try {
      process.kill(ctx.pid, 'SIGKILL')
      log('SIGKILL → ' + ctx.pid)
    } catch (e) {
      log('SIGKILL failed: ' + String((e && e.message) || e).slice(0, 120))
    }
    // A killed child can linger as a zombie until its parent reaps it; poll
    // long enough to tell "reaped" from "still running".
    for (let i = 0; i < 20 && isAlive(ctx.pid); i++) await wait(250)
  }
  return { closed, signaled, gone: !isAlive(ctx.pid) }
}

// Copied settings are the real profile/key source (read-only); the ONLY field
// we rewrite in the temp copy is the last-used approval mode — the real value
// is whatever the user last picked, and the dogfood matrix needs the product
// default (outside-ask) so item 4 can observe approval cards at all.
async function prepareHome(work) {
  const home = join(work, 'home')
  const userdata = join(work, 'userdata')
  const pmDir = join(home, '.pulsemind')
  await mkdir(pmDir, { recursive: true })
  await mkdir(userdata, { recursive: true })
  const realSettings = join(homedir(), '.pulsemind', 'settings.json')
  if (!existsSync(realSettings)) throw new Error('real settings.json not found at ' + realSettings)
  await copyFile(realSettings, join(pmDir, 'settings.json'))
  const target = join(pmDir, 'settings.json')
  const s = JSON.parse(await readFile(target, 'utf8'))
  s.lastUsedApprovalMode = process.env.PM_APPROVAL_MODE || 'outside-ask'
  await writeFile(target, JSON.stringify(s, null, 2))
  return { home, userdata }
}

// ── per item ──────────────────────────────────────────────────────────────
async function writeItemResult(n, out, logLines, suffix = '') {
  await writeFile(
    join(RESULTS_DIR, `item${n}.json`),
    JSON.stringify({ ...out, electronLogTail: (logLines || '').slice(-8000), ...(suffix ? { phase: suffix } : {}) }, null, 2),
  )
}

async function runItem(n) {
  const def = ITEM_DEFS[n]
  if (!def) throw new Error('unknown item ' + n)
  await mkdir(RESULTS_DIR, { recursive: true })
  const work = await mkdtemp(join(tmpdir(), `pm-dogfood-${n}-`))
  const { home, userdata } = await prepareHome(work)
  const logFile = join(work, 'electron.log')

  console.log(`\n=== [item ${n}] ${def.title}`)
  console.log(`    clone=${CLONE}`)
  console.log(`    home=${home}`)
  const out = {
    item: n,
    title: def.title,
    prompt: def.prompt,
    startedAt: now(),
    clone: CLONE,
    approvals: [],
    asks: [],
    pauses: [],
    trace: [],
    approvalPlan: def.approvalPlan || null,
    final: null,
    transcriptTail: '',
    asserts: [],
    workDir: KEEP ? work : null,
  }
  let ctx = null
  try {
    ctx = await launchApp({ home, userdata, logFile })
    console.log('    app up; project bind…')
    await ensureProject(ctx, 'PulseMind-dogfood', CLONE)
    console.log('    project bound; sending prompt…')
    await sendPrompt(ctx, def.prompt)
    console.log('    turn running…')
    const final = await waitTurn(ctx, `item${n}`, out)
    out.final = final
    const transcript = await collectTranscript(ctx)
    await writeFile(join(RESULTS_DIR, `item${n}-transcript.txt`), transcript)
    out.transcriptTail = transcript.slice(-6000)
    await ctx.page.screenshot({ path: join(RESULTS_DIR, `item${n}-final.png`) }).catch(() => {})
    // Item 4 verdict from the card count: 3 commands, expected 2 cards.
    if (def.approvalPlan) out.approvalVerdict = out.approvals.length === 0 ? 'no-cards' : out.approvals.length < 2 ? 'allowlist-or-ladder-skipped' : out.approvals.length === 2 ? 'two-cards (third rode the allowlist)' : `unexpected-${out.approvals.length}`
    console.log(`    turn settled after ${Math.round((Date.now() - Date.parse(out.startedAt)) / 1000)}s; approvals=${out.approvals.length} asks=${out.asks.length} pauses=${out.pauses.length}`)
  } catch (e) {
    out.error = String(e && e.stack ? e.stack : e).slice(0, 2000)
    console.error('    ERROR', out.error.split('\n')[0])
    if (ctx) {
      out.transcriptTail = (await collectTranscript(ctx)).slice(-6000)
      await ctx.page.screenshot({ path: join(RESULTS_DIR, `item${n}-final.png`) }).catch(() => {})
    }
  }

  out.endedAt = now()
  out.durationMs = Date.parse(out.endedAt) - Date.parse(out.startedAt)
  out.rendererErrors = ctx ? ctx.errors.slice(0, 40) : []

  // Asserts read the clone, not the app — safe to run before the shutdown.
  for (let i = 0; i < def.asserts.length; i++) {
    let ok = false
    try {
      ok = await def.asserts[i]()
    } catch {}
    out.asserts.push({ name: def.assertNames[i], ok })
    console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${def.assertNames[i]}`)
  }

  // Artifact FIRST: a hung shutdown must never cost the item (item2.json went
  // missing this way on the 2026-11-29 run).
  await writeItemResult(n, out, ctx ? ctx.logLines.join('') : '', 'pre-close')

  if (ctx) {
    out.shutdown = await closeApp(ctx, (m) => console.log('    ' + m))
    console.log(`    shutdown: closed=${out.shutdown.closed} signaled=${out.shutdown.signaled || '-'} gone=${out.shutdown.gone}`)
    await wait(400)
    await writeItemResult(n, out, ctx.logLines.join(''))
  }

  if (!KEEP) await rm(work, { recursive: true, force: true })
  else console.log('    kept temp dir: ' + work)
  return out
}

// ── main ──────────────────────────────────────────────────────────────────
async function smoke() {
  const work = await mkdtemp(join(tmpdir(), 'pm-dogfood-smoke-'))
  const { home, userdata } = await prepareHome(work)
  const logFile = join(work, 'electron.log')
  console.log('smoke: launching built app (temp HOME=' + home + ')')
  const ctx = await launchApp({ home, userdata, logFile })
  console.log('smoke: renderer attached, url=' + ctx.page.url())
  let s = await snap(ctx)
  for (let i = 0; i < 60 && !s.welcome && !s.hasComposer; i++) {
    await wait(500)
    s = await snap(ctx)
  }
  console.log('smoke snapshot:', JSON.stringify(s, null, 2).slice(0, 1200))
  const avail = await ctx.wcExec(`(() => {
    const names = ['[data-action="create-project"]', 'textarea', '[data-pm-chat-scroll]', '.ant-modal', '[data-approval-area]']
    return names.map((n) => n + '=' + document.querySelectorAll(n).length).join(' ')
  })()`)
  console.log('smoke markers:', avail)
  const body = await ctx.wcExec(`(() => {
    const text = (document.body.innerText || '').slice(0, 2500)
    const btns = [...document.querySelectorAll('button')].map((b) => (b.textContent || '').trim()).filter(Boolean).slice(0, 40)
    return JSON.stringify({ text, btns })
  })()`)
  console.log('smoke body:', body)
  // Two typing channels, measured on the composer: native keyboard (what
  // sendPrompt uses) versus an in-page value-setter dispatch (the React
  // tracker recipe). Whatever the page says here is must-know before the
  // dogfood matrix can trust either one.
  const readTa = `(() => { const t = document.querySelector('textarea'); return t ? t.value : '<none>' })()`
  await ctx.wcExec(`(() => { const t = document.querySelector('textarea'); if (t) t.focus() })()`)
  await ctx.page.keyboard.insertText('PM_TYPE_PROBE')
  await wait(400)
  console.log('smoke typing: keyboard →', JSON.stringify(await ctx.wcExec(readTa)))
  await ctx.wcExec(`(() => {
    const t = document.querySelector('textarea')
    if (!t) return
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(t, 'PM_SETTER_PROBE')
    t.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await wait(400)
  console.log('smoke typing: setter →', JSON.stringify(await ctx.wcExec(readTa)))
  await ctx.page.screenshot({ path: join(work, 'smoke.png') }).catch(() => {})
  console.log('smoke: screenshot at ' + join(work, 'smoke.png') + ' log=' + logFile)
  await closeApp(ctx, (m) => console.log('smoke: ' + m))
  console.log('smoke temp dir kept for inspection: ' + work)
}

for (const n of ITEMS) {
  if (!ITEM_DEFS[n]) {
    console.error('unknown item', n)
    process.exit(2)
  }
}
if (SMOKE) {
  await smoke()
} else {
  const results = []
  for (const n of ITEMS) results.push(await runItem(n))
  await mkdir(RESULTS_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(RESULTS_DIR, `run-${stamp}.json`)
  await writeFile(file, JSON.stringify(results, null, 2))
  console.log('\n=== summary')
  for (const r of results) {
    console.log(
      `  item ${r.item}: ${r.error ? 'ERROR' : 'done'} ${r.durationMs ? Math.round(r.durationMs / 1000) + 's' : ''} approvals=${r.approvals.length} asks=${r.asks.length} pauses=${r.pauses.length} asserts=${r.asserts.map((a) => (a.ok ? 'PASS' : 'FAIL')).join(',') || '-'}`,
    )
  }
  console.log('results → ' + file)
  if (results.some((r) => r.error)) process.exitCode = 1
}
