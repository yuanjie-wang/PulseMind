/**
 * Subagent unification persistence probe (PLAN-subagent-unification M2/M3):
 * real SQLite + real main-process modules, run under Electron's Node ABI.
 *
 * Covers the DB-layer contracts vitest cannot open:
 *   - ForkSeed pointer: concurrent same-prefix saves share one compressed seed;
 *     a fork child's `messages` table holds only its own tail while
 *     `getConversation` composes seed + tail; token usage counts only the tail;
 *     composition deep-copies the cached payload; restart composition is
 *     complete; deleting the parent keeps referenced seeds readable;
 *     re-forking a child materializes the full transcript; orphan cleanup drops
 *     unreferenced seeds only.
 *   - Background task ledger: upsert/list/startup-interrupt, soft/hard delete
 *     cleanup (root and sub-conversation rows).
 *
 * Uses the same recipe as scripts/probe-project-color-db.mjs: esbuild the
 * phases into one CJS harness, stub `electron`, execute with the repo's
 * Electron binary in ELECTRON_RUN_AS_NODE mode inside a temp HOME.
 *
 * Usage: node scripts/probe-subagent-persistence-db.mjs [--keep]
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const PHASE = process.env.PM_PHASE
const KEEP = process.argv.includes('--keep')

const results = []
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail) })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`)
  return !!pass
}

function guardHome(dataDir) {
  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME is not set — refusing to run against the real ~/.pulsemind')
  if (!dataDir.startsWith(home)) throw new Error(`DATA_DIR ${dataDir} is outside PM_HOME ${home} — refusing to touch it`)
}

const fromRepo = createRequire(join(REPO_ROOT, 'package.json'))

const SEED_MESSAGES = [
  {
    id: 'p_u1', role: 'user', createdAt: '2027-01-01T00:00:01.000Z',
    contentBlocks: [{ type: 'text', text: 'parent question alpha' }],
  },
  {
    id: 'p_a1', role: 'assistant', createdAt: '2027-01-01T00:00:02.000Z',
    contentBlocks: [{ type: 'tool_use', id: 'tu_seed_1', name: 'read', input: { path: 'a.txt' } }],
  },
  {
    id: 'p_u2', role: 'user', createdAt: '2027-01-01T00:00:03.000Z',
    contentBlocks: [{ type: 'tool_result', tool_use_id: 'tu_seed_1', content: 'seed tool payload' }],
  },
  {
    id: 'p_a2', role: 'assistant', createdAt: '2027-01-01T00:00:04.000Z',
    contentBlocks: [{ type: 'text', text: 'parent answer beta' }],
    outputTokens: 100,
  },
]

const PREFIX_KEY = 'conv_parent:snap_1'
const ROOT_ID = 'conv_parent'

const childTail1 = [
  {
    id: 'c1_msg1', role: 'user', content: 'child task one', createdAt: '2027-01-02T00:00:01.000Z',
    contentBlocks: [{ type: 'text', text: 'child task one' }], outputTokens: 5,
  },
  {
    id: 'c1_msg2', role: 'assistant', content: 'child answer one', createdAt: '2027-01-02T00:00:02.000Z',
    contentBlocks: [{ type: 'text', text: 'child answer one' }], outputTokens: 7,
  },
]
const childTail2 = [
  {
    id: 'c2_msg1', role: 'user', content: 'child task two', createdAt: '2027-01-02T00:01:00.000Z',
    contentBlocks: [{ type: 'text', text: 'child task two' }],
  },
]

async function phaseWrite() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  const {
    saveForkSeed, saveConversation, appendConversationMessages, getConversation,
    loadForkSeedPayload, clearForkSeedCache,
  } = await import('../src/main/storage/conversation.db')

  saveConversation({
    id: ROOT_ID, title: 'parent conversation', createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:04.000Z', messages: SEED_MESSAGES,
  })
  check('parent conversation persisted with 4 messages', getConversation(ROOT_ID)?.messages.length === 4)

  const input = {
    rootConversationId: ROOT_ID,
    prefixKey: PREFIX_KEY,
    sessionContext: '<session-context>seed-sc</session-context>',
    finalMessages: SEED_MESSAGES,
  }
  const [seedA, seedB] = await Promise.all([saveForkSeed(input), saveForkSeed(input)])
  const seedC = await saveForkSeed(input)
  check('concurrent same-prefix saves share one in-flight seed', seedA === seedB, `${seedA} / ${seedB}`)
  check('later save of the same prefix reuses the stored seed', seedA === seedC)
  const seedCount = db.prepare('SELECT COUNT(*) AS n FROM fork_seeds WHERE root_conversation_id = ? AND prefix_key = ?').get(ROOT_ID, PREFIX_KEY).n
  check('exactly one seed row exists for the prefix', seedCount === 1, `${seedCount} row(s)`)

  const rawRow = db.prepare('SELECT payload, typeof(payload) AS ty FROM fork_seeds WHERE id = ?').get(seedA)
  check('seed payload is a BLOB, not plaintext JSON', rawRow?.ty === 'blob' && Buffer.isBuffer(rawRow.payload), `${rawRow?.ty}`)
  check('stored payload is compressed (no plaintext history leak)', !rawRow.payload.toString('utf8').includes('parent question alpha'))
  const loaded = loadForkSeedPayload(seedA)
  check('loadForkSeedPayload gunzips the exact wire prefix', loaded?.version === 1 && loaded.sessionContext === input.sessionContext && loaded.finalMessages.length === 4)

  appendConversationMessages('conv_child1', 'child one', childTail1, { forkSeedId: seedA, inheritedMessageCount: 4 })
  appendConversationMessages('conv_child2', 'child two', childTail2, { forkSeedId: seedA, inheritedMessageCount: 4 })

  const own1 = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get('conv_child1').n
  const own2 = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get('conv_child2').n
  check('fork child 1 messages table holds ONLY its own tail', own1 === 2, `${own1} row(s)`)
  check('fork child 2 messages table holds ONLY its own tail', own2 === 1, `${own2} row(s)`)
  const seedRefs = db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE fork_seed_id = ?').get(seedA).n
  check('both children reference the same shared seed', seedRefs === 2, `${seedRefs} reference(s)`)

  const c1 = getConversation('conv_child1')
  check('getConversation composes seed + tail (4 + 2 = 6)', c1?.messages.length === 6, `${c1?.messages.length}`)
  check('metadata records forkSeedId and inherited count', c1?.forkSeedId === seedA && c1?.inheritedMessageCount === 4)
  check('child title is its own title, not the seed prefix text', c1?.title === 'child one' && c1?.messages[0].id === 'p_u1')
  check('composed prefix preserves tool_use/tool_result wire blocks',
    c1?.messages[1].contentBlocks?.[0].type === 'tool_use' && c1?.messages[2].contentBlocks?.[0].type === 'tool_result',
    `${c1?.messages[1].contentBlocks?.[0].type}/${c1?.messages[2].contentBlocks?.[0].type}`)
  check('seed prefix contributes no token usage on composed messages', c1?.messages[3].outputTokens === undefined)

  // Deep copy: mutating a caller's result must not poison the LRU cache.
  c1.messages[0].contentBlocks[0].text = 'MUTATED BY CALLER'
  const c1Again = getConversation('conv_child1')
  check('composed seed is deep-cloned per read (cache not mutated)', c1Again.messages[0].contentBlocks[0].text === 'parent question alpha')

  const c2 = getConversation('conv_child2')
  check('second fork composes independently from the shared seed', c2?.messages.length === 5 && c2?.messages[4].id === 'c2_msg1')

  const usage = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(output_tokens), 0) AS total FROM token_usage').get()
  check('token usage counts parent + child tails only (no duplicated prefix)', usage.total === 112 && usage.rows === 3, `${usage.total} tokens across ${usage.rows} row(s)`)

  return { seedA }
}

async function phaseRestart({ seedA }) {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  const {
    getConversation, cleanupOrphanForkSeeds, deleteConversation, softDeleteConversation,
    forkConversation, hydrateConversation, saveConversation,
    upsertBackgroundTask, listBackgroundTasks, markInterruptedBackgroundTasks,
  } = await import('../src/main/storage/conversation.db')

  check('fresh process still has the seed row', !!db.prepare('SELECT 1 FROM fork_seeds WHERE id = ?').get(seedA))
  check('startup orphan cleanup keeps referenced seed', cleanupOrphanForkSeeds() === 0)
  const c1 = getConversation('conv_child1')
  check('restart transcript is complete (seed + own tail)', c1?.messages.length === 6 && c1?.messages[0].id === 'p_u1' && c1?.messages[5].id === 'c1_msg2')

  // Parent deletion must not break children pointing at the shared seed.
  deleteConversation(ROOT_ID)
  const orphanAfterParent = cleanupOrphanForkSeeds()
  check('deleting parent keeps the referenced seed', orphanAfterParent === 0 && !!db.prepare('SELECT 1 FROM fork_seeds WHERE id = ?').get(seedA))
  const c1AfterParentDelete = getConversation('conv_child1')
  check('child is still fully readable after parent deletion', c1AfterParentDelete?.messages.length === 6 && c1AfterParentDelete.messages[0].contentBlocks[0].text === 'parent question alpha')

  // Re-fork a seeded child: composed rows are copied into a normal full conversation.
  const forked = forkConversation('conv_child1', 'c1_msg1', 'forked from child')
  check('forkConversation on a seeded child succeeds', !!forked && forked.messageCount === 5, `${forked?.messageCount}`)
  const forkedConv = forked ? getConversation(forked.id) : null
  check('re-forked conversation holds the full composed prefix + cut tail', forkedConv?.messages.length === 5 && forkedConv.messages[0].contentBlocks[0].text === 'parent question alpha' && forkedConv.messages[4].contentBlocks[0].text === 'child task one')
  check('re-fork carries no fork seed pointer (full copy)', forkedConv?.forkSeedId === undefined)
  const forkedHydrated = forked ? hydrateConversation(forked.id) : null
  const trBlock = forkedHydrated?.messages[2]?.contentBlocks?.[0]
  check('seed tool_result inline content is materialized into tool_results on re-fork', trBlock?.tool_use_id === 'tu_seed_1' && trBlock?.content === 'seed tool payload')
  check('re-fork has 5 own rows in messages table', db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(forked.id).n === 5)

  // Background ledger lifecycle + cleanup.
  upsertBackgroundTask({ id: 'bg_run', rootConversationId: 'conv_ledger', kind: 'subagent', title: 'running job', status: 'running', createdAt: new Date().toISOString(), result: {} })
  upsertBackgroundTask({ id: 'bg_done', rootConversationId: 'conv_ledger', kind: 'plan', title: 'done plan', status: 'completed', createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { decision: 'completed' } })
  const interrupted = markInterruptedBackgroundTasks()
  const ledger = listBackgroundTasks('conv_ledger')
  check('startup marks queued/running rows interrupted and leaves terminal rows alone', interrupted >= 1 && ledger.find(r => r.id === 'bg_run')?.status === 'interrupted' && ledger.find(r => r.id === 'bg_run')?.finishedAt && ledger.find(r => r.id === 'bg_done')?.status === 'completed', `interrupted=${interrupted}`)

  saveConversation({ id: 'conv_soft', title: 'soft delete me', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] })
  upsertBackgroundTask({ id: 'bg_soft', rootConversationId: 'conv_soft', kind: 'subagent', title: 'soft task', status: 'running', createdAt: new Date().toISOString(), result: {} })
  check('soft delete succeeds', softDeleteConversation('conv_soft') === true)
  check('soft delete cleans background_tasks for the conversation', listBackgroundTasks('conv_soft').length === 0)

  upsertBackgroundTask({ id: 'bg_subclean', rootConversationId: 'conv_ledger', subConversationId: 'conv_child2', kind: 'plan-node', title: 'node', status: 'completed', createdAt: new Date().toISOString(), result: {} })
  deleteConversation('conv_child2')
  check('deleting a sub-conversation cleans its background task rows', !listBackgroundTasks('conv_ledger').some(r => r.id === 'bg_subclean'))
  deleteConversation('conv_ledger')
  check('deleting a root conversation removes all its background_tasks', listBackgroundTasks('conv_ledger').length === 0)

  // Orphan cleanup: seed still referenced by child1? child2 deleted, child1 still alive.
  check('seed survives while child1 still references it', cleanupOrphanForkSeeds() === 0)
  deleteConversation('conv_child1')
  const seedGone = !db.prepare('SELECT 1 FROM fork_seeds WHERE id = ?').get(seedA)
  const remainingRemoved = cleanupOrphanForkSeeds()
  check('last child deletion removes the unreferenced seed', seedGone && remainingRemoved === 0, `gone=${seedGone} follow-up removed=${remainingRemoved}`)
  check('re-forked conversation remains readable without the seed', getConversation(forked.id)?.messages.length === 5)
}

async function launcher() {
  const entry = process.argv[1]
  if (!entry || !existsSync(entry)) throw new Error(`cannot locate this script (argv[1] = ${entry})`)
  const require = createRequire(entry)
  if (!existsSync(join(REPO_ROOT, 'package.json'))) throw new Error(`run from the repo root (no package.json in ${REPO_ROOT})`)

  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }

  const work = mkdtempSync(join(tmpdir(), 'pm-subagent-db-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['better-sqlite3', 'esbuild', 'jsdom', 'playwright-core', 'chromium-bidi', 'sharp', '@img/*'],
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'pm-electron-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'pm-electron-stub' }, () => ({
            contents: `module.exports = { app: { isPackaged: false, getAppPath: () => ${JSON.stringify(REPO_ROOT)} } }`,
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })
  console.log(`harness: ${bundle}\n`)

  const run = (phase, home, extra = {}) => {
    const report = join(work, `${phase}.json`)
    const res = spawnSync(electronBin, [bundle], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PM_REPO: REPO_ROOT,
        PM_PHASE: phase,
        PM_HOME: home,
        PM_REPORT: report,
        PM_FIXTURE: JSON.stringify(extra),
        HOME: home,
        NODE_PATH: join(REPO_ROOT, 'node_modules'),
      },
    })
    if (res.error) throw res.error
    let payload = { checks: [] }
    if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
    return { status: res.status, ...payload }
  }

  const home = mkdtempSync(join(tmpdir(), 'pm-home-subagent-'))
  const homes = [work, home]
  let failed = 0
  let total = 0

  console.log(`① write seeds + children (tail-only)            HOME=${home}`)
  const one = run('write', home)
  total += one.checks.length
  failed += one.checks.filter((c) => !c.pass).length
  if (one.status !== 0) { failed++; console.log(`  ✗ phase write exited with ${one.status}`) }

  console.log('\n② restart process composes, re-forks, cleans up')
  const two = run('restart', home, { seedA: one.seedA })
  total += two.checks.length
  failed += two.checks.filter((c) => !c.pass).length
  if (two.status !== 0) { failed++; console.log(`  ✗ phase restart exited with ${two.status}`) }

  if (KEEP) console.log(`\nkept: ${homes.join(' ')}`)
  else for (const h of homes) rmSync(h, { recursive: true, force: true })

  console.log(`\n${total - failed}/${total} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

async function phaseMain() {
  const fixture = JSON.parse(process.env.PM_FIXTURE || '{}')
  if (PHASE === 'write') return phaseWrite()
  if (PHASE === 'restart') return phaseRestart(fixture)
  throw new Error(`unknown PM_PHASE ${PHASE}`)
}

if (PHASE) {
  phaseMain()
    .then((extra) => {
      const payload = { checks: results, ...(extra || {}) }
      if (process.env.PM_REPORT) writeFileSync(process.env.PM_REPORT, JSON.stringify(payload))
      process.exit(results.every((r) => r.pass) ? 0 : 1)
    })
    .catch((err) => {
      console.error(`\n✗ phase ${PHASE} threw: ${err?.stack || err}`)
      if (process.env.PM_REPORT) writeFileSync(process.env.PM_REPORT, JSON.stringify({ checks: results }))
      process.exit(1)
    })
} else {
  launcher().catch((err) => {
    console.error(`\n✗ ${err?.stack || err}`)
    process.exit(1)
  })
}
