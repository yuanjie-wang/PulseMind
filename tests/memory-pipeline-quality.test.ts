// WS6 记忆链路质量（2026-12-20）：逐块目录刷新、跨块收获帽、工具证据进提取
// 摘要、recall 总帽只记完整展示的页、OneShot 截断重试、经验 hint 压缩且多字段
// 匹配、SOP 自动毕业为已安装技能。
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildExtractionSummary } from '../src/shared/memory/extraction-window'
import { MemoryManager } from '../src/renderer/src/memory/MemoryManager'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { execRecallTool } from '../src/renderer/src/agent/executors/domain-tools'
import { SessionReviewAgent } from '../src/renderer/src/agent/one-shot-agent/SessionReviewAgent'
import {
  ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE,
} from '../src/renderer/src/agent/one-shot-agent/OneShotAgent'
import { matchExperienceHints, formatExperienceHints, extractExperienceTerms } from '../src/shared/memory/experience-hint'
import { graduateSopPageToSkill, skillNameForExperiencePage } from '../src/main/services/skill-graduation'
import { parseSkillMarkdown } from '../src/main/utils/skill-parser'
import type { MemoryPageRecord } from '../src/shared/memory-pages'

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')

const textMsg = (text: string) => ({
  role: 'user' as const,
  content: text,
  contentBlocks: [{ type: 'text' as const, text }],
})

function page(over: Partial<MemoryPageRecord> & { id: string; title: string }): MemoryPageRecord {
  const now = '2026-12-20T00:00:00.000Z'
  return {
    id: over.id,
    title: over.title,
    type: over.type ?? 'fact',
    summary: over.summary ?? null,
    body: over.body ?? 'body',
    aliases: over.aliases ?? [],
    links: over.links ?? [],
    supersededBy: over.supersededBy ?? null,
    sourceConversationId: over.sourceConversationId ?? null,
    files: over.files ?? null,
    useCount: over.useCount ?? 0,
    lastUsedAt: over.lastUsedAt ?? null,
    createdAt: over.createdAt ?? now,
    updatedAt: over.updatedAt ?? now,
    maturity: over.maturity ?? 'clue',
    recurrence: over.recurrence ?? 0,
    lastReinforcedAt: over.lastReinforcedAt ?? null,
    sopAttempts: over.sopAttempts ?? 0,
    sopLastAttemptAt: over.sopLastAttemptAt ?? null,
    retiredAt: over.retiredAt ?? null,
    retireReason: over.retireReason ?? null,
    enabled: over.enabled ?? true,
  }
}

describe('buildExtractionSummary：工具证据随邻接文本进窗口', () => {
  it('toolNotes 被纳入摘要行、受 toolNoteCharCap 约束', () => {
    const msgs = [
      { role: 'user', content: 'please edit the file', toolNotes: ['[tool edit({"path":"a.ts"}) exit=1 → permission denied]', '[tool_result ERROR: failed]'] },
    ]
    const plan = buildExtractionSummary(msgs, 0, { statsLine: '(stats)', budgetChars: 5000, toolNoteCharCap: 120 })
    expect(plan.summary).toContain('[tool edit')
    expect(plan.summary).toContain('[tool_result ERROR: failed]')
    expect(plan.summary.length).toBeLessThan(5000)
    const small = buildExtractionSummary([{ role: 'user', content: 'x', toolNotes: ['Y'.repeat(500)] }], 0, {
      statsLine: '(stats)', budgetChars: 5000, toolNoteCharCap: 20,
    })
    expect(small.summary).toContain('Y'.repeat(20))
    expect(small.summary).not.toContain('Y'.repeat(21))
  })
})

describe('MemoryManager：每块刷新目录、跨块收获帽、工具证据', () => {
  function makeManager() {
    const mm = new MemoryManager()
    const executeDetailed = vi.fn()
    ;(mm as unknown as { sessionReviewAgent: { executeDetailed: typeof executeDetailed } }).sessionReviewAgent = { executeDetailed }
    return { mm, executeDetailed }
  }

  it('目录在每块重新拉取：上一块新建的页在下一块 catalogText 立即可见', async () => {
    let pages: MemoryPageRecord[] = []
    const catalogs: string[] = []
    const host = {
      getConversationExtractedMsgCount: async () => 0,
      listMemoryPages: async () => pages,
      updateConversationSummary: async () => {},
      updateConversationKeywords: async () => {},
      updateConversationExtractedMsgCount: async () => {},
      updateConversationExperienceExtractedCount: async () => {},
      applyMemoryPageOps: async (ops: Array<{ action: string; title?: string }>) => {
        for (const op of ops) {
          if (op.action === 'create' && op.title) pages = [...pages, page({ id: `p-${pages.length + 1}`, title: op.title })]
        }
        return ops.map((op) => ({ op, ok: true, pageId: 'p-new' }))
      },
    }
    setHost(host as unknown as PulseHost)
    const { mm, executeDetailed } = makeManager()
    let call = 0
    executeDetailed.mockImplementation(async (input: { catalogText: string }) => {
      catalogs.push(input.catalogText)
      call++
      if (call === 1) {
        return {
          output: { pages: [{ action: 'create', title: 'FIRST_PAGE_CREATED', type: 'fact', content: 'x' }], summary: 'S', keywords: [] },
          failed: false,
        }
      }
      return { output: { pages: [], summary: 'S', keywords: [] }, failed: false }
    })
    const messages = Array.from({ length: 20 }, (_, i) => textMsg(`chunk-${i}-` + 'z'.repeat(1000)))
    await mm.extractAndSaveAll(messages as never, 'k', 'u', {} as never, 'm', 'c-catalog')
    expect(catalogs.length).toBeGreaterThanOrEqual(2)
    expect(catalogs[0]).not.toContain('FIRST_PAGE_CREATED')
    expect(catalogs[1]).toContain('FIRST_PAGE_CREATED')
  })

  it('MAX_EXTRACT_PER_RUN=5 跨块累计，只限 create/update/supersede（alias/reinforce 不占帽）', async () => {
    const applied: Array<{ action: string }> = []
    const host = {
      getConversationExtractedMsgCount: async () => 0,
      listMemoryPages: async () => [],
      updateConversationSummary: async () => {},
      updateConversationKeywords: async () => {},
      updateConversationExtractedMsgCount: async () => {},
      updateConversationExperienceExtractedCount: async () => {},
      applyMemoryPageOps: async (ops: Array<{ action: string }>) => {
        applied.push(...ops)
        return ops.map((op) => ({ op, ok: true, pageId: 'p' }))
      },
    }
    setHost(host as unknown as PulseHost)
    const { mm, executeDetailed } = makeManager()
    const ops = [
      ...Array.from({ length: 8 }, (_, i) => ({ action: 'create', title: `t${i}`, type: 'fact', content: 'x' })),
      { action: 'alias', target: 't0', aliases: ['a'] },
      { action: 'reinforce', target: 't0', note: 'n' },
    ]
    executeDetailed.mockResolvedValue({ output: { pages: ops, summary: 'S', keywords: [] }, failed: false })
    const messages = Array.from({ length: 20 }, (_, i) => textMsg(`m-${i}-` + 'q'.repeat(1000)))
    await mm.extractAndSaveAll(messages as never, 'k', 'u', {} as never, 'm', 'c-cap')
    expect(applied.filter((o) => o.action === 'create')).toHaveLength(MemoryManager.MAX_EXTRACT_PER_RUN)
    // 两块的 alias/reinforce 都照常放行（每块各 1 条），不占收获帽
    expect(applied.filter((o) => o.action === 'alias')).toHaveLength(2)
    expect(applied.filter((o) => o.action === 'reinforce')).toHaveLength(2)
  })

  it('toTextMessages 把纯工具消息的证据挂到相邻文本消息，失败标记保留', () => {
    const host = {} as PulseHost
    setHost(host)
    const messages = [
      { role: 'assistant', contentBlocks: [{ type: 'tool_use', id: 't1', name: 'edit', input: { path: 'a.ts' }, output: 'permission denied', exitCode: 1 }] },
      { role: 'user', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: 'FAILED permission', is_error: true }] },
      { role: 'user', content: 'what happened?', contentBlocks: [{ type: 'text', text: 'what happened?' }] },
    ]
    const flat = (MemoryManager as unknown as { toTextMessages(m: unknown): Array<{ content: string; toolNotes?: string[] }> }).toTextMessages(messages)
    expect(flat).toHaveLength(1)
    expect(flat[0].content).toBe('what happened?')
    expect(flat[0].toolNotes?.join('\n')).toContain('[tool edit')
    expect(flat[0].toolNotes?.join('\n')).toContain('exit=1')
    expect(flat[0].toolNotes?.join('\n')).toContain('[tool_result ERROR: FAILED permission]')
  })

  it('extractAndSaveAll 把工具证据送进 sessionSummary（资格门计数与证据同源）', async () => {
    setHost({
      getConversationExtractedMsgCount: async () => 0,
      listMemoryPages: async () => [],
      updateConversationSummary: async () => {},
      updateConversationKeywords: async () => {},
      updateConversationExtractedMsgCount: async () => {},
      updateConversationExperienceExtractedCount: async () => {},
      applyMemoryPageOps: async (ops: Array<{ action: string }>) => ops.map((op) => ({ op, ok: true })),
    } as unknown as PulseHost)
    const { mm, executeDetailed } = makeManager()
    let seen = ''
    executeDetailed.mockImplementation(async (input: { sessionSummary: string }) => {
      seen = input.sessionSummary
      return { output: { pages: [], summary: 'S', keywords: [] }, failed: false }
    })
    const messages = [
      { role: 'user', contentBlocks: [{ type: 'text', text: 'edit it please' }] },
      { role: 'assistant', contentBlocks: [{ type: 'tool_use', id: 't1', name: 'edit', input: { path: 'src/a.ts' }, output: 'old_str not found', exitCode: 1 }] },
      { role: 'user', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: 'old_str not found', is_error: true }] },
      textMsg('continue'),
    ]
    await mm.extractAndSaveAll(messages as never, 'k', 'u', {} as never, 'm', 'c-evidence')
    expect(seen).toContain('[tool edit')
    expect(seen).toContain('old_str not found')
    expect(seen).toContain('[tool_result ERROR')
  })
})

describe('recall：2000 字帽按完整 section 装箱，只给完整展示的页记 use_count', () => {
  it('超帽省略尾部完整段并写明省略数；searchMemoryPages 传 touch:false，touch 只打给展示页', async () => {
    const results = Array.from({ length: 4 }, (_, i) => ({
      id: `page-${i + 1}`,
      title: `Title-${i + 1}`,
      type: 'fact',
      body: `UNIQUE_${i + 1}_` + 'b'.repeat(900),
      summary: null,
      aliases: [],
      updatedAt: '2026-12-20T00:00:00.000Z',
    }))
    const searchMemoryPages = vi.fn(async () => results)
    const touchMemoryPage = vi.fn(async () => {})
    setHost({
      searchMemoryPages,
      searchConversationsByKeyword: async () => [],
      touchMemoryPage,
    } as unknown as PulseHost)
    const addToolResult = vi.fn()
    const t: Record<string, unknown> = { id: 'r1', name: 'recall', input: { query: 'anything', limit: 4 }, type: 'tool_use' }
    const ex = {
      opts: { conversationId: 'conv-1' },
      addToolResult,
    } as never
    const handled = await execRecallTool(ex, t as never)
    expect(handled).toBe(true)
    expect(searchMemoryPages).toHaveBeenCalledWith({ query: 'anything', limit: 8, touch: false })
    const out = String(t.output)
    expect(out.length).toBeLessThanOrEqual(2000)
    expect(out).toContain('more result(s) omitted by the 2000-char preview cap')
    // 只统计完整展示出的页：touch 数量少于返回数，且每个被 touch 的页标题确实在输出里
    expect(touchMemoryPage.mock.calls.length).toBeGreaterThan(0)
    expect(touchMemoryPage.mock.calls.length).toBeLessThan(4)
    for (const call of touchMemoryPage.mock.calls) {
      const id = String(call[0])
      const idx = Number(id.split('-')[1])
      expect(out).toContain(`Title-${idx}`)
    }
  })
})

describe('OneShotAgent：maxOutputTokens 截断后带紧凑指令重试一次', () => {
  const input = {
    sessionSummary: 'hi',
    catalogText: '',
    catalogMode: 'full' as const,
    pageIndex: [],
    revisableTitles: [],
  }
  it('首次截断不可解析 → 第二次带 ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE 并成功解析', async () => {
    const agent = new SessionReviewAgent()
    const prompts: string[] = []
    const callNonStreaming = vi.fn(async (...args: unknown[]) => {
      prompts.push(String(args[3]))
      if (prompts.length === 1) return `{"pages":[],"summary":"${'x'.repeat(2000)}"}`
      return '{"pages":[],"summary":"ok"}'
    })
    const res = await agent.executeDetailed(input, {
      llmConfig: { adapter: { callNonStreaming } as never, apiKey: 'k', baseURL: '', model: 'm' },
      maxOutputTokens: 8,
    })
    expect(res.failed).toBe(false)
    expect(callNonStreaming).toHaveBeenCalledTimes(2)
    expect(prompts[0]).not.toContain(ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE)
    expect(prompts[1]).toContain(ONE_SHOT_COMPACT_OUTPUT_DIRECTIVE)
  })

  it('未截断的不可解析响应不重试（仍只 1 次调用）', async () => {
    const agent = new SessionReviewAgent()
    const callNonStreaming = vi.fn(async () => 'not json')
    const res = await agent.executeDetailed(input, {
      llmConfig: { adapter: { callNonStreaming } as never, apiKey: 'k', baseURL: '', model: 'm' },
      maxOutputTokens: 4000,
    })
    expect(res.failed).toBe(true)
    expect(callNonStreaming).toHaveBeenCalledTimes(1)
  })
})

describe('经验 hint：多字段匹配 + 只给指针不内联正文', () => {
  const pages = [
    {
      id: 'p1',
      title: '发布回滚流程',
      summary: '把服务部署到 UAT 后如何回滚',
      body: '# 发布步骤\nSECRET_BODY_MARKER 1. 执行脚本',
      aliases: ['uat-deploy'],
      maturity: 'sop',
    },
    {
      id: 'p2',
      title: 'SQLite 迁移检查',
      summary: null,
      body: '# 备份\nSECRET_BODY_MARKER 2',
      aliases: ['db-migrate'],
      maturity: 'clue',
    },
  ]

  it('中文无别名也能经 title/summary/标题词命中（不再只认 alias）', () => {
    const matched = matchExperienceHints('帮我部署一下到 uat', pages)
    expect(matched.map((p) => p.id)).toContain('p1')
    expect(matchExperienceHints('database migrate sqlite check', pages)).toHaveLength(1)
  })

  it('精度门（2026-12-21）：单个拉丁词权重 2 不够门槛，不因碰瓷词提示', () => {
    expect(matchExperienceHints('database migrate check', pages)).toEqual([])
  })

  it('精度门：模板结构标题（背景/步骤…）不进匹配面，也不会拉出无关页', () => {
    const templateOnly = [
      { id: 't1', title: '甲经验', summary: null, body: '## 背景\n## 步骤\n## 注意事项\n内容甲', aliases: [], maturity: 'clue' },
      { id: 't2', title: '乙经验', summary: null, body: '## 背景\n## 步骤\n## 注意事项\n内容乙', aliases: [], maturity: 'clue' },
    ]
    // 三个模板标题合计权重 3 足以过门槛；若未排除模板标题，这里会误命中
    expect(matchExperienceHints('背景 步骤 注意事项', templateOnly)).toEqual([])
  })

  it('精度门：池内高频泛词（≥ 20% 页且 ≥3 页）不参与重叠计分', () => {
    const common = { body: '## 部署脚本\n内容', aliases: [], maturity: 'clue', summary: null }
    const pool = [
      { id: 'g1', title: '经验一', ...common },
      { id: 'g2', title: '经验二', ...common },
      { id: 'g3', title: '经验三', ...common },
    ]
    // 部署/脚本/部署脚本 各 1 分共 3 分本可过门槛；但 df=3 >= max(3, ceil(0.6)) 被泛词淘汰
    expect(matchExperienceHints('部署 脚本 部署脚本', pool)).toEqual([])
  })

  it('formatExperienceHints 摘要缺失时从正文派生：跳过标题行、剥掉重现记录节', () => {
    const derivedText = formatExperienceHints([
      {
        title: '无摘要经验',
        summary: null,
        body: '# 标题\n```js\nconst hidden = 1\n```\n做某事的要点。\n## 重现记录\n- 2026-12-20 旧笔记',
        aliases: [],
        maturity: 'clue',
      },
    ])
    expect(derivedText).toContain('做某事的要点。')
    expect(derivedText).not.toContain('# 标题')
    expect(derivedText).not.toContain('const hidden')
    expect(derivedText).not.toContain('旧笔记')
  })

  it('alias 命中仍最强；无匹配返回空；max 生效', () => {
    expect(matchExperienceHints('run db-migrate now', pages).map((p) => p.id)).toEqual(['p2'])
    expect(matchExperienceHints('天气怎么样', pages)).toEqual([])
    expect(matchExperienceHints('部署 回滚 sqlite 迁移', pages, 1)).toHaveLength(1)
  })

  it('formatExperienceHints 不含正文，带 pick_skill 指针与 maturity', () => {
    const out = formatExperienceHints(matchExperienceHints('部署 uat 回滚', pages))
    expect(out).toContain('<title>发布回滚流程</title>')
    expect(out).toContain('<maturity>sop</maturity>')
    expect(out).toContain('pick_skill')
    expect(out).not.toContain('SECRET_BODY_MARKER')
    expect(formatExperienceHints([])).toBe('')
  })

  it('extractExperienceTerms 过滤停用词与单字中文', () => {
    const terms = extractExperienceTerms('这个 the 帮我部署吧')
    expect(terms).toContain('部署')
    expect(terms).not.toContain('the')
    expect(terms).not.toContain('这')
  })
})

describe('SOP 经验页自动毕业为已安装技能', () => {
  const sopPage = (over: Partial<MemoryPageRecord> = {}) => page({
    id: 'page_1799_ab12',
    title: '发布回滚 SOP',
    type: 'experience',
    maturity: 'sop',
    summary: '发布失败后的回滚步骤',
    body: '# 发布回滚\n1. 运行脚本\n2. 校验健康',
    aliases: ['rollback', '发布回滚'],
    files: [
      { path: 'scripts/rollback.sh', content: '#!/bin/sh\necho rollback\n' },
      { path: '../escape.sh', content: 'should be skipped' },
    ],
    sourceConversationId: 'conv-1',
    ...over,
  })

  it('skillName 确定性且符合 Agent Skills 规范', () => {
    expect(skillNameForExperiencePage('page_1799_ab12')).toBe('sop-1799-ab12')
    expect(skillNameForExperiencePage('')).toBe('sop-experience')
    expect(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(skillNameForExperiencePage('Page__X Y/Z'))).toBe(true)
  })

  it('写入 SKILL.md + 资源脚本，metadata 记 experiencePageId，越界路径跳过；重跑幂等', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pm-grad-'))
    try {
      const res = await graduateSopPageToSkill(sopPage(), { skillsDir: dir, now: new Date('2026-12-20T01:02:03Z') })
      expect(res.ok).toBe(true)
      expect(res.status).toBe('graduated')
      expect(res.skillName).toBe('sop-1799-ab12')
      const md = await readFile(join(dir, res.skillName!, 'SKILL.md'), 'utf-8')
      const parsed = parseSkillMarkdown(md, 'SKILL.md')
      expect(parsed.metadata?.experiencePageId).toBe('page_1799_ab12')
      expect(parsed.name).toBe('sop-1799-ab12')
      expect(parsed.systemPrompt).toContain('校验健康')
      expect(parsed.systemPrompt).toContain('scripts/rollback.sh')
      expect(parsed.systemPrompt).not.toContain('escape.sh')
      expect(await readFile(join(dir, res.skillName!, 'scripts/rollback.sh'), 'utf-8')).toContain('echo rollback')
      // 第二次同页：already-graduated，不覆盖用户可能的编辑
      await writeFile(join(dir, res.skillName!, 'SKILL.md'), md + '\nUSER EDIT\n', 'utf-8')
      const again = await graduateSopPageToSkill(sopPage(), { skillsDir: dir })
      expect(again.status).toBe('already-graduated')
      expect(await readFile(join(dir, res.skillName!, 'SKILL.md'), 'utf-8')).toContain('USER EDIT')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('名称碰撞（无 metadata 关联的既有技能）走数字后缀；非 SOP/空正文拒绝', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pm-grad-col-'))
    try {
      await mkdir(join(dir, 'sop-1799-ab12'), { recursive: true })
      await writeFile(join(dir, 'sop-1799-ab12', 'SKILL.md'), '---\nname: other\ndescription: unrelated\n---\nbody', 'utf-8')
      const res = await graduateSopPageToSkill(sopPage(), { skillsDir: dir })
      expect(res.ok).toBe(true)
      expect(res.skillName).toBe('sop-1799-ab12-2')
      const clue = await graduateSopPageToSkill(sopPage({ maturity: 'clue' }), { skillsDir: dir })
      expect(clue.ok).toBe(false)
      const empty = await graduateSopPageToSkill(sopPage({ body: '   ' }), { skillsDir: dir })
      expect(empty.ok).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('接线：sop-runner 晋升后毕业、session-manager 清扫会补齐存量 SOP、sop-skill 注册活技能', () => {
    const runner = read('src/main/agent/sop-runner.ts')
    expect(runner).toContain("import { graduateSopExperiencePage } from './sop-skill'")
    expect(runner).toContain('await graduateSopExperiencePage(promotedPage)')
    expect(runner).toContain('skillName: graduation.skillName')
    const manager = read('src/main/agent/session-manager.ts')
    expect(manager).toContain('graduateSopExperiencePage(sop)')
    expect(manager).toContain("p.maturity === 'sop'")
    const live = read('src/main/agent/sop-skill.ts')
    expect(live).toContain('registerLiveSkills([result.definition])')
    expect(live).toContain('graduateSopPageToSkill(page, { skillsDir: SKILLS_DIR })')
  })
})
