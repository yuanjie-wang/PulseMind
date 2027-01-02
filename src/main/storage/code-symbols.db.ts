// ── 代码符号索引：每项目独立 SQLite 查询模块（2026-12-31 第一刀；2027-01-02 拆库）──
//
// 索引库 = `<projectRoot>/.pulsemind/codeindex/index.db`（每项目一份，不进主库 pulsemind.db）。
// 所有函数按 projectRoot 取连接；连接按 normalized root 缓存，forgetProjectIndex 关闭
// 并删库文件。表 DDL/迁移集中在 code-index-schema.ts（CREATE IF NOT EXISTS + 旧列
// ALTER 清空重扫）。project_root 列保留，查询口径与原来一致。
//
// 写路径：upsertIndexedFile 一个事务内先删后插（CASCADE 带走旧 symbols/
// imports），名字 intern 走 INSERT OR IGNORE + SELECT。container 在提取结果
// 里是数组下标，落库时重映射成行 id（同事务内顺序插入天然可拿 id）。

import Database from 'better-sqlite3'
import { existsSync, mkdirSync, renameSync, rmSync, rmdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CODE_INDEX_SECONDARY_INDEXES, ensureCodeIndexSchema } from './code-index-schema'
import type { CodeIndexLang, CodeSymbolKind } from '../../shared/types/code-index'
import type { ExtractedEdge, ExtractedImport, ExtractedSymbol } from '../code-index/extract'
import { globToSqlList } from '../code-index/path-glob'
import { summarizeCodeIndexUsage, type CodeIndexQuerySample, type CodeIndexUsageSummary } from '../code-index/usage-summary'

export const CODE_INDEX_DIR_NAME = '.pulsemind'
export const CODE_INDEX_SUBDIR_NAME = 'codeindex'
export const CODE_INDEX_DB_FILENAME = 'index.db'

/** 项目索引目录：`<projectRoot>/.pulsemind/codeindex`。 */
export function codeIndexDirPath(projectRoot: string): string {
  return join(resolve(projectRoot), CODE_INDEX_DIR_NAME, CODE_INDEX_SUBDIR_NAME)
}

/** 项目索引库路径：`<projectRoot>/.pulsemind/codeindex/index.db`。 */
export function codeIndexDbPath(projectRoot: string): string {
  return join(codeIndexDirPath(projectRoot), CODE_INDEX_DB_FILENAME)
}

function legacyCodeIndexDbPath(projectRoot: string): string {
  return join(resolve(projectRoot), CODE_INDEX_DIR_NAME, CODE_INDEX_DB_FILENAME)
}

const INDEX_DB_SIDECARS = ['-wal', '-shm', '-journal', ''] as const

/** 旧路径（`.pulsemind/index.db`）懒迁移到 `.pulsemind/codeindex/index.db`：
 *  源与目标同盘，逐文件 rename；主库放最后，任何一步失败回滚已移动文件，
 *  旧索引保持原样（迁移失败最多下次重建，不丢用户文件）。 */
function migrateLegacyCodeIndex(projectRoot: string): void {
  const root = resolve(projectRoot)
  if (!existsSync(root)) return
  const legacy = legacyCodeIndexDbPath(root)
  const target = codeIndexDbPath(root)
  if (existsSync(target) || !existsSync(legacy)) return
  const targetDir = codeIndexDirPath(root)
  const moved: Array<{ from: string; to: string }> = []
  try {
    mkdirSync(targetDir, { recursive: true })
    for (const suffix of INDEX_DB_SIDECARS) {
      const from = legacy + suffix
      if (!existsSync(from)) continue
      const to = target + suffix
      renameSync(from, to)
      moved.push({ from, to })
    }
  } catch (err) {
    for (const { from, to } of moved.reverse()) {
      try { renameSync(to, from) } catch { /* best-effort rollback */ }
    }
    console.warn('[code-index] legacy index migration failed:', err)
  }
}

type IndexStmt = {
  run: (...params: unknown[]) => { lastInsertRowid: number | bigint }
  get: (...params: unknown[]) => unknown
  all: (...params: unknown[]) => unknown[]
}

/** 每项目一条 SQLite 连接（normalized root → db）。连接打开即确保 schema；
 *  项目根不存在时回落 :memory: 空库（只读/遥测不能顺手把缺失的项目目录造出来）。 */
const connections = new Map<string, Database.Database>()
const persistentConnections = new Set<string>()

/** Prepared statement 缓存（2027-01-02 索引加速刀）：解析循环里
 *  `lookupSymbolIdsByName`/`listFileEdgeRows`/`getFileSymbols` 等每次调用都
 *  `db.prepare()` 实测占边解析 ~10s。按连接实例作键（WeakMap）——关闭/重建
 *  连接后旧 statement 随旧连接一起回收，天然失效。 */
const stmtCache = new WeakMap<object, Map<string, IndexStmt>>()

function configureIndexDb(root: string, persistent: boolean): Database.Database {
  if (persistent) {
    migrateLegacyCodeIndex(root)
    mkdirSync(codeIndexDirPath(root), { recursive: true })
  }
  const db = new Database(persistent ? codeIndexDbPath(root) : ':memory:')
  try {
    if (persistent) {
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('foreign_keys = ON')
      db.pragma('busy_timeout = 5000')
      db.pragma('cache_size = -32768')
      db.pragma('temp_store = MEMORY')
    }
    ensureCodeIndexSchema(db)
  } catch (err) {
    try { db.close() } catch { /* ignore */ }
    throw err
  }
  connections.set(root, db)
  if (persistent) persistentConnections.add(root)
  else persistentConnections.delete(root)
  return db
}

/** 读路径：项目没有索引文件（或项目根本不存在）时开 :memory: 空库，
 *  查询/遥测不会顺手把 `.pulsemind/` 造出来。 */
function openIndexDb(projectRoot: string): Database.Database {
  const root = resolve(projectRoot)
  const cached = connections.get(root)
  if (cached) return cached
  if (existsSync(root)) migrateLegacyCodeIndex(root)
  const persistent = existsSync(root) && existsSync(codeIndexDbPath(root))
  return configureIndexDb(root, persistent)
}

/** 写路径：首次落库时把内存连接升级成 `<root>/.pulsemind/codeindex/index.db`。 */
function openIndexDbForWrite(projectRoot: string): Database.Database {
  const root = resolve(projectRoot)
  const cached = connections.get(root)
  if (cached && persistentConnections.has(root)) return cached
  if (cached) {
    try { cached.close() } catch { /* ignore */ }
    connections.delete(root)
  }
  return configureIndexDb(root, existsSync(root))
}

function dbOf(projectRoot: string): Database.Database {
  return openIndexDb(projectRoot)
}

function stmt(projectRoot: string, sql: string): IndexStmt {
  const db = dbOf(projectRoot)
  let map = stmtCache.get(db)
  if (!map) {
    map = new Map()
    stmtCache.set(db, map)
  }
  let s = map.get(sql)
  if (!s) {
    s = db.prepare(sql) as unknown as IndexStmt
    map.set(sql, s)
  }
  return s
}

/** 关闭某项目索引连接（删除/清理前调用；之后访问会重新打开）。 */
export function closeProjectIndexDb(projectRoot: string): void {
  const root = resolve(projectRoot)
  const db = connections.get(root)
  if (db) {
    try { db.close() } catch { /* ignore */ }
    connections.delete(root)
  }
  persistentConnections.delete(root)
}

export interface IndexedFileUpsert {
  path: string
  lang: CodeIndexLang
  hash: string
  size: number
  mtimeMs: number
  symbols: ExtractedSymbol[]
  imports: ExtractedImport[]
  edges: ExtractedEdge[]
  pkg: string | null
}

/** 全量首扫的批量写窗口：撤下非唯一二级索引（逐行维护代价最高），扫完由
 *  endBulkCodeIndexWrite 一次表扫描重建。唯一约束/主键保留（upsert 依赖）。
 *  只应在全新项目（无既有行要 CASCADE 删）时启用——删除路径依赖 file_id 索引。 */
export function beginBulkCodeIndexWrite(projectRoot: string): void {
  const db = openIndexDbForWrite(projectRoot)
  for (const idx of CODE_INDEX_SECONDARY_INDEXES) {
    db.exec(`DROP INDEX IF EXISTS ${idx.name}`)
  }
}

export function endBulkCodeIndexWrite(projectRoot: string): void {
  const db = openIndexDbForWrite(projectRoot)
  for (const idx of CODE_INDEX_SECONDARY_INDEXES) {
    db.exec(idx.ddl)
  }
}

export interface IndexedFileRecord {
  id: number
  path: string
  lang: CodeIndexLang
  hash: string
  size: number
  mtimeMs: number
  indexedAt: number
  /** 文件级包名（Java 刀；其它语言 null） */
  packageName: string | null
}

interface SymbolRow {
  id: number
  name: string
  kind: string
  line: number
  col: number
  end_line: number | null
  container_id: number | null
  signature: string | null
  detail: string | null
  container_name: string | null
  path: string
}

export interface SymbolLookupRow {
  /** 行 id（2027-01-01 第八刀 impact/explore 按 id 传播） */
  id: number
  path: string
  line: number
  col: number
  endLine: number | null
  name: string
  kind: CodeSymbolKind
  containerName: string | null
  signature: string | null
  detail: string | null
}

export function getIndexedFile(projectRoot: string, path: string): IndexedFileRecord | null {
  const row = stmt(projectRoot, 'SELECT id, path, lang, hash, size, mtime_ms, indexed_at, package_name FROM code_index_files WHERE project_root = ? AND path = ?').get(projectRoot, path) as { id: number; path: string; lang: string; hash: string; size: number; mtime_ms: number; indexed_at: number; package_name: string | null } | undefined
  if (!row) return null
  return {
    id: row.id,
    path: row.path,
    lang: row.lang as CodeIndexLang,
    hash: row.hash,
    size: row.size,
    mtimeMs: row.mtime_ms,
    indexedAt: row.indexed_at,
    packageName: row.package_name ?? null,
  }
}

/** 项目内全部已索引文件（扫描增量的比对基线）。 */
export function listIndexedFiles(projectRoot: string): Map<string, { id: number; hash: string; mtimeMs: number; size: number }> {
  const rows = stmt(projectRoot, 'SELECT id, path, hash, mtime_ms, size FROM code_index_files WHERE project_root = ?').all(projectRoot) as {
    id: number
    path: string
    hash: string
    mtime_ms: number
    size: number
  }[]
  const map = new Map<string, { id: number; hash: string; mtimeMs: number; size: number }>()
  for (const r of rows) map.set(r.path, { id: r.id, hash: r.hash, mtimeMs: r.mtime_ms, size: r.size })
  return map
}

export function countIndexedFiles(projectRoot: string): number {
  const row = stmt(projectRoot, 'SELECT COUNT(*) AS c FROM code_index_files WHERE project_root = ?').get(projectRoot) as { c: number }
  return row.c
}

/** 单文件落库（调用方负责事务）：先删旧行（CASCADE 清 symbols/imports/edges），
 *  再插五件套。container 在提取结果里是数组下标，落库重映射为行 id；edges 的
 *  src 同理。`pkg` 是文件级包名（Java；其它语言 null）——包感知类型解析的
 *  「同包」一档。语句全部走 stmt() 缓存：批量扫描不再每文件重 prepare 九条。 */
function upsertOne(projectRoot: string, f: IndexedFileUpsert): void {
  deleteIndexedFile(projectRoot, f.path)
  const now = Date.now()
  const res = stmt(projectRoot, 
    'INSERT INTO code_index_files (project_root, path, lang, hash, size, mtime_ms, indexed_at, package_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(projectRoot, f.path, f.lang, f.hash, f.size, f.mtimeMs, now, f.pkg)
  const fileId = Number(res.lastInsertRowid)

  const rowIds: number[] = []
  for (const sym of f.symbols) {
    stmt(projectRoot, 'INSERT OR IGNORE INTO code_index_names (project_root, name) VALUES (?, ?)').run(projectRoot, sym.name)
    const nameRow = stmt(projectRoot, 'SELECT id FROM code_index_names WHERE project_root = ? AND name = ?').get(projectRoot, sym.name) as { id: number } | undefined
    const nameId = nameRow?.id
    if (!nameId) continue // intern 后查不到 = 库被并发清了；丢弃该符号，不炸整文件
    const r = stmt(projectRoot, 
      'INSERT INTO code_index_symbols (file_id, name_id, kind, line, col, end_line, container_id, signature, detail, type_name, params_json, locals_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      fileId,
      nameId,
      sym.kind,
      sym.line,
      sym.col,
      sym.endLine,
      null,
      sym.signature,
      sym.detail,
      sym.type ?? null,
      sym.params ? JSON.stringify(sym.params) : null,
      sym.locals ? JSON.stringify(sym.locals) : null,
    )
    rowIds.push(Number(r.lastInsertRowid))
  }
  // 第二遍回填 container（数组下标 → 行 id）
  for (let i = 0; i < f.symbols.length; i++) {
    const c = f.symbols[i].container
    if (c >= 0 && c < rowIds.length) stmt(projectRoot, 'UPDATE code_index_symbols SET container_id = ? WHERE id = ?').run(rowIds[c], rowIds[i])
  }
  // 注记 FTS 行（2027-01-02 探索召回）：rowid = symbols 行 id；有 doc 或
  // signature 才落（空串不进索引）。file_id/project_root 是 UNINDEXED 列。
  const insertDoc = stmt(projectRoot, 'INSERT INTO code_index_docs_fts (rowid, doc, signature, file_id, project_root) VALUES (?, ?, ?, ?, ?)')
  for (let i = 0; i < rowIds.length && i < f.symbols.length; i++) {
    const sym = f.symbols[i]
    const doc = sym.doc ?? ''
    const sig = sym.signature ?? ''
    if (!doc && !sig) continue
    insertDoc.run(rowIds[i], doc, sig, fileId, projectRoot)
  }
  const insertImport = stmt(projectRoot, 'INSERT INTO code_index_imports (file_id, name, source, line, is_static) VALUES (?, ?, ?, ?, ?)')
  for (const imp of f.imports) insertImport.run(fileId, imp.name, imp.source, imp.line, imp.isStatic ? 1 : 0)
  // 边：src 数组下标 → 行 id（越界边丢弃——符号被丢弃时其边自然失效）
  const insertEdge = stmt(projectRoot, 'INSERT INTO code_index_edges (file_id, src_id, kind, target_name, line, receiver, arity) VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const e of f.edges) {
    if (e.src < 0 || e.src >= rowIds.length) continue
    insertEdge.run(fileId, rowIds[e.src], e.kind, e.target, e.line, e.receiver ?? null, e.arity ?? null)
  }
}

/** 批量落库：一个事务收一批文件（全量首扫把 922 次提交压成 29 次）。 */
export function upsertIndexedFiles(projectRoot: string, files: IndexedFileUpsert[]): void {
  if (files.length === 0) return
  const db = openIndexDbForWrite(projectRoot)
  const tx = db.transaction(() => {
    for (const f of files) upsertOne(projectRoot, f)
  })
  tx()
}

/** 单文件原子落库（单文件刷新 / 测试 / 探针路径共用）。 */
export function upsertIndexedFile(
  projectRoot: string,
  path: string,
  lang: CodeIndexLang,
  hash: string,
  size: number,
  mtimeMs: number,
  symbols: ExtractedSymbol[],
  imports: ExtractedImport[],
  edges: ExtractedEdge[] = [],
  pkg: string | null = null,
): void {
  upsertIndexedFiles(projectRoot, [{ path, lang, hash, size, mtimeMs, symbols, imports, edges, pkg }])
}

export function deleteIndexedFile(projectRoot: string, path: string): void {
  const row = stmt(projectRoot, 'SELECT id FROM code_index_files WHERE project_root = ? AND path = ?').get(projectRoot, path) as { id: number } | undefined
  if (row) stmt(projectRoot, 'DELETE FROM code_index_docs_fts WHERE file_id = ?').run(row.id)
  stmt(projectRoot, 'DELETE FROM code_index_files WHERE project_root = ? AND path = ?').run(projectRoot, path)
}

/** 删除项目下不再被任何符号引用的名字行（扫描收尾的 GC，防 long-tail 膨胀）。 */
export function gcUnusedNames(projectRoot: string): void {
  stmt(projectRoot, 'DELETE FROM code_index_names WHERE project_root = ? AND id NOT IN (SELECT name_id FROM code_index_symbols)').run(projectRoot)
}

/** 删除项目索引：关闭连接并删除 `<projectRoot>/.pulsemind/codeindex/index.db`
 *  （含 WAL/SHM；顺手清理旧路径遗留的 `.pulsemind/index.db*`）。目录只在空了
 *  时一起摘掉——用户自己的 `.pulsemind/` 其他文件不碰。 */
export function deleteProjectIndex(projectRoot: string): void {
  const root = resolve(projectRoot)
  closeProjectIndexDb(root)
  if (!existsSync(root)) return
  const dir = codeIndexDirPath(root)
  const legacyDir = join(root, CODE_INDEX_DIR_NAME)
  const files = [CODE_INDEX_DB_FILENAME, `${CODE_INDEX_DB_FILENAME}-wal`, `${CODE_INDEX_DB_FILENAME}-shm`, `${CODE_INDEX_DB_FILENAME}-journal`]
  for (const name of files) {
    try { rmSync(join(dir, name), { force: true }) } catch { /* best-effort */ }
    try { rmSync(join(legacyDir, name), { force: true }) } catch { /* best-effort */ }
  }
  try { rmdirSync(dir) } catch { /* not empty or already gone — leave user files */ }
  try { rmdirSync(legacyDir) } catch { /* not empty or already gone — leave user files */ }
}

/** 全项目按名查声明（跳转候选）。containerName 左联容器符号，候选展示用。 */
export function lookupSymbolsByName(projectRoot: string, name: string, limit: number): SymbolLookupRow[] {
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT s.id, s.kind, s.line, s.col, s.end_line, s.container_id, s.signature, s.detail,
              n.name, f.path, cn.name AS container_name
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       WHERE n.name = ? AND f.project_root = ?
       ORDER BY f.path, s.line
       LIMIT ?`,
    )
    .all(name, projectRoot, limit) as SymbolRow[]
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    line: r.line,
    col: r.col,
    endLine: r.end_line,
    name: r.name,
    kind: r.kind as CodeSymbolKind,
    containerName: r.container_name,
    signature: r.signature,
    detail: r.detail,
  }))
}

/** 前缀补全查询（2026-12-31 第六刀）：按当前项目索引做名字级前缀匹配。
 *  LIKE 的 ASCII 大小写不敏感是期望行为；转义 %/_/\ 防前缀注入通配符。 */
export function searchSymbolsByPrefix(projectRoot: string, prefix: string, limit: number): SymbolLookupRow[] {
  const escaped = prefix.replace(/[\\%_]/g, (m) => `\\${m}`)
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT s.id, s.kind, s.line, s.col, s.end_line, s.container_id, s.signature, s.detail,
              n.name, f.path, cn.name AS container_name
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       WHERE f.project_root = ? AND n.name LIKE ? ESCAPE '\\'
       ORDER BY length(n.name), n.name, f.path, s.line
       LIMIT ?`,
    )
    .all(projectRoot, `${escaped}%`, limit) as SymbolRow[]
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    line: r.line,
    col: r.col,
    endLine: r.end_line,
    name: r.name,
    kind: r.kind as CodeSymbolKind,
    containerName: r.container_name,
    signature: r.signature,
    detail: r.detail,
  }))
}

/** 方法体内可见的带类型名字（Java 刀；与 extract 的 ExtractedLocal 同形）。 */
export interface LocalRow {
  name: string
  type: string | null
  line: number
  kind: 'param' | 'local' | 'pattern'
}

export interface OutlineRow {
  id: number
  name: string
  kind: CodeSymbolKind
  line: number
  col: number
  endLine: number | null
  containerId: number
  signature: string | null
  /** 声明类型名（Java 字段/返回类型/record 组件；其它语言 null） */
  typeName: string | null
  /** 形参类型名列表（可变参数以 `...` 结尾）；非方法 null */
  params: string[] | null
  /** 方法体内带类型的名字；非方法 null */
  locals: LocalRow[] | null
}

/** 文件的符号行（大纲新鲜路径直接查库；containerId 已是行 id，渲染端建树用）。 */
export function getFileSymbols(projectRoot: string, path: string): OutlineRow[] {
  const rows = stmt(projectRoot, 
    `SELECT s.id, s.kind, s.line, s.col, s.end_line, s.container_id, s.signature, n.name, s.type_name, s.params_json, s.locals_json
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE f.project_root = ? AND f.path = ?
       ORDER BY s.line, s.id`,
  ).all(projectRoot, path) as {
    id: number
    kind: string
    line: number
    col: number
    end_line: number | null
    container_id: number | null
    signature: string | null
    name: string
    type_name: string | null
    params_json: string | null
    locals_json: string | null
  }[]
  return rows.map(outlineRowOf)
}

/** 按 id 取任意文件里的符号（Java 刀：父类型上溯要跨文件拿符号；带所在文件路径）。 */
export function getSymbolsById(projectRoot: string, ids: number[]): (OutlineRow & { file: string })[] {
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(',')
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT s.id, s.kind, s.line, s.col, s.end_line, s.container_id, s.signature, n.name, s.type_name, s.params_json, s.locals_json, f.path
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE f.project_root = ? AND s.id IN (${placeholders})`,
    )
    .all(projectRoot, ...ids) as {
    id: number
    kind: string
    line: number
    col: number
    end_line: number | null
    container_id: number | null
    signature: string | null
    name: string
    type_name: string | null
    params_json: string | null
    locals_json: string | null
    path: string
  }[]
  return rows.map((r) => ({ ...outlineRowOf(r), file: r.path }))
}

function outlineRowOf(r: {
  id: number
  kind: string
  line: number
  col: number
  end_line: number | null
  container_id: number | null
  signature: string | null
  name: string
  type_name: string | null
  params_json: string | null
  locals_json: string | null
}): OutlineRow {
  const parse = <T,>(v: string | null, fallback: T): T => {
    if (!v) return fallback
    try {
      return JSON.parse(v) as T
    } catch {
      return fallback
    }
  }
  return {
    id: r.id,
    name: r.name,
    kind: r.kind as CodeSymbolKind,
    line: r.line,
    col: r.col,
    endLine: r.end_line,
    containerId: r.container_id ?? -1,
    signature: r.signature,
    typeName: r.type_name,
    params: parse<string[] | null>(r.params_json, null),
    locals: parse<LocalRow[] | null>(r.locals_json, null),
  }
}

/** 某些符号的全部 extends/implements 边（含解析目标；Java 刀：沿父类型上溯找成员）。 */
export function listHierarchyBySrc(projectRoot: string, srcIds: number[]): { srcId: number; kind: string; targetName: string; targetId: number | null }[] {
  if (srcIds.length === 0) return []
  const placeholders = srcIds.map(() => '?').join(',')
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.src_id AS src_id, e.kind AS kind, e.target_name AS target_name, e.target_symbol_id AS target_id
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND e.kind IN ('extends','implements') AND e.src_id IN (${placeholders})`,
    )
    .all(projectRoot, ...srcIds) as { src_id: number; kind: string; target_name: string; target_id: number | null }[]
  return rows.map((r) => ({ srcId: r.src_id, kind: r.kind, targetName: r.target_name, targetId: r.target_id }))
}

export function getFileImports(projectRoot: string, path: string): { name: string; source: string | null; line: number; isStatic: boolean }[] {
  const rows = stmt(projectRoot, 
    `SELECT i.name, i.source, i.line, i.is_static
       FROM code_index_imports i
       JOIN code_index_files f ON i.file_id = f.id
       WHERE f.project_root = ? AND f.path = ?`,
  ).all(projectRoot, path) as { name: string; source: string | null; line: number; is_static: number | null }[]
  return rows.map((r) => ({ name: r.name, source: r.source, line: r.line, isStatic: (r.is_static ?? 0) === 1 }))
}

// ── 符号图查询（2026-12-31 第二刀；第四刀加跨文件目标解析）──

export interface GraphEdgeRow {
  /** 边的**另一端**符号名（callers=调用者名 / callees=被调名 / hierarchy=对端名） */
  name: string
  kind: string
  containerName: string | null
  /** 边所在文件（callers=调用者文件 / callees=调用点文件 / hierarchy=src 文件） */
  path: string
  line: number
  relation: string
  detail: string | null
  /** 第四刀：边是否解析到了真实目标符号（target_symbol_id 非空） */
  resolved: boolean
  /** 目标符号的声明位置（跨文件连接）；未解析 = null */
  targetPath: string | null
  targetLine: number | null
  targetKind: string | null
  targetContainerName: string | null
  /** 第七刀：callees `unique` 折叠后该目标的调用点数（其余查询恒为 1） */
  count: number
}

/** 图查询的范围参数（2027-01-01 第七刀）。container 限定「被查询一侧的符号」
 *  所在容器（callers：解析到的目标的容器；callees：调用者符号的容器；hierarchy：
 *  X 一侧符号的容器）。include/exclude 是归一后的路径 glob。 */
export interface GraphQueryOpts {
  container?: string
  include?: string[]
  exclude?: string[]
  /** callees 专用：按目标折叠——每个不同目标一行，count = 调用点数 */
  unique?: boolean
}

/** include/exclude → SQL 片段（在 LIMIT 之前过滤，截断才诚实）。`f` 是已 join
 *  的 files 表别名；include 多个模式取 OR，exclude 逐条 AND NOT。
 *  2027-01-02 收紧：模式锚定项目根——SQL 侧先取根相对路径（长度用参数传入，
 *  避免 JS length 与 SQLite 字符计数在非 BMP 路径上的偏差），`gateway/**`
 *  不再命中 tests/gateway/…。 */
function graphScopeSql(projectRoot: string, opts: GraphQueryOpts): { sql: string; params: string[] } {
  const sql: string[] = []
  const params: string[] = []
  const rootNorm = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const relExpr = `substr(replace(lower(f.path), char(92), '/'), length(?) + 2)`
  const globGroup = (pattern: string): string => {
    const pats = globToSqlList(pattern)
    for (const pat of pats) params.push(rootNorm, pat)
    return `(${pats.map(() => `${relExpr} GLOB ?`).join(' OR ')})`
  }
  const inc = opts.include ?? []
  if (inc.length > 0) {
    sql.push(`AND (${inc.map(globGroup).join(' OR ')})`)
  }
  for (const p of opts.exclude ?? []) {
    sql.push(`AND NOT ${globGroup(p)}`)
  }
  return { sql: sql.join('\n'), params }
}

const GRAPH_ROW_SELECT = `
  SELECT sn.name AS name, s.kind AS kind, cn.name AS container_name,
         f.path AS path, e.line AS line, e.kind AS relation, s.detail AS detail,
         ts.id AS target_symbol_id, tf.path AS target_path, ts.line AS target_line,
         ts.kind AS target_kind, tcn.name AS target_container_name
  FROM code_index_edges e
  JOIN code_index_symbols s ON e.src_id = s.id
  JOIN code_index_names sn ON s.name_id = sn.id
  JOIN code_index_files f ON e.file_id = f.id
  LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
  LEFT JOIN code_index_names cn ON cs.name_id = cn.id
  LEFT JOIN code_index_symbols ts ON e.target_symbol_id = ts.id
  LEFT JOIN code_index_files tf ON ts.file_id = tf.id
  LEFT JOIN code_index_symbols tcs ON ts.container_id = tcs.id
  LEFT JOIN code_index_names tcn ON tcs.name_id = tcn.id
  LEFT JOIN code_index_names tsn ON ts.name_id = tsn.id
`

interface RawGraphRow {
  name: string
  kind: string
  container_name: string | null
  path: string
  line: number
  relation: string
  detail: string | null
  target_symbol_id: number | null
  target_path: string | null
  target_line: number | null
  target_kind: string | null
  target_container_name: string | null
  count?: number
  first_site?: string
}

function mapGraphRow(r: RawGraphRow): GraphEdgeRow {
  // unique 折叠行：path/line 取最早调用点（`path:line` 复合串，末段是行号——
  // 按**最后一个**冒号切，Windows 盘符的冒号不受伤）
  let path = r.path
  let line = r.line
  if (r.first_site != null) {
    const cut = r.first_site.lastIndexOf(':')
    path = r.first_site.slice(0, cut)
    line = Number(r.first_site.slice(cut + 1))
  }
  return {
    name: r.name,
    kind: r.kind,
    containerName: r.container_name,
    path,
    line,
    relation: r.relation,
    detail: r.detail,
    resolved: r.target_symbol_id != null,
    targetPath: r.target_path,
    targetLine: r.target_line,
    targetKind: r.target_kind,
    targetContainerName: r.target_container_name,
    count: r.count ?? 1,
  }
}

/** 进图查询的调用族边（2027-01-01 第八刀）：calls 恒入；动态派发边（callback /
 *  prop / renders）只在解析到声明后入——未解析的动态边是局部变量名/外部 API
 *  噪声（解析器保留原行以便重扫自愈，查询侧不收）。 */
const CALL_EDGE_KINDS_SQL = `(e.kind = 'calls' OR (e.kind IN ('callback','prop','renders') AND e.target_symbol_id IS NOT NULL))`

/** callers：谁调用/动态派发了名字为 X 的符号（edges.target_name = X）。container
 *  限定下未解析行保留作**候选**（可能属于该容器，只是没绑上）、解析到别的声明的行
 *  排除（确定不是它）——service 把候选数如实带出（unresolved）。
 *  2027-01-02 第三刀：语义裁决过的边按**目标声明名**匹配（别名调用 `bar()` →
 *  foo 也能被 callers foo 查到），语义确定解析不到项目内声明（semantic=1 且
 *  target_symbol_id NULL）的边不再当名字级候选；semantic=2（TS 无答案/映射
 *  失败）保留语法层名字级候选。 */
export function lookupCallersByName(projectRoot: string, name: string, limit: number, opts: GraphQueryOpts = {}): GraphEdgeRow[] {
  const scope = graphScopeSql(projectRoot, opts)
  const containerSql = opts.container ? 'AND (ts.id IS NULL OR tcn.name = ?)' : ''
  const containerParams = opts.container ? [opts.container] : []
  const rows = dbOf(projectRoot)
    .prepare(
      `${GRAPH_ROW_SELECT} WHERE f.project_root = ? AND ${CALL_EDGE_KINDS_SQL}
         AND (e.target_name = ? OR (e.target_symbol_id IS NOT NULL AND tsn.name = ?))
         AND (e.semantic IN (0, 2) OR e.target_symbol_id IS NOT NULL)
       ${containerSql}
       ${scope.sql}
       ORDER BY e.kind, f.path, e.line LIMIT ?`,
    )
    .all(projectRoot, name, name, ...containerParams, ...scope.params, limit) as RawGraphRow[]
  return rows.map(mapGraphRow)
}

/** callees：名字为 X 的符号调用了谁（edges.src_id ∈ X 的声明）。另一端 =
 *  target_name；path/line = 调用发生处（证据所在），kind/container 是边归属
 *  符号（调用者）的上下文。占位符全匿名按出现序绑定（better-sqlite3 不折叠
 *  `?N` 编号——编号形态实测报 Too many parameter values）。
 *  `unique` 按目标折叠（GROUP BY target_name + target_symbol_id）：一个目标的
 *  全部调用点合成一行，count 记次数，path/line 取最早调用点——「X 依赖谁」要的
 *  是不同目标集合，按调用点出行会把 200 行帽耗在重复目标上。 */
export function lookupCalleesByName(projectRoot: string, name: string, limit: number, opts: GraphQueryOpts = {}): GraphEdgeRow[] {
  const scope = graphScopeSql(projectRoot, opts)
  const containerSql = opts.container ? 'JOIN code_index_symbols c2 ON c2.id = s2.container_id JOIN code_index_names cn2 ON cn2.id = c2.name_id' : ''
  const containerWhere = opts.container ? 'AND cn2.name = ?' : ''
  const containerParams = opts.container ? [opts.container] : []
  const srcSub = `(
         SELECT s2.id FROM code_index_symbols s2 JOIN code_index_names n2 ON s2.name_id = n2.id
         JOIN code_index_files f2 ON s2.file_id = f2.id
         ${containerSql}
         WHERE f2.project_root = ? AND n2.name = ? ${containerWhere})`
  const base = `FROM code_index_edges e
       JOIN code_index_symbols s ON e.src_id = s.id
       JOIN code_index_files f ON e.file_id = f.id
       LEFT JOIN code_index_symbols ts ON e.target_symbol_id = ts.id
       LEFT JOIN code_index_files tf ON ts.file_id = tf.id
       LEFT JOIN code_index_symbols tcs ON tcs.id = ts.container_id
       LEFT JOIN code_index_names tcn ON tcn.id = tcs.name_id`
  const rows = opts.unique
    ? dbOf(projectRoot)
        .prepare(
          `SELECT e.target_name AS name, ts.kind AS kind, tcn.name AS container_name,
                  MIN(f.path || ':' || printf('%06d', e.line)) AS first_site, 0 AS line, e.kind AS relation, NULL AS detail,
                  ts.id AS target_symbol_id, tf.path AS target_path, ts.line AS target_line,
                  ts.kind AS target_kind, tcn.name AS target_container_name, COUNT(*) AS count
           ${base}
           WHERE f.project_root = ? AND ${CALL_EDGE_KINDS_SQL} AND e.src_id IN ${srcSub}
           ${scope.sql}
           GROUP BY e.target_name, e.target_symbol_id
           ORDER BY count DESC, name
           LIMIT ?`,
        )
        .all(projectRoot, projectRoot, name, ...containerParams, ...scope.params, limit)
    : dbOf(projectRoot)
        .prepare(
          `SELECT e.target_name AS name, s.kind AS kind, cn.name AS container_name,
                  f.path AS path, e.line AS line, e.kind AS relation, s.detail AS detail,
                  ts.id AS target_symbol_id, tf.path AS target_path, ts.line AS target_line,
                  ts.kind AS target_kind, tcn.name AS target_container_name
           ${base}
           LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
           LEFT JOIN code_index_names cn ON cs.name_id = cn.id
           WHERE f.project_root = ? AND ${CALL_EDGE_KINDS_SQL} AND e.src_id IN ${srcSub}
           ${scope.sql}
           ORDER BY f.path, e.line LIMIT ?`,
        )
        .all(projectRoot, projectRoot, name, ...containerParams, ...scope.params, limit)
  return (rows as RawGraphRow[]).map(mapGraphRow)
}

/** hierarchy：与 X 有 extends/implements 关系的边（双向）。`name` 恒为
 *  **另一端**：X 自己是 src 时取 target_name（X extends/implements 了谁），
 *  X 是 target 时取 src 符号名（谁继承/实现了 X）；incoming 行的 relation
 *  由 SQL 翻成 `-by` 后缀，方向自明。container 限定 X 一侧符号的容器：outgoing
 *  看 src 的容器、incoming 看解析到的目标的容器；未解析的 incoming 行保留作候选。 */
export function lookupHierarchyByName(projectRoot: string, name: string, limit: number, opts: GraphQueryOpts = {}): GraphEdgeRow[] {
  const scope = graphScopeSql(projectRoot, opts)
  const containerSql = opts.container ? 'AND (CASE WHEN sn.name = ? THEN cn.name ELSE tcn.name END = ? OR (sn.name <> ? AND ts.id IS NULL))' : ''
  const containerParams = opts.container ? [name, opts.container, name] : []
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT (CASE WHEN sn.name = ? THEN e.target_name ELSE sn.name END) AS name,
              s.kind AS kind, cn.name AS container_name,
              f.path AS path, e.line AS line,
              (CASE WHEN sn.name = ? THEN e.kind
                    WHEN e.kind = 'extends' THEN 'extended-by'
                    ELSE 'implemented-by' END) AS relation,
              s.detail AS detail,
              ts.id AS target_symbol_id, tf.path AS target_path, ts.line AS target_line,
              ts.kind AS target_kind, tcn.name AS target_container_name
       FROM code_index_edges e
       JOIN code_index_symbols s ON e.src_id = s.id
       JOIN code_index_names sn ON s.name_id = sn.id
       JOIN code_index_files f ON e.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       LEFT JOIN code_index_symbols ts ON e.target_symbol_id = ts.id
       LEFT JOIN code_index_files tf ON ts.file_id = tf.id
       LEFT JOIN code_index_symbols tcs ON ts.container_id = tcs.id
       LEFT JOIN code_index_names tcn ON tcs.name_id = tcn.id
       WHERE f.project_root = ? AND e.kind IN ('extends','implements')
       AND (e.target_name = ? OR sn.name = ?)
       ${containerSql}
       ${scope.sql}
       ORDER BY relation, f.path, e.line LIMIT ?`,
    )
    .all(name, name, projectRoot, name, name, ...containerParams, ...scope.params, limit) as RawGraphRow[]
  return rows.map(mapGraphRow)
}

// ── 跨文件边解析支撑（2026-12-31 第四刀）──

export interface FileEdgeRow {
  /** SQLite 隐式 rowid（边表没有显式主键列） */
  rid: number
  srcId: number
  kind: string
  targetName: string
  line: number
  /** 调用接收者（第七刀）：null = 裸调用；`(expr)` = 非简单名接收者 */
  receiver: string | null
  /** 实参个数（Java 刀）：重载按实参个数消歧 */
  arity: number | null
  /** 当前落库的解析目标与语义标记——只回写真正变化的边（2027-01-02 加速刀） */
  targetSymbolId: number | null
  semantic: number
}

/** 某文件里的全部边（解析器按文件批量重解析）。 */
export function listFileEdgeRows(projectRoot: string, path: string): FileEdgeRow[] {
  const rows = stmt(projectRoot, 
    `SELECT e.rowid AS rid, e.src_id AS src_id, e.kind AS kind, e.target_name AS target_name, e.line AS line, e.receiver AS receiver, e.arity AS arity, e.target_symbol_id AS target_symbol_id, e.semantic AS semantic
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND f.path = ?`,
  ).all(projectRoot, path) as {
    rid: number
    src_id: number
    kind: string
    target_name: string
    line: number
    receiver: string | null
    arity: number | null
    target_symbol_id: number | null
    semantic: number
  }[]
  return rows.map((r) => ({
    rid: r.rid,
    srcId: r.src_id,
    kind: r.kind,
    targetName: r.target_name,
    line: r.line,
    receiver: r.receiver ?? null,
    arity: r.arity ?? null,
    targetSymbolId: r.target_symbol_id ?? null,
    semantic: r.semantic ?? 0,
  }))
}

/** 全项目里 target_name ∈ names 的边所在的文件（单文件刷新后重解析受影响
 *  调用方）。返回去重后的文件路径。 */
export function listEdgeOwnerPathsByTargetNames(projectRoot: string, names: string[]): string[] {
  if (names.length === 0) return []
  const placeholders = names.map(() => '?').join(',')
  const rows = stmt(projectRoot, 
    `SELECT DISTINCT f.path AS path
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND e.target_name IN (${placeholders})`,
  ).all(projectRoot, ...names) as { path: string }[]
  return rows.map((r) => r.path)
}

/** 批量回填 target_symbol_id（事务；null 表示名字级未解析）。语法解析写回
 *  （扫描/单文件刷新）把 semantic 清零——语义裁决被重写只需下次查询重算。 */
export function setEdgeTargets(projectRoot: string, updates: Array<{ rid: number; symbolId: number | null }>): void {
  if (updates.length === 0) return
  const db = openIndexDbForWrite(projectRoot)
  const updateStmt = stmt(projectRoot, 'UPDATE code_index_edges SET target_symbol_id = ?, semantic = 0 WHERE rowid = ?')
  const tx = db.transaction(() => {
    for (const u of updates) updateStmt.run(u.symbolId, u.rid)
  })
  tx()
}

/** TS 语义边裁决结果回填（2027-01-02 第三刀）：
 *  - semantic=1：TS 给出裁决——`target_symbol_id` 指向项目索引符号；null 表示
 *    权威「不在项目索引内」（外部 API / 局部变量），查询侧不再当名字级候选；
 *  - semantic=2：TS 无答案或映射失败，**保留语法层结果**（含 null 名字级候选），
 *    查询侧照旧收它，但未裁决候选查询不再反复重试）。
 *  语法解析写回（扫描/单文件刷新）仍会把 semantic 清零。 */
export function setSemanticEdgeTargets(projectRoot: string, updates: Array<{ rid: number; symbolId: number | null; semantic?: 0 | 1 | 2 }>): void {
  if (updates.length === 0) return
  const db = openIndexDbForWrite(projectRoot)
  const updateStmt = stmt(projectRoot, 'UPDATE code_index_edges SET target_symbol_id = ?, semantic = ? WHERE rowid = ?')
  const tx = db.transaction(() => {
    for (const u of updates) updateStmt.run(u.symbolId, u.semantic ?? 1, u.rid)
  })
  tx()
}

// ── TS 语义边预解析候选（2027-01-02 第三刀）──

export interface SemanticEdgeCandidate {
  rid: number
  path: string
  line: number
  kind: string
  targetName: string
  receiver: string | null
  /** 语法解析已有的目标（语义无答案/保守回退时写回保持） */
  targetSymbolId: number | null
}

const SEMANTIC_CALL_KINDS_SQL = `e.kind IN ('calls','callback','prop','renders') AND e.semantic = 0`

function mapSemanticCandidate(r: {
  rid: number
  path: string
  line: number
  kind: string
  target_name: string
  receiver: string | null
  target_symbol_id: number | null
}): SemanticEdgeCandidate {
  return {
    rid: r.rid,
    path: r.path,
    line: r.line,
    kind: r.kind,
    targetName: r.target_name,
    receiver: r.receiver ?? null,
    targetSymbolId: r.target_symbol_id ?? null,
  }
}

/** callers 预解析候选：全项目 target_name = name 且未语义裁决的调用族边。 */
export function listUnsemanticCallEdgesByTargetName(projectRoot: string, name: string, limit: number): SemanticEdgeCandidate[] {
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.rowid AS rid, f.path AS path, e.line AS line, e.kind AS kind,
              e.target_name AS target_name, e.receiver AS receiver, e.target_symbol_id AS target_symbol_id
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND ${SEMANTIC_CALL_KINDS_SQL} AND e.target_name = ?
       ORDER BY f.path, e.line, e.rowid
       LIMIT ?`,
    )
    .all(projectRoot, name, limit) as Parameters<typeof mapSemanticCandidate>[0][]
  return rows.map(mapSemanticCandidate)
}

/** callees 预解析候选：src 符号名为 name（可选 container 限定）的未裁决调用族边。 */
export function listUnsemanticCallEdgesBySrcName(
  projectRoot: string,
  name: string,
  container: string | null,
  limit: number,
): SemanticEdgeCandidate[] {
  const containerSql = container ? 'JOIN code_index_symbols c2 ON c2.id = s.container_id JOIN code_index_names cn2 ON cn2.id = c2.name_id' : ''
  const containerWhere = container ? 'AND cn2.name = ?' : ''
  const params: (string | number)[] = [projectRoot, name]
  if (container) params.push(container)
  params.push(limit)
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.rowid AS rid, f.path AS path, e.line AS line, e.kind AS kind,
              e.target_name AS target_name, e.receiver AS receiver, e.target_symbol_id AS target_symbol_id
       FROM code_index_edges e
       JOIN code_index_symbols s ON e.src_id = s.id
       JOIN code_index_names sn ON s.name_id = sn.id
       JOIN code_index_files f ON e.file_id = f.id
       ${containerSql}
       WHERE f.project_root = ? AND ${SEMANTIC_CALL_KINDS_SQL} AND sn.name = ? ${containerWhere}
       ORDER BY f.path, e.line, e.rowid
       LIMIT ?`,
    )
    .all(...params) as Parameters<typeof mapSemanticCandidate>[0][]
  return rows.map(mapSemanticCandidate)
}

/** explore/通用：给定 src 符号 id 集合的未裁决调用族边。 */
export function listUnsemanticCallEdgesBySrcIds(projectRoot: string, srcIds: number[], limit: number): SemanticEdgeCandidate[] {
  if (srcIds.length === 0) return []
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.rowid AS rid, f.path AS path, e.line AS line, e.kind AS kind,
              e.target_name AS target_name, e.receiver AS receiver, e.target_symbol_id AS target_symbol_id
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND ${SEMANTIC_CALL_KINDS_SQL}
         AND e.src_id IN (${srcIds.map(() => '?').join(',')})
       ORDER BY f.path, e.line, e.rowid
       LIMIT ?`,
    )
    .all(projectRoot, ...srcIds, limit) as Parameters<typeof mapSemanticCandidate>[0][]
  return rows.map(mapSemanticCandidate)
}

/** impact/explore 预解析候选：指向 ids 或名字命中 names 的未裁决调用族边。 */
export function listUnsemanticIncomingCallEdges(
  projectRoot: string,
  ids: number[],
  names: string[],
  limit: number,
): SemanticEdgeCandidate[] {
  const idPart = ids.length > 0 ? `e.target_symbol_id IN (${ids.map(() => '?').join(',')})` : '0'
  const namePart = names.length > 0 ? `e.target_name IN (${names.map(() => '?').join(',')})` : '0'
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.rowid AS rid, f.path AS path, e.line AS line, e.kind AS kind,
              e.target_name AS target_name, e.receiver AS receiver, e.target_symbol_id AS target_symbol_id
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND ${SEMANTIC_CALL_KINDS_SQL}
         AND (${idPart} OR ${namePart})
       ORDER BY f.path, e.line, e.rowid
       LIMIT ?`,
    )
    .all(projectRoot, ...ids, ...names, limit) as Parameters<typeof mapSemanticCandidate>[0][]
  return rows.map(mapSemanticCandidate)
}

/** 按名取全项目符号 id 列表（唯一同名兜底 & 查询用；与 lookupSymbolsByName
 *  的差别：带 id、不截断 40 行）。`topLevelOnly` 是第七刀给裸调用兜底加的门：
 *  方法/属性不可能是裸调用 `foo()` 的目标——项目里唯一一个同名声明若是方法
 *  （外部 API 的同名方法几乎总在测试桩里有一处），不得据此解析。 */
export function lookupSymbolIdsByName(projectRoot: string, name: string, topLevelOnly = false): { id: number; path: string }[] {
  const sql = topLevelOnly
    ? `SELECT s.id AS id, f.path AS path
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE n.name = ? AND f.project_root = ? AND s.container_id IS NULL`
    : `SELECT s.id AS id, f.path AS path
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE n.name = ? AND f.project_root = ?`
  return stmt(projectRoot, sql).all(name, projectRoot) as { id: number; path: string }[]
}

export interface ProjectNameIdIndex {
  /** 全项目同名符号 id（含成员） */
  all: number[]
  /** 仅顶层声明（container_id IS NULL）——裸调用兜底门 */
  top: number[]
}

/** 一次读取项目全部「名字 → 符号 id」索引（全量边解析用；2027-01-02 加速刀）：
 *  替代解析循环里按名逐个 prepared lookup（HermesAgent 实测 lookup 10s+）。
 *  一次性 2.5 万行，内存几 MB。 */
export function loadProjectSymbolNameIds(projectRoot: string): Map<string, ProjectNameIdIndex> {
  const rows = stmt(projectRoot, 
    `SELECT n.name AS name, s.id AS id, s.container_id AS container_id
     FROM code_index_symbols s
     JOIN code_index_names n ON s.name_id = n.id
     JOIN code_index_files f ON s.file_id = f.id
     WHERE f.project_root = ?`,
  ).all(projectRoot) as { name: string; id: number; container_id: number | null }[]
  const map = new Map<string, ProjectNameIdIndex>()
  for (const r of rows) {
    let e = map.get(r.name)
    if (!e) {
      e = { all: [], top: [] }
      map.set(r.name, e)
    }
    e.all.push(r.id)
    if (r.container_id === null) e.top.push(r.id)
  }
  return map
}

// ── 第八刀（2027-01-01）：impact 入边 / explore 检索 / 符号间边 / 依赖计数 ──

/** 影响传播的入边行：`name` 是**来源**符号（调用者/子类），path/line 是边所在处。 */
export interface ImpactEdgeRow {
  /** 来源符号 id（BFS 下一层的起点） */
  srcId: number
  name: string
  kind: string
  containerName: string | null
  path: string
  line: number
  /** calls / callback / prop / renders / extended-by / implemented-by */
  relation: string
  /** 边是否解析到了真实目标声明（动态派发边恒为 true——未解析的进不来） */
  resolved: boolean
  /** 目标声明位置（本层命中的那个符号） */
  targetName: string
  targetPath: string | null
  targetLine: number | null
  targetKind: string | null
  targetContainerName: string | null
}

/** impact 的入边查询：指向给定符号 id 的全部边（已解析目标）+ 以 `names` 匹配的
 *  未解析 calls/extends/implements 名字级候选（未解析的动态边是噪声，不进图）。
 *  include/exclude 过滤**来源**文件路径（受影响的一侧）。 */
export function listIncomingEdgesForImpact(
  projectRoot: string,
  ids: number[],
  names: string[],
  opts: { include?: string[]; exclude?: string[] },
  limit: number,
): ImpactEdgeRow[] {
  const scope = graphScopeSql(projectRoot, opts)
  const idPart = ids.length > 0 ? `e.target_symbol_id IN (${ids.map(() => '?').join(',')})` : '0'
  // 语义确定解析不到项目内声明的边（semantic=1 且 target NULL）不再当名字级候选；semantic=2 保留语法候选
  const namePart = names.length > 0 ? `(e.target_symbol_id IS NULL AND e.semantic IN (0, 2) AND e.target_name IN (${names.map(() => '?').join(',')}) AND e.kind IN ('calls','extends','implements'))` : '0'
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.src_id AS src_id, sn.name AS name, s.kind AS kind, cn.name AS container_name,
              f.path AS path, e.line AS line, e.target_name AS target_name,
              (CASE WHEN e.kind = 'extends' THEN 'extended-by'
                    WHEN e.kind = 'implements' THEN 'implemented-by'
                    ELSE e.kind END) AS relation,
              ts.id AS target_symbol_id, tf.path AS target_path, ts.line AS target_line,
              ts.kind AS target_kind, tcn.name AS target_container_name
       FROM code_index_edges e
       JOIN code_index_symbols s ON e.src_id = s.id
       JOIN code_index_names sn ON s.name_id = sn.id
       JOIN code_index_files f ON e.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       LEFT JOIN code_index_symbols ts ON e.target_symbol_id = ts.id
       LEFT JOIN code_index_files tf ON ts.file_id = tf.id
       LEFT JOIN code_index_symbols tcs ON ts.container_id = tcs.id
       LEFT JOIN code_index_names tcn ON tcn.id = tcs.name_id
       WHERE f.project_root = ?
         AND (e.kind = 'calls'
              OR (e.kind IN ('callback','prop','renders') AND e.target_symbol_id IS NOT NULL)
              OR e.kind IN ('extends','implements'))
         AND (${idPart} OR ${namePart})
         ${scope.sql}
       ORDER BY f.path, e.line
       LIMIT ?`,
    )
    .all(projectRoot, ...ids, ...names, ...scope.params, limit) as {
    src_id: number
    name: string
    kind: string
    container_name: string | null
    path: string
    line: number
    target_name: string
    relation: string
    target_symbol_id: number | null
    target_path: string | null
    target_line: number | null
    target_kind: string | null
    target_container_name: string | null
  }[]
  return rows.map((r) => ({
    srcId: r.src_id,
    name: r.name,
    kind: r.kind,
    containerName: r.container_name,
    path: r.path,
    line: r.line,
    relation: r.relation,
    resolved: r.target_symbol_id != null,
    targetName: r.target_name,
    targetPath: r.target_path,
    targetLine: r.target_line,
    targetKind: r.target_kind,
    targetContainerName: r.target_container_name,
  }))
}

/** explore 的符号检索行（带 id / end_line —— 切片源码要用）。 */
export interface FuzzySymbolRow {
  id: number
  name: string
  kind: CodeSymbolKind
  line: number
  endLine: number | null
  signature: string | null
  path: string
  containerName: string | null
}

function fuzzySymbolRow(r: {
  id: number
  name: string
  kind: string
  line: number
  end_line: number | null
  signature: string | null
  path: string
  container_name: string | null
}): FuzzySymbolRow {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind as CodeSymbolKind,
    line: r.line,
    endLine: r.end_line,
    signature: r.signature,
    path: r.path,
    containerName: r.container_name,
  }
}

/** explore 的名字子串检索（ASCII 大小写不敏感 LIKE；%/_/\ 转义）。
 *  排序：短名优先（更像命中），再路径/行。 */
export function searchSymbolsFuzzy(projectRoot: string, token: string, limit: number): FuzzySymbolRow[] {
  const escaped = token.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT s.id AS id, n.name AS name, s.kind AS kind, s.line AS line, s.end_line AS end_line,
              s.signature AS signature, f.path AS path, cn.name AS container_name
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       WHERE f.project_root = ? AND lower(n.name) LIKE ? ESCAPE '\\'
       ORDER BY length(n.name), n.name, f.path, s.line
       LIMIT ?`,
    )
    .all(projectRoot, `%${escaped}%`, limit) as {
    id: number
    name: string
    kind: string
    line: number
    end_line: number | null
    signature: string | null
    path: string
    container_name: string | null
  }[]
  return rows.map(fuzzySymbolRow)
}

/** explore 的文件名子串检索（token 像文件名/路径段时用来补该文件的顶层符号）。 */
export function searchFilesByName(projectRoot: string, token: string, limit: number): string[] {
  const escaped = token.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT DISTINCT f.path AS path FROM code_index_files f
       WHERE f.project_root = ? AND lower(f.path) LIKE ? ESCAPE '\\'
       ORDER BY length(f.path), f.path LIMIT ?`,
    )
    .all(projectRoot, `%${escaped}%`, limit) as { path: string }[]
  return rows.map((r) => r.path)
}

/** explore 的文件命中补位：这些文件里的顶层符号（名字不匹配 token 也算相关）。 */
export function listTopLevelSymbolsOfFiles(projectRoot: string, paths: string[], limit: number): FuzzySymbolRow[] {
  if (paths.length === 0) return []
  const placeholders = paths.map(() => '?').join(',')
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT s.id AS id, n.name AS name, s.kind AS kind, s.line AS line, s.end_line AS end_line,
              s.signature AS signature, f.path AS path, NULL AS container_name
       FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE f.project_root = ? AND f.path IN (${placeholders}) AND s.container_id IS NULL
       ORDER BY f.path, s.line
       LIMIT ?`,
    )
    .all(projectRoot, ...paths, limit) as {
    id: number
    name: string
    kind: string
    line: number
    end_line: number | null
    signature: string | null
    path: string
    container_name: string | null
  }[]
  return rows.map(fuzzySymbolRow)
}

/** explore 的注记检索行：带 doc 原文供服务侧分辨「命中注释 vs 命中签名」。 */
export interface DocMatchRow extends FuzzySymbolRow {
  doc: string | null
}

/** explore 的注记检索（2027-01-02 探索召回）：doc 注释 + signature 在 trigram
 *  FTS 里查。token ≥3 字符走 MATCH（中英子串一把抓），2 字符短词回落 LIKE
 *  （trigram 不索引 <3 字符的查询）。 */
export function searchDocMatches(projectRoot: string, token: string, limit: number): DocMatchRow[] {
  const t = token.toLowerCase()
  const db = dbOf(projectRoot)
  const cols = `s.id AS id, n.name AS name, s.kind AS kind, s.line AS line, s.end_line AS end_line,
              s.signature AS signature, f.path AS path, cn.name AS container_name, code_index_docs_fts.doc AS doc`
  const from = `FROM code_index_docs_fts
       JOIN code_index_symbols s ON s.id = code_index_docs_fts.rowid
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id`
  const order = 'ORDER BY length(n.name), f.path, s.line LIMIT ?'
  type Row = {
    id: number
    name: string
    kind: string
    line: number
    end_line: number | null
    signature: string | null
    path: string
    container_name: string | null
    doc: string | null
  }
  let rows: Row[]
  if (t.length >= 3) {
    const phrase = `"${t.replace(/"/g, '""')}"`
    rows = db
      .prepare(`SELECT ${cols} ${from} WHERE code_index_docs_fts.project_root = ? AND code_index_docs_fts MATCH ? ${order}`)
      .all(projectRoot, phrase, limit) as Row[]
  } else {
    const escaped = t.replace(/[\\%_]/g, (m) => `\\${m}`)
    rows = db
      .prepare(
        `SELECT ${cols} ${from} WHERE code_index_docs_fts.project_root = ? AND (lower(code_index_docs_fts.doc) LIKE ? ESCAPE '\\' OR lower(code_index_docs_fts.signature) LIKE ? ESCAPE '\\') ${order}`,
      )
      .all(projectRoot, `%${escaped}%`, `%${escaped}%`, limit) as Row[]
  }
  return rows.map((r) => ({ ...fuzzySymbolRow(r), doc: r.doc ?? null }))
}

/** 注记命中数（IDF 的 df 用；与 searchDocMatches 同一 WHERE）。 */
export function countDocMatches(projectRoot: string, token: string): number {
  const t = token.toLowerCase()
  const db = dbOf(projectRoot)
  if (t.length >= 3) {
    const phrase = `"${t.replace(/"/g, '""')}"`
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM code_index_docs_fts WHERE project_root = ? AND code_index_docs_fts MATCH ?')
      .get(projectRoot, phrase) as { c: number }
    return row.c
  }
  const escaped = t.replace(/[\\%_]/g, (m) => `\\${m}`)
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM code_index_docs_fts WHERE project_root = ? AND (lower(doc) LIKE ? ESCAPE '\\' OR lower(signature) LIKE ? ESCAPE '\\')",
    )
    .get(projectRoot, `%${escaped}%`, `%${escaped}%`) as { c: number }
  return row.c
}

/** 名字命中数（IDF 的 df 用；与 searchSymbolsFuzzy 同一 LIKE）。 */
export function countSymbolNameMatches(projectRoot: string, token: string): number {
  const escaped = token.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)
  const row = dbOf(projectRoot)
    .prepare(
      `SELECT COUNT(*) AS c FROM code_index_symbols s
       JOIN code_index_names n ON s.name_id = n.id
       JOIN code_index_files f ON s.file_id = f.id
       WHERE f.project_root = ? AND lower(n.name) LIKE ? ESCAPE '\\'`,
    )
    .get(projectRoot, `%${escaped}%`) as { c: number }
  return row.c
}

/** 项目符号总数（IDF 的分母）。 */
export function countSymbolsInProject(projectRoot: string): number {
  const row = dbOf(projectRoot)
    .prepare(
      `SELECT COUNT(*) AS c FROM code_index_symbols s
       JOIN code_index_files f ON s.file_id = f.id
       WHERE f.project_root = ?`,
    )
    .get(projectRoot) as { c: number }
  return row.c
}

/** explore 的路径揭示：这些符号作为 src 的全部出边（调用族 + 继承）。 */
export interface SymbolEdgeRow {
  srcId: number
  srcName: string
  srcContainerName: string | null
  srcPath: string
  kind: string
  targetName: string
  targetSymbolId: number | null
  line: number
}

export function listOutgoingEdgesForSymbols(projectRoot: string, ids: number[]): SymbolEdgeRow[] {
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(',')
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT e.src_id AS src_id, sn.name AS src_name, cn.name AS src_container_name, f.path AS src_path,
              e.kind AS kind, e.target_name AS target_name, e.target_symbol_id AS target_symbol_id, e.line AS line
       FROM code_index_edges e
       JOIN code_index_symbols s ON e.src_id = s.id
       JOIN code_index_names sn ON s.name_id = sn.id
       JOIN code_index_files f ON e.file_id = f.id
       LEFT JOIN code_index_symbols cs ON s.container_id = cs.id
       LEFT JOIN code_index_names cn ON cs.name_id = cn.id
       WHERE f.project_root = ? AND e.src_id IN (${placeholders})
         AND (e.kind = 'calls' OR (e.kind IN ('callback','prop','renders') AND e.target_symbol_id IS NOT NULL) OR e.kind IN ('extends','implements'))
       ORDER BY f.path, e.line`,
    )
    .all(projectRoot, ...ids) as {
    src_id: number
    src_name: string
    src_container_name: string | null
    src_path: string
    kind: string
    target_name: string
    target_symbol_id: number | null
    line: number
  }[]
  return rows.map((r) => ({
    srcId: r.src_id,
    srcName: r.src_name,
    srcContainerName: r.src_container_name,
    srcPath: r.src_path,
    kind: r.kind,
    targetName: r.target_name,
    targetSymbolId: r.target_symbol_id,
    line: r.line,
  }))
}

/** explore 的依赖面：名字级入边数（distinct 来源符号）。与 callers 同口径
 *  （calls + 已解析动态边）。 */
export function countCallersByName(projectRoot: string, name: string, opts: { include?: string[]; exclude?: string[] } = {}): number {
  const scope = graphScopeSql(projectRoot, opts)
  const row = dbOf(projectRoot)
    .prepare(
      `SELECT COUNT(DISTINCT e.src_id) AS c
       FROM code_index_edges e
       JOIN code_index_files f ON e.file_id = f.id
       WHERE f.project_root = ? AND ${CALL_EDGE_KINDS_SQL} AND e.target_name = ?
       ${scope.sql}`,
    )
    .get(projectRoot, name, ...scope.params) as { c: number } | undefined
  return row?.c ?? 0
}

// ── code_index 使用遥测（2027-01-02 第六刀）──

/** 单次查询样本落库；只保留最近 5000 行（global，不按项目），防长期增长。
 *  遥测失败绝不影响查询本身——调用方包 try/catch，这里也不抛业务错。 */
export function recordCodeIndexQuery(sample: {
  ts?: number
  projectRoot: string
  action: string
  indexState: string
  total: number
  unresolved: number
  truncated: boolean
  error: string | null
  durationMs: number
}): void {
  // 遥测随项目索引库持久化：首次查询可能早于扫描落库，这里主动建库，避免样本随
  // :memory: 连接一起丢掉（项目根缺失时仍回落内存，不造目录）。
  const db = openIndexDbForWrite(sample.projectRoot)
  const ts = sample.ts ?? Date.now()
  db.prepare(
    'INSERT INTO code_index_queries (ts, project_root, action, index_state, total, unresolved, truncated, error, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    ts,
    sample.projectRoot,
    sample.action,
    sample.indexState,
    Math.max(0, sample.total),
    Math.max(0, sample.unresolved),
    sample.truncated ? 1 : 0,
    sample.error ?? null,
    Math.max(0, Math.round(sample.durationMs)),
  )
  const row = db.prepare('SELECT MAX(id) AS m FROM code_index_queries').get() as { m: number | null }
  if (row.m != null && row.m > 5000) {
    db.prepare('DELETE FROM code_index_queries WHERE id <= ?').run(row.m - 5000)
  }
}

export function listCodeIndexQuerySamples(filter: { projectRoot?: string; since?: number; limit?: number } = {}): CodeIndexQuerySample[] {
  // 每项目独立库：没有 projectRoot 无法跨库聚合（旧主库全局查询已退役）。
  if (!filter.projectRoot) return []
  const projectRoot = filter.projectRoot
  const where: string[] = []
  const params: unknown[] = []
  if (filter.projectRoot) {
    where.push('project_root = ?')
    params.push(filter.projectRoot)
  }
  if (typeof filter.since === 'number') {
    where.push('ts >= ?')
    params.push(filter.since)
  }
  params.push(Math.max(1, Math.min(5000, filter.limit ?? 5000)))
  const rows = dbOf(projectRoot)
    .prepare(
      `SELECT ts, project_root, action, index_state, total, unresolved, truncated, error, duration_ms
       FROM code_index_queries
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ts DESC, id DESC
       LIMIT ?`,
    )
    .all(...params) as {
    ts: number
    project_root: string
    action: string
    index_state: string
    total: number
    unresolved: number
    truncated: number
    error: string | null
    duration_ms: number
  }[]
  return rows.map((r) => ({
    ts: r.ts,
    projectRoot: r.project_root,
    action: r.action,
    indexState: r.index_state,
    total: r.total,
    unresolved: r.unresolved,
    truncated: r.truncated === 1,
    error: r.error,
    durationMs: r.duration_ms,
  }))
}

export function summarizeCodeIndexQueries(filter: { projectRoot?: string; since?: number; limit?: number } = {}): CodeIndexUsageSummary {
  return summarizeCodeIndexUsage(listCodeIndexQuerySamples(filter))
}

export function deleteCodeIndexQueries(projectRoot: string): void {
  dbOf(projectRoot).prepare('DELETE FROM code_index_queries WHERE project_root = ?').run(projectRoot)
}
