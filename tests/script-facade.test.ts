/**
 * script facade 钉子（PLAN-code-mode）：纯模块 + 注入 services，vitest 直驱。
 * 覆盖：workspace 读写改的 noteWrite/kind 判定与失败臂、shell 重定向拦截、
 * 子代理拒写臂、workspaceDir 缺省臂、git 透传、browsers 组合、documentation
 * 分级。生产装配（真实 svc*）由 probe-script-mode 端到端覆盖。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createScriptFacade, formatScriptShellOutput, type ScriptFacade, type ScriptServices } from '../src/main/script/facade'
import { runScriptCode } from '../src/main/script/kernel'
import { SCRIPT_SIGNATURES } from '../src/main/script/signatures'

function baseServices(overrides?: Partial<ScriptServices>): ScriptServices {
  return {
    readFile: async () => null,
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
    ...overrides,
  }
}

function build(services: ScriptServices, opts?: { denyInstructionWrites?: boolean; writes?: Array<{ path: string; kind: 'created' | 'modified'; delta?: { added: number; removed: number } }>; reads?: string[] }) {
  const facade = createScriptFacade({
    scopeId: 'test',
    noteWrite: (path, kind, delta) => opts?.writes?.push(delta ? { path, kind, delta } : { path, kind }),
    noteRead: (path) => opts?.reads?.push(path),
    emitImage: () => {},
    denyInstructionWrites: opts?.denyInstructionWrites,
    services,
  })
  return facade.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
}

describe('agent.workspace', () => {
  it('write：不存在 → created；已存在 → modified；成功才 noteWrite', async () => {
    const writes: Array<{ path: string; kind: 'created' | 'modified'; delta?: { added: number; removed: number } }> = []
    let exists = false
    const agent = build(baseServices({
      fileStat: async () => (exists ? { size: 1, birthtime: '', mtime: '', isDirectory: false } : null),
      writeFile: async () => { exists = true; return { success: true } },
    }), { writes })
    const w = agent.workspace.write('/ws/a.txt', 'x') as Promise<{ kind: string }>
    await expect(w).resolves.toEqual({ path: '/ws/a.txt', kind: 'created' })
    const w2 = (await agent.workspace.write('/ws/a.txt', 'y')) as { kind: string }
    expect(w2.kind).toBe('modified')
    expect(writes).toEqual([
      { path: '/ws/a.txt', kind: 'created', delta: { added: 1, removed: 0 } },
      // 覆盖已有文件：旧内容未读，delta 缺席 = 不可计（与直接 write 同口径）
      { path: '/ws/a.txt', kind: 'modified' },
    ])
  })

  it('write 失败 → throw 且不 noteWrite', async () => {
    const writes: unknown[] = []
    const agent = build(baseServices({ writeFile: async () => ({ success: false, error: 'Write blocked by sandbox' }) }), { writes })
    await expect(agent.workspace.write('/x', 'y')).rejects.toThrow('Write blocked by sandbox')
    expect(writes).toHaveLength(0)
  })

  it('append 写入带全加行 delta，尾换行不算一行', async () => {
    const writes: Array<{ path: string; kind: 'created' | 'modified'; delta?: { added: number; removed: number } }> = []
    const agent = build(baseServices({
      fileStat: async () => ({ size: 1, birthtime: '', mtime: '', isDirectory: false }),
      writeFile: async () => ({ success: true }),
    }), { writes })
    await agent.workspace.write('/ws/a.txt', 'line1\nline2\n', { append: true })
    expect(writes).toEqual([
      { path: '/ws/a.txt', kind: 'modified', delta: { added: 2, removed: 0 } },
    ])
  })

  it('read 缺失 → 诚实报错；命中返回文本；成功读取记 noteRead、失败不记', async () => {
    const reads: string[] = []
    const agent = build(baseServices({ readFile: async (p) => (p === '/ws/ok.txt' ? 'text' : null) }), { reads })
    await expect(agent.workspace.read('/ws/gone.txt')).rejects.toThrow('无法读取')
    expect(reads).toEqual([])
    await expect(agent.workspace.read('/ws/ok.txt')).resolves.toBe('text')
    expect(reads).toEqual(['/ws/ok.txt'])
  })

  it('edit 成功 → noteWrite modified；失败 → throw', async () => {
    const writes: Array<{ path: string; kind: 'created' | 'modified'; delta?: { added: number; removed: number } }> = []
    const agent = build(baseServices({
      editFile: async (input) => (input.oldStr === 'hit' ? { success: true, replacements: 2 } : { success: false, error: 'not found' }),
    }), { writes })
    const r = (await agent.workspace.edit('/ws/a.txt', 'hit', 'new')) as { replacements: number }
    expect(r.replacements).toBe(2)
    // old 'hit' 1 行 × 2 次 → new 'new' 1 行 × 2 次（与直接 edit 的 countTextLines 口径一致）
    expect(writes).toEqual([
      { path: '/ws/a.txt', kind: 'modified', delta: { added: 2, removed: 2 } },
    ])
    await expect(agent.workspace.edit('/ws/a.txt', 'miss', 'new')).rejects.toThrow('not found')
    expect(writes).toHaveLength(1)
  })

  it('无会话工作区时，缺省路径的方法诚实报错', async () => {
    const agent = build(baseServices({ workspaceDir: () => undefined }))
    await expect(agent.workspace.listDir()).rejects.toThrow('当前无会话工作区')
    await expect(agent.git.status()).rejects.toThrow('当前无会话工作区')
  })
})

describe('agent.shell', () => {
  it('重定向写文件被拦（与 exec 工具同款规则），命令不落服务', async () => {
    let executed = ''
    const agent = build(baseServices({
      executeCommand: async (command) => { executed = command; return 'out' },
      shellWriteTrip: (c) => (c.includes('>') ? '>' : null),
    }))
    await expect(agent.shell.exec('echo x > /ws/a.txt')).rejects.toThrow('agent.workspace.write')
    expect(executed).toBe('')
    await expect(agent.shell.exec('echo ok')).resolves.toBe('out')
  })

  it('background 同拦；logs/kill/list 透传', async () => {
    let executed = ''
    const agent = build(baseServices({
      executeBackground: async (command) => { executed = command; return { pid: 7, processId: 'p7' } },
      execLogs: async (pid) => `log-${pid}`,
      execKill: async (pid) => pid === 7,
      shellWriteTrip: (c) => (c.includes('tee') ? 'tee' : null),
    }))
    await expect(agent.shell.background('echo x | tee /ws/a.txt')).rejects.toThrow('agent.workspace.write')
    const bg = (await agent.shell.background('npm test')) as { pid: number }
    expect(bg.pid).toBe(7)
    expect(executed).toBe('npm test')
    expect(await agent.shell.logs(7)).toBe('log-7')
    expect(await agent.shell.kill(7)).toBe(true)
  })
})

describe('子代理拒写臂', () => {
  const services = baseServices({
    workspaceDir: () => '/ws',
    isInstructionPath: (p) => p === '/ws/AGENTS.md',
  })

  it('denyInstructionWrites=true：AGENTS.md 的 write/edit 拒绝', async () => {
    const agent = build(services, { denyInstructionWrites: true })
    await expect(agent.workspace.write('/ws/AGENTS.md', 'x')).rejects.toThrow('子代理无权修改项目指令文件')
    await expect(agent.workspace.edit('/ws/AGENTS.md', 'a', 'b')).rejects.toThrow('子代理无权修改项目指令文件')
    // 普通路径照常
    await expect(agent.workspace.write('/ws/ok.txt', 'x')).resolves.toBeTruthy()
  })

  it('不带旗标（主代理）：AGENTS.md 照常可写（2026-11-19 裁定）', async () => {
    const agent = build(services)
    await expect(agent.workspace.write('/ws/AGENTS.md', 'x')).resolves.toBeTruthy()
  })
})

describe('agent.git / browsers / documentation', () => {
  it('git 缺省 cwd 从会话工作区解析', async () => {
    const seen: unknown[] = []
    const agent = build(baseServices({ gitInvoke: async (a) => { seen.push(a); return {} } }))
    await agent.git.status()
    await agent.git.diff('/other', { statOnly: true })
    expect(seen).toEqual([
      { action: 'status', cwd: '/ws' },
      { action: 'diff', cwd: '/other', files: undefined, staged: undefined, statOnly: true },
    ])
  })

  it('browsers 组合：完整浏览器面挂到 agent.browsers', async () => {
    const agent = build(baseServices({
      browserExecute: async () => ({ ok: true, value: { descriptor: { id: 'managed', type: 'managed', capabilities: { browser: [], tab: [] } } } }),
    }))
    const browsers = agent.browsers as Record<string, unknown>
    expect(typeof browsers.open).toBe('function')
    expect(typeof (browsers.tabs as Record<string, unknown>).list).toBe('function')
    expect(typeof browsers.documentation).toBe('function')
  })

  it('documentation 分级：included 随全量，lookup 点名取，未知报错', async () => {
    const agent = build(baseServices())
    const full = (await agent.documentation()) as string
    expect(full).toContain('## Script sandbox overview')
    expect(full).toContain('## Safety boundaries')
    expect(full).toContain('agent.documentation.get')
    const list = (await (agent.documentation as unknown as { list: () => Promise<Array<{ name: string }>> }).list()) as Array<{ name: string }>
    expect(list.map((d) => d.name)).toContain('patterns')
    const patterns = (await (agent.documentation as unknown as { get: (n: string) => Promise<string> }).get('patterns')) as string
    expect(patterns).toContain('Batch transform')
    await expect((agent.documentation as unknown as { get: (n: string) => Promise<string> }).get('nope')).rejects.toThrow('文档不存在')
  })

  it('sleep 封顶（挂钟观察——3ms 输入与 30s 封顶都即时返回，这里只验形状）', async () => {
    const agent = build(baseServices())
    const t0 = Date.now()
    await agent.sleep(3)
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})

describe('agent.mcp（2026-12-02，A 整卡覆盖）', () => {
  const servers = [
    {
      id: 's1',
      name: 'files',
      status: 'connected',
      requireApproval: true,
      tools: [{ name: 'read', description: 'Read a file' }],
    },
  ]

  it('listServers 直出注入的清单（只含 id/name/status/requireApproval/tools，config 不下发）', async () => {
    const agent = build(baseServices({ mcpListServers: () => servers }))
    await expect(agent.mcp.listServers()).resolves.toEqual(servers)
  })

  it('call 成功 → 解开 result（裸 result 而非 {success} 信封）；args 缺省补 {}', async () => {
    const calls: unknown[][] = []
    const agent = build(baseServices({
      mcpCallTool: async (serverId, toolName, args) => {
        calls.push([serverId, toolName, args])
        return { success: true, result: { content: [{ type: 'text', text: 'hi' }] } }
      },
    }))
    await expect(agent.mcp.call('s1', 'echo')).resolves.toEqual({ content: [{ type: 'text', text: 'hi' }] })
    expect(calls).toEqual([['s1', 'echo', {}]])
    await agent.mcp.call('s1', 'echo', { a: 1 })
    expect(calls[1]).toEqual(['s1', 'echo', { a: 1 }])
  })

  it('call 失败 → throw 服务端 error；error 缺席 → 默认文案带 serverId/toolName', async () => {
    const agent = build(baseServices({
      mcpCallTool: async (serverId) =>
        serverId === 's2' ? { success: false, error: 'MCP server s2 未连接' } : { success: false },
    }))
    await expect(agent.mcp.call('s2', 'echo')).rejects.toThrow('MCP server s2 未连接')
    await expect(agent.mcp.call('s3', 'boom')).rejects.toThrow('MCP 调用失败：s3 / boom')
  })

  it('未知成员报菜单——agent.mcp 只有 listServers / call', async () => {
    const facade = createScriptFacade({
      scopeId: 'test',
      noteWrite: () => {},
      emitImage: () => {},
      services: baseServices(),
    })
    const r = await runScriptCode(
      { code: `try { await agent.mcp.callx('s1', 'x') } catch (e) { return String(e.message) }` },
      { create: () => facade },
    )
    expect(r.result).toContain('未知成员 agent.mcp.callx')
    expect(r.result).toContain('agent.mcp 可用：listServers / call（方法）')
  })

  it('documentation：mcp lookup 手册在册，included 概览点名 agent.mcp', async () => {
    const agent = build(baseServices())
    const doc = agent.documentation as unknown as {
      list: () => Promise<Array<{ name: string; mode: string }>>
      get: (n: string) => Promise<string>
    }
    expect((await doc.list()).map((d) => d.name)).toContain('mcp')
    const body = await doc.get('mcp')
    expect(body).toContain('## agent.mcp (lookup)')
    expect(body).toContain('requireApproval')
    expect(await (agent.documentation() as Promise<string>)).toContain('agent.workspace / agent.shell / agent.git / agent.http / agent.mcp')
  })
})

describe('script facade in the real vm（真 guard 链）', () => {
  it('未知成员报菜单——「未知成员 agent.workspace.readx。可用：read / write / …」', async () => {
    const facade = createScriptFacade({
      scopeId: 'test',
      noteWrite: () => {},
      emitImage: () => {},
      services: baseServices(),
    })
    const r = await runScriptCode(
      { code: `try { await agent.workspace.readx('/a') } catch (e) { return String(e.message) }` },
      { create: () => facade },
    )
    expect(r.result).toContain('未知成员 agent.workspace.readx')
    expect(r.result).toContain('agent.workspace 可用：')
    expect(r.result).toContain('read / write / edit / listDir / stat / searchContent / findFiles（方法）')
  })
})

describe('workspace 扩展面（2026-11-29 去 shell 化随刀）', () => {
  it('findFiles：命中直出 + truncated 透传；失败抛 error', async () => {
    const agent = build(baseServices({
      findFiles: async () => ({ ok: true, paths: ['/ws/a.ts', '/ws/b.ts'], truncated: true }),
    }))
    const r = (await agent.workspace.findFiles({ pattern: '*.ts' })) as { paths: string[]; truncated: boolean }
    expect(r).toEqual({ paths: ['/ws/a.ts', '/ws/b.ts'], truncated: true })

    const failing = build(baseServices({
      findFiles: async () => ({ ok: false, error: '搜索目录不存在' }),
    }))
    await expect(failing.workspace.findFiles({ dir: '/nope' })).rejects.toThrow('搜索目录不存在')
  })

  it('searchContent 扩参（regex/include/exclude/context/outputMode）与 edit 的 contextAfter 直通', async () => {
    let captured: Record<string, unknown> | null = null
    const agent = build(baseServices({
      searchWorkspace: async (i) => { captured = i as Record<string, unknown>; return { ok: true, lines: [] } },
      editFile: async () => ({ success: true, replacements: 1, contextAfter: { startLine: 3, text: 'a\nb' } }),
    }))
    await agent.workspace.searchContent('x', { regex: true, include: ['*.ts'], exclude: ['*.spec.ts'], context: 2, outputMode: 'count', maxResults: 7 })
    expect(captured).toMatchObject({
      query: 'x', dir: '/ws', regex: true, include: ['*.ts'], exclude: ['*.spec.ts'], context: 2, outputMode: 'count', maxResults: 7,
    })
    // 显式 dir 不走 workspaceDir 缺省臂
    await agent.workspace.searchContent('y', { dir: '/elsewhere' })
    expect(captured).toMatchObject({ query: 'y', dir: '/elsewhere' })
    const r = (await agent.workspace.edit('/ws/a.txt', 'x', 'y')) as { contextAfter?: { startLine: number } }
    expect(r.contextAfter?.startLine).toBe(3)
  })

  it('searchContent：成功返回 { lines, truncated }；!ok 抛错（与 findFiles/read/write/edit 对齐）', async () => {
    const okAgent = build(baseServices({
      searchWorkspace: async () => ({ ok: true, lines: ['/ws/a.ts:1:hi'], truncated: true }),
    }))
    await expect(okAgent.workspace.searchContent('hi')).resolves.toEqual({ lines: ['/ws/a.ts:1:hi'], truncated: true })

    const badAgent = build(baseServices({
      searchWorkspace: async () => ({ ok: false, error: 'regex parse error' }),
    }))
    await expect(badAgent.workspace.searchContent('(')).rejects.toThrow('regex parse error')

    const noMsgAgent = build(baseServices({
      searchWorkspace: async () => ({ ok: false }),
    }))
    await expect(noMsgAgent.workspace.searchContent('x')).rejects.toThrow('搜索失败：/ws')
  })
})

// ── telemetry / help / recipes（2026-12-08 首用成功率刀 4）──
// 模型不用 script 的病根是「盲写失败一次就永久回避」：这一组钉住让首用必胜
// 的三件事——调用计数喂 ROI 脚注、TypeError 贴签名教学、help()/recipes 把
// 盲写降成填参。漂移钉 walk 真实 facade：加方法不进签名表即红。

type FacadeAgent = Record<string, unknown>

describe('telemetry：opCount 与 TypeError 教学', () => {
  it('opCount：facade 调用计数；documentation/help/sleep 不计', async () => {
    const f: ScriptFacade = createScriptFacade({
      scopeId: 'test',
      noteWrite: () => {},
      emitImage: () => {},
      services: baseServices({ readFile: async (p) => (p === '/ws/a' ? 'x' : null) }),
    })
    const agent = f.agent as FacadeAgent
    const ws = agent.workspace as Record<string, (...a: unknown[]) => Promise<unknown>>
    await ws.read('/ws/a')
    await ws.read('/ws/a')
    await (agent.mcp as Record<string, (...a: unknown[]) => Promise<unknown>>).listServers()
    expect(f.opCount()).toBe(3)
    await (agent.documentation as (...a: unknown[]) => Promise<unknown>)()
    await (agent.help as (p?: string) => Promise<string>)('workspace')
    await (agent.sleep as (ms: number) => Promise<void>)(1)
    expect(f.opCount()).toBe(3)
  })

  it('未知成员菜单穿透 telemetry 外层（guard 链不受代理影响）', async () => {
    const f: ScriptFacade = createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: baseServices() })
    const ws = (f.agent as FacadeAgent).workspace as Record<string, unknown>
    try {
      void ws.nope
      throw new Error('should have thrown')
    } catch (e) {
      expect((e as Error).message).toContain('未知成员 agent.workspace.nope')
    }
  })

  it('TypeError 教学：实参形状错 → 报错带 [签名] 与 [例]；逻辑 Error 原样', async () => {
    const f: ScriptFacade = createScriptFacade({
      scopeId: 'test',
      noteWrite: () => {},
      emitImage: () => {},
      services: baseServices({
        writeFile: async () => { throw new TypeError('Cannot read properties of undefined') },
      }),
    })
    const ws = (f.agent as FacadeAgent).workspace as Record<string, (...a: unknown[]) => Promise<unknown>>
    const err = await ws.write('/ws/a.txt', 'x').catch((e: Error) => e)
    expect((err as Error).message).toContain('[签名] agent.workspace.write(path, content, { append? }?)')
    expect((err as Error).message).toContain('[例]')
    // 逻辑失败（Error）不贴签名——原始报错更有价值
    const f2: ScriptFacade = createScriptFacade({
      scopeId: 'test',
      noteWrite: () => {},
      emitImage: () => {},
      services: baseServices({ readFile: async () => null }),
    })
    const ws2 = (f2.agent as FacadeAgent).workspace as Record<string, (...a: unknown[]) => Promise<unknown>>
    await expect(ws2.read('/ws/gone')).rejects.toThrow('无法读取')
  })
})

describe('agent.help：签名按需一跳', () => {
  const help = async (path?: string): Promise<string> => {
    const f: ScriptFacade = createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: baseServices() })
    return (await ((f.agent as FacadeAgent).help as (p?: string) => Promise<string>)(path)) as string
  }

  it('单方法：签名 + 示例', async () => {
    const one = await help('workspace.write')
    expect(one).toContain('agent.workspace.write(path, content, { append? }?)')
    expect(one).toContain('例:')
  })

  it('一域：workspace 全部方法；全部：含 recipes 与头说明', async () => {
    const domain = await help('workspace')
    expect(domain).toContain('agent.workspace.read(path)')
    expect(domain).toContain('agent.workspace.findFiles(')
    const all = await help()
    expect(all).toContain('## agent.help')
    expect(all).toContain('agent.recipes.pollUntil(')
    expect(all).toContain('agent.browsers.documentation()')
  })

  it('未知条目回可用清单（报错给菜单，不给裸错）', async () => {
    const bad = await help('workspace.nope')
    expect(bad).toContain('未知条目：agent.workspace.nope')
    expect(bad).toContain('可用域')
  })
})

describe('agent.recipes：常用编排的填参形态', () => {
  const buildFacade = (overrides?: Partial<ScriptServices>): { f: ScriptFacade; recipes: Record<string, (...a: unknown[]) => Promise<unknown>> } => {
    const f: ScriptFacade = createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: baseServices(overrides) })
    return { f, recipes: (f.agent as FacadeAgent).recipes as Record<string, (...a: unknown[]) => Promise<unknown>> }
  }

  it('batchReplace：命中替换、未命中跳过、失败进 failed 不中断；缺 from 教学性报错', async () => {
    const { f, recipes } = buildFacade({
      findFiles: async () => ({ ok: true, paths: ['/ws/a.md', '/ws/b.md', '/ws/c.md'], truncated: false }),
      readFile: async (p) => (p === '/ws/a.md' ? 'see http://x' : p === '/ws/b.md' ? 'no hit' : null),
      editFile: async () => ({ success: true, replacements: 1 }),
    })
    const r = (await recipes.batchReplace({ include: '*.md', from: 'http://', to: 'https://' })) as {
      scanned: number; total: number; changed: Array<{ path: string; replacements: number }>; failed: Array<{ path: string; error: string }>; truncated: boolean
    }
    expect(r.changed).toEqual([{ path: '/ws/a.md', replacements: 1 }])
    expect(r.failed).toEqual([{ path: '/ws/c.md', error: expect.stringContaining('无法读取') }])
    expect(r.scanned).toBe(3)
    expect(r.total).toBe(3)
    expect(r.truncated).toBe(false)
    await expect(recipes.batchReplace({ to: 'x' })).rejects.toThrow('batchReplace 需要 from')
    // 底层调用走 px* 代理：opCount 如实计数（findFiles 1 + a 读改 2 + b 读 1 + c 读 1）
    expect(f.opCount()).toBe(5)
  })

  it('readAll：并行读，坏文件进 errors 不中断整批', async () => {
    const { recipes } = buildFacade({
      readFile: async (p) => (p === '/ws/bad' ? Promise.reject(new Error('boom')) : `t:${p}`),
    })
    const r = (await recipes.readAll(['/ws/a', '/ws/bad', '/ws/c'])) as { files: Array<{ path: string }>; errors: Array<{ path: string; error: string }> }
    expect(r.files.map((x) => x.path)).toEqual(['/ws/a', '/ws/c'])
    expect(r.errors).toEqual([{ path: '/ws/bad', error: 'boom' }])
    await expect(recipes.readAll({ dir: '/ws', include: '*.ts', maxFiles: 1 })).resolves.toBeTruthy()
  })

  it('pollUntil：pattern 命中即回；超时 kill 并如实 matched:false', async () => {
    const hit = buildFacade({
      executeBackground: async () => ({ pid: 9, processId: 'p9' }),
      execLogs: async () => 'all passed',
      execKill: async () => { throw new Error('matched arm must not kill') },
    })
    const r1 = (await hit.recipes.pollUntil({ command: 'npm test', pattern: /passed/, intervalMs: 10, timeoutMs: 5000 })) as { matched: boolean; pid: number }
    expect(r1.matched).toBe(true)
    expect(r1.pid).toBe(9)

    let killed = false
    const miss = buildFacade({
      executeBackground: async () => ({ pid: 3, processId: 'p3' }),
      execLogs: async () => 'still running…',
      execKill: async () => { killed = true; return true },
    })
    const t0 = Date.now()
    const r2 = (await miss.recipes.pollUntil({ command: 'npm run watch', pattern: 'DONE', intervalMs: 200, timeoutMs: 1000 })) as { matched: boolean; killed?: boolean }
    expect(r2.matched).toBe(false)
    expect(r2.killed).toBe(true)
    expect(killed).toBe(true)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900)
    await expect(miss.recipes.pollUntil({ command: 'x' })).rejects.toThrow('pattern')
    await expect(miss.recipes.pollUntil({ pattern: 'x' })).rejects.toThrow('command')
  }, 10_000)
})

describe('签名表漂移钉（PLAN-code-mode A4-r 同款：表跟对象走）', () => {
  it('facade 可达的每个方法路径都在 SCRIPT_SIGNATURES（browsers/playwright 豁免）', () => {
    const f: ScriptFacade = createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: baseServices() })
    const acc = new Set<string>()
    const walk = (target: object, prefix: string, depth: number): void => {
      for (const [name, value] of Object.entries(target)) {
        const path = `${prefix}.${name}`
        if (typeof value === 'function') acc.add(path)
        else if (value !== null && typeof value === 'object' && depth > 0 && name !== 'browsers' && name !== 'playwright') walk(value, path, depth - 1)
      }
    }
    walk(f.agent, 'agent', 3)
    const missing = [...acc].filter((p) => !SCRIPT_SIGNATURES[p.replace(/^agent\./, '')])
    expect(missing).toEqual([])
    // 「不缺」之外钉「都在」：三件配方与 help 必须在册（模型的首用入口）
    for (const k of ['recipes.batchReplace', 'recipes.readAll', 'recipes.pollUntil', 'help']) {
      expect(SCRIPT_SIGNATURES[k]).toBeTruthy()
    }
  })

  it('documentation 分级把 recipes 查阅手册挂进目录', async () => {
    const f: ScriptFacade = createScriptFacade({ scopeId: 'test', noteWrite: () => {}, emitImage: () => {}, services: baseServices() })
    const doc = (f.agent as FacadeAgent).documentation as unknown as { list: () => Promise<Array<{ name: string }>>; get: (n: string) => Promise<string> }
    expect((await doc.list()).map((d) => d.name)).toContain('recipes')
    const body = await doc.get('recipes')
    expect(body).toContain('## agent.recipes (lookup)')
    expect(body).toContain('batchReplace')
  })
})

// ── shell.exec 结果组装（2026-12-27 cwd 回显）：service 收集器调它，纯函数
// 直驱。cwd 尾行是 `cd x; cmd` 失败可见性的承重信号；host 不报 cwd 时整行缺席
// （同 formatExecResult 的约定）。 ──────────────────────────────────────────

describe('formatScriptShellOutput', () => {
  const ok = { code: 0, signal: null, errMsg: null }

  it('成功：只加 [cwd: …] 尾行；cwd 缺席 = 原样返回', () => {
    expect(formatScriptShellOutput('out', { ...ok, cwdAfter: '/ws/build' })).toBe('out\n[cwd: /ws/build]')
    expect(formatScriptShellOutput('out', { ...ok })).toBe('out')
    expect(formatScriptShellOutput('out', { ...ok, cwdAfter: undefined })).toBe('out')
  })

  it('非零退出与信号、error 消息按旧形态拼装（行为与旧 service 内联版逐字节一致）', () => {
    expect(formatScriptShellOutput('out', { code: 2, signal: null, errMsg: null, cwdAfter: '/ws' }))
      .toBe('out\n[exit code 2]\n[cwd: /ws]')
    expect(formatScriptShellOutput('out', { code: null, signal: 'SIGKILL', errMsg: null }))
      .toBe('out')
    expect(formatScriptShellOutput('out', { code: 137, signal: 'SIGKILL', errMsg: null, cwdAfter: '/x' }))
      .toBe('out\n[exit code 137 (SIGKILL)]\n[cwd: /x]')
    expect(formatScriptShellOutput('out', { code: 1, signal: null, errMsg: 'spawn failed' }))
      .toBe('out\n[exit code 1]\n[error] spawn failed')
  })

  it('cd 失败场景的语义：命令成功（code 0）但 cwd 停在旧目录——回显让模型看得见', () => {
    // `cd /nonexistent; pwd` 的真实形态：exit code 0，cwd = 旧目录
    const out = formatScriptShellOutput('/old/dir\n', { code: 0, signal: null, errMsg: null, cwdAfter: '/old/dir' })
    expect(out).toBe('/old/dir\n\n[cwd: /old/dir]')
  })
})

describe('script shell/git continuity (WS5)', () => {
  it('worktreeAdd 缺省省略 path（服务落默认基目录），显式 path 原样透传', async () => {
    const actions: Array<Record<string, unknown>> = []
    const agent = build(baseServices({ gitInvoke: async (a) => { actions.push(a as Record<string, unknown>); return { path: '/wt', branch: 'feat' } } }))
    await agent.git.worktreeAdd('feat/x')
    expect(actions[0]).toMatchObject({ action: 'worktree_add', cwd: '/ws', branch: 'feat/x' })
    expect(actions[0]).not.toHaveProperty('path')
    await agent.git.worktreeAdd('feat/y', '/repo', 'main', '/repo.wt/feat-y')
    expect(actions[1]).toMatchObject({ action: 'worktree_add', cwd: '/repo', baseRef: 'main', path: '/repo.wt/feat-y' })
  })

  it('service 把 scopeId 作为 shellKey 传给前台/后台 exec（与 agent exec 同一条持久 shell）', () => {
    const src = readFileSync(join(__dirname, '..', 'src/main/script/service.ts'), 'utf8')
    expect(src).toContain("const shellKey = scopeId === 'unscoped' ? undefined : scopeId")
    expect(src).toContain('}, shellKey)')
    expect(src).toContain('svcExecuteBackground(command, cwd, shellKey, name, timeoutMs)')
  })
})
