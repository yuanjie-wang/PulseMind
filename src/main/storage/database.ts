import { existsSync, readdirSync, mkdirSync, renameSync, copyFileSync, rmSync } from 'node:fs'
import { memoryContentHash } from '../../shared/memory/content-hash'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { DATA_DIR, KNOWLEDGE_RAW_DIR, KNOWLEDGE_WIKI_DIR, getBaseRawDir, getBaseWikiDir } from './index'

const DB_PATH = join(DATA_DIR, 'db', 'pulsemind.db')

let db: Database.Database

function openDb(): Database.Database {
  console.log(`[DB] Opening database at ${DB_PATH}`)
  const conn = new Database(DB_PATH)
  // journal_mode persists in the file; every setting below it is per-connection,
  // which is why this function is the single choke point (reinitializeDb too).
  conn.pragma('journal_mode = WAL')
  // WAL + FULL fsyncs on every commit, and a message save is one commit — the
  // agent streams them by the dozen. NORMAL keeps WAL durability (a crash can
  // lose the last commits, not corrupt the file) at a fraction of the writes.
  conn.pragma('synchronous = NORMAL')
  conn.pragma('foreign_keys = ON')
  conn.pragma('busy_timeout = 5000')
  // Page cache, negative = KiB. Default is 2 MiB — a conversation-list scan
  // plus an FTS query already blows through it.
  conn.pragma('cache_size = -32768')
  // Read-only mmap: turns the hot scans (listConversations, FTS) into page-table
  // lookups instead of read() syscalls.
  conn.pragma('mmap_size = 268435456')
  // Otherwise sorting/grouping spills to a temp file — the stats aggregates sort
  // by an expression, so they always spill.
  conn.pragma('temp_store = MEMORY')
  console.log('[DB] Database opened successfully')
  return conn
}

/** Get the current DB connection. Throws if not yet initialized. */
export function getDb(): Database.Database {
  if (!db) throw new Error('Database not initialized. Call initializeDatabase() first.')
  return db
}

/** Verify the database connection is alive with a simple query. */
export function isDbHealthy(): boolean {
  if (!db) return false
  try {
    db.prepare('SELECT 1').get()
    return true
  } catch {
    return false
  }
}

/** Reconnect if the connection is unhealthy. Returns true after recovery or if already healthy. */
export function ensureDbHealthy(): boolean {
  if (isDbHealthy()) return true
  console.warn('[DB] Connection unhealthy, reinitializing...')
  reinitializeDb()
  return isDbHealthy()
}

export function reinitializeDb(): void {
  if (db) {
    try { db.close() } catch { /* ignore */ }
    db = undefined as any
  }
  db = openDb()
  console.log('[DB] Database connection reinitialized')
}

// ── Schema ──

function createTables(): void {
  const database = getDb()

  database.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id        TEXT PRIMARY KEY,
      title     TEXT NOT NULL DEFAULT '新对话',
      type      TEXT NOT NULL DEFAULT 'normal',
      rect_id   TEXT,
      summary   TEXT,
      keywords  TEXT,
      pinned    INTEGER NOT NULL DEFAULT 0,
      project_id TEXT,
      workspace_dir TEXT,
      plan_json TEXT,
      extracted_msg_count INTEGER NOT NULL DEFAULT 0,
      experience_extracted_count INTEGER NOT NULL DEFAULT 0,
      history_summary TEXT,
      history_summary_frontier TEXT,
      tab_key TEXT,
      fork_seed_id TEXT,
      inherited_message_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role            TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content         TEXT NOT NULL DEFAULT '',
      content_blocks  TEXT,
      liked           INTEGER NOT NULL DEFAULT 0,
      favorited       INTEGER NOT NULL DEFAULT 0,
      processing_ms   INTEGER,
      ttft_ms         INTEGER,
      request_ms      INTEGER,
      input_tokens    INTEGER,
      output_tokens   INTEGER,
      cached_tokens   INTEGER,
      auto_summary    INTEGER NOT NULL DEFAULT 0,
      compressed_ids  TEXT,
      client_message_id TEXT,
      created_at      TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON messages(conversation_id, created_at ASC);
    -- 裸 created_at 索引（2026-12-16 性能刀）：统计页的窗口过滤改写成 sargable
    -- 的 created_at >= ?（ISO-Z 字典序=时间序）后，缓存命中率/工具榜查询从
    -- 59K 行全扫降到索引区间扫。
    CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_created_at ON conversations(created_at);
    CREATE INDEX IF NOT EXISTS idx_conversations_type ON conversations(type);
    CREATE INDEX IF NOT EXISTS idx_conversations_rect_id ON conversations(rect_id);

    CREATE TABLE IF NOT EXISTS memories (
      id          TEXT PRIMARY KEY,
      content     TEXT NOT NULL,
      type        TEXT NOT NULL DEFAULT 'auto'
                    CHECK(type IN ('auto', 'manual', 'decision', 'fact', 'preference', 'experience')),
      category    TEXT NOT NULL DEFAULT 'general'
                    CHECK(category IN ('code', 'architecture', 'user_pref', 'decision', 'general', 'experience')),
      source      TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      content_hash TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
    CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
    CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories(created_at);

    CREATE TABLE IF NOT EXISTS token_usage (
      id             TEXT PRIMARY KEY,
      input_tokens   INTEGER NOT NULL DEFAULT 0,
      output_tokens  INTEGER NOT NULL DEFAULT 0,
      cached_tokens  INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_token_usage_created_at ON token_usage(created_at);

    CREATE TABLE IF NOT EXISTS knowledge_files (
      id            TEXT PRIMARY KEY,
      file_path     TEXT NOT NULL,
      title         TEXT NOT NULL DEFAULT '',
      source_type   TEXT NOT NULL DEFAULT 'file'
                      CHECK(source_type IN ('file', 'url', 'experience', 'favorite')),
      source_url    TEXT,
      source_path   TEXT,
      conv_id       TEXT,
      content_hash  TEXT,
      status        TEXT NOT NULL DEFAULT 'raw'
                      CHECK(status IN ('raw', 'compiled')),
      wiki_outputs  TEXT,
      created_at    TEXT NOT NULL,
      compiled_at   TEXT,
      base_id       TEXT NOT NULL DEFAULT 'default',
      source_mtime_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_status ON knowledge_files(status);
    CREATE INDEX IF NOT EXISTS idx_knowledge_source_type ON knowledge_files(source_type);
    CREATE INDEX IF NOT EXISTS idx_knowledge_created_at ON knowledge_files(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_knowledge_list_query ON knowledge_files(source_type, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_knowledge_file_path ON knowledge_files(file_path);

    -- Knowledge bases: each base has physical file isolation (raw/ + wiki/).
    -- The 'default' base is implicit and cannot be deleted.
    CREATE TABLE IF NOT EXISTS knowledge_bases (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      color_hue  INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tool_results (
      ref_id          TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      block_index     INTEGER NOT NULL,
      tool_use_id     TEXT NOT NULL,
      content         TEXT NOT NULL DEFAULT '',
      is_error        INTEGER NOT NULL DEFAULT 0,
      -- 落库即带工具名（2026-12-16 性能刀）：统计侧 script ROI 用
      -- tool_name='script' 砍掉 substr-LIKE 全扫、工具榜用 GROUP BY tool_name
      -- 取代 json_each 逐块解析。NULL = 待回填，'' = 回填时找不到配对块。
      tool_name       TEXT,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tool_results_conv ON tool_results(conversation_id);
    -- 注意：tool_name 上的索引不能放这里。已存在的库走 CREATE TABLE IF NOT
    -- EXISTS（保持旧形状、无 tool_name 列），而本脚本的 CREATE INDEX 会先于
    -- 下方 ALTER 执行 → "no such column: tool_name" 直接炸掉整个初始化。
    -- 该索引在 ALTER 迁移段里建（见 backfillToolResultNames 上方的迁移臂）。

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      content, file_rowid UNINDEXED, chunk_offset UNINDEXED, tokenize='trigram'
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_wiki_fts USING fts5(
      title, content, path UNINDEXED, base_id UNINDEXED, tokenize='trigram'
    );

    CREATE TABLE IF NOT EXISTS tool_preferences (
      tool_name TEXT PRIMARY KEY,
      enabled   INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS skill_preferences (
      id                      INTEGER PRIMARY KEY DEFAULT 1 CHECK(id = 1),
      -- enabled_skills is a legacy snapshot kept for read-back/diagnostics only;
      -- the authoritative switch is disabled_skills (empty = all skills on).
      enabled_skills          TEXT NOT NULL DEFAULT '[]',
      disabled_skills         TEXT NOT NULL DEFAULT '[]',
      skill_keywords           TEXT NOT NULL DEFAULT '{}',
      processed_conversations TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS experiences (
      id                    TEXT PRIMARY KEY,
      name                  TEXT UNIQUE NOT NULL,
      title                 TEXT NOT NULL,
      description           TEXT NOT NULL DEFAULT '',
      category              TEXT NOT NULL DEFAULT 'general',
      source_conversation_id TEXT,
      created_at            TEXT NOT NULL,
      last_used_at          TEXT,
      use_count             INTEGER NOT NULL DEFAULT 0,
      triggers              TEXT NOT NULL DEFAULT '[]'
    );

    CREATE INDEX IF NOT EXISTS idx_experiences_created_at ON experiences(created_at);
    CREATE INDEX IF NOT EXISTS idx_experiences_last_used ON experiences(last_used_at);

    -- 记忆页（PLAN-memory-wiki，2026-10-25）：记忆 wiki 化的统一存储，记忆与经验
    -- （type='experience'）同库同协议。title 与 alias 共用一个 NOCASE 命名空间，
    -- 唯一性由写路径（memory-pages-store 的冲突判定）保证——title 上不放 UNIQUE
    -- 是因为 COLLATE NOCASE 的 UNIQUE 与迁移期大小写变体兼容性由显式判定更可控。
    -- FTS 独立表（无 content=）：memories_fts 的 external content + 手工同步是
    -- 已付过学费的坑；trigram 是中文子串的正解（knowledge_fts 同款）。
    CREATE TABLE IF NOT EXISTS memory_pages (
      id                    TEXT PRIMARY KEY,
      title                 TEXT NOT NULL,
      type                  TEXT NOT NULL CHECK(type IN ('preference', 'decision', 'fact', 'experience')),
      body                  TEXT NOT NULL,
      aliases               TEXT NOT NULL DEFAULT '[]',
      links                 TEXT NOT NULL DEFAULT '[]',
      superseded_by         TEXT,
      source_conversation_id TEXT,
      files_json            TEXT,
      maturity              TEXT NOT NULL DEFAULT 'clue',
      recurrence            INTEGER NOT NULL DEFAULT 0,
      last_reinforced_at    TEXT,
      sop_attempts          INTEGER NOT NULL DEFAULT 0,
      sop_last_attempt_at   TEXT,
      enabled               INTEGER NOT NULL DEFAULT 1,
      use_count             INTEGER NOT NULL DEFAULT 0,
      last_used_at          TEXT,
      content_hash          TEXT NOT NULL,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_pages_type ON memory_pages(type);
    CREATE INDEX IF NOT EXISTS idx_memory_pages_updated ON memory_pages(updated_at DESC);

    -- 经验流水（2026-11-12 经验 SKILL 化）：经验的正文与静态元数据已搬到磁盘
    -- 「~/.pulsemind/experience/<id>/EXPERIENCE.md」，这里只承接「用了几次、何时用、
    -- 采没采纳、退没退役」。键是经验目录名，也就是磁盘上的身份。
    CREATE TABLE IF NOT EXISTS experience_uses (
      id                     TEXT PRIMARY KEY,
      use_count              INTEGER NOT NULL DEFAULT 0,
      recurrence             INTEGER NOT NULL DEFAULT 0,
      last_used_at           TEXT,
      last_reinforced_at     TEXT,
      sop_attempts           INTEGER NOT NULL DEFAULT 0,
      sop_last_attempt_at    TEXT,
      superseded_by          TEXT,
      retired_at             TEXT,
      retired_reason         TEXT,
      source_conversation_id TEXT,
      enabled                INTEGER NOT NULL DEFAULT 1,
      recurrence_notes       TEXT,
      created_at             TEXT NOT NULL,
      updated_at             TEXT NOT NULL
    );

    -- 技能使用计数（2026-10-27）：pick_skill 选中已注册技能时 +1（经验页的对应物是
    -- memory_pages.use_count）。按技能名键控——内置技能不在任何表里，这是它们唯一的
    -- 持久化落点；技能被删除时行留着无害（重装同名即续计）。
    CREATE TABLE IF NOT EXISTS skill_uses (
      name          TEXT PRIMARY KEY,
      use_count     INTEGER NOT NULL DEFAULT 0,
      last_used_at  TEXT
    );
    -- E3（PLAN-capability-followups）：一句话结论，recall/卡片描述消费；旧行 NULL。

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_pages_fts USING fts5(
      title, aliases_text, body, page_id UNINDEXED, tokenize='trigram'
    );

    -- 专家配置包：只描述身份 + 绑定知识 + 托管参数。旧的 allowed_tools /
    -- allowed_mcp_servers / allowed_skills / is_built_in / summonable 已废弃
    -- （能力与全局保持一致）；老库里的这些列原样留着不删，见下方迁移说明。
    CREATE TABLE IF NOT EXISTS subagent_profiles (
      id                  TEXT PRIMARY KEY,
      name                TEXT NOT NULL,
      base_prompt         TEXT NOT NULL DEFAULT '',
      description         TEXT NOT NULL DEFAULT '',
      icon                TEXT,
      methodology         TEXT NOT NULL DEFAULT '',
      output_spec         TEXT NOT NULL DEFAULT '',
      constraints         TEXT NOT NULL DEFAULT '',
      knowledge_file_ids  TEXT NOT NULL DEFAULT '[]',
      profile_id          TEXT,
      max_tokens          INTEGER,
      max_loop_iterations INTEGER,
      enabled             INTEGER NOT NULL DEFAULT 1
    );

    -- Worktree grants (worktree follow-up, 2026-12-17): agent-created trees
    -- are writable per session through the runtime worktreeDirs ctx; this
    -- table makes that permission survive a restart so continuing the same
    -- conversation can still write the tree it created. Permission scope only
    -- — git remains the single source of truth for worktree state; missing
    -- directories are dropped when the session is rebuilt.
    CREATE TABLE IF NOT EXISTS session_worktrees (
      session_id TEXT NOT NULL,
      path       TEXT NOT NULL,
      PRIMARY KEY (session_id, path)
    );

    -- ForkSeed pointer storage (PLAN-subagent-unification M2): a fork child
    -- references an immutable compressed wire-prefix snapshot instead of
    -- copying every parent message row into the child conversation.
    CREATE TABLE IF NOT EXISTS fork_seeds (
      id                   TEXT PRIMARY KEY,
      root_conversation_id TEXT NOT NULL,
      prefix_key           TEXT NOT NULL,
      payload              BLOB NOT NULL,
      created_at           TEXT NOT NULL,
      UNIQUE(root_conversation_id, prefix_key)
    );
    CREATE INDEX IF NOT EXISTS idx_fork_seeds_root ON fork_seeds(root_conversation_id);

    -- Background task ledger (M3): subagent / plan-node / plan lifecycle rows.
    CREATE TABLE IF NOT EXISTS background_tasks (
      id                  TEXT PRIMARY KEY,
      root_conversation_id TEXT NOT NULL,
      kind                TEXT NOT NULL,
      title               TEXT NOT NULL DEFAULT '',
      status              TEXT NOT NULL,
      sub_conversation_id TEXT,
      plan_id             TEXT,
      created_at          TEXT NOT NULL,
      finished_at         TEXT,
      result_json         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_background_tasks_root ON background_tasks(root_conversation_id);
  `)

  // ── Schema migrations for existing databases ──
  // ALTER TABLE will fail if column already exists, so we catch and ignore.
  try { database.exec('ALTER TABLE conversations ADD COLUMN summary TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN keywords TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN plan_json TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN origin TEXT') } catch {}
  // 2026-11-03 扩展面板按 Chrome 页签隔离历史：tab_key 与 origin 同由
  // updateConversationOrigin 盖章（NULL = 未归属，由第一个打开的页签收养）。
  try { database.exec('ALTER TABLE conversations ADD COLUMN tab_key TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN extracted_msg_count INTEGER NOT NULL DEFAULT 0') } catch {}
  // P0 (PLAN-memory-extraction-dedup): memories carry a normalized-content hash for
  // the save-layer dedup gate; existing rows are backfilled once here.
  try { database.exec('ALTER TABLE memories ADD COLUMN content_hash TEXT') } catch {}
  // The index must come AFTER the ALTER: createTables' blanket exec runs on
  // every startup, and on an existing database the column only exists once
  // this ALTER has run — an index there failed with SQLITE_ERROR, which the
  // init catch used to treat as corruption (database deleted). Never add a
  // new-column index to that exec.
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(content_hash)') } catch {}
  try { database.exec('ALTER TABLE experiences ADD COLUMN files_json TEXT') } catch {}
  // E3（PLAN-capability-followups）：记忆页一句话结论（recall 信封/卡片描述）。
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN summary TEXT') } catch {}
  // PLAN-experience-sop 刀一：经验页成熟度（files ⇒ 'sop' 派生，存储层执法）+
  // reinforce 重现记账（二阶段自动固化的资格信号）。
  try { database.exec("ALTER TABLE memory_pages ADD COLUMN maturity TEXT NOT NULL DEFAULT 'clue'") } catch {}
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN recurrence INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN last_reinforced_at TEXT') } catch {}
  // PLAN-experience-sop 刀四：自动固化的失败记账（24h 退避 + 3 次退役）。
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN sop_attempts INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN sop_last_attempt_at TEXT') } catch {}
  // 2026-10-27 经验卡开关（经验也是技能）：停用 = 不进候选/提示/自动固化；旧行默认启用。
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1') } catch {}
  try { database.exec('ALTER TABLE experience_uses ADD COLUMN recurrence_notes TEXT') } catch {}
  // 2026-10-27 退役软态 → 2026-11-12 用户裁定改硬删除：retire 现在删行删 FTS 影子，
  // 这两列保留定义只为旧库平稳 ALTER，活页上恒为 NULL，不再写入。
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN retired_at TEXT') } catch {}
  try { database.exec('ALTER TABLE memory_pages ADD COLUMN retire_reason TEXT') } catch {}
  try {
    const missing = database.prepare('SELECT id, content FROM memories WHERE content_hash IS NULL').all() as Array<{ id: string; content: string }>
    if (missing.length > 0) {
      const upd = database.prepare('UPDATE memories SET content_hash = ? WHERE id = ?')
      const backfill = database.transaction(() => {
        for (const row of missing) upd.run(memoryContentHash(row.content), row.id)
      })
      backfill()
      console.log(`[DB] backfilled ${missing.length} memory content hash(es)`)
    }
  } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN experience_extracted_count INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN history_summary TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN history_summary_frontier TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN fork_seed_id TEXT') } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN inherited_message_count INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_conversations_fork_seed ON conversations(fork_seed_id)') } catch {}
  // P1-B（2026-11-17）：压缩事实的冷恢复 carrier。onCompaction 是 fire-and-forget，
  // 重启后 engine.lastCompaction 归 null，已压缩 chip 与环形进度条的压缩后投影都会退回
  // 压缩前水位（AgentEngine.ts:254 的注释已记下这个缺口）。摘要文本由上面的
  // history_summary 承载，这里只存整条事件的 JSON，供冷启动原样回灌。
  try { database.exec('ALTER TABLE conversations ADD COLUMN last_compaction TEXT') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN liked INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN favorited INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN processing_ms INTEGER') } catch {}
  // 性能统计两列（2027-01-02）：ttft_ms 首字延迟、request_ms 单次请求耗时。
  // 旧行保持 NULL（无样本）；与 processing_ms 的回合语义正交，仅新请求写入。
  try { database.exec('ALTER TABLE messages ADD COLUMN ttft_ms INTEGER') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN request_ms INTEGER') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN input_tokens INTEGER') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN output_tokens INTEGER') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN cached_tokens INTEGER') } catch {}
  // tool_name (2026-12-16 性能刀)：tool_results 落库即带工具名，统计侧免掉
  // json_each 全库解析与 substr-LIKE 全扫（见建表处注释）。NULL = 历史行待
  // 回填（runDeferredDbMaintenance 里一次性补齐），'' = 回填时找不到配对块。
  try { database.exec('ALTER TABLE tool_results ADD COLUMN tool_name TEXT') } catch {}
  // 名字列的索引必须跟在 ALTER 之后建：升级库的列由上一行补出，建表大脚本
  // 里建不了（那里 CREATE TABLE IF NOT EXISTS 对已存在的旧形状库是跳过的）。
  // 新装库 ALTER 抛重复列被吞、列已在建表脚本里 → 这行照常建出。
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_tool_results_tool_name ON tool_results(tool_name)') } catch {}
  // cached_tokens (2026-10-24): the provider-reported prefix-cache hit share of
  // input_tokens. Without it the DB cannot answer "what did this task actually
  // cost" once the llm-requests dumps are pruned — a 410-request translation
  // task left only its last 60 dumps, and its true 83% hit rate had to be
  // reconstructed by hand from those.
  try { database.exec('ALTER TABLE token_usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0') } catch {}
  // summary (2026-11-15): 阶段结算的 summary 落库——运行视图的「每个节点做了什么/
  // 最终结果」需要它；此前只有 verdict/artifacts，摘要只活在转写里。
  try { database.exec('ALTER TABLE pipeline_stage_runs ADD COLUMN summary TEXT') } catch {}
  // conclusion (2026-11-16): 运行级最终结论（到达 DONE 时引擎写入）——运行
  // 视图「最终结果」的一等数据面。
  try { database.exec('ALTER TABLE pipeline_runs ADD COLUMN conclusion TEXT') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN auto_summary INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE messages ADD COLUMN compressed_ids TEXT') } catch {}
  // B1-a（2026-11-17）：提交侧的客户端消息 id，为「同一条已提交输入只落一行」留一个
  // 数据库级锚点。id 现由 renderer 在 prepareTurn 生成（msg_<ts>_<rand>）并作为主键
  // upsert，幂等已由 PRIMARY KEY 提供；这一列是防御性的第二道锁——等 B1-b 把 uuid
  // 从 UI 点击一路透传下来，它才成为真正的不变量。
  try { database.exec('ALTER TABLE messages ADD COLUMN client_message_id TEXT') } catch {}
  // 与 idx_memories_content_hash 同理：索引必须在本条 ALTER 之后建（B1-a 铺路契约，
  // 见 tests/message-client-id-schema.test.ts）。
  try { database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_id ON messages(conversation_id, client_message_id)') } catch {}
  // 维护 conversations.message_count 列与原子触发器，让 listConversations 避免
  // 对每个会话执行 O(总消息数) 的相关子查询 COUNT(*)。仅对 NULL 存量行一次性回填。
  try { database.exec('ALTER TABLE conversations ADD COLUMN message_count INTEGER') } catch {}
  try {
    const missingCount = database.prepare('SELECT 1 FROM conversations WHERE message_count IS NULL LIMIT 1').get()
    if (missingCount) {
      database.exec(
        'UPDATE conversations SET message_count = (SELECT COUNT(*) FROM messages WHERE conversation_id = conversations.id) WHERE message_count IS NULL'
      )
    }
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_messages_after_insert AFTER INSERT ON messages
      BEGIN
        UPDATE conversations SET message_count = COALESCE(message_count, 0) + 1 WHERE id = NEW.conversation_id;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_messages_after_delete AFTER DELETE ON messages
      BEGIN
        UPDATE conversations SET message_count = MAX(0, COALESCE(message_count, 0) - 1) WHERE id = OLD.conversation_id;
      END;
    `)
  } catch {}
  // Ensure tool_results has the is_error column
  try { database.exec('ALTER TABLE tool_results ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0') } catch {}
  try { database.exec('ALTER TABLE knowledge_files ADD COLUMN wiki_outputs TEXT') } catch {}
  // Source file mtime recorded at extraction/re-extraction: lets get/list
  // surface `stale` when the user's original file changed after import
  // without touching the DB on every read (legacy rows stay NULL → not stale).
  try { database.exec('ALTER TABLE knowledge_files ADD COLUMN source_mtime_ms INTEGER') } catch {}
  try { database.exec("ALTER TABLE experiences ADD COLUMN triggers TEXT NOT NULL DEFAULT '[]'") } catch {}
  // PLAN-experience-iteration: `updated_at` marks a record as iterated (set only
  // when a targetName save lands with a changed content hash), `content_hash`
  // is the save-layer gate that skips a no-op SKILL.md rewrite.
  try { database.exec('ALTER TABLE experiences ADD COLUMN updated_at TEXT') } catch {}
  try { database.exec('ALTER TABLE experiences ADD COLUMN content_hash TEXT') } catch {}
  // PLAN-experience-outcome M1: real-execution outcome counters {ok, fail,
  // lastOutcomeAt} — written by the exec settlement's static script matcher,
  // read by the envelope tail / panel. Never touched by save() (the upsert's
  // column list omits it, so revisions preserve the counters).
  try { database.exec('ALTER TABLE experiences ADD COLUMN outcome_json TEXT') } catch {}
  // 2026-11-04: skills default to ON (user ruling 「把缺省当作打开就行」). The
  // old `enabled_skills` list stops driving state — an imported/template skill
  // missing from it used to come up disabled on every fresh install. The new
  // authoritative column is the explicit opt-OUT list; absent/NULL = all on.
  try { database.exec("ALTER TABLE skill_preferences ADD COLUMN disabled_skills TEXT NOT NULL DEFAULT '[]'") } catch {}
  // 2026-11-08（workflow canvas 二期）：用户自定义输入变量的实际取值（launch
  // 时逐实例落一份 JSON；plan 去预设化后运行记录要能回答「这次用了什么输入」）。
  try { database.exec('ALTER TABLE pipeline_runs ADD COLUMN inputs_json TEXT') } catch {}
  // 2026-11-08（P1 任务共享内核）：触发来源 manual/schedule（定时触发面）。
  try { database.exec('ALTER TABLE pipeline_runs ADD COLUMN trigger TEXT') } catch {}
  // P2 批量归属：同一次 CSV 批量铸的实例行共享 batch_id（运行记录归组/停止面）。
  try { database.exec('ALTER TABLE pipeline_runs ADD COLUMN batch_id TEXT') } catch {}
  // 2026-11-18 重跑/续跑：实例的 plan 文件路径落库——重跑要把同一份 plan 喂回
  // 阶段 prompt（此前只存在入队参数里，运行记录里无从还原）。
  try { database.exec('ALTER TABLE pipeline_runs ADD COLUMN plan_path TEXT') } catch {}

  // ── PLAN-0.4.0 M3/M6: projects, routine-run history, audit log ──
  // Projects are named fixed workspaces picked on the welcome page (the
  // management UI is gone). `sandbox_json` is a leftover of the removed
  // sandbox-policy era: fresh schemas get a DEFAULT, project-store.create
  // always writes '{}', nothing reads it.
  database.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      extra_workspace_dirs TEXT,
      overview      TEXT,
      icon          TEXT,
      color_hue     INTEGER,
      sandbox_json  TEXT NOT NULL DEFAULT '{}',
      sort_order    INTEGER,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routine_runs (
      id              TEXT PRIMARY KEY,
      routine_id      TEXT NOT NULL,
      conversation_id TEXT,
      status          TEXT NOT NULL,
      trigger         TEXT NOT NULL,
      started_at      TEXT NOT NULL,
      finished_at     TEXT,
      error           TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS pipeline_runs (
      id              TEXT PRIMARY KEY,
      workflow_id     TEXT NOT NULL,
      workflow_name   TEXT NOT NULL,
      objective       TEXT,
      baseline_commit TEXT,
      workspace_dir   TEXT,
      status          TEXT NOT NULL,
      trigger         TEXT,
      batch_id        TEXT,
      current_node    TEXT,
      started_at      TEXT NOT NULL,
      finished_at     TEXT,
      error           TEXT,
      inputs_json     TEXT,
      conclusion      TEXT,
      plan_path       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at DESC);

    CREATE TABLE IF NOT EXISTS pipeline_stage_runs (
      id              TEXT PRIMARY KEY,
      run_id          TEXT NOT NULL,
      node_id         TEXT NOT NULL,
      verdict         TEXT,
      continues       INTEGER NOT NULL DEFAULT 0,
      conversation_id TEXT,
      started_at      TEXT NOT NULL,
      finished_at     TEXT,
      error           TEXT,
      artifacts_json  TEXT,
      summary         TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pipeline_stage_runs_run ON pipeline_stage_runs(run_id, started_at);

    CREATE TABLE IF NOT EXISTS audit_log (
      id          TEXT PRIMARY KEY,
      ts          TEXT NOT NULL,
      scope       TEXT NOT NULL,
      actor       TEXT,
      action      TEXT NOT NULL,
      target      TEXT,
      decision    TEXT NOT NULL,
      policy_json TEXT,
      meta_json   TEXT
    );

    CREATE TABLE IF NOT EXISTS browser_history (
      url           TEXT PRIMARY KEY,
      title         TEXT,
      visit_count   INTEGER NOT NULL DEFAULT 1,
      last_visit_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS browser_favorites (
      url        TEXT PRIMARY KEY,
      title      TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

  `)
  // Conversations keep their project binding (welcome page picker); existing
  // databases get the column here.
  try { database.exec('ALTER TABLE conversations ADD COLUMN project_id TEXT') } catch {}
  // The project's identity hue moved from "hashed at render" to a stored field
  // (2026-09-16); rows created before it keep NULL until the startup backfill
  // fills them from their name — which is exactly what the renderer derived.
  try { database.exec('ALTER TABLE projects ADD COLUMN color_hue INTEGER') } catch { /* column may already exist */ }
  // Manual order from the sidebar's drag-to-reorder (2026-09-17). NULL = never
  // dragged: those rows keep their created_at order in the 'manual' sort mode,
  // so a project created after the last drag still appears newest-first.
  try { database.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER') } catch { /* column may already exist */ }
  // ≤50 字的项目概述 (2026-09-18). NULL/空 = 用户没写：会话提示词的 `## Project`
  // 小节整个不出现，而不是拼一行空的。
  try { database.exec('ALTER TABLE projects ADD COLUMN overview TEXT') } catch { /* column may already exist */ }
  // 多工作区（2026-12-31）：一个项目除主工作区外可关联多个附加工作区，存 JSON
  // 字符串数组（NULL = 无附加）。主工作区仍在 workspace_dir，旧行零迁移。
  try { database.exec('ALTER TABLE projects ADD COLUMN extra_workspace_dirs TEXT') } catch { /* column may already exist */ }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
  `)
  // ── PLAN-0.4.0 M8: per-conversation working directory ──
  // Backfill for existing rows happens in conversation-workspace.ts at startup
  // (it needs settings.workspaceDir, which is not readable synchronously here).
  try { database.exec('ALTER TABLE conversations ADD COLUMN workspace_dir TEXT') } catch { /* column may already exist */ }
  // Every conversation not explicitly bound to a project belongs to the
  // synthesized default project.
  try { database.exec("UPDATE conversations SET project_id = 'default' WHERE project_id IS NULL") } catch {}
  // ── PLAN-routine-batch: batch bookkeeping on routine_runs ──
  // parent_run_id is what makes a row a batch CHILD (parents and single runs
  // leave it NULL — the flat run history filters on that); row_index locates
  // the CSV data row, params_json snapshots the values the row ran with (the
  // retry path reads the snapshot, not the file — it may have changed), and
  // batch_json on the PARENT row records what the batch launched with. The
  // index must come after the ALTERs: on a database from before this version
  // the column does not exist until the line above adds it.
  try { database.exec('ALTER TABLE routine_runs ADD COLUMN parent_run_id TEXT') } catch { /* column may already exist */ }
  try { database.exec('ALTER TABLE routine_runs ADD COLUMN row_index INTEGER') } catch { /* column may already exist */ }
  try { database.exec('ALTER TABLE routine_runs ADD COLUMN params_json TEXT') } catch { /* column may already exist */ }
  try { database.exec('ALTER TABLE routine_runs ADD COLUMN batch_json TEXT') } catch { /* column may already exist */ }
  database.exec('CREATE INDEX IF NOT EXISTS idx_routine_runs_parent ON routine_runs(parent_run_id)')
  // ── 专家配置包 (expert config packs): extended subagent_profiles + per-conversation binding ──
  for (const col of ['description TEXT', 'methodology TEXT', 'output_spec TEXT', 'constraints TEXT', 'knowledge_file_ids TEXT']) {
    try { database.exec(`ALTER TABLE subagent_profiles ADD COLUMN ${col}`) } catch {}
  }
  try { database.exec('ALTER TABLE subagent_profiles ADD COLUMN icon TEXT') } catch {}
  // 引用关系（技能名 / 连接器 id）：专家点名自己常用的技能与连接器，随指令注入，
  // 但不是权限白名单 —— 能力仍然与全局一致。
  for (const col of ['skill_names TEXT', 'mcp_server_ids TEXT']) {
    try { database.exec(`ALTER TABLE subagent_profiles ADD COLUMN ${col}`) } catch {}
  }
  try { database.exec("UPDATE subagent_profiles SET description = '' WHERE description IS NULL") } catch {}
  try { database.exec("UPDATE subagent_profiles SET knowledge_file_ids = '[]' WHERE knowledge_file_ids IS NULL") } catch {}
  try { database.exec('ALTER TABLE conversations ADD COLUMN expert_id TEXT') } catch {}
  // 授权档位按会话存储；缺失 = 从未选择（按 'auto' 处理）。
  try { database.exec('ALTER TABLE conversations ADD COLUMN approval_mode TEXT') } catch {}
  // 会话级模型按会话存储；缺失 = 从未选择（跟随全局默认 activeProfileId）。
  try { database.exec('ALTER TABLE conversations ADD COLUMN profile_id TEXT') } catch {}
  // 计划模式（2026-12-31）：1 = 本会话处于只读规划模式；缺失/0 = 执行模式。
  try { database.exec('ALTER TABLE conversations ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0') } catch {}
  // 工作模式（2027-01-01）：auto / quality / speed（提示词引导档位）；缺失/NULL = auto。
  try { database.exec('ALTER TABLE conversations ADD COLUMN work_mode TEXT') } catch {}
  // 软删除（2026-12-12 Nielsen 审查 P0-2）：CONVERSATION_DELETE 先打 deleted_at
  // 标记（侧栏/搜索/清理候选全部按 IS NULL 过滤），30 天 purge 才真删行与
  // minted 工作区目录——删除有了撤销窗，自动清理的目录删除也从「逐出即删」
  // 退到保留期后（宽限期）。
  try { database.exec('ALTER TABLE conversations ADD COLUMN deleted_at TEXT') } catch {}
  // ── 专家去内置化：能力收敛交给全局，专家只描述身份 + 私有知识 ──
  // 两个内置基础设施子代理（通用/画布）连同「内置锁定工具」概念一起退场：
  // 画布有自己的硬编码人设与工具白名单，spawn 无档案时走通用子代理人设。
  // 存量行必须删掉，否则旧库里它们仍会出现在专家列表里。
  // 旧的 allowed_* / is_built_in / summonable 列保留不动（新代码不读不写）：
  // 保留空列让回滚到旧版本仍然可用，代价只是表里几列不再被使用。
  try {
    database.exec("DELETE FROM subagent_profiles WHERE id IN ('subagent-general','subagent-canvas')")
  } catch {}
  // ── M5R: retype legacy tool-studio conversations ──
  // They used to derive as 'normal' and leak into the chat list; upsert's
  // ON CONFLICT never updates type, so existing rows need this one-time sweep.
  try { database.exec("UPDATE conversations SET type='tool' WHERE id LIKE 'toolstudio_%'") } catch {}

  // ── 统计页覆盖索引（2026-12-22 性能刀）──
  // 统计页的聚合查询虽然窗口过滤已经 sargable，但非覆盖索引仍需回表读整行；
  // 600MB 的 messages（content/content_blocks 占 320MB）与 tool_results
  // （122MB）冷缓存下每次打开统计页/切 Range 都会扫大片表叶页，主进程同步
  // SQLite 查询阻塞 Electron 主线程数秒 = 窗口短暂无响应。这批覆盖/部分索引
  // 让统计查询只扫几 MB 的索引页，绕开大字段所在的表叶/溢出页：
  //   - idx_messages_analytics：命中率日桶/按模型分组（覆盖 created_at/role/
  //     input_tokens/cached_tokens/conversation_id；窗口与「全部」都走索引）。
  //   - idx_messages_id_created：tool_results JOIN messages 只校验 id+时间时
  //     不读 messages 主表行（工具榜/失败行/script ROI 三条 JOIN 共用）。
  //   - idx_tool_results_message：工具榜窗口查询以 messages 时间窗为驱动侧，
  //     按 message_id 走索引取 tool_name（覆盖，不回表）。
  //   - idx_tool_results_errors：失败行只查 is_error=1；表达式部分索引直接
  //     覆盖 tool_name 与 content 前 200 字符（拒绝锚文本只在开头），不再为
  //     1,475 条失败行扫 46K 行 tool_results 的主页/溢出页。
  //   - idx_token_usage_analytics：token 趋势三窗口（12h/7d/6mo）只读索引列。
  // 必须在所有 ALTER 之后建（旧库的 tool_name/is_error/cached_tokens 由上面
  // 的迁移臂补出；建表大脚本里对旧形状库是跳过的）。单条 catch：任一索引
  // 建失败只降级速度，不能拖垮初始化。
  const analyticsIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_messages_analytics ON messages(created_at, role, input_tokens, cached_tokens, conversation_id)',
    // 性能面板（2027-01-02）：role 等值 + created_at 窗口 + 覆盖计时/输出列，
    // 免回表读 messages 主行（大 transcript 行很沉）。
    'CREATE INDEX IF NOT EXISTS idx_messages_performance ON messages(role, created_at, request_ms, ttft_ms, output_tokens, conversation_id)',
    'CREATE INDEX IF NOT EXISTS idx_messages_id_created ON messages(id, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_tool_results_message ON tool_results(message_id, tool_name, is_error)',
    'CREATE INDEX IF NOT EXISTS idx_tool_results_errors ON tool_results(tool_name, substr(content, 1, 200)) WHERE is_error = 1',
    'CREATE INDEX IF NOT EXISTS idx_token_usage_analytics ON token_usage(created_at, input_tokens, output_tokens, cached_tokens)',
  ]
  for (const sql of analyticsIndexes) {
    try { database.exec(sql) } catch (err) { console.warn('[DB] analytics index creation failed:', err) }
  }

  // ── 存储查询索引补齐（2026-12-22 索引审计）──
  // 以下查询此前只有主键/无索引：记忆/浏览器/例程/流水线/知识库的按来源去重、
  // 按时间排序和按活页过滤。知识库索引依赖 base_id（老库由 runKnowledgeSchemaMigrations
  // 的 ALTER 补出），统一放在那里建；这里只放列已由上方迁移保证存在的索引。
  // 部分索引直接贴合查询谓词（LIVE = superseded_by/retired_at 双空、只扫 running
  // 行、只扫已软删会话），避免为极少量热行维护全表索引。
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
  for (const sql of storageIndexes) {
    try { database.exec(sql) } catch (err) { console.warn('[DB] storage index creation failed:', err) }
  }

  // ── PLAN-settings-restructure P2: knowledge favorite source + favorites removal ──
  migrateKnowledgeFavoriteSource(database)

  // code_index moved to per-project .pulsemind/codeindex/index.db (2027-01-02): old
  // main-DB tables are unreferenced derived cache — drop them on startup.
  dropLegacyCodeIndexTables(database)
}

/** Drop legacy main-DB code_index tables left by pre-split builds (no-op on fresh DB). */
function dropLegacyCodeIndexTables(database: Database.Database): void {
  for (const table of [
    'code_index_docs_fts',
    'code_index_queries',
    'code_index_edges',
    'code_index_imports',
    'code_index_symbols',
    'code_index_names',
    'code_index_files',
  ]) {
    try {
      database.exec(`DROP TABLE IF EXISTS ${table}`)
    } catch (err) {
      console.warn('[DB] legacy code index table drop failed:', table, err)
    }
  }
}

/**
 * SQLite cannot ALTER a CHECK constraint, so an existing knowledge_files table
 * (built with `source_type IN ('file','url','experience')`) must be rebuilt to
 * accept the new 'favorite' source. The full 12-step table-rebuild procedure
 * is trimmed: this table has no foreign keys, no triggers and no views.
 *
 * The rebuild, the one-time reset of the legacy favorites markers, and the
 * favorites drop (user-ruled discard, D2) run in ONE transaction: the marker
 * reset and the table that justified it are retired together, so an interrupted
 * startup can never leave a database where favorited was cleared while the old
 * data still existed (or vice versa). Idempotent: after it runs once, the
 * CREATE TABLE in createTables() already matches the rebuilt shape and every
 * probe here short-circuits.
 */
function migrateKnowledgeFavoriteSource(database: Database.Database): void {
  const rebuild = database.transaction(() => {
    // 1) Probe the CREATE statement — PRAGMA table_info cannot see a CHECK.
    const table = database
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_files'")
      .get() as { sql: string } | undefined
    if (!table?.sql) return

    const needsRebuild = !table.sql.includes("'favorite'")
    const hasLegacyFavorites = !!database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'favorites'"
    ).get()
    // The old CHECK or favorites table is the migration sentinel. Fresh and
    // already-migrated databases must never clear newly captured markers.
    if (!needsRebuild && !hasLegacyFavorites) return
    database.exec('UPDATE messages SET favorited = 0 WHERE favorited <> 0')
    database.exec('DROP TABLE IF EXISTS favorites')
    if (!needsRebuild) return

    // Preserve every explicit index, including indexes added by older installs.
    const indexes = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'knowledge_files' AND sql IS NOT NULL"
    ).all() as { sql: string }[]
    database.exec(`
      CREATE TABLE knowledge_files_new (
        id            TEXT PRIMARY KEY,
        file_path     TEXT NOT NULL,
        title         TEXT NOT NULL DEFAULT '',
        source_type   TEXT NOT NULL DEFAULT 'file'
                        CHECK(source_type IN ('file', 'url', 'experience', 'favorite')),
        source_url    TEXT,
        source_path   TEXT,
        conv_id       TEXT,
        content_hash  TEXT,
        status        TEXT NOT NULL DEFAULT 'raw'
                        CHECK(status IN ('raw', 'compiled')),
        wiki_outputs  TEXT,
        created_at    TEXT NOT NULL,
        compiled_at   TEXT
      );
      INSERT INTO knowledge_files_new
        (rowid, id, file_path, title, source_type, source_url, source_path, conv_id, content_hash, status, wiki_outputs, created_at, compiled_at)
      SELECT rowid, id, file_path, title, source_type, source_url, source_path, conv_id, content_hash, status, wiki_outputs, created_at, compiled_at
        FROM knowledge_files;
      DROP TABLE knowledge_files;
      ALTER TABLE knowledge_files_new RENAME TO knowledge_files;
    `)
    // FTS addresses rows by rowid (preserved above), not by id.
    for (const index of indexes) database.exec(index.sql)
    console.log('[DB] knowledge_files rebuilt with the favorite source type; legacy favorites table dropped')
  })
  rebuild()
}

// ── FTS5 helpers ──

function createMemoryFts(database: Database.Database, forceRebuild = false): void {
  const existed = Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'").get()
  )
  if (!existed) {
    database.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content, content=memories, content_rowid=rowid
      );
    `)
  }
  if (!existed || forceRebuild) {
    database.exec('INSERT INTO memories_fts(rowid, content) SELECT rowid, content FROM memories;')
    console.log('[DB] Created/rebuilt memories_fts FTS5 table')
  }
}

export function withFtsRecovery<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error: any) {
    if ((error as any)?.code === 'SQLITE_CORRUPT_VTAB') {
      console.warn('[DB] FTS corruption detected, rebuilding index and retrying...')
      const database = getDb()
      database.exec('DROP TABLE IF EXISTS memories_fts')
      createMemoryFts(database)
      return fn()
    }
    throw error
  }
}

// ── Init ──

/** Move one directory's entries into a target directory (creating it), entry
 *  by entry so a partially-migrated install resumes cleanly. rename first,
 *  copy+delete fallback for cross-device mounts. */
function migrateDirEntries(fromDir: string, toDir: string): number {
  if (!existsSync(fromDir)) return 0
  let moved = 0
  mkdirSync(toDir, { recursive: true })
  for (const entry of readdirSync(fromDir)) {
    const src = join(fromDir, entry)
    const dest = join(toDir, entry)
    if (existsSync(dest)) continue // already migrated — never overwrite
    try {
      renameSync(src, dest)
    } catch {
      try {
        copyFileSync(src, dest)
        rmSync(src, { force: true })
      } catch (err) {
        console.warn(`[DB] Failed to migrate legacy knowledge entry ${src}:`, err)
        continue
      }
    }
    moved++
  }
  try { rmSync(fromDir, { recursive: true, force: true }) } catch { /* emptied above; ignore */ }
  return moved
}

/** H1: carry pre-bases files into the default base's directories. Runs before
 *  the FTS rebuilds below so they index the files at their NEW paths. */
function migrateLegacyKnowledgeDirs(): void {
  try {
    const rawMoved = migrateDirEntries(KNOWLEDGE_RAW_DIR, getBaseRawDir('default'))
    const wikiMoved = migrateDirEntries(KNOWLEDGE_WIKI_DIR, getBaseWikiDir('default'))
    if (rawMoved > 0 || wikiMoved > 0) {
      console.log(`[DB] Migrated legacy knowledge dirs into bases/default: ${rawMoved} raw, ${wikiMoved} wiki entries`)
    }
  } catch (err) {
    console.warn('[DB] Legacy knowledge migration failed (will retry next start):', err)
  }
}

/** Knowledge-schema migrations + FTS shape migrations/rebuilds. Idempotent via
 *  shape detection; separated from initializeDatabase so startup can defer the
 *  potentially large disk/FTS work until after the main window is visible. */
function runKnowledgeSchemaMigrations(): void {
  if (!db) return
    // Knowledge bases migration: migrate from group_id → base_id.
    // On fresh DBs the CREATE TABLE already has base_id; on old DBs we:
    // 1. Ensure knowledge_bases table exists
    // 2. Insert default base row
    // 3. Add base_id column if missing, backfill from group_id
    // 4. Drop old group_id column and knowledge_groups table
    //
    // This MUST run before any knowledge_fts/wiki rebuild below: those read
    // `knowledge_files.base_id` (PLAN-knowledge-bases), which does not exist on
    // a pre-migration database.
    const kbCols = getDb().prepare('PRAGMA table_info(knowledge_bases)').all() as { name: string }[]
    if (kbCols.length === 0) {
      getDb().exec("CREATE TABLE IF NOT EXISTS knowledge_bases (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, color_hue INTEGER, created_at TEXT NOT NULL)")
    }
    // Ensure default base exists
    const defaultBase = getDb().prepare("SELECT id FROM knowledge_bases WHERE id = 'default'").get()
    if (!defaultBase) {
      getDb().prepare("INSERT INTO knowledge_bases (id, name, color_hue, created_at) VALUES ('default', '默认知识库', NULL, ?)").run(new Date().toISOString())
    }

    const kfCols = getDb().prepare('PRAGMA table_info(knowledge_files)').all() as { name: string }[]
    const hasBaseId = kfCols.some((c) => c.name === 'base_id')
    const hasGroupId = kfCols.some((c) => c.name === 'group_id')

    if (!hasBaseId && hasGroupId) {
      // Old schema: migrate group_id → base_id
      console.log('[DB] Migrating knowledge_files: group_id → base_id...')
      getDb().exec("ALTER TABLE knowledge_files ADD COLUMN base_id TEXT NOT NULL DEFAULT 'default'")
      // Backfill: files in a known group keep their mapping; NULL group_id → default
      getDb().exec(`
        UPDATE knowledge_files SET base_id = group_id
        WHERE group_id IS NOT NULL AND EXISTS (SELECT 1 FROM knowledge_groups WHERE knowledge_groups.id = knowledge_files.group_id)
      `)
      getDb().exec("DELETE FROM knowledge_files WHERE group_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM knowledge_groups WHERE knowledge_groups.id = knowledge_files.group_id)")
      getDb().exec('ALTER TABLE knowledge_files DROP COLUMN group_id')
      getDb().exec('DROP TABLE IF EXISTS knowledge_groups')
      console.log('[DB] Migration complete: group_id → base_id')
    } else if (!hasBaseId && !hasGroupId) {
      // Very old schema without either column
      getDb().exec("ALTER TABLE knowledge_files ADD COLUMN base_id TEXT NOT NULL DEFAULT 'default'")
    }

    if (kfCols.length > 0 || hasBaseId) {
      getDb().exec('CREATE INDEX IF NOT EXISTS idx_knowledge_base ON knowledge_files(base_id)')
      // 知识库按来源/内容去重与按 base 列表排序（2026-12-22 索引审计）：此前
      // source_path/source_url/content_hash 全是全表扫（导入 prepareImport 批量
      // IN 500 个路径也扫全表）；列表查询带 base_id + created_at DESC 排序，旧
      // idx_knowledge_list_query 的列序不含 base_id 会落 TEMP B-TREE。
      const knowledgeIndexes = [
        'CREATE INDEX IF NOT EXISTS idx_knowledge_source_path ON knowledge_files(source_path, base_id)',
        'CREATE INDEX IF NOT EXISTS idx_knowledge_source_url ON knowledge_files(source_url, base_id)',
        'CREATE INDEX IF NOT EXISTS idx_knowledge_content_hash ON knowledge_files(content_hash, base_id)',
        'CREATE INDEX IF NOT EXISTS idx_knowledge_file_path_base ON knowledge_files(file_path, base_id)',
        'CREATE INDEX IF NOT EXISTS idx_knowledge_base_created ON knowledge_files(base_id, created_at DESC)',
        'CREATE INDEX IF NOT EXISTS idx_knowledge_base_status_created ON knowledge_files(base_id, status, created_at DESC)',
      ]
      for (const sql of knowledgeIndexes) {
        try { getDb().exec(sql) } catch (err) { console.warn('[DB] knowledge index creation failed:', err) }
      }
    }

    // knowledge-bases physical migration (H1): pre-bases installs kept raw and
    // wiki files in the flat knowledge/raw|wiki dirs while every reader now
    // resolves through bases/<id>/raw|wiki — without moving the bytes, every
    // preview/compile/delete of an upgraded file threw, and the wiki rebuild
    // comparison (0 pages on disk === 0 FTS rows) silently skipped reindexing
    // a wiki whose pages were all still in the old location. One-time,
    // idempotent: the legacy dirs are renamed away entry by entry, so the
    // second run finds nothing.
    migrateLegacyKnowledgeDirs()

    // PLAN-knowledge-base K4/K5 migration: the pre-chunking knowledge_fts had
    // no file_rowid column and a unicode61 tokenizer. Detect by shape (CREATE
    // IF NOT EXISTS would silently keep the old table), drop, recreate in the
    // new shape, and rebuild from disk — idempotent, second run is a no-op.
    const kfColumns = getDb().prepare("PRAGMA table_info(knowledge_fts)").all() as { name: string }[]
    if (kfColumns.length > 0 && !kfColumns.some((c) => c.name === 'file_rowid')) {
      console.log('[DB] knowledge_fts is pre-chunking (unicode61, file-level) — migrating to chunked trigram...')
      getDb().exec('DROP TABLE knowledge_fts')
      getDb().exec("CREATE VIRTUAL TABLE knowledge_fts USING fts5(content, file_rowid UNINDEXED, chunk_offset UNINDEXED, tokenize='trigram')")
      rebuildKnowledgeFts()
    }

    const ftsCount = (getDb().prepare('SELECT COUNT(*) as c FROM knowledge_fts').get() as { c: number }).c
    if (ftsCount === 0) {
      const kfCount = (getDb().prepare('SELECT COUNT(*) as c FROM knowledge_files').get() as { c: number }).c
      if (kfCount > 0) { console.log('[DB] Rebuilding knowledge_fts index...'); rebuildKnowledgeFts() }
    }

    // knowledge-bases migration: the wiki FTS used to carry an unused `groups`
    // column. Per-base scoping needs the owning base instead, so detect the old
    // shape, drop, recreate with `base_id` and let the sync check below
    // repopulate it from disk (the emptied table is out of sync by definition).
    const wikiCols = getDb().prepare('PRAGMA table_info(knowledge_wiki_fts)').all() as { name: string }[]
    if (wikiCols.length > 0 && !wikiCols.some((c) => c.name === 'base_id')) {
      console.log('[DB] knowledge_wiki_fts is pre-bases (groups column) — migrating to base_id...')
      getDb().exec('DROP TABLE knowledge_wiki_fts')
      getDb().exec("CREATE VIRTUAL TABLE knowledge_wiki_fts USING fts5(title, content, path UNINDEXED, base_id UNINDEXED, tokenize='trigram')")
    }
}

export async function initializeDatabase(options: { deferHeavyMigrations?: boolean } = {}): Promise<void> {
  console.log('[DB] Initializing database...')
  db = openDb()
  try {
    createTables()
    createMemoryFts(getDb())
    console.log('[DB] Tables created/verified')

    try {
      getDb().prepare('SELECT rowid FROM memories_fts LIMIT 1').get()
    } catch (ftsError: any) {
      if (ftsError?.code === 'SQLITE_CORRUPT_VTAB') {
        console.warn('[DB] FTS corruption detected at startup, rebuilding...')
        const database = getDb()
        database.exec('DROP TABLE IF EXISTS memories_fts')
        createMemoryFts(database)
      } else throw ftsError
    }

    console.log('[DB] Database initialized')

    // Heavy knowledge-schema migrations and FTS rebuilds can scan every raw/wiki
    // file. Startup opens the DB with this option so the main window paints
    // first; runDeferredDbSchemaMigrations picks them up right after
    // ready-to-show. Other callers (probes, direct tests) keep the eager path.
    if (options.deferHeavyMigrations) {
      console.log('[DB] Heavy knowledge migrations deferred until after main window ready')
    } else {
      runKnowledgeSchemaMigrations()
    }

    const count = (getDb().prepare('SELECT COUNT(*) as c FROM conversations').get() as { c: number }).c
    console.log(`[DB] ${count} conversations in database`)
  } catch (e) {
    console.error('[DB] Initialization failed:', e)
    // Only a GENUINELY corrupt file may take the recreate path — and even then
    // it is RENAMED aside (pulsemind.db.corrupt-<ts>), never unlinked: this
    // branch once fired on a plain migration-ordering SQLITE_ERROR and deleted
    // the user's live database (2026-09-25). A schema/migration error must
    // fail the startup loudly instead — an app that cannot migrate must not
    // take the data with it.
    const code = (e as { code?: string }).code ?? ''
    const genuinelyCorrupt = code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT'
    if (genuinelyCorrupt && existsSync(DB_PATH) && db) {
      try { db.close() } catch { /* ignore */ }
      db = undefined as any
      const aside = `${DB_PATH}.corrupt-${Date.now()}`
      console.warn(`[DB] Database is genuinely corrupt — renaming to ${aside} and recreating...`)
      try { renameSync(DB_PATH, aside) } catch { /* best-effort */ }
      try { createTables(); createMemoryFts(getDb()); console.log('[DB] Database recreated successfully') } catch (e2) { console.error('[DB] Fatal: could not recreate database:', e2) }
    } else if (!genuinelyCorrupt) {
      throw e
    }
  }
}

/** Yield one macrotask slice so a long maintenance pass never monopolizes the
 *  main-process event loop while the window is already painting/streaming. */
function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** Post-window DB maintenance: wiki FTS disk sync, orphaned tool_results sweep,
 *  tool_name backfill and query-planner optimization. Every potentially large
 *  pass is split into idle-time slices (yield between pages) instead of one
 *  full-table `json_each` scan + transaction blocking the main thread. */
export function runDeferredDbMaintenance(): void {
  void runDeferredDbMaintenanceAsync().catch(err => {
    console.warn('[DB] deferred maintenance failed:', err)
  })
}

/** Awaitable form used by the real-DB probe; startup calls the fire-and-forget
 *  wrapper above so the event loop stays responsive during the shards. */
/** Run the schema migrations initializeDatabase's deferHeavyMigrations option
 *  skipped. Called once from deferred startup maintenance before the wiki FTS
 *  sync check (which depends on the base_id migration). */
export function runDeferredDbSchemaMigrations(): void {
  if (!db) return
  runKnowledgeSchemaMigrations()
}

export async function runDeferredDbMaintenanceAsync(): Promise<void> {
  if (!db) return
  try {
    runKnowledgeSchemaMigrations()
  } catch (err) { console.warn('[DB] deferred schema migration failed:', err) }
  await yieldToEventLoop()
  try {
    const wikiFtsCount = (db.prepare('SELECT COUNT(*) as c FROM knowledge_wiki_fts').get() as { c: number }).c
    const onPage = countWikiPageFiles()
    if (wikiFtsCount !== onPage) {
      console.log(`[DB] knowledge_wiki_fts (${wikiFtsCount}) out of sync with ${onPage} page files — rebuilding`)
      rebuildWikiFts()
    }
  } catch (err) { console.warn('[DB] wiki FTS sync check failed:', err) }
  await yieldToEventLoop()

  try {
    let totalRemoved = 0
    for (;;) {
      const rows = db.prepare(
        `SELECT rowid AS rid FROM tool_results
         WHERE NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = tool_results.message_id)
         ORDER BY rowid LIMIT 500`
      ).all() as Array<{ rid: number }>
      if (rows.length === 0) break
      const ids = rows.map(r => r.rid)
      const result = db.prepare(
        `DELETE FROM tool_results WHERE rowid IN (${ids.map(() => '?').join(',')})`
      ).run(...ids)
      totalRemoved += result.changes
      await yieldToEventLoop()
      if (rows.length < 500) break
    }
    if (totalRemoved > 0) console.log(`[DB] Cleaned ${totalRemoved} orphaned tool_result rows`)
  } catch (err) { console.warn('[DB] orphan tool_results sweep failed:', err) }
  await yieldToEventLoop()

  await backfillToolResultNames()

  runDbMaintenance()
}

/** 一次性回填 tool_results.tool_name（2026-12-16 性能刀的迁移臂）：升级前的
 *  历史行全为 NULL，统计侧的 `tool_name='script'` 与 `GROUP BY tool_name`
 *  查不到它们。做法：json_each 扫 assistant 消息建 tool_use_id→name 映射，
 *  再按 ref_id 逐行 UPDATE；全程按 rowid 分页并在页间让出事件循环，避免
 *  升级首启一次全表 json_each + 大事务压死主线程。找不到配对块的孤儿行写
 *  ''（不是留 NULL——留 NULL 会让「还有待回填行」的门槛每次启动都重跑全量
 *  映射；'' 在折叠侧与无名块同待遇，被丢弃）。 */
async function backfillToolResultNames(): Promise<void> {
  if (!db) return
  try {
    const pending = (db.prepare('SELECT COUNT(*) as c FROM tool_results WHERE tool_name IS NULL').get() as { c: number }).c
    if (pending === 0) return
    const nameById = new Map<string, string>()
    const msgPageSize = 200
    const selectMsgPage = db.prepare(
      `SELECT rowid AS rid FROM messages
       WHERE rowid > ? AND role = 'assistant' AND content_blocks LIKE '%tool_use%'
       ORDER BY rowid LIMIT ?`
    )
    const selectBlocks = db.prepare(
      `SELECT je.value->>'id' AS id, je.value->>'name' AS name
       FROM messages m, json_each(m.content_blocks) je
       WHERE m.rowid > ? AND m.rowid <= ? AND m.role = 'assistant'
         AND m.content_blocks LIKE '%tool_use%' AND je.value->>'type' = 'tool_use'`
    )
    let nameCursor = 0
    for (;;) {
      const msgPage = selectMsgPage.all(nameCursor, msgPageSize) as Array<{ rid: number }>
      if (msgPage.length === 0) break
      const nextCursor = msgPage[msgPage.length - 1].rid
      const rows = selectBlocks.all(nameCursor, nextCursor) as Array<{ id: string | null; name: string | null }>
      for (const row of rows) {
        if (row.id && row.name && !nameById.has(row.id)) nameById.set(row.id, row.name)
      }
      nameCursor = nextCursor
      if (msgPage.length < msgPageSize) break
      await yieldToEventLoop()
    }
    const update = db.prepare('UPDATE tool_results SET tool_name = ? WHERE ref_id = ? AND tool_name IS NULL')
    const selectPendingPage = db.prepare(
      'SELECT rowid AS rid, ref_id, tool_use_id FROM tool_results WHERE rowid > ? AND tool_name IS NULL ORDER BY rowid LIMIT ?'
    )
    let fillCursor = 0
    let filled = 0
    let missing = 0
    for (;;) {
      // Page by rowid and apply each page in its own short transaction so the
      // event loop gets a breath between shards (better-sqlite3 forbids writes
      // while a SELECT iterator stays open — .all() closes it first).
      const pendingRows = selectPendingPage.all(fillCursor, 500) as Array<{ rid: number; ref_id: string; tool_use_id: string }>
      if (pendingRows.length === 0) break
      fillCursor = pendingRows[pendingRows.length - 1].rid
      db.transaction(() => {
        for (const row of pendingRows) {
          const name = nameById.get(row.tool_use_id)
          if (name === undefined) missing += 1
          else filled += 1
          update.run(name ?? '', row.ref_id)
        }
      })()
      if (pendingRows.length < 500) break
      await yieldToEventLoop()
    }
    console.log(`[DB] Backfilled tool_names for ${filled} tool_result rows (${missing} without a matching tool_use block)`)
  } catch (err) { console.warn('[DB] tool_name backfill failed:', err) }
}

/** Idle / resume SQLite hygiene: truncate WAL bloat and refresh planner stats. */
export function runDbMaintenance(): void {
  if (!db) return
  try { db.pragma('wal_checkpoint(TRUNCATE)') } catch (err) { console.warn('[DB] wal_checkpoint failed:', err) }
  try { db.pragma('optimize') } catch (err) { console.warn('[DB] PRAGMA optimize failed:', err) }
}

// Circular-safe import: rebuildKnowledgeFts is called from initializeDatabase
// but lives in knowledge.db.ts. We import it lazily after init.
let _rebuildKnowledgeFts: (() => void) | null = null
function rebuildKnowledgeFts(): void {
  if (!_rebuildKnowledgeFts) {
    _rebuildKnowledgeFts = require('./knowledge.db').rebuildKnowledgeFts
  }
  _rebuildKnowledgeFts!()
}

/** Wiki page files across every base (K4's sync baseline). Lazy require keeps
 *  the storage module graph acyclic at load. */
function countWikiPageFiles(): number {
  const fn = require('./knowledge-store').countWikiPageFiles as () => number
  return fn()
}

let _rebuildWikiFts: (() => void) | null = null
function rebuildWikiFts(): void {
  if (!_rebuildWikiFts) {
    _rebuildWikiFts = require('./knowledge-store').rebuildWikiFts
  }
  _rebuildWikiFts!()
}
