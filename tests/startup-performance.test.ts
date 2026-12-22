// Startup speed wave (Windows unpacked package, 2026-12-18).
//
// Pins three layers of the boot-cost work:
// 1. The Electron-34 / Node-20 V8 code-cache bootstrap (scripts/main-bootstrap.cjs)
//    actually hits/rejects/recovers and keeps dynamic import() working.
// 2. Main-process eager costs stay deferred: side-effect-free settings reads,
//    splash before the data-dir walk, lazy ws / cron-parser / adm-zip / office
//    services.
// 3. Renderer secondary views stay lazy so the main entry chunk stays small.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('main V8 code-cache bootstrap', () => {
  it('build script emits the bootstrap template and renames the bundle', () => {
    const build = read('scripts/build.js')
    expect(build).toContain("require.resolve('./main-bootstrap.cjs')")
    expect(build).toContain("renameSync('out/main/index.js', 'out/main/main.bundle.js')")
    expect(build).toContain("writeFileSync('out/main/index.js'")
    const template = read('scripts/main-bootstrap.cjs')
    expect(template).toContain('enableCompileCache')
    expect(template).toContain('USE_MAIN_CONTEXT_DEFAULT_LOADER')
    expect(template).toContain('cachedData')
    expect(template).toContain('createCachedData')
    expect(template).toContain('writeCacheAsync')
    // Red line: v8-compile-cache's bare vm.Script broke dynamic import().
    expect(template).not.toMatch(/\brequire\(\s*['"]v8-compile-cache['"]\s*\)|from\s+['"]v8-compile-cache['"]/)
  })

  it('falls back to vm.Script cache on Node 20: miss → hit → corrupt recovery, with dynamic import() working', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-v8-bootstrap-'))
    try {
      writeFileSync(join(dir, 'index.js'), read('scripts/main-bootstrap.cjs'))
      writeFileSync(join(dir, 'helper.cjs'), 'exports.tag = "helper-ok"\n')
      writeFileSync(join(dir, 'dep.mjs'), 'export const value = 42\n')
      // Keep the process alive briefly so the async cache write lands (a real
      // Electron main process lives far longer than this tick).
      writeFileSync(
        join(dir, 'main.bundle.js'),
        `
const helper = require('./helper.cjs')
console.log('helper=' + helper.tag)
Promise.resolve().then(() => import('./dep.mjs')).then((m) => console.log('dep-value=' + m.value))
setTimeout(() => {}, 120)
`,
      )
      const cacheDir = join(dir, 'cache')
      const run = () =>
        spawnSync(process.execPath, [join(dir, 'index.js')], {
          cwd: dir,
          env: {
            ...process.env,
            PULSEMIND_FORCE_VM_CACHE: '1',
            PULSEMIND_MAIN_CACHE_DIR: cacheDir,
            PULSEMIND_MAIN_V8_CACHE_DEBUG: '1',
          },
          encoding: 'utf8',
          timeout: 15_000,
        })
      const r1 = run()
      expect(r1.status).toBe(0)
      expect(r1.stdout).toContain('helper=helper-ok')
      expect(r1.stdout).toContain('dep-value=42')
      expect(r1.stderr).toContain('[main-v8-cache] miss')
      expect(existsSync(cacheDir)).toBe(true)
      const cacheName = readdirSync(cacheDir).find((f) => f.endsWith('.v8cache'))
      expect(cacheName).toBeTruthy()
      const cacheFile = join(cacheDir, cacheName!)
      expect(readFileSync(cacheFile).length).toBeGreaterThan(0)

      const r2 = run()
      expect(r2.status).toBe(0)
      expect(r2.stdout).toContain('dep-value=42')
      expect(r2.stderr).toContain('[main-v8-cache] hit')

      // Corrupt cache: compile must not throw, must fall back bare, and must
      // rewrite a valid cache for the next run.
      writeFileSync(cacheFile, Buffer.from('not a valid v8 cache'))
      const r3 = run()
      expect(r3.status).toBe(0)
      expect(r3.stdout).toContain('helper=helper-ok')
      expect(r3.stdout).toContain('dep-value=42')
      expect(r3.stderr).toContain('[main-v8-cache] rejected')
      expect(readFileSync(cacheFile).length).toBeGreaterThan(0)

      const r4 = run()
      expect(r4.status).toBe(0)
      expect(r4.stderr).toContain('[main-v8-cache] hit')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('main-process boot path deferrals', () => {
  it('settingsStore.get() is side-effect free and doSet ensures DATA_DIR before writing', () => {
    const src = read('src/main/storage/settings-store.ts')
    const getStart = src.indexOf('async get(): Promise<AppSettings>')
    const setStart = src.indexOf('async set(settings: AppSettings)')
    expect(getStart).toBeGreaterThan(-1)
    expect(setStart).toBeGreaterThan(getStart)
    const getBody = src.slice(getStart, setStart)
    const codeLines = getBody.split('\n').filter((line) => !line.trim().startsWith('//'))
    expect(codeLines.join('\n')).not.toContain('ensureDataDir(')
    const doSetStart = src.indexOf('private async doSet(settings: AppSettings)')
    expect(doSetStart).toBeGreaterThan(setStart)
    const doSetBody = src.slice(doSetStart, doSetStart + 4000)
    expect(doSetBody).toContain('await mkdir(DATA_DIR, { recursive: true })')
  })

  it('splash window is created before ensureDataDir, and the routine scheduler loads lazily', () => {
    const src = read('src/main/index.ts')
    const splash = src.indexOf('createSplashWindow()\n  writeLog')
    const ensure = src.indexOf('ensureDataDir()', splash)
    expect(splash).toBeGreaterThan(-1)
    expect(ensure).toBeGreaterThan(splash)
    expect(src).not.toContain("import { routineScheduler } from './routine/routine-scheduler'")
    expect(src).toContain("const { routineScheduler } = await import('./routine/routine-scheduler')")
  })

  it('ws server, cron-parser, and ws transport are lazy', () => {
    const runtime = read('src/main/service-runtime.ts')
    expect(runtime).not.toContain("import { startAgentService } from './agent/ws-server'")
    expect(runtime).toContain("await import('./agent/ws-server')")

    const routine = read('src/main/ipc/routine.handler.ts')
    expect(routine).not.toContain("import { checkCron } from '../../shared/schedule/cron'")
    expect(routine).toContain("await import('../../shared/schedule/cron')")

    const rawCdp = read('src/main/browser/backends/raw-cdp.ts')
    expect(rawCdp).toContain("import type WebSocket from 'ws'")
    expect(rawCdp).toContain("require('ws')")
    expect(rawCdp).toContain('getWebSocketCtor()')
    expect(rawCdp).not.toMatch(/^import WebSocket from 'ws'/m)
  })

  it('adm-zip is loaded through the lazy helper (no static default imports in src/main)', () => {
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(join(ROOT, 'src/main'))
    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      expect(src, `${file} must not statically import adm-zip's constructor`).not.toMatch(/import\s+AdmZip\s+from\s+['"]adm-zip['"]/)
      // office-export.ts already lazy-loads adm-zip inside its own dynamic
      // import branch (readBackGate); every other consumer goes through the helper.
      if (!file.endsWith('services/office-export.ts') && !file.endsWith('utils/adm-zip.ts')) {
        expect(src, `${file} must use createAdmZip`).not.toContain('new AdmZip(')
      }
    }
    const helper = read('src/main/utils/adm-zip.ts')
    expect(helper).toContain("require('adm-zip')")
    expect(helper).toContain('export function createAdmZip')
    // Spot-check the transformed consumers use the helper.
    for (const rel of [
      'src/main/services/office-inspect.ts',
      'src/main/services/office-read.ts',
      'src/main/services/office-search.ts',
      'src/main/services/model-manager.ts',
      'src/main/xlsx/engine.ts',
      'src/main/docx/package.ts',
      'src/main/pptx/package.ts',
    ]) {
      expect(read(rel), rel).toContain('createAdmZip')
    }
  })

  it('office services are lazily imported by the IPC layer and main-host', () => {
    const fileOps = read('src/main/ipc/file-ops.handler.ts')
    for (const mod of ['docx-ops', 'pptx-ops', 'xlsx-ops', 'office-inspect', 'office-read', 'office-search', 'office-export']) {
      expect(fileOps).not.toMatch(new RegExp(`^import[^\\n]*from ['"]\\.\\./services/${mod}['"]`, 'm'))
      expect(fileOps).toContain(`await import('../services/${mod}')`)
    }
    const host = read('src/main/agent/main-host.ts')
    for (const mod of ['docx-ops', 'pptx-ops', 'xlsx-ops', 'office-export']) {
      expect(host).not.toMatch(new RegExp(`^import \\* as \\w+ from ['"]\\.\\./services/${mod}['"]`, 'm'))
      expect(host).toContain(`await import('../services/${mod}')`)
    }
  })
})

describe('renderer secondary views stay lazy', () => {
  it('main.tsx lazy-loads PopoutApp while preserving the secondary-window contract', () => {
    const src = read('src/renderer/src/main.tsx')
    expect(src).not.toContain("import { PopoutApp } from './popout/PopoutApp'")
    expect(src).toContain("const PopoutApp = React.lazy(() => import('./popout/PopoutApp')")
    expect(src).toContain('<PopoutApp projectId={project.projectId} initialConvId={project.convId} />')
    expect(src).toContain('<PopoutApp convId={popout.convId} />')
    expect(src).toContain('React.Suspense')
    expect(src).toContain(': <App />')
  })

  it('App.tsx lazy-loads SubAgentSessionView', () => {
    const src = read('src/renderer/src/App.tsx')
    expect(src).not.toContain("import { SubAgentSessionView } from './components/subagent/SubAgentSessionView'")
    expect(src).toContain("import('./components/subagent/SubAgentSessionView')")
    expect(src).toContain('React.lazy')
    expect(src.match(/<SubAgentSessionView/g)?.length).toBe(1)
    expect(src).toContain('React.Suspense')
  })

  it('ChatView and WorkbenchPane lazy-load the workspace/browser/plan views', () => {
    const chat = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(chat).not.toContain("import { WorkspacePane } from '../workbench/WorkspacePane'")
    expect(chat).not.toContain("import { BrowserPaneChrome } from '../browser/BrowserPaneChrome'")
    expect(chat).toContain("import('../workbench/WorkspacePane')")
    expect(chat).toContain("import('../browser/BrowserPaneChrome')")
    expect(chat).toContain('<BrowserPaneChrome pane={browserPane}')
    expect(chat).toContain('<WorkspacePane conversationId={conversationId} />')
    expect(chat).toContain('React.Suspense')

    const pane = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')
    expect(pane).not.toContain("import { WorkspacePane } from './WorkspacePane'")
    expect(pane).not.toContain("import { BrowserPaneChrome } from '../browser/BrowserPaneChrome'")
    expect(pane).not.toContain("import { PlanGraphView } from './PlanGraphView'")
    expect(pane).toContain("import('./WorkspacePane')")
    expect(pane).toContain("import('../browser/BrowserPaneChrome')")
    expect(pane).toContain("import('./PlanGraphView')")
    // Closed pane returns before any lazy child renders (no chunk fetch at boot).
    const guard = pane.indexOf('if (!mounted) return <></>')
    expect(guard).toBeGreaterThan(-1)
    expect(pane.indexOf('<WorkspacePane')).toBeGreaterThan(guard)
    expect(pane.indexOf('<BrowserPaneChrome')).toBeGreaterThan(guard)
    expect(pane.indexOf('<PlanGraphView')).toBeGreaterThan(guard)
  })

  it('WelcomeSuggestions lazy-loads cron description so cron-parser/luxon stay off the entry chunk', () => {
    const src = read('src/renderer/src/components/welcome/WelcomeSuggestions.tsx')
    expect(src).not.toContain("from '../../utils/schedule-text'")
    expect(src).toContain("import('./CronMeta')")
    expect(src).toContain('React.lazy')
    expect(src).toContain('meta?: React.ReactNode')
    const meta = read('src/renderer/src/components/welcome/CronMeta.tsx')
    expect(meta).toContain("from '../../utils/schedule-text'")
    expect(meta).toContain('describeCron')
  })
})
