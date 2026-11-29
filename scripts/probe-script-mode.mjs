#!/usr/bin/env node
// ── Script-mode probe driver (PLAN-code-mode M4) ──
//
// 把 probe-script-mode-harness.mjs 用 esbuild 打包（主进程模块，platform
// node，electron 别名为 stub），交给 Electron 二进制在 ELECTRON_RUN_AS_NODE
// 下执行；$HOME 与工作区都指向临时目录，绝不触碰用户 ~/.pulsemind。
// better-sqlite3 保持 external——审计行会打 [Audit] record failed 噪声
// （非致命，与 vitest 既有行为一致；DB 层不是本探针的对象）。
//
// Usage: node scripts/probe-script-mode.mjs
// 退出码：1 = 有 FAIL；0 = 全绿。

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const SCRIPTS_DIR = fileURLToPath(new URL('.', import.meta.url))

async function main() {
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }

  const work = mkdtempSync(join(tmpdir(), 'pm-script-mode-'))
  const home = join(work, 'home')
  const ws = join(work, 'ws')
  mkdirSync(join(home, '.ssh'), { recursive: true })
  mkdirSync(join(ws, 'notes'), { recursive: true })
  writeFileSync(join(ws, 'notes', 'a.txt'), 'alpha apple\n')
  writeFileSync(join(ws, 'notes', 'b.txt'), 'beta banana\n')
  writeFileSync(join(home, '.ssh', 'id_test'), 'private') // deny-root 阴性靶子

  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [join(SCRIPTS_DIR, 'probe-script-mode-harness.mjs')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // 仓库源码打包、node_modules 全部 external——运行期经 NODE_PATH 解析
    // （file-ops 的 markitdown/sharp/unzipper 传递树太重，逐个列 externals
    // 是打地鼠）。
    packages: 'external',
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'pm-electron-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'pm-electron-stub' }, () => ({
            contents: `module.exports = { app: { isPackaged: false, getAppPath: () => ${JSON.stringify(process.cwd())} } }`,
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })

  const report = join(work, 'report.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      // 探针的降级运行时里持久 shell 的 fd3 哨兵不可靠（会挂起）——走文档化的
      // 逃生开关回旧 spawn 路径（输出走 emit sink、完成发 exit，包装器照收）。
      PM_PERSISTENT_SHELL: '0',
      PM_WS: ws,
      PM_HOME: home,
      PM_REPORT: report,
      HOME: home,
      NODE_PATH: join(process.cwd(), 'node_modules'),
    },
  })
  if (res.error) throw res.error

  let checks = []
  if (existsSync(report)) checks = JSON.parse(readFileSync(report, 'utf-8')).checks
  console.log('\n── script-mode probe summary ──')
  let failures = 0
  for (const c of checks) {
    console.log(`${c.pass ? '✓' : '✗'} ${c.name}${c.pass ? '' : `  — ${c.detail}`}`)
    if (!c.pass) failures++
  }
  if (checks.length === 0) {
    console.log('✗ harness produced no report (see output above)')
    failures = 1
  }
  rmSync(work, { recursive: true, force: true })
  process.exit(failures > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
