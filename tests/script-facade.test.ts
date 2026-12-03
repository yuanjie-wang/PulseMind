/**
 * script facade 钉子（PLAN-code-mode）：纯模块 + 注入 services，vitest 直驱。
 * 覆盖：workspace 读写改的 noteWrite/kind 判定与失败臂、shell 重定向拦截、
 * 子代理拒写臂、workspaceDir 缺省臂、git 透传、browsers 组合、documentation
 * 分级。生产装配（真实 svc*）由 probe-script-mode 端到端覆盖。
 */
import { describe, expect, it } from 'vitest'
import { createScriptFacade, type ScriptServices } from '../src/main/script/facade'
import { runScriptCode } from '../src/main/script/kernel'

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
    browserExecute: async () => ({ ok: true }),
    mcpListServers: () => [],
    mcpCallTool: async () => ({ success: true, result: {} }),
    workspaceDir: () => '/ws',
    ...overrides,
  }
}

function build(services: ScriptServices, opts?: { denyInstructionWrites?: boolean; writes?: Array<{ path: string; kind: 'created' | 'modified' }> }) {
  const facade = createScriptFacade({
    scopeId: 'test',
    noteWrite: (path, kind) => opts?.writes?.push({ path, kind }),
    emitImage: () => {},
    denyInstructionWrites: opts?.denyInstructionWrites,
    services,
  })
  return facade.agent as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>
}

describe('agent.workspace', () => {
  it('write：不存在 → created；已存在 → modified；成功才 noteWrite', async () => {
    const writes: Array<{ path: string; kind: 'created' | 'modified' }> = []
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
      { path: '/ws/a.txt', kind: 'created' },
      { path: '/ws/a.txt', kind: 'modified' },
    ])
  })

  it('write 失败 → throw 且不 noteWrite', async () => {
    const writes: unknown[] = []
    const agent = build(baseServices({ writeFile: async () => ({ success: false, error: 'Write blocked by sandbox' }) }), { writes })
    await expect(agent.workspace.write('/x', 'y')).rejects.toThrow('Write blocked by sandbox')
    expect(writes).toHaveLength(0)
  })

  it('read 缺失 → 诚实报错；命中返回文本', async () => {
    const agent = build(baseServices({ readFile: async (p) => (p === '/ws/ok.txt' ? 'text' : null) }))
    await expect(agent.workspace.read('/ws/gone.txt')).rejects.toThrow('无法读取')
    await expect(agent.workspace.read('/ws/ok.txt')).resolves.toBe('text')
  })

  it('edit 成功 → noteWrite modified；失败 → throw', async () => {
    const writes: Array<{ path: string; kind: 'created' | 'modified' }> = []
    const agent = build(baseServices({
      editFile: async (input) => (input.oldStr === 'hit' ? { success: true, replacements: 2 } : { success: false, error: 'not found' }),
    }), { writes })
    const r = (await agent.workspace.edit('/ws/a.txt', 'hit', 'new')) as { replacements: number }
    expect(r.replacements).toBe(2)
    expect(writes).toEqual([{ path: '/ws/a.txt', kind: 'modified' }])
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
    expect(await (agent.documentation() as Promise<string>)).toContain('agent.workspace / agent.shell / agent.git / agent.mcp')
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
})
