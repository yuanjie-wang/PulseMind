/**
 * 通用脚本执行模式（PLAN-code-mode，2026-11-28）钉子——内核层：
 *
 * kernel.ts 是 browser kernel 的兄弟内核（零回归面：browser kernel 不动）。
 * 这里用真 node:vm 驱动：async IIFE、wall-clock 超时、console 捕获、serialize
 * 截断、writes/emitImage 侧信道、错误教学 hint、空 code 活清单、member-guard
 * 菜单，以及**沙盒阴性**（require/process 不可用）。跨进程接线契约用源码
 * 扫描（house style）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runScriptCode, describeScriptCapabilities, dropVanishedScriptWrites, SCRIPT_MAX_SLEEP_MS, SCRIPT_RESULT_HEAD_TOKENS, clipToTokenBudget, roiFooter } from '../src/main/script/kernel'
import { estimateTextTokens } from '../src/renderer/src/agent/engine/context-estimate'
import { createScriptFacade, type ScriptServices } from '../src/main/script/facade'
import { tierOfTool } from '../src/renderer/src/agent/engine/tool-tiers'
import { SCRIPT_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/script'

const root = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf-8')

type TestCtx = {
  noteWrite: (path: string, kind: 'created' | 'modified', delta?: { added: number; removed: number }) => void
  emitImage: (img: { mime: string; base64: string }) => void
}
/** facade 测试辅助：builder 拿到 kernel 侧信道，按真 facade 的方式组装 agent。 */
const facade = (
  build: (ctx: TestCtx) => object,
  taps?: { writes?: Array<{ path: string; kind: string; delta?: { added: number; removed: number } }>; images?: unknown[] },
) => ({
  create: (ctx: TestCtx) => {
    if (taps?.writes) { const inner = ctx.noteWrite; ctx.noteWrite = (p, k, d) => { taps.writes!.push(d ? { path: p, kind: k, delta: d } : { path: p, kind: k }); inner(p, k, d) } }
    if (taps?.images) { const inner = ctx.emitImage; ctx.emitImage = (img) => { taps.images!.push(img); inner(img) } }
    return { agent: build(ctx) }
  },
})

describe('script kernel：真 vm 驱动', () => {
  it('顶层 await/return 可用，返回值序列化', async () => {
    const r = await runScriptCode({ code: 'const x = await Promise.resolve(41); return x + 1' }, facade(() => ({})))
    expect(r.error).toBeUndefined()
    expect(r.result).toBe('42')
  })

  it('console 捕获（多参数 join、对象 stringify）', async () => {
    const r = await runScriptCode({ code: `console.log('a', 1, { k: 'v' }); console.warn('warned'); return 'done'` }, facade(() => ({})))
    expect(r.console).toEqual(['a 1 {"k":"v"}', 'warned'])
    expect(r.result).toBe('done')
  })

  it('wall-clock 超时：永久 await 的脚本被拒并保留 console', async () => {
    const r = await runScriptCode({ code: `console.log('before'); await new Promise(() => {}); return 1`, timeoutMs: 1000 }, facade(() => ({})))
    expect(r.error).toContain('超时')
    expect(r.console).toEqual(['before'])
  }, 10_000)

  it('serialize 截断：超大返回值保留头部并标记 truncated，无 offload dep 时如实说落盘失败', async () => {
    const r = await runScriptCode({ code: `return 'x'.repeat(300 * 1024)` }, facade(() => ({})))
    expect(r.truncated).toBe(true)
    expect(r.result.length).toBeLessThan(300 * 1024)
    // 2026-12-27 offload 刀：marker 诚实（无 deps.offload 的旧桩形态 = 无法恢复，明说）
    expect(r.result).toContain('script 返回值超限截断')
    expect(r.result).toContain('scratch 落盘失败')
  })

  it('console 诚实帽：kernel 原样带全量 console，截断帽在渲染端 execScript（源扫描见 wiring 节）', async () => {
    const r = await runScriptCode({ code: `for (let i = 0; i < 25; i++) console.log('line ' + i); return 'done'` }, facade(() => ({})))
    expect(r.console).toHaveLength(25)
    expect(r.console[24]).toBe('line 24')
  })

  it('dropVanishedScriptWrites：脚本结束时已删除的写入不留在清单里，stat 抛错 fail-open', async () => {
    const writes = [
      { path: '/ws/gone.spec.js', kind: 'created' as const },
      { path: '/ws/kept.js', kind: 'modified' as const },
      { path: '/ws/flaky.js', kind: 'created' as const },
    ]
    const out = await dropVanishedScriptWrites(writes, async (p) => {
      if (p === '/ws/flaky.js') throw new Error('stat boom')
      return p !== '/ws/gone.spec.js'
    })
    expect(out).toEqual([
      { path: '/ws/kept.js', kind: 'modified' },
      { path: '/ws/flaky.js', kind: 'created' },
    ])
    expect(await dropVanishedScriptWrites([], async () => false)).toEqual([])
  })

  it('writes[] 与 emitImage 侧信道（facade 经 ctx 上报，kernel 收集）', async () => {
    const taps: { writes: Array<{ path: string; kind: string; delta?: { added: number; removed: number } }>; images: unknown[] } = { writes: [], images: [] }
    const r = await runScriptCode(
      { code: `await agent.save('/tmp/a.txt'); emitImage({ mime: 'image/png', base64: 'AA==' }); return 'ok'` },
      facade((ctx) => ({ save: async (p: string) => ctx.noteWrite(p, 'created', { added: 2, removed: 0 }) }), taps),
    )
    expect(r.writes).toEqual([{ path: '/tmp/a.txt', kind: 'created', delta: { added: 2, removed: 0 } }])
    expect(r.images).toEqual([{ mime: 'image/png', base64: 'AA==' }])
    expect(taps.writes).toEqual(r.writes)
  })

  it('reads[] 侧信道：真实 facade 的 workspace.read 经 ctx.noteRead 上报并去重，失败读取不记', async () => {
    const reads: string[] = []
    const services: ScriptServices = {
      readFile: async (p) => (p === '/ws/a' || p === '/ws/b' ? `text:${p}` : null),
      writeFile: async () => ({ success: true }),
      editFile: async () => ({ success: true, replacements: 1 }),
      listDir: async () => ({ entries: [] }),
      fileStat: async () => null,
      searchWorkspace: async () => ({ ok: true, lines: [] }),
      findFiles: async () => ({ ok: true, paths: [], truncated: false }),
      executeCommand: async () => '',
      executeBackground: async () => ({ pid: 1, processId: 'p1' }),
      execLogs: async () => null,
      execKill: async () => true,
      execList: async () => [],
      gitInvoke: async () => ({}),
      fetchText: async () => null,
      browserExecute: async () => ({ ok: true }),
      mcpListServers: () => [],
      mcpCallTool: async () => ({ success: true, result: {} }),
      workspaceDir: () => '/ws',
    }
    const r = await runScriptCode(
      { code: `await agent.workspace.read('/ws/a'); await agent.workspace.read('/ws/a'); await agent.workspace.read('/ws/b'); try { await agent.workspace.read('/ws/gone') } catch {} return 'ok'` },
      {
        create: (ctx) => createScriptFacade({
          scopeId: 'test',
          noteWrite: ctx.noteWrite,
          noteRead: (p) => { reads.push(p); ctx.noteRead(p) },
          emitImage: ctx.emitImage,
          services,
        }),
      },
    )
    expect(r.error).toBeUndefined()
    expect(r.result.startsWith('ok')).toBe(true)
    expect(r.reads).toEqual(['/ws/a', '/ws/b'])
    expect(reads).toEqual(['/ws/a', '/ws/a', '/ws/b'])
  })

  it('沙盒阴性：require / process / fs / Buffer 不可用', async () => {
    const r = await runScriptCode({ code: `return [typeof require, typeof process, typeof globalThis.fs, typeof Buffer]` }, facade(() => ({})))
    expect(JSON.parse(r.result)).toEqual(['undefined', 'undefined', 'undefined', 'undefined'])
  })

  it('定时器教学：setTimeout 报错直接指到唯一合法等待原语', async () => {
    const r = await runScriptCode({ code: `setTimeout(() => {}, 5)` }, facade(() => ({})))
    expect(r.error).toContain('agent.sleep(ms)')
    expect(r.result).toBe('null')
  })

  it('纯数据内置可用：UTF-8 字节数 / base64 编解码 / 深拷贝', async () => {
    const r = await runScriptCode(
      {
        code: `
          const s = '你好👋'
          const bytes = new TextEncoder().encode(s).length
          const back = new TextDecoder().decode(new TextEncoder().encode(s))
          const b64 = btoa('hi')
          return { bytes, back, b64, roundTrip: atob(b64), clone: structuredClone({ a: [1, 2] }).a.length }
        `,
      },
      facade(() => ({})),
    )
    expect(r.error).toBeUndefined()
    // 你(3) + 好(3) + 👋(4) = 10 —— agent.workspace.write 之后想回报字节数的那个场景
    expect(JSON.parse(r.result)).toEqual({ bytes: 10, back: '你好👋', b64: 'aGk=', roundTrip: 'hi', clone: 2 })
  })

  it('Buffer 教学：报错指到 TextEncoder / btoa，而不是一句裸的 is not defined', async () => {
    const r = await runScriptCode({ code: `return Buffer.byteLength('你好', 'utf8')` }, facade(() => ({})))
    expect(r.result).toBe('null')
    expect(r.error).toContain('Buffer is not defined')
    expect(r.error).toContain('new TextEncoder().encode(s).length')
    expect(r.error).toContain('btoa(str)')
  })

  // 2026-12-08 实报（browser use 同款）：await 落在非 async 回调里，编译期
  // SyntaxError 曾在 try 外裸抛到 IPC；现在编译也在 try 里，走教学 hint 通道。
  it('编译期 SyntaxError（await 在非 async 回调里）回带提示的 error，不再裸抛', async () => {
    const r = await runScriptCode({ code: `const t = [1].map((el) => { return await el })` }, facade(() => ({})))
    expect(r.result).toBe('null')
    expect(r.writes).toEqual([])
    expect(r.error).toContain('await is only valid in async functions')
    expect(r.error).toContain('async el')
    expect(r.error).toContain('for…of')
  })

  it('顶层 await 直接可用（wrapper 是 async IIFE）', async () => {
    const r = await runScriptCode({ code: `const v = await Promise.resolve(42); return v` }, facade(() => ({})))
    expect(r.error).toBeUndefined()
    expect(r.result).toContain('42')
  })

  it('不相关的未定义名原样返回（提示不泛化）', async () => {
    const r = await runScriptCode({ code: `return nopeVariable` }, facade(() => ({})))
    expect(r.error).toBe('ReferenceError: nopeVariable is not defined')
  })

  it('空 code = 活能力清单（walk 真实 facade，永不漂移）', async () => {
    const probeAgent = {
      workspace: { read: async () => '', write: async () => '', stats: 1 },
      shell: { exec: async () => '' },
    }
    const r = await runScriptCode({ code: '   ' }, facade(() => probeAgent))
    expect(r.result).toContain('agent.workspace.read()')
    expect(r.result).toContain('agent.workspace.write()')
    expect(r.result).toContain('agent.workspace.stats（字段）')
    expect(r.result).toContain('agent.shell.exec()')
    expect(r.result).toContain('agent.documentation()')
    expect(describeScriptCapabilities(probeAgent)).toBe(r.result)
  })

  it('脚本错误带 error、writes 保留', async () => {
    const taps: { writes: Array<{ path: string; kind: string }>; images: unknown[] } = { writes: [], images: [] }
    const r = await runScriptCode(
      { code: `await agent.save('/b.txt'); throw new Error('boom')` },
      facade((ctx) => ({ save: async (p: string) => ctx.noteWrite(p, 'created') }), taps),
    )
    expect(r.error).toContain('boom')
    expect(r.writes).toHaveLength(1)
  })
})

// ── 返回值超限自动落盘（2026-12-27）：全量序列化 → deps.offload 落 scratch →
// 在窗部分只留 token 预算内的头部 + 带路径的诚实 marker。 ────────────────────

describe('script kernel：超限返回值自动落盘', () => {
  const oversized = `return 'x'.repeat(300 * 1024)`

  it('offload dep 收到全量文本（非被砍残本），marker 带路径与 shown/total', async () => {
    let saved: string | null = null
    const r = await runScriptCode(
      { code: oversized },
      { create: () => ({ agent: {} }), offload: async (content) => { saved = content; return '/tmp/scratch/script_1.txt' } },
    )
    expect(r.truncated).toBe(true)
    expect(saved).toBe('x'.repeat(300 * 1024))
    expect(r.result).toContain('完整内容已存 /tmp/scratch/script_1.txt')
    expect(r.result).toContain('用 read 分页读回')
    // shown/total 诚实：total = 全量字符数
    expect(r.result).toContain(`字符 — 完整内容已存`)
  })

  it('在窗头部守 SCRIPT_RESULT_HEAD_TOKENS 预算（ASCII perChar=0.25 → 4×token 数）', async () => {
    const r = await runScriptCode(
      { code: oversized },
      { create: () => ({ agent: {} }), offload: async () => '/s.txt' },
    )
    const cutAt = r.result.indexOf('\n\n…[script 返回值超限截断')
    expect(cutAt).toBeGreaterThan(0)
    const head = r.result.slice(0, cutAt)
    expect(head.length).toBe(Math.floor(SCRIPT_RESULT_HEAD_TOKENS / 0.25))
  })

  it('offload 返 null → marker 如实降级（不给假路径）', async () => {
    const r = await runScriptCode(
      { code: oversized },
      { create: () => ({ agent: {} }), offload: async () => null },
    )
    expect(r.truncated).toBe(true)
    expect(r.result).toContain('scratch 落盘失败')
    expect(r.result).not.toContain('完整内容已存')
  })

  it('小额返回不调 offload、truncated false、结果原样', async () => {
    let calls = 0
    const r = await runScriptCode(
      { code: `return 'small'` },
      { create: () => ({ agent: {} }), offload: async () => { calls++; return '/s.txt' } },
    )
    expect(r.truncated).toBe(false)
    expect(r.result).toBe('small')
    expect(calls).toBe(0)
  })

  it('clipToTokenBudget：CJK perChar=1 → 头部字符数=token 预算；预算内原样返回', () => {
    const ascii = 'a'.repeat(10_000) // 2500 tokens < 2800 → 原样
    expect(clipToTokenBudget(ascii, SCRIPT_RESULT_HEAD_TOKENS)).toBe(ascii)
    const cjk = '你'.repeat(10_000) // 10000 tokens
    const clipped = clipToTokenBudget(cjk, 2800)
    expect(clipped).toHaveLength(2800)
    expect(estimateTextTokens(clipped)).toBeLessThanOrEqual(2800)
  })
})

describe('script kernel：常量与形态', () => {
  it('超时缺省 120s 上限 600s；sleep 封顶常量 30s', () => {
    const kernel = read('src/main/script/kernel.ts')
    expect(kernel).toContain('SCRIPT_DEFAULT_TIMEOUT_MS = 120_000')
    expect(kernel).toContain('SCRIPT_MAX_TIMEOUT_MS = 600_000')
    expect(SCRIPT_MAX_SLEEP_MS).toBe(30_000)
  })

  it('沙盒注入三个宿主对象 + 一组纯数据内置，codeGeneration 关闭', () => {
    const kernel = read('src/main/script/kernel.ts')
    expect(kernel).toContain('codeGeneration: { strings: false, wasm: false }')
    expect(kernel).toContain('...pureDataGlobals()')
    expect(kernel).toContain('agent: facade.agent')
    expect(kernel).toContain('console: { log: line, info: line, warn: line, error: line }')
  })
})

// ── 跨进程接线契约（源码扫描） ────────────────────────────────────────

describe('script wiring contract (source scans)', () => {
  it('审批档回落：script 不在任何 read/write 名单 → tierOfTool 回落 exec', () => {
    const tiers = read('src/renderer/src/agent/engine/tool-tiers.ts')
    // 阴性钉：script 不得进任何名单（exec 回落是审批设计的承重钉）
    expect(tiers).not.toContain("'script'")
    expect(tierOfTool('script')).toBe('exec')
  })

  it('execution-flow：approveTool 分支 + allowlist 常量键（不许落 shell 默认）', () => {
    const flow = read('src/renderer/src/agent/engine/execution-flow.ts')
    expect(flow).toContain("targetBlock.name === 'script'")
    expect(flow).toContain('execScript(targetBlock)')
    expect(flow).toContain("addExecAllowlist('script-mode')")
    expect(flow).toContain("if (t.name === 'script') return allowlist.includes('script-mode')")
    expect(flow).toContain("const key = t.name === 'script' ? 'script-mode'")
    // script 不是信任组成员——它必须可被 exec 档扣住（isSystemTool 行不含 script）
    const isSystemLine = flow.split('\n').find((l) => l.includes('const isSystemTool')) ?? ''
    expect(isSystemLine).not.toContain("'script'")
  })

  it('executor：execScript 存在，writes→台账+noteSourceEdits，denyInstructionWrites 随 spawnedToolset', () => {
    const exec = read('src/renderer/src/agent/tool-executors.ts')
    expect(exec).toContain('async execScript(t: ToolUseBlock)')
    expect(exec).toContain('this.fileChanges.note(w.path, w.kind, w.delta)')
    expect(exec).toContain("(+${w.delta.added} −${w.delta.removed})")
    expect(exec).toContain('await this.noteSourceEdits(r.writes.map((w) => w.path), text)')
    expect(exec).toContain("denyInstructionWrites: this.opts.sessionRole === 'subagent' || this.opts.spawnedToolset === true")
    expect(exec).toContain('this.readFilePaths.set(fp')
    expect(exec).toContain("if (t.name === 'script') {")
    expect(exec).toContain('await this.execScript(t)')
  })

  it('工具定义：always-on + 空 code 自检指引 + 自足速查（不再要求先 pick_skill）', () => {
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    expect(tools).toContain("name: 'script'")
    expect(tools).toContain('omit `code` to dump the live capability manifest')
    // always-on：工具块内无 availability 字段（gated 会藏进 pick_tool）
    const block = tools.slice(tools.indexOf("name: 'script'"), tools.indexOf("name: 'script'") + 2200)
    expect(block).not.toContain('availability')
    // 2026-11-29 刀2：核心 facade 内联进协议，首用零前置调用；
    // pick_skill 只剩高级形态入口（触发词与手册正文不变）。
    const manual = read('src/renderer/src/tools/tool-instructions.ts')
    expect(manual).toContain('agent.workspace.listDir')
    expect(manual).toContain('agent.workspace.write')
    expect(manual).toContain('agent.shell.exec')
    expect(manual).toContain('agent.sleep')
    expect(manual).toContain('REFUSED')
    expect(manual).toContain("pick_skill(name='script')")
    expect(manual).not.toContain('before the first script call')
    expect(block).not.toContain('before the first script call')
    // 2026-12-13 刀 3：recipes 教学摘出常驻面（实现仍在，documentation()/help 按需可达）
    expect(block).not.toContain('agent.recipes')
  })

  it('技能：script 手册住内置技能（triggers + systemPrompt + 无尾换行）', () => {
    const skills = read('src/renderer/src/skills/built-in-skills.ts')
    expect(skills).toContain("name: 'script'")
    expect(skills).toContain('SCRIPT_SKILL_PROMPT')
    expect(skills).toContain("'脚本', '批量', '批处理', '并行', 'code mode', 'script'")
    expect(SCRIPT_SKILL_PROMPT.endsWith('\n')).toBe(false)
    expect(SCRIPT_SKILL_PROMPT).toContain('agent.workspace')
    expect(SCRIPT_SKILL_PROMPT).toContain('agent.shell')
    expect(SCRIPT_SKILL_PROMPT).toContain('agent.mcp')
    // The core facade is a resident protocol; the skill only carries increments.
    expect(SCRIPT_SKILL_PROMPT).toContain('核心速查见常驻 script 手册')
  })

  it('facade：子代理拒写臂 + shell 重定向拦截在生产装配接线', () => {
    const facade = read('src/main/script/facade.ts')
    expect(facade).toContain('denyInstructionWrites')
    expect(facade).toContain('INSTRUCTION_REJECTION')
    expect(facade).toContain('shellWriteTrip')
    expect(facade).toContain('agent.browsers')
    const service = read('src/main/script/service.ts')
    expect(service).toContain('isProjectInstructionsPath')
    expect(service).toContain('detectShellFileWrite')
    expect(service).toContain('denyInstructionWrites: payload.denyInstructionWrites === true')
    // 2027-01-02：写清单按脚本结算时的磁盘现状收口（写临时 spec 后 rm 不再留幽灵行）
    expect(service).toContain('dropVanishedScriptWrites(out.writes')
    expect(service).toContain('(await svcFileStat(path)) !== null')
  })

  it('MCP 域（2026-12-02，A 整卡覆盖）：service 直连 serverManager，密钥不进沙盒，审批卡与文本同源', () => {
    const facade = read('src/main/script/facade.ts')
    expect(facade).toContain("'agent.mcp'")
    expect(facade).toContain('mcpListServers')
    expect(facade).toContain('mcpCallTool')
    const service = read('src/main/script/service.ts')
    expect(service).toContain("import { serverManager } from '../mcp/MCPServerManager'")
    expect(service).toContain('serverManager.listServers()')
    expect(service).toContain('serverManager.callTool(serverId, toolName, args)')
    // config（可能带 headers/密钥）绝不下发沙盒
    expect(service).not.toContain('config: srv.config')
    expect(read('src/main/script/documentation.ts')).toContain('## agent.mcp (lookup)')
    expect(read('src/renderer/src/tools/tool-instructions.ts')).toContain('agent.mcp.listServers')
    expect(read('src/renderer/src/tools/built-in-tools.ts')).toContain('agent.mcp')
    // 审批卡：只有 script 卡、只列 requireApproval 且已连接的服务器
    const area = read('src/renderer/src/components/chat/ApprovalArea.tsx')
    expect(area).toContain('data-script-mcp-notice')
    expect(area).toContain("block.name === 'script'")
    expect(area).toContain('s.config.requireApproval === true')
    expect(area).toContain("s.status === 'connected'")
    expect(area).toContain("t('commandCard.scriptMcpNotice'")
    for (const loc of ['zh', 'en']) {
      expect(read(`src/renderer/src/i18n/locales/${loc}.ts`)).toContain('scriptMcpNotice')
    }
  })

  it('IPC 三层 + main-host 旁路', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("SCRIPT_RUN_CODE: 'script:run-code'")
    expect(read('src/main/ipc/script.handler.ts')).toContain('IPC_CHANNELS.SCRIPT_RUN_CODE')
    expect(read('src/main/ipc/index.ts')).toContain('registerScriptHandlers()')
    expect(read('src/preload/index.ts')).toContain('scriptRunCode')
    expect(read('src/shared/types/electron-bridge.ts')).toContain('scriptRunCode')
    const host = read('src/main/agent/main-host.ts')
    expect(host).toContain('scriptRunCode')
    expect(host).toContain("runScript({ code, timeoutMs: opts?.timeoutMs, scopeId: opts?.conversationId || 'unscoped'")
    expect(read('src/renderer/src/agent/host/types.ts')).toContain("'scriptRunCode',")
  })

  it('shell.exec 是流式 API 的收集包装（svcExecuteCommand 回 processId，输出走 sink）；cwd 尾行走 facade 纯函数', () => {
    const service = read('src/main/script/service.ts')
    expect(service).toContain('output: (_pid, _type, data) => { out += data }')
    // 2026-12-27 cwd 回显：exit sink 第 4 参不再丢弃，组装走 facade 的纯 formatter
    expect(service).toContain('exit: (_pid, c, s, cwdEnd) => { code = c; signal = s; cwdAfter = cwdEnd; resolve() }')
    expect(service).toContain('return formatScriptShellOutput(out, { code, signal, errMsg, cwdAfter })')
    const facadeSrc = read('src/main/script/facade.ts')
    expect(facadeSrc).toContain('export function formatScriptShellOutput')
    expect(facadeSrc).toContain('`\\n[cwd: ${r.cwdAfter}]`')
  })

  it('超限落盘在生产装配接线：service 直写 joinDataPath(tmp/trunc)，不走 svcWriteFile', () => {
    const service = read('src/main/script/service.ts')
    expect(service).toContain('offload: async (content) => {')
    expect(service).toContain("joinDataPath('tmp', 'trunc'")
    expect(service).toContain('script_${Date.now()}_${randomUUID().slice(0, 8)}.txt')
    expect(service).toContain('await mkdir(dirname(file), { recursive: true })')
    // scratch dump 的纪律：svcWriteFile 会记审计行、抢路径锁、经 captureTaskBaseline
    // 污染回合预览基线——offload 臂内不许出现它
    const offloadBlock = service.slice(service.indexOf('offload: async'), service.indexOf('create: (ctx) =>'))
    expect(offloadBlock).not.toContain('svcWriteFile')
  })

  it('console 诚实帽：execScript 20 行截断带丢弃计数（script/browser 两 kernel 同刀）', () => {
    const exec = read('src/renderer/src/agent/tool-executors.ts')
    expect(exec).toContain('…[console: 还有 ${dropped} 行未显示]')
  })

  it('documentation：cwd 回显与超限自动落盘两处新语义进手册', () => {
    const docs = read('src/main/script/documentation.ts')
    expect(docs).toContain('[cwd: <dir>]')
    expect(docs).toContain('auto-saved to a scratch file')
  })

  it('ScriptCard：源码折叠（CommandCard 分支）+ i18n 标签', () => {
    const card = read('src/renderer/src/components/terminal/CommandCard.tsx')
    expect(card).toContain("block.name === 'script'")
    expect(card).toContain('<ScriptCard')
    expect(card).toContain("from '../common/CodeHighlight'")
    const summary = read('src/renderer/src/components/chat/tool-summary.ts')
    expect(summary).toContain("'script',")
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain("script: '运行脚本'")
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain("script: 'Run script'")
  })
})

// ── ROI 脚注（2026-12-08 首用成功率刀 3）：opCount → 结果尾部的一行——让
// 「打包省了多少往返」可见，ops=1 如实告知单步更省。 ──────────────────────
const scriptServices: ScriptServices = {
  readFile: async (p: string) => `t:${p}`,
  writeFile: async () => ({ success: true }),
  editFile: async () => ({ success: true, replacements: 1 }),
  listDir: async () => ({ entries: [] }),
  fileStat: async () => null,
  searchWorkspace: async () => ({ ok: true, lines: [] }),
  findFiles: async () => ({ ok: true, paths: [], truncated: false }),
  executeCommand: async () => '',
  executeBackground: async () => ({ pid: 1, processId: 'p1' }),
  execLogs: async () => null,
  execKill: async () => true,
  execList: async () => [],
  gitInvoke: async () => ({}),
  fetchText: async () => null,
  browserExecute: async () => ({ ok: true }),
  mcpListServers: () => [],
  mcpCallTool: async () => ({ success: true, result: {} }),
  workspaceDir: () => '/ws',
}
const createFacadeWithCounts = () =>
  createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: scriptServices })

describe('ROI 脚注（ops → 结果尾部）', () => {
  it('ops≥2 → 省 N-1；ops=1 → 单步提示；ops=0 → 不注', async () => {
    expect(roiFooter(0)).toBe('')
    expect(roiFooter(1)).toContain('单步任务直接用原子工具')
    expect(roiFooter(3)).toContain('1 次调用完成 3 个操作（省 2 次独立工具往返）')
    const r2 = await runScriptCode({ code: 'return 1' }, { create: () => ({ agent: {}, opCount: () => 3 }) })
    expect(r2.result).toBe('1\n\n[script] 1 次调用完成 3 个操作（省 2 次独立工具往返）——同类批量/编排任务继续用 script。')
    const r1 = await runScriptCode({ code: 'return 1' }, { create: () => ({ agent: {}, opCount: () => 1 }) })
    expect(r1.result).toContain('[script] 本次只执行了 1 个操作')
    const r0 = await runScriptCode({ code: 'return 1' }, { create: () => ({ agent: {} }) })
    expect(r0.result).toBe('1')
  })

  it('截断不吞脚注（footer 在 serialize 之后追加）；错误路径不注', async () => {
    const rt = await runScriptCode({ code: `return 'x'.repeat(300 * 1024)` }, { create: () => ({ agent: {}, opCount: () => 2 }) })
    expect(rt.truncated).toBe(true)
    expect(rt.result.endsWith('[script] 1 次调用完成 2 个操作（省 1 次独立工具往返）——同类批量/编排任务继续用 script。')).toBe(true)
    const re = await runScriptCode({ code: `await new Promise(() => {})`, timeoutMs: 1000 }, { create: () => ({ agent: {}, opCount: () => 5 }) })
    expect(re.error).toBeDefined()
    expect(re.result).not.toContain('[script]')
  }, 10_000)

  it('空 code 活清单点名 help 与 recipes 成员（真实 facade 的 walk 自动列出；教学句不再常驻，2026-12-13）', async () => {
    const r = await runScriptCode({ code: '' }, { create: () => createFacadeWithCounts() })
    expect(r.result).toContain('agent.help')
    expect(r.result).toContain('agent.recipes')
    expect(r.result).not.toContain("help('recipes')") // 按需通道只剩 documentation()/help 本身
  })

  it('真 facade 链路：脚本里的每次 agent.* 调用都计数并落 ROI 脚注', async () => {
    const f = createFacadeWithCounts()
    const r = await runScriptCode(
      { code: `await agent.workspace.read('/ws/a'); await agent.workspace.read('/ws/b'); return 'ok'` },
      { create: () => f },
    )
    expect(r.result).toBe('ok\n\n[script] 1 次调用完成 2 个操作（省 1 次独立工具往返）——同类批量/编排任务继续用 script。')
    expect(f.opCount()).toBe(2)
  })
})
