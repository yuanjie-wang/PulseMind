// OOPIF probe — real Electron `<webview>` + real Chromium + raw-CDP GuestPage.
//
// Wave 3 replaced Playwright's connectOverCDP (which never adopted pre-existing
// Electron frame targets) with our own raw-CDP client and flat auto-attach.
// That removes the old "adopted tab goes blind" defect, but the frame path
// still needs to be pinned on the real stack, because only the browser proves
// that Target.setAutoAttach replays an OOPIF that already exists when the
// WebSocket opens and that snapshot refs / clicks reach into the child frame.
//
// What this probe pins:
//   1. Adopted shape (the app's reconnect shape): a `<webview>` loads a page
//      with a cross-origin iframe BEFORE any CDP connection exists. A fresh
//      RawCdpBrowser + GuestPage then sees both frames, renders the child
//      frame in the AI snapshot with a frame-prefixed ref, clicks into it, and
//      missingFrameUrls() is empty (no blindness).
//   2. Reconnect: closing the pool and creating a new RawCdpBrowser/GuestPage
//      over the same guest again adopts the pre-existing OOPIF cleanly.
//   3. Heal path: when a page is proven blind (frames() misses the child),
//      healOopifBlindPage() really reloads it through GuestPage.reload() — the
//      Electron reload that keeps the webview + raw-CDP connection alive — and
//      full control (snapshot + frame click) returns.
//   4. Negative: a page with no cross-origin frames is not reloaded; its
//      sentinel survives healOopifBlindPage().
//
// Usage: node scripts/probe-appview-oopif.mjs
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundle = join(here, 'probe-appview-oopif.bundle.cjs')
if (!existsSync(join(here, '..', 'node_modules', '.bin', 'electron'))) {
  console.error('missing node_modules/.bin/electron — run npm install')
  process.exit(1)
}
await build({
  entryPoints: [join(here, 'probe-appview-oopif.body.mjs')],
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
