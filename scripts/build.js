const { build } = require('esbuild')
const { copyFileSync, rmSync } = require('node:fs')
const pkg = require('../package.json')

/** Dependencies bundled inline into main rather than left in node_modules:
 *  - marked: ESM-only (require() throws ERR_REQUIRE_ESM)
 *  - highlight.js: docx-highlight imports only lib/core + 20 languages (~100KB
 *    minified inline vs ~2.7MB / ~200 files of all languages in app.asar). */
const BUNDLED_DEPS = new Set(['marked', 'highlight.js'])

/** Dependencies that must remain in node_modules at runtime (native modules, electron, etc.) */
const EXTERNAL = [
  'electron',
  ...Object.keys(pkg.dependencies || {}).filter((name) => !BUNDLED_DEPS.has(name))
]

/** Shared esbuild options for all Node-side targets (main, worker, preload) */
function nodeTarget(external) {
  return {
    bundle: true,
    minify: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external,
    tsconfig: 'tsconfig.node.json'
  }
}

async function main() {
  // Clean stale files (e.g. legacy tsc -b output) so app.asar only packs real bundles.
  for (const dir of ['out/main', 'out/preload', 'out/shared', 'out/preview-picker']) {
    rmSync(dir, { recursive: true, force: true })
  }

  // Main process
  await build({
    entryPoints: ['src/main/index.ts'],
    outdir: 'out/main',
    ...nodeTarget(EXTERNAL)
  })
  console.log('✓ Main process built → out/main/index.js')

  // Extraction worker (forked child process, separate entry)
  await build({
    entryPoints: ['src/main/storage/extractors/extract-worker.ts'],
    outdir: 'out/main',
    ...nodeTarget(EXTERNAL)
  })
  console.log('✓ Extract worker built → out/main/storage/extractors/extract-worker.js')

  // ASR inference worker (worker_threads, PLAN-voice-input §3.4) — sherpa-onnx
  // 推理离开主进程事件循环。加载器/模型管理在主 bundle 里，worker 只管推理。
  await build({
    entryPoints: ['src/main/services/asr-worker.ts'],
    outdir: 'out/main',
    ...nodeTarget(EXTERNAL)
  })
  console.log('✓ ASR worker built → out/main/asr-worker.js')

  // Preload script
  await build({
    entryPoints: ['src/preload/index.ts'],
    outdir: 'out/preload',
    ...nodeTarget(['electron'])
  })
  console.log('✓ Preload built        → out/preload/index.js')

  // docx→PDF conversion page — loaded by the hidden conversion window
  // (src/main/office-export/docx-to-pdf.ts) via file:// out/docx2pdf/index.html.
  // Browser target, IIFE: docx-preview is bundled INTO the page, so the main
  // process keeps no runtime docx-preview dependency and the page needs no
  // node_modules at all (it runs sandboxed from inside app.asar when packaged).
  await build({
    entryPoints: ['src/renderer/docx2pdf/index.ts'],
    outdir: 'out/docx2pdf',
    bundle: true,
    minify: true,
    platform: 'browser',
    target: 'chrome120',
    format: 'iife'
  })
  // The HTML is not an esbuild entry — copy it next to the bundle it names.
  copyFileSync('src/renderer/docx2pdf/index.html', 'out/docx2pdf/index.html')
  console.log('✓ docx2pdf page built  → out/docx2pdf/index.html')
}

main().catch((err) => {
  console.error('\n❌ Build failed:', (err instanceof Error ? err.message : String(err)).split('\n')[0])
  if (process.env.DEBUG) console.error(err)
  process.exit(1)
})
