// V8 code cache bootstrap — emitted to out/main/index.js by scripts/build.js.
// Not a source file; this template is copied verbatim as the main entry.
//
// The main bundle is ONE ~2 MB file, so the cache hook has to exist BEFORE it
// loads. Node >= 22.8 has module.enableCompileCache(); Electron 34.5.8 ships
// Node 20.19, so fall back to a manual vm.Script cachedData loader. That
// loader compiles with `importModuleDynamically = USE_MAIN_CONTEXT_DEFAULT_LOADER`
// so dynamic import() keeps working (a bare vm.Script without it fails with
// ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING — v8-compile-cache's failure mode).
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const Module = require('node:module')

const bundlePath = path.join(__dirname, 'main.bundle.js')

function debug(message) {
  if (process.env.PULSEMIND_MAIN_V8_CACHE_DEBUG === '1') {
    process.stderr.write(`[main-v8-cache] ${message}\n`)
  }
}

function cacheFilePath() {
  let dir = process.env.PULSEMIND_MAIN_CACHE_DIR || ''
  if (!dir) {
    try {
      const electron = require('electron')
      if (electron && electron.app && typeof electron.app.getPath === 'function') {
        dir = path.join(electron.app.getPath('userData'), 'main-v8-cache')
      }
    } catch {
      /* plain Node / ELECTRON_RUN_AS_NODE: fall through to tmpdir */
    }
  }
  if (!dir) dir = path.join(os.tmpdir(), 'pulsemind-main-v8-cache')
  const key = crypto.createHash('sha256').update(bundlePath).digest('hex').slice(0, 16)
  return path.join(dir, `main-${process.versions.node}-${key}.v8cache`)
}

/** Write asynchronously so cache creation never extends the pre-paint path. */
function writeCacheAsync(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    return
  }
  const tmp = `${file}.${process.pid}.tmp`
  fs.promises
    .writeFile(tmp, data)
    .then(() => fs.promises.rename(tmp, file))
    .catch(() => fs.promises.rm(tmp, { force: true }).catch(() => {}))
}

function loadWithVmCache() {
  let source
  try {
    source = fs.readFileSync(bundlePath, 'utf8')
  } catch (err) {
    debug(`read failed, falling back to require: ${err instanceof Error ? err.message : String(err)}`)
    return require(bundlePath)
  }

  const wrapped = Module.wrap(source)
  let file = ''
  try {
    file = cacheFilePath()
  } catch {
    file = ''
  }
  let cached = null
  if (file) {
    try {
      cached = fs.readFileSync(file)
    } catch {
      cached = null
    }
  }

  const compileOptions = { filename: bundlePath }
  const defaultLoader =
    vm.constants && vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  if (defaultLoader !== undefined) {
    compileOptions.importModuleDynamically = defaultLoader
  }

  let script
  let rejected = false
  try {
    script = new vm.Script(wrapped, cached ? { ...compileOptions, cachedData: cached } : compileOptions)
    rejected = !!cached && script.cachedDataRejected === true
    debug(!cached ? 'miss' : rejected ? 'rejected' : 'hit')
  } catch (err) {
    if (!cached) throw err
    // Corrupt/truncated cache must never block startup — compile bare instead.
    cached = null
    debug('corrupt, recompiling without cache')
    script = new vm.Script(wrapped, compileOptions)
  }

  if (file && (!cached || rejected)) {
    try {
      writeCacheAsync(file, script.createCachedData())
    } catch (err) {
      debug(`createCachedData failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const mod = new Module(bundlePath, module.parent)
  mod.filename = bundlePath
  mod.paths = Module._nodeModulePaths(path.dirname(bundlePath))
  const req = Module.createRequire(bundlePath)
  Module._cache[bundlePath] = mod
  try {
    const wrapper = script.runInThisContext()
    wrapper.call(mod.exports, mod.exports, req, mod, bundlePath, path.dirname(bundlePath))
    mod.loaded = true
  } catch (err) {
    delete Module._cache[bundlePath]
    throw err
  }
  return mod.exports
}

let builtinCacheEnabled = false
if (process.env.PULSEMIND_FORCE_VM_CACHE !== '1') {
  try {
    if (typeof Module.enableCompileCache === 'function') {
      Module.enableCompileCache()
      builtinCacheEnabled = true
    }
  } catch {
    /* cache is optional — never block startup */
  }
}

if (builtinCacheEnabled) {
  debug('builtin enableCompileCache')
  require(bundlePath)
} else {
  loadWithVmCache()
}
