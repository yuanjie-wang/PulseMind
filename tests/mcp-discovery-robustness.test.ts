import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MCPClient } from '../src/main/mcp/MCPClient'

const dir = mkdtempSync(join(tmpdir(), 'pm-mcp-discovery-'))
const SERVER = join(dir, 'fake-server.mjs')
const CANCEL_LOG = join(dir, 'cancelled.log')

writeFileSync(SERVER, `
import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const mode = process.env.FAKE_MCP_MODE || 'paged'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const tool = (name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })
rl.on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id === undefined) {
    if (msg.method === 'notifications/cancelled') {
      appendFileSync(process.env.FAKE_MCP_CANCEL_LOG, JSON.stringify(msg.params) + '\\n')
    }
    return
  }
  switch (msg.method) {
    case 'initialize':
      if (mode === 'hang-init') return
      out({ jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-robust', version: '1.0' },
      } })
      break
    case 'tools/list':
      if (mode === 'list-error') {
        out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'tools/list exploded' } })
      } else if (mode === 'list-hang') {
        // never answer
      } else if (mode === 'list-loop') {
        out({ jsonrpc: '2.0', id: msg.id, result: { tools: [], nextCursor: 'same' } })
      } else if (msg.params?.cursor === 'page-2') {
        out({ jsonrpc: '2.0', id: msg.id, result: { tools: [tool('beta')] } })
      } else if (msg.params?.cursor === undefined) {
        out({ jsonrpc: '2.0', id: msg.id, result: { tools: [tool('alpha')], nextCursor: 'page-2' } })
      } else {
        out({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unexpected cursor' } })
      }
      break
    case 'tools/call':
      if (msg.params.name === 'hang') return
      if (msg.params.name === 'echo') {
        out({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } })
      }
      break
    case 'ping':
      out({ jsonrpc: '2.0', id: msg.id, result: {} })
      break
    default: break
  }
})
`)

function clientFor(mode: string, id: string): MCPClient {
  return new MCPClient(
    {
      command: process.execPath,
      args: [SERVER],
      name: `fake-${mode}`,
      env: { FAKE_MCP_MODE: mode, FAKE_MCP_CANCEL_LOG: CANCEL_LOG },
    },
    id,
  )
}

describe('MCP discovery robustness', () => {
  it('walks every tools/list page with cursor and aborts a tool call with cancellation', async () => {
    const c = clientFor('paged', 'paged-1')
    try {
      await c.start(20_000)
      expect(c.connected).toBe(true)
      expect(c.tools.map((t) => t.name)).toEqual(['alpha', 'beta'])

      const ac = new AbortController()
      const hanging = c.callTool('hang', {}, ac.signal)
      ac.abort()
      await expect(hanging).rejects.toThrow('Request aborted')

      // The client must tell the server to stop work, not merely drop the promise.
      await new Promise((r) => setTimeout(r, 200))
      expect(readFileSync(CANCEL_LOG, 'utf8')).toContain('"reason":"aborted"')

      // Pending state was cleaned up: later requests still resolve normally.
      expect(await c.callTool('echo')).toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
    } finally {
      await c.stop()
    }
  }, 30_000)

  it('surfaces tools/list errors instead of connecting with zero tools', async () => {
    const c = clientFor('list-error', 'list-error-1')
    await expect(c.start(20_000)).rejects.toThrow(/tools\/list failed: tools\/list exploded/)
    expect(c.connected).toBe(false)
    expect(c.tools).toEqual([])
  }, 30_000)

  it('aborts a hung tools/list at the startup timeout instead of waiting for the 60s request budget', async () => {
    const c = clientFor('list-hang', 'list-hang-1')
    const t0 = Date.now()
    await expect(c.start(300)).rejects.toThrow(/MCP startup timed out after 300ms/)
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(c.connected).toBe(false)
  }, 15_000)

  it('rejects tools/list cursor loops', async () => {
    const c = clientFor('list-loop', 'list-loop-1')
    await expect(c.start(20_000)).rejects.toThrow(/pagination loop detected/)
    expect(c.connected).toBe(false)
  }, 30_000)
})
