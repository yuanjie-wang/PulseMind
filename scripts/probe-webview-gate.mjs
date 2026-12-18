// `<webview>` attach gate probe — real Electron + real Chromium + the shipped
// `src/main/browser/webview-gate.ts`.
//
// The unit tests pin the pure rejection matrix against a fake event object.
// This probe keeps the matrix honest on the actual Electron 33 event shape:
// a marked main window / marked secondary window attach allowed guests; an
// unmarked host, a foreign-origin host, a non-blank src, a non-pane partition
// and non-whitelisted webpreferences are all rejected before a guest exists;
// allowed guests have preload stripped and the sandboxed posture forced; and
// every guest is born with the default-deny window-open handler (allowpopups
// without a handler would open a native BrowserWindow and bypass the gate).
//
// Usage: node scripts/probe-webview-gate.mjs
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundle = join(here, 'probe-webview-gate.bundle.cjs')
if (!existsSync(join(here, '..', 'node_modules', '.bin', 'electron'))) {
  console.error('missing node_modules/.bin/electron — run npm install')
  process.exit(1)
}
await build({
  entryPoints: [join(here, 'probe-webview-gate.body.mjs')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
})
const cleanup = () => rmSync(bundle, { force: true })
process.once('exit', cleanup)

const electron = join(here, '..', 'node_modules', '.bin', 'electron')
const proc = spawn(electron, [bundle], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
})
let out = ''
proc.stdout.on('data', (d) => {
  out += d.toString()
  process.stdout.write(d)
})
proc.stderr.on('data', (d) => process.stderr.write(d))
const code = await new Promise((resolve) => proc.on('exit', resolve))
cleanup()
process.exit(code ?? (out.includes('PASS:') ? 0 : 1))
