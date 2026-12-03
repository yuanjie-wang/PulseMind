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
import { runScriptCode, describeScriptCapabilities, SCRIPT_MAX_SLEEP_MS } from '../src/main/script/kernel'
import { tierOfTool } from '../src/renderer/src/agent/engine/tool-tiers'
import { SCRIPT_SKILL_PROMPT } from '../src/renderer/src/skills/built-in/script'

const root = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf-8')

type TestCtx = {
  noteWrite: (path: string, kind: 'created' | 'modified') => void
  emitImage: (img: { mime: string; base64: string }) => void
}
/** facade 测试辅助：builder 拿到 kernel 侧信道，按真 facade 的方式组装 agent。 */
const facade = (
  build: (ctx: TestCtx) => object,
  taps?: { writes?: Array<{ path: string; kind: string }>; images?: unknown[] },
) => ({
  create: (ctx: TestCtx) => {
    if (taps?.writes) { const inner = ctx.noteWrite; ctx.noteWrite = (p, k) => { taps.writes!.push({ path: p, kind: k }); inner(p, k) } }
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

  it('serialize 截断：超大返回值保留头部并标记 truncated', async () => {
    const r = await runScriptCode({ code: `return 'x'.repeat(300 * 1024)` }, facade(() => ({})))
    expect(r.truncated).toBe(true)
    expect(r.result.length).toBeLessThan(300 * 1024)
  })

  it('writes[] 与 emitImage 侧信道（facade 经 ctx 上报，kernel 收集）', async () => {
    const taps: { writes: Array<{ path: string; kind: string }>; images: unknown[] } = { writes: [], images: [] }
    const r = await runScriptCode(
      { code: `await agent.save('/tmp/a.txt'); emitImage({ mime: 'image/png', base64: 'AA==' }); return 'ok'` },
      facade((ctx) => ({ save: async (p: string) => ctx.noteWrite(p, 'created') }), taps),
    )
    expect(r.writes).toEqual([{ path: '/tmp/a.txt', kind: 'created' }])
    expect(r.images).toEqual([{ mime: 'image/png', base64: 'AA==' }])
    expect(taps.writes).toEqual(r.writes)
  })

  it('沙盒阴性：require / process / fs 不可用', async () => {
    const r = await runScriptCode({ code: `return [typeof require, typeof process, typeof globalThis.fs]` }, facade(() => ({})))
    expect(JSON.parse(r.result)).toEqual(['undefined', 'undefined', 'undefined'])
  })

  it('定时器教学：setTimeout 报错直接指到唯一合法等待原语', async () => {
    const r = await runScriptCode({ code: `setTimeout(() => {}, 5)` }, facade(() => ({})))
    expect(r.error).toContain('agent.sleep(ms)')
    expect(r.result).toBe('null')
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

describe('script kernel：常量与形态', () => {
  it('超时缺省 120s 上限 600s；sleep 封顶常量 30s', () => {
    const kernel = read('src/main/script/kernel.ts')
    expect(kernel).toContain('SCRIPT_DEFAULT_TIMEOUT_MS = 120_000')
    expect(kernel).toContain('SCRIPT_MAX_TIMEOUT_MS = 600_000')
    expect(SCRIPT_MAX_SLEEP_MS).toBe(30_000)
  })

  it('沙盒只注入 agent/emitImage/console，codeGeneration 关闭', () => {
    const kernel = read('src/main/script/kernel.ts')
    expect(kernel).toContain('codeGeneration: { strings: false, wasm: false }')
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
    expect(exec).toContain('this.fileChanges.note(w.path, w.kind)')
    expect(exec).toContain('await this.noteSourceEdits(r.writes.map((w) => w.path), text)')
    expect(exec).toContain('denyInstructionWrites: this.opts.spawnedToolset === true')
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

  it('shell.exec 是流式 API 的收集包装（svcExecuteCommand 回 processId，输出走 sink）', () => {
    const service = read('src/main/script/service.ts')
    expect(service).toContain('output: (_pid, _type, data) => { out += data }')
    expect(service).toContain('exit: (_pid, c, s) => { code = c; signal = s; resolve() }')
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
