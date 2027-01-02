// ── 代码符号索引：每项目独立 SQLite 库的 schema 与迁移 ──
//
// 索引库落在 `<projectRoot>/.pulsemind/codeindex/index.db`（不再进主库 pulsemind.db）：
// 每个项目一份独立文件，删除项目/清索引即删文件，项目间互不影响。表结构
// 与原主库版一致（仍带 project_root 列，查询不改写）；这里集中 CREATE/ALTER
// 迁移，code-symbols.db.ts 打开连接后调用 ensureCodeIndexSchema。

import type Database from 'better-sqlite3'

/** 代码索引的非唯一二级索引（2027-01-02 批量写优化）：全量首扫窗口可以撤下、
 *  扫完一次表扫描重建——逐行维护 4 条边索引是 20 万级边插入的主要写放大
 *  （借 CodeGraph beginBulkNodeLoad/endBulkNodeLoad 的取舍）。唯一约束与主键
 *  不在此列（upsert 的 ON CONFLICT / OR IGNORE 依赖它们）。 */
export const CODE_INDEX_SECONDARY_INDEXES: readonly { name: string; ddl: string }[] = [
  { name: 'idx_code_index_symbols_name', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_symbols_name ON code_index_symbols(name_id)' },
  { name: 'idx_code_index_symbols_file', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_symbols_file ON code_index_symbols(file_id)' },
  { name: 'idx_code_index_imports_file', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_imports_file ON code_index_imports(file_id)' },
  { name: 'idx_code_index_edges_src', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_edges_src ON code_index_edges(src_id)' },
  { name: 'idx_code_index_edges_target', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_edges_target ON code_index_edges(target_name)' },
  { name: 'idx_code_index_edges_target_symbol', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_edges_target_symbol ON code_index_edges(target_symbol_id)' },
  { name: 'idx_code_index_edges_file', ddl: 'CREATE INDEX IF NOT EXISTS idx_code_index_edges_file ON code_index_edges(file_id)' },
]

export function ensureCodeIndexSchema(database: Database.Database): void {
  // 探索召回（2027-01-02）：code_index_docs_fts 是新表——旧库没有它，建完即清空
  // 符号索引重扫（mtime 快路径不会回填新维度的注记，与 ALTER 迁移同价）。
  const hadCodeDocsFts = Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_index_docs_fts'").get(),
  )

  database.exec(`
    -- 代码符号索引（2026-12-31 第一刀）：@lezer 语法级提取的持久层。
    -- project_root 键控（一 conversation workspace 一份索引），path 唯一；
    -- 名字表 intern（同名共享一行，symbols 以 name_id 引用）；container_id
    -- 是 symbols 行 id（作用域父节点，同名遮蔽解析靠它）。符号量 = 声明级
    -- （~0.05/行），不是标识符出现点——体积 MB 级。增量 = 文件 hash/mtime
    -- 比对，单文件先删后插（CASCADE 带走 symbols/imports）。
    CREATE TABLE IF NOT EXISTS code_index_files (
      id           INTEGER PRIMARY KEY,
      project_root TEXT NOT NULL,
      path         TEXT NOT NULL,
      lang         TEXT NOT NULL,
      hash         TEXT NOT NULL,
      size         INTEGER NOT NULL DEFAULT 0,
      mtime_ms     INTEGER NOT NULL DEFAULT 0,
      indexed_at   INTEGER NOT NULL,
      package_name TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_code_index_files_root_path ON code_index_files(project_root, path);

    CREATE TABLE IF NOT EXISTS code_index_names (
      id           INTEGER PRIMARY KEY,
      project_root TEXT NOT NULL,
      name         TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_code_index_names_root_name ON code_index_names(project_root, name);

    CREATE TABLE IF NOT EXISTS code_index_symbols (
      id           INTEGER PRIMARY KEY,
      file_id      INTEGER NOT NULL REFERENCES code_index_files(id) ON DELETE CASCADE,
      name_id      INTEGER NOT NULL REFERENCES code_index_names(id),
      kind         TEXT NOT NULL,
      line         INTEGER NOT NULL,
      col          INTEGER NOT NULL,
      end_line     INTEGER,
      container_id INTEGER,
      signature    TEXT,
      detail       TEXT,
      type_name    TEXT,
      params_json  TEXT,
      locals_json  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_code_index_symbols_name ON code_index_symbols(name_id);
    CREATE INDEX IF NOT EXISTS idx_code_index_symbols_file ON code_index_symbols(file_id);

    CREATE TABLE IF NOT EXISTS code_index_imports (
      file_id  INTEGER NOT NULL REFERENCES code_index_files(id) ON DELETE CASCADE,
      name     TEXT NOT NULL,
      source   TEXT,
      line     INTEGER NOT NULL,
      is_static INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_code_index_imports_file ON code_index_imports(file_id);

    -- 符号图边（2026-12-31 第二刀）：calls / extends / implements。src_id 指
    -- 同文件的声明符号；target_name 是**名字级**目标（无类型推断，跨文件查询
    -- 按名字解析——同名异物是语法级路线的设计上限）。callers 查询走
    -- target_name 索引，callees/hierarchy 走 src_id 索引。
    CREATE TABLE IF NOT EXISTS code_index_edges (
      file_id          INTEGER NOT NULL REFERENCES code_index_files(id) ON DELETE CASCADE,
      src_id           INTEGER NOT NULL REFERENCES code_index_symbols(id) ON DELETE CASCADE,
      kind             TEXT NOT NULL,
      target_name      TEXT NOT NULL,
      line             INTEGER NOT NULL,
      target_symbol_id INTEGER REFERENCES code_index_symbols(id) ON DELETE SET NULL,
      receiver         TEXT,
      arity            INTEGER,
      semantic         INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_code_index_edges_src ON code_index_edges(src_id);
    CREATE INDEX IF NOT EXISTS idx_code_index_edges_target ON code_index_edges(target_name);
    CREATE INDEX IF NOT EXISTS idx_code_index_edges_file ON code_index_edges(file_id);

    -- 符号注记检索（2027-01-02 探索召回）：doc 注释 + signature 入 trigram FTS5
    -- （中文子串的正解，memory_pages_fts 同款；独立表无 external content）。
    -- rowid = code_index_symbols.id；file_id / project_root UNINDEXED 供删行与
    -- 项目过滤。2 字符短词（英文缩写 / 中文词）trigram MATCH 不命中，查询侧
    -- 回落 LIKE（store.searchDocMatches）。
    CREATE VIRTUAL TABLE IF NOT EXISTS code_index_docs_fts USING fts5(
      doc, signature, file_id UNINDEXED, project_root UNINDEXED, tokenize='trigram'
    );

    -- code_index 使用遥测（2027-01-02 第六刀）：逐次查询一行（action / 索引状态 /
    -- 行数 / 耗时 / 错误）。与索引表解耦：schema 清空重扫不删遥测；随项目索引库
    -- 独立存放，删除项目即整库删；record 只保留最近 5000 行（防长期增长）。
    CREATE TABLE IF NOT EXISTS code_index_queries (
      id           INTEGER PRIMARY KEY,
      ts           INTEGER NOT NULL,
      project_root TEXT NOT NULL,
      action       TEXT NOT NULL,
      index_state  TEXT NOT NULL,
      total        INTEGER NOT NULL DEFAULT 0,
      unresolved   INTEGER NOT NULL DEFAULT 0,
      truncated    INTEGER NOT NULL DEFAULT 0,
      error        TEXT,
      duration_ms  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_code_index_queries_ts ON code_index_queries(ts);
    CREATE INDEX IF NOT EXISTS idx_code_index_queries_root_ts ON code_index_queries(project_root, ts);

  `)
  // 索引表整表清空：schema 升级让旧行缺维度时的统一处置——不依赖外键 CASCADE 的
  // 开关状态，按依赖序显式清。扫描的 mtime 快路径会跳过未动过的文件，只改边表
  // 的话旧边永远长不回新维度；代价是每个项目首开多一次全量扫描，与任何 schema
  // 升级同价。
  const wipeCodeIndex =
    'DELETE FROM code_index_docs_fts; DELETE FROM code_index_edges; DELETE FROM code_index_imports; DELETE FROM code_index_symbols; DELETE FROM code_index_names; DELETE FROM code_index_files;'
  // 跨文件边解析（2026-12-31 第四刀）：target_symbol_id 让边连到真实声明符号
  // （NULL = 名字级未解析）。新库 CREATE 已含该列；旧库在此补列——ALTER 加
  // 带 FK 的可空列是 SQLite 允许的形态；索引建在补列之后，否则旧表会炸。
  try {
    database.exec('ALTER TABLE code_index_edges ADD COLUMN target_symbol_id INTEGER REFERENCES code_index_symbols(id) ON DELETE SET NULL')
  } catch {
    /* column may already exist */
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_code_index_edges_target_symbol ON code_index_edges(target_symbol_id)')
  // 调用接收者（2027-01-01 第七刀）：跨文件解析对裸调用与带接收者的调用走
  // 两套证据规则，旧行没有这一维。
  try {
    database.exec('ALTER TABLE code_index_edges ADD COLUMN receiver TEXT')
    database.exec(wipeCodeIndex)
  } catch {
    /* column may already exist */
  }
  // Java 刀（2027-01-01）：声明类型/形参/局部名表（symbols）、静态导入标记
  // （imports）、文件包名（files）、调用实参个数（edges）——按声明类型解析接收者
  // 与包感知类型解析的原料。任一补列成功 = 旧库 → 清空重扫。
  let javaColumnsAdded = false
  for (const stmt of [
    'ALTER TABLE code_index_files ADD COLUMN package_name TEXT',
    'ALTER TABLE code_index_symbols ADD COLUMN type_name TEXT',
    'ALTER TABLE code_index_symbols ADD COLUMN params_json TEXT',
    'ALTER TABLE code_index_symbols ADD COLUMN locals_json TEXT',
    'ALTER TABLE code_index_imports ADD COLUMN is_static INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE code_index_edges ADD COLUMN arity INTEGER',
  ]) {
    try {
      database.exec(stmt)
      javaColumnsAdded = true
    } catch {
      /* column may already exist */
    }
  }
  if (javaColumnsAdded) database.exec(wipeCodeIndex)
  // TS 语义边补强（2027-01-02 第三刀）：semantic=1 = 该边 target_symbol_id 由 TS
  // 语义层裁决（含「确定解析不到项目内声明」的 null——查询侧不再当名字级候选）；
  // 语法重解析写回清 0。旧库补列默认 0，无需清空重扫（旧行本就是语法结果）。
  try {
    database.exec('ALTER TABLE code_index_edges ADD COLUMN semantic INTEGER NOT NULL DEFAULT 0')
  } catch {
    /* column may already exist */
  }
  // 注记 FTS 表首次建成 = 旧库：清空符号索引，下次扫描把注释/签名重新抽出落库。
  if (!hadCodeDocsFts) database.exec(wipeCodeIndex)
}
