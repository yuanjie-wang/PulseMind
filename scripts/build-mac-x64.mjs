#!/usr/bin/env node
/**
 * mac x64（Intel）dmg 的本机构建脚本（2026-11-29，0.5.3 交付风险 ④）。
 *
 * 交付通道本身是 `.github/workflows/build-mac-x64.yml` —— 真 Intel runner 上
 * 跑完整阶梯。它解决不了两件事：改动一次要等 CI 十几分钟；以及「Rosetta 下
 * 四条原生件真的能加载吗」在 CI 上也没人验过。更糟的是照 AGENTS.md 的配方手工
 * 一步步来，少一步就静默产出一个「文件都在、Intel 上崩」的 dmg（2026-11-06
 * 实锤：better-sqlite3 / sharp / Chromium 三处错架构）。
 *
 * 所以本脚本 = 把 Intel runner 上那棵树在本机造出来，再跑一遍 CI 的全部门禁：
 *
 *   [换架构] 目标 darwin-x64，宿主 arm64（在 x64 宿主上跑则全部跳过）
 *     ├ npm ci                                 干净安装树（afterPack 的 verify 门禁依赖它）
 *     ├ npm i --no-save @img/sharp-darwin-x64 / -libvips-darwin-x64 / sherpa-onnx-darwin-x64
 *     ├ prepare-asr-engine --platform-arch darwin-x64
 *     ├ playwright install chromium            走私有缓存 + mac14 覆写 → CFT mac-x64
 *     ├ ensure-chromium                        v3 marker 带原始 flavor 名（架构盲已修）
 *     └ electron-rebuild -a x64 -o better-sqlite3 --build-from-source
 *
 *   [打包] 与 CI 同序
 *     npm run build → electron-builder --mac --x64 --dir
 *     → prune --verify → smoke-packed-chromium → ad-hoc codesign
 *     → electron-builder --mac --x64 --prepackaged → hdiutil verify/attach 内检
 *     → smoke-packed-ocr → smoke-packed-asr（x64 二进制里跑）
 *     → mac-x64-rosetta-probe.js（Rosetta 下真 require/真启动四条原生件）
 *     → 包树断言（ocr-models / ort-web / rg / asr-engine / 无 onnxruntime-node）
 *
 *   [收尾] 无论成败都把本机恢复成 arm64 树
 *     npm ci → ensure-chromium（无浏览器 env）→ 删 resources/asr-engine/darwin-x64
 *     → 断言 better_sqlite3 与 chromium marker 都回到 arm64
 *
 * 用法：
 *   node scripts/build-mac-x64.mjs                  # 全程（约 10–15 分钟，含两次下载）
 *   node scripts/build-mac-x64.mjs --no-ci          # 跳过开头的 npm ci（树上已有 x64 平台包时）
 *   node scripts/build-mac-x64.mjs --no-restore     # 结束后不恢复（想接着调试 x64 树）
 *   node scripts/build-mac-x64.mjs --model-dir DIR  # 给 ASR 冒烟一个真模型目录；不给只验
 *                                                   # 「引擎被选中 + sha 门 + addon 加载」
 *   node scripts/build-mac-x64.mjs --wav FILE       # 配 --model-dir 换转写夹具
 *
 * 产出：dist/PulseMind-<version>-x64.dmg
 *
 * ⚠️ 会改 node_modules 与 resources/（都是 gitignore 的构建产物，不改源码）。
 *   中途 Ctrl-C 会留下 x64 树 —— `npm ci && npm run browsers:ensure` 即复原，
 *   或者直接重跑本脚本（开头默认就是 npm ci）。
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NODE = process.execPath
const bin = (name) => join(REPO, 'node_modules', '.bin', name)

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}
const MODEL_DIR = opt('model-dir')
const WAV = opt('wav')

// ── 输出 ───────────────────────────────────────────────────────────────────
const ok = (msg) => console.log(`  ✓ ${msg}`)
const warn = (msg) => console.warn(`  ! ${msg}`)
const banner = (title) => console.log(`\n══ ${title} ${'═'.repeat(Math.max(0, 66 - title.length))}`)
class BuildError extends Error {}
const fail = (msg) => {
  throw new BuildError(msg)
}

// ── 进程 ───────────────────────────────────────────────────────────────────
/**
 * 跑一个命令并等它结束；非零退出即失败。
 *
 * codesign -dv 把详情写 stderr 而不是 stdout，所以「读输出」一律合并两股流
 * （见 capture）——只读 stdout 会得到空字符串，然后 grep 静默不中。
 */
function run(cmd, cmdArgs, opts = {}) {
  const shown = [cmd, ...cmdArgs].map((s) => (/\s/.test(s) ? JSON.stringify(s) : s)).join(' ')
  console.log(`$ ${shown}`)
  const r = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd ?? REPO,
    stdio: 'inherit',
    env: { ...process.env, ...opts.env },
  })
  if (r.error) fail(`${cmd} 起不来：${r.error.message}`)
  if (r.status !== 0) fail(`\`${shown}\` 退出码 ${r.status}${r.signal ? `（${r.signal}）` : ''}`)
  return r
}

function capture(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, {
    cwd: opts.cwd ?? REPO,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...opts.env },
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}` // 合并：codesign -dv 只写 stderr
  if (r.error) fail(`${cmd} 起不来：${r.error.message}`)
  if (r.status !== 0 && !opts.allowFail) fail(`\`${cmd} ${cmdArgs.join(' ')}\` 退出码 ${r.status}：\n${out.trim()}`)
  return out
}

/** 尽力而为：失败只记一行，不抛。 */
function tryRun(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: opts.cwd ?? REPO, stdio: 'ignore', env: { ...process.env, ...opts.env } })
  return !r.error && r.status === 0
}

// ── 断言 ───────────────────────────────────────────────────────────────────
const rel = (p) => {
  const r = relative(REPO, p)
  return r && !r.startsWith('..') ? r : p
}

/** 断言一个 Mach-O 是（或包含）目标架构。fat 二进制两头都在，也放行。 */
function assertMachO(file, expected) {
  if (!existsSync(file)) fail(`缺文件：${rel(file)}`)
  const info = capture('file', ['-b', file]).trim()
  if (!info.includes('Mach-O')) fail(`${rel(file)} 不是 Mach-O：${info}`)
  if (!info.includes(expected)) fail(`${rel(file)} 架构不对：期望 ${expected}，实际 ${info}`)
  ok(`${rel(file)} → ${expected}`)
}

function assertExists(file, label = rel(file)) {
  if (!existsSync(file)) fail(`缺文件：${label}`)
  ok(label)
}

/** resources/chromium 里的符号链接必须全是相对路径（cpSync 的 verbatimSymlinks 契约）。 */
function assertRelativeSymlinks(root) {
  let links = 0
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) {
        links++
        const target = readlinkSync(p)
        if (target.startsWith('/')) fail(`${rel(p)} 指向绝对路径 ${target}（随包浏览器会依赖构建机缓存）`)
      } else if (st.isDirectory()) {
        stack.push(p)
      }
    }
  }
  ok(`${rel(root)} 下 ${links} 个符号链接全是相对路径`)
}

/** CFT mac 包里主二进制的固定候选（与 ManagedBackend.bundledChromiumPath 同序）。 */
function chromiumCandidates(root) {
  return [
    join(root, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
  ]
}

/**
 * 在 CFT 树里找主二进制：先按 ManagedBackend 的固定候选，再退化成「Contents/MacOS
 * 下最大的可执行普通文件」（不跟符号链接，避开 Versions/Current 环路）。
 *
 * 尺寸门必须放到 kB 级：mac 上 `Contents/MacOS/Google Chrome for Testing` 只是个
 * ~26–52KB 的启动壳，真代码在 Frameworks 的 framework dylib 里。首版按「主二进制
 * 至少 1MB」写死，交叉构建跑到第 4 步就误判「找不到主二进制」（2026-11-29 实锤：
 * 拷贝、marker、符号链接三道门全过，只有这一道红）。
 */
function findChromiumBinary(root) {
  for (const p of chromiumCandidates(root)) {
    if (existsSync(p) && !lstatSync(p).isSymbolicLink()) return p
  }
  const marker = join('Contents', 'MacOS')
  let best = null
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) stack.push(p)
      else if (p.includes(marker) && st.size > 10_000 && (st.mode & 0o111) !== 0) {
        if (!best || st.size > best.size) best = { path: p, size: st.size }
      }
    }
  }
  return best ? best.path : null
}

// ── 常量 ───────────────────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
const VERSION = pkg.version
const APP_OUT = join(REPO, 'dist', 'mac') // x64 无 arch 后缀；arm64 才是 dist/mac-arm64
const APP = join(APP_OUT, 'PulseMind.app')
const DMG = join(REPO, 'dist', `PulseMind-${VERSION}-x64.dmg`)
const BROWSER_CACHE = join(REPO, '.cache', 'ms-playwright')
// playwright 用平台键选 CFT 包；arm64 宿主必须显式覆写成 mac14（x64 那一格），
// 否则 executablePath() 指回 arm64 缓存，ensure-chromium 拷的就是错架构。
const BROWSER_ENV = {
  PLAYWRIGHT_BROWSERS_PATH: BROWSER_CACHE,
  PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: 'mac14',
  PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: '1',
}
// 绝不用真实证书签名：这是本机验证用的包，CI 也是 false。
const BUILDER_ENV = { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }

// 树已被改成 x64 → 收尾要恢复。失败路径也要恢复（否则本机 dev 直接坏掉）。
let treeDirty = false

function readOptionalDeps(pkgName, key) {
  const p = join(REPO, 'node_modules', pkgName, 'package.json')
  const dep = JSON.parse(readFileSync(p, 'utf8')).optionalDependencies?.[key]
  if (!dep) fail(`${pkgName} 的 optionalDependencies 里没有 ${key}（原生包布局变了？）`)
  return dep
}

// ── 阶段 ───────────────────────────────────────────────────────────────────

function guard() {
  banner('环境守卫')
  if (process.platform !== 'darwin') fail('本脚本只用于 macOS（产出 dmg）')

  const rosetta = spawnSync('arch', ['-x86_64', '/usr/bin/uname', '-m'], { encoding: 'utf8' })
  const rosettaOk = !rosetta.error && rosetta.status === 0 && rosetta.stdout.trim() === 'x86_64'
  if (!rosettaOk) {
    fail(
      '这台机器跑不了 x86_64（Rosetta 2 未安装）：`arch -x86_64 /usr/bin/uname -m` 没回 x86_64。\n' +
        '    装：softwareupdate --install-rosetta --agree-to-license\n' +
        '    x64 包在 arm64 宿主上必须能跑 x64 进程才验得了（tar 冒烟与 Rosetta 探针都依赖它）。',
    )
  }
  ok('Rosetta 2 可用（arch -x86_64 → x86_64）')

  if (CROSS) {
    console.log(`  · 宿主 ${process.arch} ≠ 目标 x64 ⇒ 走完整换架构流程`)
  } else {
    warn('宿主已经是 x64 —— 换架构步骤会跳过，脚本只跑一遍打包与门禁')
  }
  console.log(`  · 版本 ${VERSION}，产出 dist/PulseMind-${VERSION}-x64.dmg`)
}

const CROSS = process.arch !== 'x64'

function cleanInstall() {
  banner('1/12 干净安装树（npm ci）')
  if (flag('no-ci')) {
    warn('--no-ci：跳过 npm ci。树必须是干净安装来的 —— afterPack 的 verify 门禁')
    warn('按「清单里每个包都能解析」判绿，半安装/手工塞的包会假绿。')
    treeDirty = true
    return
  }
  // treeDirty 在 run 之前置位：npm ci 会先删光 node_modules 再重装，中途
  // 失败（网络/缓存）留下的是一棵**残缺**的树 —— 那一刻就必须走复原臂，
  // 否则脚本以「树没被改过」退出，下一次 `npm run dev` 才发现依赖没了。
  treeDirty = true
  run('npm', ['ci'])
}

function stagePlatformPackages() {
  banner('2/12 装 darwin-x64 平台包（sharp / sherpa-onnx / esbuild）')
  const sharpOpt = readOptionalDeps('sharp', '@img/sharp-darwin-x64')
  const sharpVipsOpt = readOptionalDeps('sharp', '@img/sharp-libvips-darwin-x64')
  const sherpaOpt = readOptionalDeps('sherpa-onnx-node', 'sherpa-onnx-darwin-x64')
  // esbuild 不是产品运行时件，是第 10 步 ASR 冒烟自己的工具：smoke-packed-asr
  // 在**包内的 x64 Electron** 里现场 bundle TS 源码（readCatalog 断言），宿主树里的
  // @esbuild/darwin-arm64 到那边直接抛 "You installed esbuild for another platform
  // than the one you're currently using" —— 2026-11-29 首次全链路实跑就红在这
  // （CI 的 macos-15-intel 天然是 x64，这条缝在 CI 里永远不暴露）。
  const esbuildOpt = readOptionalDeps('esbuild', '@esbuild/darwin-x64')
  const specs = [
    `@img/sharp-darwin-x64@${sharpOpt}`,
    `@img/sharp-libvips-darwin-x64@${sharpVipsOpt}`,
    `sherpa-onnx-darwin-x64@${sherpaOpt}`,
    `@esbuild/darwin-x64@${esbuildOpt}`,
  ]
  console.log(`  · ${specs.join('\n  · ')}`)

  // 一条命令装齐：--no-save 分开跑会互相 prune —— 后一条把前一条当成
  // extraneous 清掉，最后只留下最后一个包。
  // --ignore-scripts：根 postinstall 是 `electron-builder install-app-deps`，按
  // 宿主 arm64 重建原生模块，紧接着就被下面的 electron-rebuild x64 覆盖 ——
  // 纯浪费，且中途失败会让脚本停在一个与目标无关的错上。
  const base = ['i', '--no-save', '--ignore-scripts', ...specs]
  const first = spawnSync('npm', base, { cwd: REPO, stdio: 'inherit' })
  if (first.error) fail(`npm 起不来：${first.error.message}`)
  if (first.status !== 0) {
    warn('npm 的平台校验（包内 os/cpu 字段）拦下了显式跨架构安装，加 --force 重试')
    run('npm', [...base, '--force'])
  }

  // --no-save 不许动清单：动了说明 npm 换了写入策略，后面的「git status 干净」
  // 收尾也就不可信了。
  const dirty = capture('git', ['status', '--porcelain', 'package.json', 'package-lock.json']).trim()
  if (dirty) fail(`npm i --no-save 改了清单文件：\n${dirty}`)
  ok('package.json / package-lock.json 未被改动')

  // 只断言 x64 件在、且真是 x86_64。arm64 的兄弟目录此刻还在（npm 视它们为
  // sharp 的合法 optionalDep），打包前才删。
  const sharpNodeDir = join(REPO, 'node_modules', '@img', 'sharp-darwin-x64', 'lib')
  const nodeFile = readdirSync(sharpNodeDir).find((n) => n.endsWith('.node'))
  if (!nodeFile) fail('@img/sharp-darwin-x64/lib 下没有 .node')
  assertMachO(join(sharpNodeDir, nodeFile), 'x86_64')

  const vipsDir = join(REPO, 'node_modules', '@img', 'sharp-libvips-darwin-x64', 'lib')
  const dylib = readdirSync(vipsDir).find((n) => n.endsWith('.dylib'))
  if (!dylib) fail('@img/sharp-libvips-darwin-x64/lib 下没有 .dylib')
  assertMachO(join(vipsDir, dylib), 'x86_64')

  const sherpaNode = join(REPO, 'node_modules', 'sherpa-onnx-darwin-x64', 'sherpa-onnx.node')
  assertMachO(sherpaNode, 'x86_64')

  // 第 10 步的 ASR 冒烟要靠它 bundle 源码：缺了这一步要到跑冒烟才红（几分钟之后），
  // 这里提前把门关上。
  assertMachO(join(REPO, 'node_modules', '@esbuild', 'darwin-x64', 'bin', 'esbuild'), 'x86_64')
}

function prepareAsrEngine() {
  banner('3/12 生成 darwin-x64 ASR 引擎（resources/asr-engine/）')
  run(NODE, ['scripts/prepare-asr-engine.js', '--platform-arch', 'darwin-x64'])
  const dir = join(REPO, 'resources', 'asr-engine', 'darwin-x64')
  for (const f of ['sherpa-onnx.node', 'libonnxruntime.dylib', 'libsherpa-onnx-c-api.dylib', 'libsherpa-onnx-cxx-api.dylib']) {
    assertMachO(join(dir, f), 'x86_64')
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  if (manifest.platformArch !== 'darwin-x64') fail(`manifest.platformArch=${manifest.platformArch}，期望 darwin-x64`)
  ok(`manifest：v${manifest.version} (${manifest.platformArch})`)
}

function stageChromium() {
  banner('4/12 取 mac-x64 的 Chrome for Testing 并拷进 resources/chromium')
  mkdirSync(BROWSER_CACHE, { recursive: true })
  // 私有缓存目录（.cache/ 已 gitignore）：系统缓存里那份是 arm64，playwright 的
  // install 没有「按架构装」的开关，只有平台键覆写 —— 缓存目录也得分开。
  run(bin('playwright-core'), ['install', 'chromium'], { env: BROWSER_ENV })

  const exec = capture(NODE, ['-e', "process.stdout.write(require('playwright-core').chromium.executablePath())"], {
    env: BROWSER_ENV,
  }).trim()
  console.log(`  · executablePath = ${rel(exec)}`)
  if (!exec.includes('chrome-mac-x64')) fail(`executablePath 不是 mac-x64 包：${exec}（覆写没生效？）`)
  assertMachO(exec, 'x86_64')

  run(NODE, ['scripts/ensure-chromium.js'], { env: BROWSER_ENV })
  const markerFile = join(REPO, 'resources', 'chromium', '.source')
  if (!existsSync(markerFile)) fail('resources/chromium/.source 不存在 —— ensure-chromium 没拷成')
  const marker = readFileSync(markerFile, 'utf8').trim()
  // marker 必须同时带原始 flavor 名（架构）与 COPY_VERSION：带 flavor 名是
  // v3 的修复，没有它 arm64 ↔ x64 互切时本步会静默跳过（0.5.3 修的就是这个）。
  if (!marker.includes('@chrome-mac-x64@')) fail(`chromium marker 不是 x64 形态：${marker}`)
  if (!marker.endsWith('@v3')) fail(`chromium marker 的 COPY_VERSION 不是 3：${marker}`)
  ok(`chromium marker = ${marker}`)

  const packaged = join(REPO, 'resources', 'chromium', 'chrome-mac')
  assertExists(packaged, 'resources/chromium/chrome-mac')
  assertRelativeSymlinks(join(REPO, 'resources', 'chromium'))
  const bundled = findChromiumBinary(packaged)
  if (!bundled) fail('resources/chromium/chrome-mac 下找不到主二进制')
  assertMachO(bundled, 'x86_64')
}

function rebuildSqlite() {
  banner('5/12 重建 better-sqlite3 为 darwin-x64')
  // npm 包里自带的 bin/darwin-x64-130 预编译永远用不上：bindings 加载器只认
  // build/Release。所以必须真编译（--build-from-source 同时喂给 npm_config_ 环境
  // 变量与 CLI，prebuild-install 在两条调用路径上都会短路）。
  run(bin('electron-rebuild'), ['-f', '-a', 'x64', '-o', 'better-sqlite3', '--build-from-source'], {
    env: { npm_config_build_from_source: 'true' },
  })
  assertMachO(join(REPO, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), 'x86_64')
}

function dropHostSharp() {
  banner('6/12 删掉 arm64 的 sharp 平台包（asarUnpack 会整目录进包）')
  // asarUnpack 是 node_modules/@img/**/*，两套架构都会解包进 app.asar.unpacked：
  // Intel 机器上一份用不上的 14MB，且真 Intel runner 的树里没有它们 —— 为了
  // 「本地产物 === CI 产物」，这里删掉。恢复靠收尾的 npm ci。
  let dropped = 0
  for (const dir of ['sharp-darwin-arm64', 'sharp-libvips-darwin-arm64']) {
    const p = join(REPO, 'node_modules', '@img', dir)
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true })
      dropped++
    }
  }
  ok(dropped > 0 ? `已删 ${dropped} 个 arm64 平台包` : 'arm64 平台包本来就不在（npm 已 prune）')
}

function buildBundles() {
  banner('7/12 npm run build（esbuild + Vite + ensure-chromium + extension）')
  // 浏览器 env 必须进 npm run build：它内部还会跑一次 ensure-chromium，此时
  // 若没有覆写，executablePath() 指回 arm64 缓存，marker 对不上就会把刚拷好的
  // x64 浏览器换成 arm64 —— 静默，且我上面那条断言已经过了。
  run('npm', ['run', 'build'], { env: BROWSER_ENV })
  const marker = readFileSync(join(REPO, 'resources', 'chromium', '.source'), 'utf8').trim()
  if (!marker.includes('@chrome-mac-x64@')) fail(`npm run build 把 chromium 换掉了：${marker}`)
  ok('构建结束，chromium marker 仍是 x64 形态')
}

function signAdHoc(app) {
  capture('codesign', ['--force', '--deep', '--sign', '-', app])
  capture('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  const details = capture('codesign', ['-dv', '--verbose=2', app], { allowFail: true })
  if (!/Signature=(adhoc|Authority)/.test(details)) {
    fail(
      `签名验不过：\n${details
        .split('\n')
        .filter((l) => /Signature|Authority|TeamIdentifier/.test(l))
        .join('\n')}`,
    )
  }
  const sig = details.match(/Signature=(\S+)/)?.[1] ?? '?'
  ok(`ad-hoc 签名 + --verify --deep --strict 通过（Signature=${sig}）`)
}

function packageAppDir() {
  banner('8/12 electron-builder --mac --x64 --dir + 门禁 + 浏览器冒烟')
  // 整目录删：只删 .app 会把上一轮的 latest-mac.yml / dSYM 留在 dist/mac 里。
  rmSync(APP_OUT, { recursive: true, force: true })
  run(bin('electron-builder'), ['--mac', '--x64', '--dir', '--publish', 'never'], { env: BUILDER_ENV })
  if (!existsSync(APP)) fail(`打包没产出 ${rel(APP)}（--x64 的 appOutDir 应是 dist/mac）`)
  ok(rel(APP))
  assertMachO(join(APP, 'Contents', 'MacOS', 'PulseMind'), 'x86_64')

  // afterPack 已经跑过一遍（strip-lproj → prune → strip-ort → verify），这里
  // 再跑 --verify 是「那一刀真落下去了」的唯一证据：afterPack 抛异常会让构建红，
  // 但「脚本没接上」的表现是静默零收益。
  run(NODE, ['scripts/prune-packaged-assets.js', '--verify', '--app-out', APP_OUT, '--platform', 'darwin'])
  run(NODE, ['scripts/smoke-packed-chromium.js', '--app-out', APP_OUT, '--platform', 'darwin'])
}

function packageDmg() {
  banner('9/12 从已签名 app 压 dmg + 内检')
  rmSync(DMG, { force: true })
  rmSync(`${DMG}.blockmap`, { force: true })
  // 显式 --x64：CI 那步不带（runner 本身就是 x64），本机不带会按宿主 arm64 出包。
  run(bin('electron-builder'), ['--mac', '--x64', '--prepackaged', APP, '--publish', 'never'], { env: BUILDER_ENV })
  if (!existsSync(DMG)) fail(`没产出 ${rel(DMG)}`)
  ok(rel(DMG))

  run('hdiutil', ['verify', DMG])

  const mnt = join(REPO, '.cache', 'dmg-mnt')
  rmSync(mnt, { recursive: true, force: true })
  mkdirSync(mnt, { recursive: true })
  run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mnt, DMG])
  try {
    const inner = readdirSync(mnt)
      .filter((n) => n.endsWith('.app'))
      .map((n) => join(mnt, n))[0]
    if (!inner) fail('dmg 里没有 .app')
    const innerMain = join(inner, 'Contents', 'MacOS', 'PulseMind')
    assertMachO(innerMain, 'x86_64')
    const details = capture('codesign', ['-dv', '--verbose=2', inner], { allowFail: true })
    if (!/Signature=(adhoc|Authority)/.test(details)) fail('dmg 里的 app 签名丢了')
    ok('dmg 内 app：x86_64 + 签名在')
  } finally {
    if (!tryRun('hdiutil', ['detach', mnt, '-quiet'])) warn(`dmg 卸载失败，手动 hdiutil detach ${mnt}`)
  }
}

function smokePackaged() {
  banner('10/12 OCR / ASR / Rosetta 三条冒烟')
  // OCR 走 onnxruntime-web（纯 WASM），arch 中立 —— CI 也是普通 node 跑。
  run(NODE, ['scripts/smoke-packed-ocr.js', '--app-out', APP_OUT, '--platform', 'darwin', '--arch', 'x64'])

  // ASR 必须在**包内的 x64 二进制**里跑：它要证的是 native addon 与主进程同 ABI。
  // 裸 node 跑得到的是宿主 arm64 的加载结论，与本产物无关。
  const appBin = join(APP, 'Contents', 'MacOS', 'PulseMind')
  const runPackagedNode = (script, scriptArgs, label) => {
    const full = [script, ...scriptArgs]
    const base = { env: { ELECTRON_RUN_AS_NODE: '1' } }
    console.log(`  · ${label}`)
    if (CROSS) run('arch', ['-x86_64', appBin, ...full], base)
    else run(appBin, full, base)
  }

  const asrArgs = ['--app-out', APP_OUT, '--platform', 'darwin', '--arch', 'x64']
  if (MODEL_DIR) asrArgs.push('--model-dir', resolve(MODEL_DIR))
  if (WAV) asrArgs.push('--wav', resolve(WAV))
  if (!MODEL_DIR) warn('没给 --model-dir：ASR 冒烟只验「包内引擎被选中 + sha 门 + addon 加载」（模型不随包）')
  runPackagedNode('scripts/smoke-packed-asr.js', asrArgs, 'smoke-packed-asr（x64 Electron 运行时）')

  // Rosetta 探针是唯一「文件存在之外」的证据：真 require、真开库、真编码、
  // 真启动随包浏览器，四条原生件都在 x64 进程里过一遍。
  const probeArgs = ['--app', APP]
  const out = CROSS
    ? capture('arch', ['-x86_64', appBin, 'scripts/mac-x64-rosetta-probe.js', ...probeArgs], {
        env: { ELECTRON_RUN_AS_NODE: '1' },
        allowFail: true,
      })
    : capture(appBin, ['scripts/mac-x64-rosetta-probe.js', ...probeArgs], {
        env: { ELECTRON_RUN_AS_NODE: '1' },
        allowFail: true,
      })
  console.log(out.trimEnd())
  const line = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('mac-x64-rosetta-probe:'))
    .pop()
  const m = line?.match(/^mac-x64-rosetta-probe: (\d+)\/(\d+) checks passed$/)
  if (!m) fail('Rosetta 探针没有打印结果行')
  if (m[1] !== m[2]) fail(`Rosetta 探针有检查失败（${line}）`)
  ok(line)
  return line
}

function assertPackagedTree() {
  banner('11/12 包树断言（与 CI 的 "Assert packaged tree is usable" 同判据）')
  const res = join(APP, 'Contents', 'Resources')
  assertExists(join(res, 'app.asar'))
  for (const f of ['det.onnx', 'rec.onnx', 'cls.onnx', 'keys.txt']) assertExists(join(res, 'ocr-models', f))
  for (const f of ['ort.node.min.js', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
    assertExists(join(res, 'ort-web', f))
  }
  assertExists(join(res, 'asr', 'models.json'))
  assertExists(join(res, 'extension', 'manifest.json'))

  // onnxruntime-node 不该被带进包：OCR 走 ort-web，原生 ORT 会白背 300MB。
  if (existsSync(join(res, 'app.asar.unpacked', 'node_modules', 'onnxruntime-node'))) {
    fail('app.asar.unpacked 里有 onnxruntime-node（应为 ort-web）')
  }
  ok('无 app.asar.unpacked/node_modules/onnxruntime-node')

  // @img 只应剩 x64（arm64 那两份在第 6 步删了）；漏删就把 14MB 无用 dylib 带上 Intel。
  const imgUnpacked = join(res, 'app.asar.unpacked', 'node_modules', '@img')
  if (existsSync(imgUnpacked)) {
    const leaked = readdirSync(imgUnpacked).filter((n) => n.includes('darwin-arm64'))
    if (leaked.length) fail(`@img 里还有 arm64 包：${leaked.join(', ')}`)
  }
  ok('@img 无 arm64 残留')

  assertMachO(join(res, 'bin', 'darwin-x64', 'rg'), 'x86_64')
  for (const f of ['sherpa-onnx.node', 'libonnxruntime.dylib', 'libsherpa-onnx-c-api.dylib', 'libsherpa-onnx-cxx-api.dylib']) {
    assertMachO(join(res, 'asr-engine', 'darwin-x64', f), 'x86_64')
  }
  assertMachO(join(res, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), 'x86_64')

  const bundled = findChromiumBinary(join(res, 'chromium', 'chrome-mac'))
  if (!bundled) fail('包内 chromium/chrome-mac 下找不到主二进制')
  assertMachO(bundled, 'x86_64')
  assertRelativeSymlinks(join(res, 'chromium'))
}

function restore() {
  if (!treeDirty) return true
  if (flag('no-restore')) {
    warn('--no-restore：node_modules / resources 仍是 darwin-x64 形态')
    console.log('  · 复原：npm ci && npm run browsers:ensure && rm -rf resources/asr-engine/darwin-x64')
    return true
  }
  banner('12/12 恢复 arm64 构建树')
  try {
    run('npm', ['ci'])
    run(NODE, ['scripts/ensure-chromium.js'])
    rmSync(join(REPO, 'resources', 'asr-engine', 'darwin-x64'), { recursive: true, force: true })
    assertMachO(join(REPO, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), 'arm64')
    const marker = readFileSync(join(REPO, 'resources', 'chromium', '.source'), 'utf8').trim()
    if (!marker.includes('@chrome-mac-arm64@')) fail(`chromium marker 没回到 arm64：${marker}`)
    ok(`chromium marker = ${marker}`)
    if (!existsSync(join(REPO, 'resources', 'asr-engine', 'darwin-arm64', 'sherpa-onnx.node'))) {
      warn('resources/asr-engine/darwin-arm64 不在（本机本来没准备过？`node scripts/prepare-asr-engine.js` 可重建）')
    } else {
      ok('asr-engine/darwin-arm64 仍在')
    }
    const dirty = capture('git', ['status', '--porcelain']).trim()
    if (dirty) warn(`工作区仍有未提交改动（与本脚本无关，自行确认）：\n${dirty}`)
    treeDirty = false
    ok('恢复完成')
    return true
  } catch (e) {
    console.error(`  ✗ 恢复失败：${e.message}`)
    console.error('  · 手动复原：npm ci && npm run browsers:ensure && rm -rf resources/asr-engine/darwin-x64')
    return false
  }
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
let dmgInfo = null
let probeLine = null

function main() {
  console.log(`[build-mac-x64] repo=${REPO}`)
  console.log(`[build-mac-x64] host=${process.platform}/${process.arch} node=${process.version}`)
  guard()
  cleanInstall()
  if (CROSS) stagePlatformPackages()
  else warn('跳过平台包安装（宿主已是 x64，npm ci 装的即目标架构）')
  if (CROSS) prepareAsrEngine()
  else run(NODE, ['scripts/prepare-asr-engine.js', '--platform-arch', 'darwin-x64'])
  if (CROSS) stageChromium()
  else run(NODE, ['scripts/ensure-chromium.js'])
  if (CROSS) rebuildSqlite()
  else warn('跳过 better-sqlite3 重建（宿主已是 x64）')
  if (CROSS) dropHostSharp()
  else warn('跳过 @img arm64 删除（宿主已是 x64）')

  buildBundles()
  packageAppDir()
  signAdHoc(APP)
  packageDmg()
  probeLine = smokePackaged()
  assertPackagedTree()

  const size = statSync(DMG).size
  const sha = createHash('sha256').update(readFileSync(DMG)).digest('hex')
  dmgInfo = { size, sha }
  banner('产出')
  console.log(`  dmg   : ${rel(DMG)}  (${(size / 1024 / 1024).toFixed(1)} MB)`)
  console.log(`  sha256: ${sha}`)
  console.log(`  main  : ${rel(join(APP, 'Contents', 'MacOS', 'PulseMind'))} → x86_64`)
  console.log(`  probe : ${probeLine}`)
}

let exitCode = 0
try {
  main()
} catch (e) {
  if (e instanceof BuildError) {
    console.error(`\n✗ ${e.message}`)
  } else {
    console.error(`\n✗ 意外错误：${(e && e.stack) || e}`)
  }
  exitCode = 1
}
// finally 语义：失败路径也必须复原，否则这台机器上的 dev 直接坏掉。
if (!restore()) exitCode = 1
if (exitCode === 0 && dmgInfo) {
  console.log('\n（构建树已恢复为 arm64；dist/ 里的产物不受影响）')
}
process.exitCode = exitCode
