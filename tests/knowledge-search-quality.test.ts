/**
 * WS7 知识库修复：
 *  - <3 字符词不再被 trigram FTS 静默丢弃（raw + wiki 混合检索走 LIKE 并集）；
 *  - 多词 OR 零命中后的 rg 重试按整句重建参数（旧代码复用 rgArgs 空转）；
 *  - 源文件 mtime 过期检测（stale）与 UI 提示接线；
 *  - 大文档按 18K 窗口顺序编译并前向合并，任一窗口失败整体保持 raw。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  mode: 'short' as 'short' | 'rg',
  execCalls: [] as Array<{ cmd: string; args: string[] }>,
  rawContent: '',
  planCalls: [] as any[],
  compileCalls: [] as any[],
  applied: [] as any[],
  failOnChunk: 0,
}))

vi.mock('node:child_process', () => ({
  execFile: (cmd: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string) => void) => {
    state.execCalls.push({ cmd, args })
    cb(null, '')
  },
}))

vi.mock('../src/main/storage', async () => {
  const { mkdtempSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = mkdtempSync(join(tmpdir(), 'pm-kq-'))
  const wiki = join(base, 'wiki')
  mkdirSync(wiki, { recursive: true })
  return {
    getBaseRawDir: () => join(base, 'raw'),
    getBaseWikiDir: () => wiki,
  }
})

vi.mock('../src/main/utils/ripgrep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/utils/ripgrep')>()
  return { ...actual, ripgrepBinary: () => '/usr/bin/rg' }
})

vi.mock('../src/main/storage/knowledge-store', () => {
  const names = [
    'importLocalFiles', 'importUrl', 'reextractKnowledge', 'abortKnowledgeImport', 'prepareImport',
    'readRawContent', 'readWikiContent', 'listWikiFiles', 'saveExperienceToRaw', 'saveFavoriteToRaw',
    'getStats', 'markFileCompiled', 'applyWikiChanges', 'appendWikiLog', 'clearAllKnowledge',
    'rebuildWikiIndex', 'searchContent', 'listAllFiles', 'listAllFilesAdvanced', 'getFile',
    'deleteFile', 'getSchemaContent', 'isValidWikiPagePath', 'wikiFtsCount', 'rebuildWiki',
    'listAllBases', 'createKnowledgeBase', 'renameKnowledgeBaseById', 'removeKnowledgeBase',
    'moveKnowledgeFileToBase', 'moveKnowledgeFilesToBase',
  ]
  const mod: Record<string, unknown> = {}
  for (const n of names) mod[n] = n === 'wikiFtsCount' ? () => (state.mode === 'short' ? 1 : 0) : () => undefined
  return mod
})

vi.mock('../src/main/storage/database', () => ({
  getDb: () => ({
    prepare: (sql: string) => ({
      all: (...params: unknown[]) => {
        if (state.mode !== 'short') return []
        if (sql.includes('knowledge_wiki_fts MATCH')) {
          return [{ path: 'sources/long.md', title: 'Long Alpha', excerpt: 'alpha long excerpt', marker: '' }]
        }
        if (sql.includes('FROM knowledge_wiki_fts') && sql.includes('LIKE')) {
          const pat = String(params[0] ?? '')
          if (pat.includes('AI') || pat.includes('指南')) {
            return [{ path: 'concepts/guide.md', title: 'AI 指南', content: '这里讲 AI 工具与会话指南的使用方式' }]
          }
        }
        return []
      },
    }),
  }),
}))

vi.mock('../src/renderer/src/agent/one-shot-agent/KnowledgeCompilerAgent', () => {
  class WikiPlanAgent {
    async execute(input: any) {
      state.planCalls.push(input)
      return { pages: [{ filePath: 'sources/doc.md' }] }
    }
  }
  class KnowledgeCompilerAgent {
    async execute(input: any) {
      state.compileCalls.push(input)
      if (state.failOnChunk === state.compileCalls.length) {
        return { actions: [], logEntry: 'chunk failed', failed: true }
      }
      const n = state.compileCalls.length
      return {
        actions: [{
          type: 'write_source',
          filePath: 'sources/doc.md',
          content: `---\ntitle: Doc\ntype: source\n---\n\npart ${n}\n${String(input.rawFiles[0].content).slice(0, 40)}`,
        }],
        logEntry: `ok ${n}`,
      }
    }
  }
  return { WikiPlanAgent, KnowledgeCompilerAgent }
})

vi.mock('../src/renderer/src/agent/host', () => ({
  getHost: () => ({
    knowledgeGetFile: async () => ({
      id: 'f1', filePath: 'raw/doc.md', title: 'Doc', baseId: 'default', status: 'raw',
    }),
    knowledgeGetSchema: async () => 'schema doc',
    knowledgeReadWiki: async () => ({ content: null, files: null }),
    knowledgeGetRaw: async () => state.rawContent,
    knowledgeApplyWikiChanges: async (data: any) => {
      state.applied.push(data)
      return { written: data.actions.length, logAppended: false, markedCompiled: data.compiledIds?.length ?? 0 }
    },
    knowledgeRebuildIndex: async () => {},
  }),
}))

import { planKnowledgeFtsQuery, planWikiQueryTerms, likePattern, excerptAround } from '../src/shared/knowledge/search-query'
import { isKnowledgeSourceStale } from '../src/shared/knowledge/stale'
import { splitForCompileWindows } from '../src/shared/knowledge/compile-window'
import { buildRgSearchArgs } from '../src/main/utils/ripgrep'
import { svcSearchWiki } from '../src/main/services/knowledge-queries'
import { KnowledgeManager } from '../src/renderer/src/knowledge/KnowledgeManager'

beforeEach(() => {
  state.mode = 'short'
  state.execCalls = []
  state.rawContent = ''
  state.planCalls = []
  state.compileCalls = []
  state.applied = []
  state.failOnChunk = 0
})

const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8')

describe('short-term FTS query planning', () => {
  it('keeps <3-char terms separate instead of dropping them', () => {
    const plan = planKnowledgeFtsQuery('AI 缓存 知识管理')
    expect(plan.terms).toEqual(['AI', '缓存', '知识管理'])
    expect(plan.shortTerms).toEqual(['AI', '缓存'])
    expect(plan.longTerms).toEqual(['知识管理'])
    expect(plan.ftsQuery).toContain('"知识管理"')
    expect(plan.ftsQuery).not.toContain('AI')
    expect(plan.ftsQuery).not.toContain('缓存')
  })

  it('a solely short query has no FTS MATCH expression but is not empty', () => {
    const plan = planKnowledgeFtsQuery('go ai')
    expect(plan.escaped).toBeTruthy()
    expect(plan.ftsQuery).toBeNull()
    expect(plan.shortTerms).toEqual(['go', 'ai'])
  })

  it('wiki query planning applies the same >=3 split', () => {
    const p = planWikiQueryTerms('AI 工具 知识管理')
    expect(p.shortTerms).toEqual(['AI', '工具'])
    expect(p.ftsTerms).toEqual(['知识管理'])
  })

  it('likePattern escapes wildcards and excerptAround centers on the hit', () => {
    expect(likePattern('100%_x')).toBe('%100\\%\\_x%')
    const content = 'a'.repeat(150) + ' NEEDLE ' + 'b'.repeat(150)
    const excerpt = excerptAround(content, ['needle'], 60)
    expect(excerpt).toContain('NEEDLE')
    expect(excerpt.length).toBeLessThanOrEqual(60)
  })
})

describe('wiki search with short terms (behavior over mocked DB)', () => {
  it('a short-only query returns LIKE hits through FTS path without spawning rg', async () => {
    const results = await svcSearchWiki('AI 指南', 'base1')
    expect(results).toHaveLength(1)
    expect(results[0].wikiPath).toBe('concepts/guide.md')
    expect(results[0].content).toContain('AI')
    expect(state.execCalls).toHaveLength(0)
  })

  it('mixed query merges long-term FTS hits with short-term LIKE hits', async () => {
    const results = await svcSearchWiki('指南 alpha', 'base1')
    expect(results.map((r) => r.wikiPath)).toEqual(['sources/long.md', 'concepts/guide.md'])
    expect(state.execCalls).toHaveLength(0)
  })
})

describe('rg retry rebuilds argv for the whole-phrase attempt', () => {
  it('multi-term OR miss retries with a single -e "alpha beta", not the stale OR args', async () => {
    state.mode = 'rg'
    await svcSearchWiki('alpha beta', 'base1')
    const rgCalls = state.execCalls.filter((c) => c.cmd === '/usr/bin/rg')
    expect(rgCalls).toHaveLength(2)
    const dir = rgCalls[0].args[rgCalls[0].args.length - 1]
    expect(rgCalls[0].args.slice(7)).toEqual(['-F', '-e', 'alpha', '-e', 'beta', '--', dir])
    const retry = rgCalls[1].args
    expect(retry.slice(7)).toEqual(['-F', '-e', 'alpha beta', '--', dir])
    expect(retry.filter((a) => a === 'alpha')).toEqual([])
  })

  it('buildRgSearchArgs supports wholeQuery as an explicit option', () => {
    const whole = buildRgSearchArgs('alpha beta', '/k/wiki', undefined, { wholeQuery: true })
    expect(whole?.slice(7)).toEqual(['-F', '-e', 'alpha beta', '--', '/k/wiki'])
    expect(buildRgSearchArgs('   ', '/k/wiki', undefined, { wholeQuery: true })).toBeNull()
  })
})

describe('stale source detection', () => {
  it('only a strictly newer mtime than the recorded one is stale', () => {
    expect(isKnowledgeSourceStale(2000, 1000)).toBe(true)
    expect(isKnowledgeSourceStale(1000, 1000)).toBe(false)
    expect(isKnowledgeSourceStale(999, 1000)).toBe(false)
    expect(isKnowledgeSourceStale(null, 1000)).toBe(false)
    expect(isKnowledgeSourceStale(2000, null)).toBe(false)
    expect(isKnowledgeSourceStale(NaN, 1000)).toBe(false)
  })

  it('store records mtime on ingest/re-extract and exposes stale on every mapped file', () => {
    const store = read('src/main/storage/knowledge-store.ts')
    expect(store).toContain("import { isKnowledgeSourceStale }")
    expect(store).toContain('sourceMtimeMs: sourceMtimeMs(filePath)')
    expect(store).toContain('updateKnowledgeFileSourceMtime(id, sourceMtimeMs(row.source_path))')
    expect(store).toMatch(/baseId: row\.base_id,\s*stale\s*\}/)
    const db = read('src/main/storage/database.ts')
    expect(db).toContain('source_mtime_ms INTEGER')
    expect(db).toContain('ALTER TABLE knowledge_files ADD COLUMN source_mtime_ms')
    const types = read('src/shared/types/knowledge.ts')
    expect(types).toContain('stale?: boolean')
    const panel = read('src/renderer/src/components/knowledge/KnowledgePanel.tsx')
    expect(panel).toContain('record.stale')
    expect(panel).toContain('staleSourceTooltip')
  })

  it('raw FTS search wires the short-term LIKE path and per-term title fallback', () => {
    const db = read('src/main/storage/knowledge.db.ts')
    expect(db).toContain('for (const term of shortTerms)')
    expect(db).toContain('planKnowledgeFtsQuery')
    expect(db).toContain('FROM knowledge_files k')
    expect(db).toContain('const titleClauses = terms.map')
    expect(db).not.toMatch(/WHERE \(title LIKE \? OR file_path LIKE \?\) \$\{baseClause\}/)
  })
})

describe('large-document compile windows', () => {
  const largeDoc = (() => {
    const lines = ['HEAD_MARKER']
    for (let i = 0; i < 1400; i++) lines.push(`paragraph ${String(i).padStart(4, '0')} ` + 'x'.repeat(50))
    lines.push('TAIL_MARKER')
    return lines.join('\n')
  })()

  it('splits huge content into bounded, overlapping, newline-friendly windows', () => {
    expect(splitForCompileWindows('short')).toEqual(['short'])
    const chunks = splitForCompileWindows(largeDoc)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) {
      expect(c.length).toBeGreaterThan(0)
      expect(c.length).toBeLessThanOrEqual(18000)
    }
    expect(chunks[0].startsWith('HEAD_MARKER')).toBe(true)
    expect(chunks[chunks.length - 1].endsWith('TAIL_MARKER')).toBe(true)
    // Overlap means the tail of chunk N reappears at the head of chunk N+1.
    const next = chunks[1]
    const tail = chunks[0].slice(-400)
    expect(next.slice(0, 1200)).toContain(tail.slice(50, 200))
    // No chunk may contain the whole huge document.
    expect(chunks.some((c) => c.length >= largeDoc.length)).toBe(false)
  })

  it('compiles every window, feeds prior actions forward and applies once at the end', async () => {
    state.rawContent = largeDoc
    const mgr = new KnowledgeManager()
    mgr.setConfig('key', 'http://localhost', {} as any, 'model')
    const res = await mgr.compileFile('f1')
    expect(res.ok).toBe(true)
    expect(state.compileCalls.length).toBeGreaterThan(1)
    for (const call of state.compileCalls) {
      expect(call.rawFiles).toHaveLength(1)
      expect(call.rawFiles[0].content.length).toBeLessThanOrEqual(18000)
      expect(call.rawFiles[0].chunkNote).toMatch(/part \d+ of \d+/)
    }
    expect(state.compileCalls[0].rawFiles[0].content).toContain('HEAD_MARKER')
    expect(state.compileCalls[state.compileCalls.length - 1].rawFiles[0].content).toContain('TAIL_MARKER')
    // Chunk 2 sees chunk 1's pending source page as a merge target.
    expect(state.compileCalls[1].existingPages.some((p: any) => p.filePath === 'sources/doc.md')).toBe(true)
    // One atomic apply with merged actions (same path collapses to the latest).
    expect(state.applied).toHaveLength(1)
    expect(state.applied[0].compiledIds).toEqual(['f1'])
    expect(state.applied[0].actions).toHaveLength(1)
    expect(state.applied[0].actions[0].content).toContain(`part ${state.compileCalls.length}`)
    expect(state.applied[0].logEntry).toContain(`[1/${state.compileCalls.length}]`)
    expect(state.applied[0].logEntry).toContain(`[${state.compileCalls.length}/${state.compileCalls.length}]`)
  })

  it('a later window failure aborts without marking compiled or applying partial pages', async () => {
    state.rawContent = largeDoc
    state.failOnChunk = 2
    const mgr = new KnowledgeManager()
    mgr.setConfig('key', 'http://localhost', {} as any, 'model')
    const res = await mgr.compileFile('f1')
    expect(res.ok).toBe(false)
    expect(res.written).toBe(0)
    expect(res.log).toContain('[2/')
    expect(state.compileCalls).toHaveLength(2)
    expect(state.applied).toHaveLength(0)
  })

  it('the compiler prompt receives the chunk note and no window exceeds its slice limit', () => {
    const compiler = read('src/renderer/src/agent/one-shot-agent/KnowledgeCompilerAgent.ts')
    expect(compiler).toContain('chunkNote?: string')
    expect(compiler).toContain('f.chunkNote')
    expect(compiler).toContain('input.rawFile.chunkNote')
    const manager = read('src/renderer/src/knowledge/KnowledgeManager.ts')
    expect(manager).toContain('splitForCompileWindows(content)')
    expect(manager).toContain('mergedActions.set(action.filePath, action)')
    expect(manager).toContain('const logEntry =')
  })
})
