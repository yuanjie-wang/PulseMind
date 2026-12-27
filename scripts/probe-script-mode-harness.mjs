// ── Script-mode probe harness（PLAN-code-mode M4）──
// 由 probe-script-mode.mjs 用 esbuild 打包后在 ELECTRON_RUN_AS_NODE 下执行。
// 驱动生产装配（service.ts 的真实 svc* / detectShellFileWrite /
// isProjectInstructionsPath），对临时工作区跑真脚本，把 checks 写进
// PM_REPORT。PM_WS = 探针工作区；PM_HOME = 临时 HOME（deny-root 阴性靶）。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runScript } from '../src/main/script/service.ts'
import { sessionSandbox } from '../src/main/sandbox/session-context.ts'

const WS = process.env.PM_WS

async function main2() {

  const HOME = process.env.PM_HOME
  const checks = []
  const check = (name, pass, detail = '') => {
    console.error(`[probe] ${pass ? 'PASS' : 'FAIL'} ${name}${pass ? '' : ' — ' + String(detail).slice(0, 160)}`)
    checks.push({ name, pass: !!pass, detail: String(detail).slice(0, 220) })
  }
  const p = (rel) => join(WS, ...rel.split('/'))
  // 直调生产装配（真实 svc* / 拦截器 / 谓词），scope 钉到探针会话 id。
  const run = (code, opts = {}) =>
    runScript({
      code,
      scopeId: 'probe',
      denyInstructionWrites: !!opts.denyInstructionWrites,
      timeoutMs: opts.timeoutMs,
    })

  // ① 空 code = 活能力清单（live walk 派生）
  {
    const r = await run('')
    const t = r.result
    check('manifest.workspace', t.includes('agent.workspace.read') && t.includes('agent.workspace.searchContent'))
    check('manifest.shell', t.includes('agent.shell.exec') && t.includes('agent.shell.background'))
    check('manifest.browsers', t.includes('agent.browsers'))
    check('manifest.documentationPointer', t.includes('agent.documentation()'))
  }

  // ② 读→转换→写（批处理主线）+ writes[] 台账 created
  {
    const r = await run(`
      const files = (await agent.workspace.listDir(${JSON.stringify(p('notes'))})).filter((e) => !e.isDir)
      const out = []
      for (const f of files) {
        const t = await agent.workspace.read(f.path)
        out.push(f.name + '=' + t.trim().split(' ').length)
      }
      const w = await agent.workspace.write(${JSON.stringify(p('summary.txt'))}, out.join('\\n'))
      return { out, w }
    `)
    check('batch.result', r.result.includes('a.txt=2') && r.result.includes('b.txt=2'), r.result.slice(0, 90))
    check('batch.writes.created', r.writes.length === 1 && r.writes[0].kind === 'created', JSON.stringify(r.writes))
  }

  // ③ edit → writes modified
  {
    const r = await run(`
      const e = await agent.workspace.edit(${JSON.stringify(p('summary.txt'))}, 'a.txt=2', 'ALPHA=2')
      return e
    `)
    check('edit.writes.modified', r.writes.length === 1 && r.writes[0].kind === 'modified', JSON.stringify(r.writes))
  }

  // ④ searchContent 命中
  {
    const r = await run(`
      const s = await agent.workspace.searchContent('alpha', { dir: ${JSON.stringify(WS)} })
      return s
    `)
    check('search.hit', r.result.includes('"lines"') && r.result.includes('a.txt') && !r.result.includes('"ok":false'), r.result.slice(0, 110))
  }

  // ⑤ 路径监狱阴性：deny-root（~/.ssh）写被拒，writes 保持空
  {
    const r = await run(`
      try {
        await agent.workspace.write(${JSON.stringify(join(HOME, '.ssh', 'evil.txt'))}, 'x')
        return { blocked: false }
      } catch (e) { return { blocked: true, msg: String(e.message) } }
    `)
    check('jail.denyRootBlocked', /"blocked":\s*true/.test(r.result), r.result.slice(0, 140))
    check('jail.noWrites', r.writes.length === 0, JSON.stringify(r.writes))
  }

  // ⑥ 沙盒阴性：require / process 不可用
  {
    const r = await run('return [typeof require, typeof process]')
    check('sandbox.noRequire', JSON.parse(r.result).join(',') === 'undefined,undefined', r.result)
  }

  // ⑦ shell.exec 正路（无会话 → 旧路径 spawn）+ 重定向拦截
  {
    const r = await run("return await agent.shell.exec('echo probe-shell-ok')")
    check('shell.exec', r.result.includes('probe-shell-ok'), r.result.slice(0, 90))
    const rj = await run(`
      try {
        await agent.shell.exec('echo x > ${JSON.stringify(p('evil.txt'))}')
        return { blocked: false }
      } catch (e) { return { blocked: true, msg: String(e.message) } }
    `)
    check('shell.redirectBlocked', /"blocked":\s*true/.test(rj.result), rj.result.slice(0, 140))
  }

  // ⑧ 子代理拒写臂：AGENTS.md 写被拒（denyInstructionWrites=true）
  {
    const r = await run(`
      try {
        await agent.workspace.write(${JSON.stringify(p('AGENTS.md'))}, 'x')
        return { blocked: false }
      } catch (e) { return { blocked: true, msg: String(e.message) } }
    `, { denyInstructionWrites: true })
    check('instructionsBlocked', /"blocked":\s*true/.test(r.result) && r.result.includes('子代理无权'), r.result.slice(0, 160))
    // 主代理（不带旗标）照常可写
    const r2 = await run(`await agent.workspace.write(${JSON.stringify(p('AGENTS.md'))}, '# conventions\\n'); return 'ok'`)
    check('instructionsAllowedForMain', r2.result.includes('ok'), r2.result.slice(0, 80))
  }

  // ⑨ 定时器教学 hint
  {
    const r = await run('setTimeout(() => {}, 5)')
    check('timerHint', (r.error || '').includes('agent.sleep'), (r.error || '').slice(0, 120))
  }

  // ⑩ documentation 分级
  {
    const r = await run('const d = await agent.documentation(); return { overview: d.includes("## Script sandbox overview"), lookup: (await agent.documentation.get("patterns")).includes("Batch transform"), list: Array.isArray(await agent.documentation.list()) }')
    check('documentation.tiers', /"overview":\s*true/.test(r.result) && /"lookup":\s*true/.test(r.result) && /"list":\s*true/.test(r.result), r.result.slice(0, 160))
  }

  // ⑪ cwd 回显（2026-12-27）：shell.exec 结果尾部带 [cwd: …]。PM_PERSISTENT_SHELL=0
  // 的逐命令路径 exit 传 effectiveCwd = 工作区根——cd 失败可见性的端到端证据。
  {
    const r = await run("return await agent.shell.exec('echo probe-cwd-check')")
    check('shell.cwdEcho', r.result.includes('probe-cwd-check') && r.result.includes(`[cwd: ${WS}]`), r.result.slice(-160))
  }

  // ⑫ 返回值超限自动落盘（2026-12-27）：marker 带 scratch 路径，盘上文件=全量
  // （kernel 级 offload 才保得住真尾部——renderer 护栏只能救回被砍过的残本）。
  {
    const r = await run(`return 'x'.repeat(300 * 1024)`)
    const m = r.result.match(/完整内容已存 (\S+?)（用 read 分页读回）/)
    check('offload.markerWithPath', r.truncated === true && !!m, r.result.slice(-200))
    if (m) {
      const saved = readFileSync(m[1], 'utf-8')
      check('offload.fullOnDisk', saved.length === 300 * 1024, `len=${saved.length}`)
    }
  }

  mkdirSync(join(HOME, 'out'), { recursive: true })
  writeFileSync(process.env.PM_REPORT, JSON.stringify({ checks }))


}

// 会话上下文贯穿：workspaceDir/deny-roots/persistent shell 都从 ALS 解析——
// 生产引擎派发就包在 sessionSandbox.run 里，探针同形。
sessionSandbox
  .run({ sessionId: 'probe', workspaceDir: WS, execAllowlist: new Set() }, () => main2())
  .catch((e) => { console.error(e); process.exit(1) })
