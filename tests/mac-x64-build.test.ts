/**
 * mac x64 本地交叉构建的源码契约钉子（0.5.3 交付风险 ④）。
 *
 * 背景：`.github/workflows/build-mac-x64.yml` 在真 Intel runner（macos-15-intel）
 * 上出包，那条链是对的但不可在本机复现；arm64 宿主照 AGENTS.md 的手工配方做，
 * 九步里任何一步漏掉都得到「文件都在、装到 Intel 上就崩」的 dmg。本组钉三件事：
 *
 *   1. ensure-chromium 的 `.source` marker 带架构 —— 这是缺陷 ③ 的唯一修法。
 *      v2 的 tag `chrome-mac@chromium-1243@v2` 在 arm64/x64 两种 CFT 上完全相同，
 *      互切时脚本认定「已是最新」直接跳过，包里的浏览器就是错架构的；
 *   2. `scripts/build-mac-x64.mjs` 的十二个阶段与 CI 阶梯逐级对应，且每一处
 *      容易漏掉的约束（清单一条命令装齐、--no-save 后 git status 干净、
 *      build_from_source、npm run build 也要带浏览器 env、显式 --x64、
 *      treeDirty 先于 npm ci）都在代码里而不是只写在注释里；
 *   3. 收尾必须把宿主恢复成 arm64（否则本机 `npm run dev` 直接坏掉），
 *      Rosetta 探针的结论行格式与 build 脚本的解析正则同源。
 *
 * 真跑一遍产包不在单测范围内（要 8–15 分钟 + Rosetta + 网络），证据形态是
 * scripts/build-mac-x64.mjs 的产物日志；这里只钉源码，与既有 probe 脚本 /
 * workflow 断言的既有分工一致。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')

const ENSURE = read('scripts', 'ensure-chromium.js')
const BUILD = read('scripts', 'build-mac-x64.mjs')
const PROBE = read('scripts', 'mac-x64-rosetta-probe.js')
const GITIGNORE = read('.gitignore')
const WORKFLOW = read('.github', 'workflows', 'build-mac-x64.yml')

/** `src` 里 needle 的位置；缺失即断言失败 —— 用来钉「A 必须在 B 之前」。 */
function at(src: string, needle: string): number {
  const i = src.indexOf(needle)
  expect(i, `missing: ${needle}`).toBeGreaterThan(-1)
  return i
}

describe('ensure-chromium marker is architecture-aware (缺陷 ③ 的修法)', () => {
  it('bumps COPY_VERSION to 3 so stale v2 markers are refreshed', () => {
    // 老缓存里躺着 `chrome-mac@chromium-1243@v2`；不换版本号，第一次跑新脚本
    // 也会因为 marker 文本相同而跳过。
    expect(ENSURE).toContain('const COPY_VERSION = 3')
  })

  it('knows both mac flavors (chrome-mac-x64 was missing until 2026-11-07)', () => {
    expect(ENSURE).toContain("'chrome-mac-arm64',")
    expect(ENSURE).toContain("'chrome-mac-x64',")
  })

  it('writes the raw flavor dir into the tag, not just the normalized name', () => {
    // 原始 flavor（chrome-mac-x64 / chrome-mac-arm64）是唯一区分架构的信息：
    // 两者归一化后同为 chrome-mac，revision 也同为 chromium-1243。
    expect(ENSURE).toContain('const sourceTag = `${normalized}@${basename(dir)}@${basename(dirname(dir))}@v${COPY_VERSION}`')
  })

  it('does not regress to the arch-blind tag form', () => {
    // 旧形态 `${normalized}@${basename(dirname(dir))}@v${COPY_VERSION}`：没有
    // `${basename(dir)}@` 这一段，arm64 与 x64 的 tag 逐字节相同。
    expect(ENSURE).not.toContain('`${normalized}@${basename(dirname(dir))}@v${COPY_VERSION}`')
  })

  it('keeps verbatimSymlinks (absolute links → codesign --deep refuses the bundle)', () => {
    expect(ENSURE).toContain('verbatimSymlinks: true')
  })

  it('still never exits non-zero (missing Chromium only means system fallback)', () => {
    expect(ENSURE).not.toContain('process.exit(1)')
  })
})

describe('build-mac-x64 ladders the twelve stages in CI order', () => {
  it('runs guard first, then stages 1/12 … 12/12 in ascending order', () => {
    let prev = at(BUILD, "banner('环境守卫')")
    for (let i = 1; i <= 12; i++) {
      const cur = at(BUILD, `banner('${i}/12 `)
      expect(cur, `stage ${i}/12 out of order`).toBeGreaterThan(prev)
      prev = cur
    }
  })

  it('aborts on Rosetta absence before touching the tree', () => {
    // Rosetta 是 x64 包在本机能被验证的前提；缺了还继续跑，只会得到一棵
    // 改成 x64 的树 + 一个无从验证的 dmg。
    const guardAt = at(BUILD, 'arch -x86_64 /usr/bin/uname -m')
    expect(BUILD).toContain('softwareupdate --install-rosetta')
    expect(guardAt).toBeLessThan(at(BUILD, "run('npm', ['ci'])"))
  })

  it('keeps the tree marked dirty before npm ci runs (failure path restores)', () => {
    // npm ci 先删 node_modules 再重装：中途失败留下的是一棵残缺的树。treeDirty
    // 若在 run 之后置位，脚本会以「树没被改过」退出，下一次 npm run dev 才发现
    // 依赖没了（2026-11-29 首次真跑就踩到了）。
    const ciAt = at(BUILD, "run('npm', ['ci'])")
    const dirtyAt = BUILD.lastIndexOf('treeDirty = true', ciAt)
    expect(dirtyAt).toBeGreaterThan(-1)
    expect(ciAt).toBeGreaterThan(dirtyAt)
    // 两者之间除了注释与空行不应有其他语句 —— 也就是置位紧贴 run。
    const between = BUILD.slice(dirtyAt, ciAt)
    expect(between).not.toMatch(/^\s{2}(?!\/\/)\S/gm)
  })
})

describe('platform packages: one npm call, versions from the real dependency declarations', () => {
  it('installs all four darwin-x64 packages in a single --no-save command', () => {
    // 分开跑会互相 prune：后一条把前一条当 extraneous 清掉，最后只剩最后一个包。
    expect(BUILD).toContain("const base = ['i', '--no-save', '--ignore-scripts', ...specs]")
    expect(BUILD).toContain('`@img/sharp-darwin-x64@${sharpOpt}`')
    expect(BUILD).toContain('`@img/sharp-libvips-darwin-x64@${sharpVipsOpt}`')
    expect(BUILD).toContain('`sherpa-onnx-darwin-x64@${sherpaOpt}`')
    // esbuild 是第 10 步冒烟的工具，不是产品运行时件：包内 x64 Electron 里 bundle
    // TS 时按 process.arch 找 @esbuild/darwin-x64，宿主只有 arm64 那份就当场抛
    // "You installed esbuild for another platform"（2026-11-29 首次全链路实跑红点）。
    expect(BUILD).toContain('`@esbuild/darwin-x64@${esbuildOpt}`')
  })

  it('reads versions from each package’s own optionalDependencies', () => {
    // 写死版本会在 sharp / sherpa 升级时静默装错版本；optionalDependencies 是
    // 上游唯一声明「平台包该是什么版本」的地方。
    expect(BUILD).toContain("readOptionalDeps('sharp', '@img/sharp-darwin-x64')")
    expect(BUILD).toContain("readOptionalDeps('sharp', '@img/sharp-libvips-darwin-x64')")
    expect(BUILD).toContain("readOptionalDeps('sherpa-onnx-node', 'sherpa-onnx-darwin-x64')")
    // esbuild 的平台包版本必须精确等于已装 esbuild（0.21.5 的 main.js 按
    // `<platform>-<arch>` 找同名包）；esbuild 的 optionalDependencies 正好钉着
    // 这个精确版本，所以走同一条读法，不另写死。
    expect(BUILD).toContain("readOptionalDeps('esbuild', '@esbuild/darwin-x64')")
    expect(BUILD).toContain('.optionalDependencies?.[key]')
  })

  it('--ignore-scripts is load-bearing (root postinstall rebuilds natives for arm64)', () => {
    expect(BUILD).toContain('--ignore-scripts')
    expect(BUILD).toContain('install-app-deps')
  })

  it('asserts npm --no-save left both manifests untouched', () => {
    expect(BUILD).toContain("capture('git', ['status', '--porcelain', 'package.json', 'package-lock.json'])")
    expect(BUILD).toContain('npm i --no-save 改了清单文件')
  })

  it('verifies each staged platform binary is really x86_64', () => {
    expect(BUILD).toContain("assertMachO(join(sharpNodeDir, nodeFile), 'x86_64')")
    expect(BUILD).toContain("assertMachO(join(vipsDir, dylib), 'x86_64')")
    expect(BUILD).toContain("assertMachO(sherpaNode, 'x86_64')")
    // 门要提前关：缺它要到第 10 步（几分钟后）才在冒烟里红。
    expect(BUILD).toContain("assertMachO(join(REPO, 'node_modules', '@esbuild', 'darwin-x64', 'bin', 'esbuild'), 'x86_64')")
  })
})

describe('ASR engine and Chromium are staged for the target arch, not the host', () => {
  it('passes --platform-arch darwin-x64 (the CI runner is Intel, this host is not)', () => {
    // CI 里直接 `node scripts/prepare-asr-engine.js`（runner 本身就是 darwin-x64）；
    // 本地交叉构建必须显式点名，否则生成的是宿主 arm64 引擎。
    expect(BUILD).toContain("'scripts/prepare-asr-engine.js', '--platform-arch', 'darwin-x64'")
    expect(WORKFLOW).toContain('node scripts/prepare-asr-engine.js')
  })

  it('asserts all four engine Mach-O files plus manifest.platformArch', () => {
    for (const f of ['sherpa-onnx.node', 'libonnxruntime.dylib', 'libsherpa-onnx-c-api.dylib', 'libsherpa-onnx-cxx-api.dylib']) {
      expect(BUILD).toContain(f)
    }
    expect(BUILD).toContain("manifest.platformArch !== 'darwin-x64'")
  })

  it('uses a private PLAYWRIGHT_BROWSERS_PATH plus the mac14 platform override', () => {
    // 系统缓存里那份是 arm64，playwright install 没有按架构装包的开关 —— 平台键
    // 覆写（mac14 = mac x64 那一格）与缓存目录必须成对出现。
    expect(BUILD).toContain('PLAYWRIGHT_BROWSERS_PATH: BROWSER_CACHE')
    expect(BUILD).toContain("PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: 'mac14'")
    expect(BUILD).toContain("PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: '1'")
    expect(BUILD).toContain("join(REPO, '.cache', 'ms-playwright')")
  })

  it('re-asserts the marker after `npm run build` (it re-runs ensure-chromium)', () => {
    // npm run build 链末会再跑一次 ensure-chromium；不带 BROWSER_ENV 时
    // executablePath() 指回 arm64 缓存，marker 对不上就把刚拷好的 x64 浏览器
    // 换成 arm64 —— 静默，且前一步的断言已经过了。
    const buildAt = at(BUILD, "run('npm', ['run', 'build'], { env: BROWSER_ENV })")
    const reassertAt = at(BUILD, 'npm run build 把 chromium 换掉了')
    expect(reassertAt).toBeGreaterThan(buildAt)
  })

  it('asserts the staged marker carries @chrome-mac-x64@ and @v3', () => {
    expect(BUILD).toContain("if (!marker.includes('@chrome-mac-x64@'))")
    expect(BUILD).toContain("if (!marker.endsWith('@v3'))")
  })

  it('gates absolute symlinks in resources/chromium (codesign would reject them)', () => {
    expect(BUILD).toContain("assertRelativeSymlinks(join(REPO, 'resources', 'chromium'))")
    // CI 里同一个门是 find -lname '/*'（/bin/bash 3.2 上 case 写在 $() 里会坏）。
    expect(WORKFLOW).toContain("find resources/chromium -type l -lname '/*'")
  })

  it('finds the bundled binary via ManagedBackend’s candidate list, not a size heuristic', () => {
    // mac 上 `Contents/MacOS/Google Chrome for Testing` 只是 ~26–52KB 的启动壳，
    // 真代码在 Frameworks 里；旧的 `st.size > 1_000_000` 门把「拷贝成功」误判成
    // 「找不到主二进制」（2026-11-29 第 4 步实锤：前三道门全绿、只有这道红）。
    expect(BUILD).toContain("join(root, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')")
    expect(BUILD).toContain("join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium')")
    expect(BUILD).not.toContain('st.size > 1_000_000')
    expect(BUILD).toContain('st.size > 10_000')
    // 候选顺序必须与产品侧一致，否则 build 验的不是 ManagedBackend 会启动的那个文件。
    const managed = read('src', 'main', 'browser', 'backends', 'ManagedBackend.ts')
    expect(managed).toContain("'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'")
    expect(managed).toContain("'Chromium.app', 'Contents', 'MacOS', 'Chromium'")
  })
})

describe('native rebuild and packaging flags', () => {
  it('rebuilds better-sqlite3 from source for x64, overriding the arm64 prebuild', () => {
    // npm 包里自带的 bin/darwin-x64-130 预编译永远用不上：bindings 加载器只认
    // build/Release。--build-from-source 与 npm_config_build_from_source 两条
    // 调用路径都要给（prebuild-install 在两者之一都会短路）。
    expect(BUILD).toContain("['-f', '-a', 'x64', '-o', 'better-sqlite3', '--build-from-source']")
    expect(BUILD).toContain("env: { npm_config_build_from_source: 'true' }")
  })

  it('drops both arm64 @img platform packages before electron-builder', () => {
    // asarUnpack 是 node_modules/@img/**/*：留在树里就整份进包（Intel 用不上）。
    // 真 Intel runner 的树里本来没有它们 —— 删掉是为了本地产物 === CI 产物。
    expect(BUILD).toContain("for (const dir of ['sharp-darwin-arm64', 'sharp-libvips-darwin-arm64'])")
  })

  it('never signs with a real certificate', () => {
    expect(BUILD).toContain("const BUILDER_ENV = { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }")
    expect(WORKFLOW).toContain("CSC_IDENTITY_AUTO_DISCOVERY: 'false'")
  })

  it('passes explicit --x64 to both electron-builder invocations', () => {
    // CI 的 runner 本身就是 x64，不带默认对；arm64 宿主不带就按宿主出 arm64。
    expect(BUILD).toContain("['--mac', '--x64', '--dir', '--publish', 'never']")
    expect(BUILD).toContain("['--mac', '--x64', '--prepackaged', APP, '--publish', 'never']")
  })

  it('signs before dmg packing and re-checks arch+signature inside the mounted dmg', () => {
    const signAt = at(BUILD, "['--force', '--deep', '--sign', '-', app]")
    const dmgAt = at(BUILD, "'--prepackaged'")
    expect(dmgAt).toBeGreaterThan(signAt)
    expect(BUILD).toContain('dmg 里的 app 签名丢了')
    expect(BUILD).toContain("assertMachO(innerMain, 'x86_64')")
  })

  it('runs afterPack gates and the packed-Chromium smoke against dist/mac', () => {
    expect(BUILD).toContain("'scripts/prune-packaged-assets.js', '--verify', '--app-out', APP_OUT, '--platform', 'darwin'")
    expect(BUILD).toContain("'scripts/smoke-packed-chromium.js', '--app-out', APP_OUT, '--platform', 'darwin'")
  })
})

describe('Rosetta probe is the actual proof, wired through the packaged binary', () => {
  it('runs the probe under arch -x86_64 with the packaged Electron binary', () => {
    expect(BUILD).toContain("capture('arch', ['-x86_64', appBin, 'scripts/mac-x64-rosetta-probe.js'")
    expect(BUILD).toContain("env: { ELECTRON_RUN_AS_NODE: '1' }")
  })

  it('parses the probe verdict line and fails on any failed check', () => {
    expect(BUILD).toContain('/^mac-x64-rosetta-probe: (\\d+)\\/(\\d+) checks passed$/')
    expect(BUILD).toContain('m[1] !== m[2]')
  })

  it('probe prints exactly the line the build script parses', () => {
    expect(PROBE).toContain('mac-x64-rosetta-probe: ${passed}/${results.length} checks passed')
  })

  it('probe requires its deps from app.asar so the verdict is about the packaged tree', () => {
    // 从仓库 node_modules 里 require 得到的是宿主 arm64 的加载结论，与本产物无关。
    expect(PROBE).toContain("const ASAR_MODULES = join(RES, 'app.asar', 'node_modules')")
    expect(PROBE).toContain("req(join(ASAR_MODULES, 'better-sqlite3'))")
    expect(PROBE).toContain("req(join(ASAR_MODULES, 'sharp'))")
    expect(PROBE).toContain("req(join(ASAR_MODULES, 'playwright-core'))")
  })

  it('probe covers all four native pieces plus the runtime arch itself', () => {
    expect(PROBE).toContain("if (process.arch !== 'x64')")
    expect(PROBE).toContain("join(RES, 'asr-engine', 'darwin-x64')")
    expect(PROBE).toContain("join(RES, 'chromium', 'chrome-mac'")
    expect(PROBE).toContain("if (text !== '42')")
  })

  it('both script files exist on disk (a renamed/removed probe breaks the build)', () => {
    expect(existsSync(join(REPO, 'scripts', 'build-mac-x64.mjs'))).toBe(true)
    expect(existsSync(join(REPO, 'scripts', 'mac-x64-rosetta-probe.js'))).toBe(true)
  })
})

describe('restore arm puts the host back on arm64', () => {
  it('skips nothing: npm ci, ensure-chromium, drop darwin-x64 engine', () => {
    const restoreStart = at(BUILD, "banner('12/12 恢复 arm64 构建树')")
    const tail = BUILD.slice(restoreStart)
    expect(tail).toContain("run('npm', ['ci'])")
    expect(tail).toContain("run(NODE, ['scripts/ensure-chromium.js'])")
    expect(tail).toContain("rmSync(join(REPO, 'resources', 'asr-engine', 'darwin-x64')")
  })

  it('verifies the restored tree is arm64 and the marker flipped back', () => {
    expect(BUILD).toContain("'better_sqlite3.node'), 'arm64'")
    expect(BUILD).toContain("if (!marker.includes('@chrome-mac-arm64@'))")
  })

  it('failure path still restores and prints the manual recipe', () => {
    // restore 在 main 的 finally 之外由出口码驱动：任何阶段抛错后都必须走到。
    expect(BUILD).toContain('if (!restore()) exitCode = 1')
    expect(BUILD).toContain('npm ci && npm run browsers:ensure && rm -rf resources/asr-engine/darwin-x64')
  })
})

describe('repo and CI wiring', () => {
  it('.cache/ is gitignored (private Playwright cache, cross-arch dmg mount point)', () => {
    expect(GITIGNORE).toContain('/.cache/')
  })

  it('CI still runs on a real Intel runner with the x86_64 gates intact', () => {
    expect(WORKFLOW).toContain('runs-on: macos-15-intel')
    expect(WORKFLOW).toContain('EXPECT_MACHO: x86_64')
    expect(WORKFLOW).toContain('Assert native modules target Electron+darwin-x64')
    expect(WORKFLOW).toContain('Assert packaged tree is usable')
    expect(WORKFLOW).toContain('PulseMind-mac-x64-dmg')
  })
})
