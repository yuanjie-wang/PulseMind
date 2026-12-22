import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// 2026-12-22 索引审计：storage 各查询的补齐索引（记忆/浏览器/例程/流水线/知识库/
// 软删清理）必须在 database.ts 里以 IF NOT EXISTS 落地，且顺序正确——依赖迁移
// ALTER 列的索引必须在 ALTER 之后、依赖 knowledge_files.base_id 的知识库索引必须
// 在 runKnowledgeSchemaMigrations 补齐 base_id 之后（否则老库静默降级）。
// 真库创建断言由 scripts/probe-usage-analytics-db.mjs 的 storage 检查覆盖。

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

describe('storage query indexes (database.ts)', () => {
  const src = read('src/main/storage/database.ts')

  const storageIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_projects_created_at ON projects(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_routine_runs_parent_started ON routine_runs(parent_run_id, started_at DESC)',
    "CREATE INDEX IF NOT EXISTS idx_routine_runs_running_started ON routine_runs(started_at) WHERE status = 'running'",
    'CREATE INDEX IF NOT EXISTS idx_pipeline_runs_workflow_status ON pipeline_runs(workflow_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_pipeline_runs_batch ON pipeline_runs(batch_id)',
    'CREATE INDEX IF NOT EXISTS idx_browser_history_last_visit ON browser_history(last_visit_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_browser_favorites_created ON browser_favorites(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_browser_favorites_updated ON browser_favorites(updated_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_memory_pages_content_hash ON memory_pages(content_hash)',
    'CREATE INDEX IF NOT EXISTS idx_memory_pages_live_type ON memory_pages(type) WHERE superseded_by IS NULL AND retired_at IS NULL',
    "CREATE INDEX IF NOT EXISTS idx_memory_pages_live_list ON memory_pages(updated_at DESC) WHERE superseded_by IS NULL AND retired_at IS NULL AND type <> 'experience'",
    'CREATE INDEX IF NOT EXISTS idx_experience_uses_superseded_by ON experience_uses(superseded_by)',
    'CREATE INDEX IF NOT EXISTS idx_conversations_deleted_at ON conversations(deleted_at) WHERE deleted_at IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS idx_conversations_origin_tab_updated ON conversations(origin, tab_key, updated_at DESC)',
  ]

  const knowledgeIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_knowledge_source_path ON knowledge_files(source_path, base_id)',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_source_url ON knowledge_files(source_url, base_id)',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_content_hash ON knowledge_files(content_hash, base_id)',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_file_path_base ON knowledge_files(file_path, base_id)',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_base_created ON knowledge_files(base_id, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_base_status_created ON knowledge_files(base_id, status, created_at DESC)',
  ]

  it('defines every storage lookup/order index with IF NOT EXISTS', () => {
    for (const sql of storageIndexes) expect(src).toContain(sql)
  })

  it('defines every base-scoped knowledge index with IF NOT EXISTS', () => {
    for (const sql of knowledgeIndexes) expect(src).toContain(sql)
  })

  it('creates storage indexes after the migration ALTERs that add their columns', () => {
    const storageAt = src.indexOf('const storageIndexes = [')
    expect(storageAt).toBeGreaterThan(-1)
    expect(storageAt).toBeGreaterThan(src.indexOf('ALTER TABLE conversations ADD COLUMN deleted_at TEXT'))
    expect(storageAt).toBeGreaterThan(src.indexOf('ALTER TABLE memory_pages ADD COLUMN retired_at TEXT'))
    expect(storageAt).toBeGreaterThan(src.indexOf('ALTER TABLE conversations ADD COLUMN tab_key TEXT'))
    expect(storageAt).toBeLessThan(src.indexOf('migrateKnowledgeFavoriteSource(database)'))
  })

  it('creates base-scoped knowledge indexes only after base_id is guaranteed', () => {
    const knowledgeAt = src.indexOf('const knowledgeIndexes = [')
    expect(knowledgeAt).toBeGreaterThan(-1)
    // 必须在最老的 group_id → base_id 迁移分支之后、且位于 runKnowledgeSchemaMigrations 内
    expect(knowledgeAt).toBeGreaterThan(src.indexOf('function runKnowledgeSchemaMigrations'))
    expect(knowledgeAt).toBeGreaterThan(src.indexOf("ALTER TABLE knowledge_files ADD COLUMN base_id TEXT NOT NULL DEFAULT 'default'"))
    expect(knowledgeAt).toBeGreaterThan(src.indexOf('CREATE INDEX IF NOT EXISTS idx_knowledge_base ON knowledge_files(base_id)'))
    // 不得放进 createTables 的建表大脚本（旧库 CREATE TABLE IF NOT EXISTS 跳过，base_id 尚不存在）
    const createTablesAt = src.indexOf('function createTables')
    const schemaEnd = src.indexOf('// ── Schema migrations for existing databases ──')
    expect(knowledgeAt > schemaEnd || createTablesAt === -1).toBe(true)
  })

  it('keeps each storage/knowledge index creation single-sourced', () => {
    for (const sql of [...storageIndexes, ...knowledgeIndexes]) {
      const name = sql.match(/idx_[a-z0-9_]+/)?.[0]
      expect(name, sql).toBeTruthy()
      expect(src.split(`CREATE INDEX IF NOT EXISTS ${name} `).length - 1, name).toBe(1)
    }
  })
})
