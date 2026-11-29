#!/usr/bin/env node
/**
 * mac x64 包的 Rosetta 冒烟探针（2026-11-29，0.5.3 交付风险 ④）。
 *
 * 为什么需要它：arm64 宿主上出的 x64 包里，「文件存在」证明不了任何事。
 * better-sqlite3 的加载器只认 build/Release（npm 包里自带的 darwin-x64 预编译
 * 永远用不上）、sharp 的平台包按 process.arch 选、ASR addon 与随包浏览器各是
 * 独立 Mach-O——四条里任何一条是 arm64，装到 Intel 机器上就是启动即崩或功能
 * 静默消失。所以证据必须是「在 x64 进程里真 require / 真启动」。
 *
 * 用法（由 scripts/build-mac-x64.mjs 调用；宿主需 Rosetta）：
 *   ELECTRON_RUN_AS_NODE=1 arch -x86_64 "<app>/Contents/MacOS/PulseMind" \
 *     scripts/mac-x64-rosetta-probe.js --app "<...>/PulseMind.app"
 *
 * 五个检查：
 *   1. 运行时确实是 x64 Electron（process.arch + versions.electron）
 *   2. better-sqlite3：文件库建表/写入/读回（dlopen 真过）
 *   3. sharp：合成图 → PNG 编码（libvips dylib 真过）
 *   4. ASR：Resources/asr-engine/darwin-x64/sherpa-onnx.node 载入 + API 面
 *   5. 随包 CFT：app.asar 里的 playwright-core 启动 Resources/chromium 的
 *      x64 浏览器，content/evaluate/UA/screenshot 走一遍
 *
 * 依赖从 app.asar 里 require（而不是仓库 node_modules）：证明的是**打包树**
 * 自洽，宿主装了什么不影响结论。
 *
 * 退出码：0 全过；1 有检查失败；2 用法错误。
 */
'use strict'

const { existsSync, readFileSync, unlinkSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { execFileSync } = require('node:child_process')

const argv = process.argv.slice(2)
const appIdx = argv.indexOf('--app')
if (appIdx < 0 || !argv[appIdx + 1]) {
  console.error('usage: mac-x64-rosetta-probe.js --app <PulseMind.app>')
  process.exit(2)
}
const APP = argv[appIdx + 1]
const RES = join(APP, 'Contents', 'Resources')
const ASAR_MODULES = join(RES, 'app.asar', 'node_modules')
const req = (p) => require(p)

const results = []
function record(name, fn) {
  try {
    const detail = fn()
    results.push({ ok: true, name })
    console.log(`✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (e) {
    results.push({ ok: false, name })
    console.log(`✗ ${name} — ${e && e.message}`)
  }
}

function sqliteCheck() {
  const Database = req(join(ASAR_MODULES, 'better-sqlite3'))
  const file = join(tmpdir(), `pm-x64-probe-${process.pid}.db`)
  const db = new Database(file)
  try {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)')
    db.prepare('INSERT INTO t (v) VALUES (?)').run('rosetta')
    const row = db.prepare('SELECT v FROM t WHERE id = 1').get()
    if (!row || row.v !== 'rosetta') throw new Error(`roundtrip mismatch: ${JSON.stringify(row)}`)
    return `sqlite ${db.prepare('select sqlite_version() as v').get().v}`
  } finally {
    db.close()
    try {
      unlinkSync(file)
    } catch {}
  }
}

function sharpCheck() {
  const file = join(tmpdir(), `pm-x64-probe-${process.pid}.png`)
  // sharp 的编码只有 Promise 面；这里交回同一个 x64 Electron（process.execPath）
  // 起子进程，arch 不变、用的仍是 asar 里那份 sharp + 随包 libvips。
  const js = `
    const sharp = require(${JSON.stringify(join(ASAR_MODULES, 'sharp'))})
    sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 255, g: 0, b: 0 } } })
      .png().toFile(${JSON.stringify(file)})
      .then((info) => { process.stdout.write(String(info.size)); process.exit(0) })
      .catch((e) => { console.error(e && e.message); process.exit(1) })
  `
  const size = execFileSync(process.execPath, ['-e', js], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  }).trim()
  try {
    unlinkSync(file)
  } catch {}
  if (!size || Number(size) <= 50) throw new Error(`png too small: ${size}`)
  const sharp = req(join(ASAR_MODULES, 'sharp'))
  return `png ${size} bytes, vips ${sharp.versions.vips}`
}

function asrCheck() {
  const dir = join(RES, 'asr-engine', 'darwin-x64')
  const addonPath = join(dir, 'sherpa-onnx.node')
  if (!existsSync(addonPath)) throw new Error(`missing ${addonPath}`)
  const addon = req(addonPath)
  for (const fn of ['createOfflineRecognizer', 'createOfflineStream', 'acceptWaveformOffline', 'decodeOfflineStream', 'getOfflineStreamResultAsJson']) {
    if (typeof addon[fn] !== 'function') throw new Error(`addon.${fn} is not a function`)
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  return `v${manifest.version} (${manifest.platformArch})`
}

async function chromiumCheck() {
  const { chromium } = req(join(ASAR_MODULES, 'playwright-core'))
  const exe = [
    join(RES, 'chromium', 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    join(RES, 'chromium', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
  ].find((p) => existsSync(p))
  if (!exe) throw new Error('no bundled Chromium under Resources/chromium')
  const browser = await chromium.launch({ executablePath: exe, headless: true, timeout: 120_000 })
  try {
    const page = await browser.newPage()
    await page.setContent('<title>pm-x64</title><div id="x">42</div>')
    const text = await page.textContent('#x')
    const ua = await page.evaluate(() => navigator.userAgent)
    const shot = await page.screenshot()
    if (text !== '42') throw new Error(`evaluate failed: ${text}`)
    if (!/Chrome\/\d+/.test(ua)) throw new Error(`unexpected UA: ${ua}`)
    if (!shot || shot.length < 500) throw new Error(`screenshot too small: ${shot && shot.length}`)
    return `UA ${ua.match(/Chrome\/[\d.]+/)[0]}, shot ${shot.length} bytes`
  } finally {
    await browser.close()
  }
}

async function main() {
  console.log(`[rosetta-probe] app=${APP}`)
  console.log(`[rosetta-probe] node=${process.version} electron=${process.versions.electron || '-'} arch=${process.arch}`)

  record('runtime is an x64 Electron binary (Rosetta)', () => {
    if (process.arch !== 'x64') throw new Error(`process.arch=${process.arch}, expected x64`)
    if (!process.versions.electron) throw new Error('not running under Electron (ELECTRON_RUN_AS_NODE?)')
    return `electron ${process.versions.electron}`
  })
  record('better-sqlite3 loads and round-trips through a real file db', sqliteCheck)
  record('sharp encodes a PNG (libvips dylib resolved)', sharpCheck)
  record('ASR engine addon loads and exposes the C-API surface', asrCheck)

  const chromiumName = 'bundled Chromium (x64 CFT) launches headless from app.asar playwright-core'
  try {
    const detail = await chromiumCheck()
    results.push({ ok: true, name: chromiumName })
    console.log(`✓ ${chromiumName} — ${detail}`)
  } catch (e) {
    results.push({ ok: false, name: chromiumName })
    console.log(`✗ ${chromiumName} — ${e && e.message}`)
  }

  const passed = results.filter((r) => r.ok).length
  console.log(`\nmac-x64-rosetta-probe: ${passed}/${results.length} checks passed`)
  process.exit(passed === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error(`[rosetta-probe] fatal: ${(e && e.stack) || e}`)
  process.exit(1)
})
