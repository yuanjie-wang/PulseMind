#!/usr/bin/env node
// ── Image-input probe (PLAN-0.5.3 二) ──
//
// 真模型端到端：本地用 sharp 生成一张写着魔法词的 PNG，按两种 wire 形态
// （Anthropic native image block / OpenAI image_url data URL）发给
// ~/.pulsemind/settings.json 里的真实供应商×模型，断言回信认得出魔法词。
//
//   node scripts/probe-image-input.mjs [name-or-model-filter ...]
//
// 无过滤 = 每个 provider × model。密钥规则与 probe-byok-smoke 相同：
// ${ENV} 占位符从进程环境解析；`enc:` 密文应用外解不开，报 SKIPPED。
// 退出码：1 = 有 FAIL；0 = 只 WARN/SKIP；2 = 过滤无匹配（拼错不算绿）。
//
// 已知覆盖缺口（如实记录）：主进程侧 svcPrepareImageForModel（sharp 预处理/
// 缓存）走 Electron-ABI 依赖图，本探针不带它——尺寸上限规则由
// tests/image-content.test.ts 的源码扫描钉住，运行期真值以本探针的
// input_tokens 读数交叉印证（1568px 长边典型 1100–1600 tokens）。

import { homedir } from 'node:os'
import { join } from 'node:path'

const SETTINGS = join(homedir(), '.pulsemind', 'settings.json')
const TIMEOUT_MS = 90_000
const MAGIC = 'PM-IMG-PROBE-7391'

const filters = process.argv.slice(2)
const results = []
let failures = 0

function resolveKey(raw) {
  if (!raw) return { key: '', note: 'empty' }
  const m = raw.match(/^\$\{([A-Z0-9_]+)\}$/)
  if (m) {
    const v = process.env[m[1]]
    return v ? { key: v } : { key: '', note: `env ${m[1]} not set` }
  }
  if (raw.startsWith('enc:')) return { key: '', note: 'safeStorage-encrypted (decrypt needs the app)' }
  return { key: raw }
}

async function withTimeout(promise, what) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS) }),
    ])
  } finally { clearTimeout(timer) }
}

/** 生成一张 480×160 白底 PNG，黑体大字写着魔法词（SVG → sharp 光栅化）。 */
async function makeProbePng() {
  const mod = await import('sharp')
  const sharp = mod.default ?? mod
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160">
  <rect width="480" height="160" fill="#ffffff"/>
  <text x="24" y="96" font-family="Menlo, Consolas, monospace" font-size="36" font-weight="bold" fill="#111111">${MAGIC}</text>
</svg>`
  return sharp(Buffer.from(svg)).png().toBuffer()
}

const QUESTION = 'What exact alphanumeric code is written in this image? Reply with the code only.'

async function probeAnthropic(base, headers, model, pngB64) {
  const body = {
    model,
    // 推理模型的思考也吃输出预算（实测 deepseek-flash 64 全花在 thinking、
    // finish_reason=length、正文空）——给足余量让正文出得来。
    max_tokens: 512,
    stream: false,
    system: 'You are a vision smoke-test target. Follow the user instruction exactly.',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: QUESTION },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngB64 } },
      ],
    }],
  }
  const res = await fetch(base.replace(/\/$/, '') + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  const text = (json.content ?? []).map((b) => b.text ?? b.thinking ?? '').join('')
  return { text, input: json.usage?.input_tokens, finish: json.stop_reason }
}

async function probeOpenai(base, headers, model, pngB64) {
  const body = {
    model,
    max_tokens: 512,
    stream: false,
    messages: [
      { role: 'system', content: 'You are a vision smoke-test target. Follow the user instruction exactly.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: QUESTION },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${pngB64}` } },
        ],
      },
    ],
  }
  const res = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  const m = json.choices?.[0]?.message ?? {}
  const text = `${m.content ?? ''}\n${m.reasoning_content ?? ''}`
  return { text, input: json.usage?.prompt_tokens, finish: json.choices?.[0]?.finish_reason }
}

async function smoke(name, fmt, base, headers, model, pngB64) {
  const rows = []
  const probe = fmt === 'anthropic' ? probeAnthropic : probeOpenai
  try {
    const r = await withTimeout(probe(base, headers, model, pngB64), `${name} image`)
    const hit = r.text.toUpperCase().includes(MAGIC)
    rows.push(['image-e2e', hit ? 'PASS' : 'FAIL',
      hit ? `model read ${MAGIC} (in=${r.input ?? '?'} finish=${r.finish ?? '?'})` : `reply missed the code: ${r.text.slice(0, 80) || '(empty)'} (in=${r.input ?? '?'} finish=${r.finish ?? '?'})`])
    if (!hit) failures++
  } catch (e) {
    const msg = String(e.message)
    // 端点/路由本身不收图（编码网关的文本路由、text-only 部署）是模型属性，
    // 不是管线缺陷——归 UNSUPPORTED，不算门红（这类模型应在设置里关 vision）。
    // 我们管线的缺陷反而长这样：结构/JSON 类 400，或 200 却答不出码（FAIL）。
    if (/HTTP 400/i.test(msg) && /(invalid image|not support|unsupported|image or video|vision|multimodal)/i.test(msg)) {
      rows.push(['image-e2e', 'UNSUPPORTED', msg.slice(0, 140)])
    } else {
      rows.push(['image-e2e', 'FAIL', msg.slice(0, 140)])
      failures++
    }
  }
  return rows
}

async function main() {
  let settings
  try {
    settings = JSON.parse((await import('node:fs')).readFileSync(SETTINGS, 'utf-8'))
  } catch (e) {
    console.error(`cannot read ${SETTINGS}: ${e.message}`)
    process.exit(2)
  }
  const png = await makeProbePng()
  const pngB64 = png.toString('base64')
  console.log(`probe image: ${png.byteLength} bytes PNG, magic word ${MAGIC}`)

  for (const prov of settings.providers ?? []) {
    for (const model of prov.models ?? []) {
      const label = `${prov.name}/${model.name || model.model}`
      if (filters.length > 0 && !filters.some((f) => label.toLowerCase().includes(f.toLowerCase()) || (model.model ?? '').toLowerCase().includes(f.toLowerCase()))) continue
      const { key, note } = resolveKey(prov.apiKey)
      const auth = prov.apiFormat === 'anthropic' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` }
      const customHeaders = Object.entries(prov.headers ?? {})
        .filter(([k]) => k.toLowerCase() !== 'content-type')
        .map(([k, v]) => [k, resolveKey(v).key])
      const headers = { ...auth, ...Object.fromEntries(customHeaders) }
      console.log(`\n◆ ${label}  (${prov.apiFormat} → ${prov.baseURL})`)
      let rows
      if (!key) {
        rows = [['ALL', 'SKIP', note]]
      } else {
        rows = await smoke(label, prov.apiFormat, prov.baseURL, headers, model.model, pngB64)
      }
      for (const [what, verdict, detail] of rows) console.log(`  ${verdict.padEnd(5)} ${what.padEnd(10)} ${detail}`)
      results.push({ label, rows })
    }
  }

  console.log('\n── summary ──')
  for (const { label, rows } of results) {
    const bad = rows.filter(([, v]) => v === 'FAIL')
    console.log(`${bad.length > 0 ? '✗' : '✓'} ${label}${bad.length > 0 ? `  (${bad.map(([w]) => w).join(', ')})` : ''}`)
  }
  if (results.length === 0) {
    console.log('── 0 model(s) matched — nothing was probed. Check the filter arguments (or the providers/models list in settings.json). ──')
    process.exit(2)
  }
  process.exit(failures > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
