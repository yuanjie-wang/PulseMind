/**
 * Code symbol index probe (real SQLite, real @lezer extraction, real rg —
 * no Electron window).
 *
 * The whole navigation chain (scan → extract → persist → resolve) lives on
 * better-sqlite3, which is Electron-ABI: vitest cannot load the store layer
 * at all, so this probe is the ONLY place the DB half of the feature is
 * exercised end to end. The pure extraction/ranking halves are pinned by
 * tests/code-index-extract.test.ts and tests/code-index-resolver.test.ts
 * (wiring by tests/code-index-wiring.test.ts).
 *
 * Recipe (identical to probe-project-color-db.mjs): bundle the main-process
 * modules with esbuild (`electron` aliased to a stub — require('electron')
 * outside a running app returns a string), run the bundle under the repo's
 * Electron binary with ELECTRON_RUN_AS_NODE=1 (same V8, same ABI, native
 * module loads), sandbox HOME into a temp dir (DATA_DIR = homedir()/.pulsemind
 * follows $HOME, and every phase refuses to start unless DATA_DIR is provably
 * inside it — the user's real ~/.pulsemind is never opened).
 *
 * One process, one fixture project, the full lifecycle:
 *   seed TS/Java/Python sources + noise (node_modules, .md, .gitignore)
 *   → ensure (scan) → counts honor exclusions
 *   → outline / definition (same-file · import-directed · Java FQN)
 *   → references (rg + role filter drops a string occurrence)
 *   → agent-write hook (noteFileWrite) refreshes a single file
 *   → TS semantic edge refinement (b.open()/c.open() → ToolBox.open/Crate.open)
 *   → project-root fs.watch picks up external create/delete without any hook
 *   → noteFileDeleted drops the row; forgetProjectIndex wipes the project
 *
 * Usage: node scripts/probe-code-index-db.mjs [--keep]   (repo root; needs npx electron)
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const PHASE = process.env.PM_PHASE
const KEEP = process.argv.includes('--keep')

// ── reporting ──
const results = []
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail) })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`)
  return !!pass
}

function guardHome(dataDir) {
  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME is not set — refusing to run against the real ~/.pulsemind')
  if (!dataDir.startsWith(home)) throw new Error(`DATA_DIR ${dataDir} is outside PM_HOME ${home} — refusing to touch it`)
}

// ── the fixture project (seeded by the phase into a temp dir) ──
const TOOL_TS = `export interface Opts { label: string }
export function toolRun(n: number): string {
  const note = "toolRun in string"; void note
  return \`run \${n}\`
}
export class ToolBox implements Opts {
  label = 'box'
  open() { return toolRun(1) }
}

export class Crate {
  open() { return 0 }
}
/** 刷新会话令牌并重建连接（中文注记夹具） */
export function renewSessionToken(retryBudget: number): number { return retryBudget }
`
// 第三刀语义夹具：useBox 的 b.open() 语法层推不出接收者类型（ToolBox 与
// Crate 都有 open）——TS 语义层必须精确落 ToolBox.open；c.open() 落 Crate.open。
const USE_TS = `import { toolRun, ToolBox, Crate, type Opts } from './tool'
export function useIt(): string {
  return toolRun(7)
}
void (0 as unknown as Opts)

export function useBox(b: ToolBox, c: Crate): void {
  b.open()
  c.open()
}
const topCall = toolRun(99)
`
// Java 夹具（第四刀 FQN 定向 + Java 刀）：Foo.hello 两个重载（第 3/5 行）、getBar
// 返回 Bar；Main 里局部变量 f / 字段 stored / 参数 p 的声明类型驱动接收者解析。
const JAVA_MAIN = `package com.example.app;
import com.x.y.Foo;
import com.x.y.Bar;
import com.x.y.Outer.Inner;
import com.x.util.Utils;
import static com.x.util.Utils.helper;
public class Main {
  private final Foo stored;
  public static void main(String[] args) {
    Foo f = new Foo();
    f.hello();
    f.hello("hi");
    Bar b = new Bar();
    b.go();
    helper();
    Utils.<String>convert("x");
    Inner i = Inner.create();
    f.getBar().go();
  }
  void run(Foo p) {
    stored.hello();
    this.stored.size(null);
    var inferred = p;
    inferred.hello();
  }
}
class OtherGo {
  void go() { }
}
class OtherHelper {
  void helper() { }
}
`
// src/com/x/y/Foo.java
const JAVA_FOO = `package com.x.y;
public class Foo {
  public void hello() { }
  public int size(List<String> xs) { return xs.size(); }
  public String hello(String greeting) { return greeting; }
  public Bar getBar() { return new Bar(); }
}
`
// Bar 自己没有 go：b.go() 要沿 extends 上溯到 Base；Worker extends Thread 没有导入、
// 也不同包——项目里另有 com.example.app.Thread，java.lang.Thread 不得被连过去。
// src/com/x/y/Bar.java
const JAVA_BAR = `package com.x.y;
public class Bar extends Base {
}
`
// src/com/x/y/Base.java
const JAVA_BASE = `package com.x.y;
public class Base {
  public void go() { }
}
`
// src/com/x/y/Worker.java
const JAVA_WORKER = `package com.x.y;
public class Worker extends Thread {
}
`
// src/com/example/app/Thread.java
const JAVA_THREAD = `package com.example.app;
public class Thread {
}
`
// src/com/x/util/Utils.java
const JAVA_UTILS = `package com.x.util;
public class Utils {
  public static <T> T convert(T x) { return x; }
  public static void helper() { }
  public static String fmt(String s, Object... args) { return s; }
}
`
// src/com/x/y/Outer.java
const JAVA_OUTER = `package com.x.y;
public class Outer {
  public static class Inner {
    public static Inner create() { return new Inner(); }
  }
}
`
const lineOf = (src, needle) => src.split('\n').findIndex((l) => l.includes(needle)) + 1
const PY_MAIN = `from helpers import make
import os

def main():
    return make(1)
`
// 第七刀：Widget 带 self.draw() —— ⓪ 层（self → 所在容器的成员）
const PY_HELPER = `def make(n):
    return n * 2

class Widget:
    def draw(self):
        return 1
    def redraw(self):
        return self.draw()

def refresh_tokens():
    """刷新访问令牌并恢复会话。"""
    return 1
`
// 第七刀夹具：同文件两个类各有同名 shut / 静态 make；this.shut() 走 ⓪、
// Left.make()/Right.make() 走 ②′（接收者是导入的具名容器）——旧规则下两处
// 同名即「多候选不猜」，限定证据让它们各自精确。
const PAIR_TS = `export class Left {
  shut() { return 1 }
  static make(): Left { return new Left() }
  reShut() { return this.shut() }
}
export class Right {
  shut() { return 2 }
  static make(): Right { return new Right() }
}
`
const PAIR_USE_TS = `import { Left, Right } from './pair'
export function usePair(): void {
  Left.make()
  Right.make()
}
export function repeat(): void {
  Left.make()
  Left.make()
  Right.make()
  Left.make()
}
`
// 第七刀夹具：外部 API 同名调用 + 项目里唯一同名**方法**——第四刀的 ④ 层会把
// path.resolve / nodePath.resolve 全连到 ResolverLike.resolve，同文件唯一的
// Own.close 会被 ① 层连到 ws.close()。三条都必须保持未解析。
const FOREIGN_TS = `import * as nodePath from 'path'
import { resolve } from 'path'
export class ResolverLike { resolve(imp: string): string { return imp } }
export function usesPath(dir: string): string {
  return resolve(dir, 'x')
}
export function usesNamespace(dir: string): string {
  return nodePath.resolve(dir, 'y')
}
export class Own { close() { return 1 } }
export function shutIt(ws: { close(): void }): void { ws.close() }
`
// 第八刀夹具：动态派发边 —— callback（items.map(doubleIt)）、prop（onPress={onPressHandler}）、
// renders（<Child .../>）；div 是内置标签不产 renders；props.onPress 未解析（prop 参数不是
// 符号）；noisy 里的局部 open 是未解析 callback（不得污染 callers(open)）。
const DYNAMIC_TSX = `import { ToolBox } from './tool'
export function Child(props: { label: string; onPress: () => void }) {
  return <div onClick={props.onPress}>{props.label}</div>
}
export function doubleIt(n: number): number { return n * 2 }
export function onPressHandler(): void { doubleIt(1) }
export function Parent() {
  const items = [1, 2]
  const doubled = items.map(doubleIt)
  void doubled
  return <Child onPress={onPressHandler} />
}
export function chainTop(): void { Parent() }
export function noisy(x: number) {
  const open = 1
  return [x].map(open)
}
`
const NOISE_MD = '# not code\n'
const NODEMOD_TS = `export function junkModule() {}\n`
const GITIGNORE = 'ignored_dir/\n'
const IGNORED_TS = `export function ignored() {}\n`
// 体验优化刀夹具：
// - 1MB+1 文件：默认上限 1MB 跳过，进 skipStats.oversize 并附 query caveat；
// - 生产定义在字母序靠后的 za/agent.ts，测试覆写在字母序靠前的 aa/agent.test.ts：
//   explore 排序必须把测试降权、生产定义排第一；`AIAgent run_conversation` 也能命中。
const BIG_TS = `export const huge = 1\n// ${'x'.repeat(1024 * 1024)}\n`
const AGENT_PROD_TS = `export class AIAgent {
  run_conversation() { return 1 }
}
`
const AGENT_TEST_TS = `export class TestAIAgent {
  run_conversation() { return 0 }
}
`

async function phaseMain() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  // 主库不再承载 code_index 表（2027-01-02 拆库）：索引改住每项目
  // `<projectRoot>/.pulsemind/codeindex/index.db`（旧 `.pulsemind/index.db` 懒迁移）。
  mkdirSync(join(DATA_DIR, 'db'), { recursive: true })
  const Database = createRequire(join(REPO_ROOT, 'package.json'))('better-sqlite3')
  // 模拟拆库前的旧主库：放一张遗留 code_index 表，initializeDatabase 应将其清掉。
  const staleMain = new Database(join(DATA_DIR, 'db', 'pulsemind.db'))
  staleMain.exec('CREATE TABLE IF NOT EXISTS code_index_files (id INTEGER PRIMARY KEY, project_root TEXT)')
  staleMain.close()
  const { initializeDatabase } = await import('../src/main/storage/database')
  await initializeDatabase()
  const mainDb = new Database(join(DATA_DIR, 'db', 'pulsemind.db'), { readonly: true })
  const mainCodeIndexTables = mainDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'code_index_%'")
    .all()
    .map((r) => r.name)
  mainDb.close()
  check('主库不含任何 code_index 表（已拆到项目 .pulsemind/codeindex/index.db）', mainCodeIndexTables.length === 0, mainCodeIndexTables.join(','))

  // 旧库迁移模拟（第四刀；第七刀加 receiver）：在项目索引库放一张缺
  // target_symbol_id / receiver 的旧版 code_index_edges 表，store 首次打开连接时
  // 的 ensureCodeIndexSchema 走 ALTER 迁移——下面的断言钉住这条路径。外键照旧库
  // 形态带上（没有 CASCADE 的孤儿边会污染后续「删文件/重索引」的行数断言）。
  const legacyProj = join(DATA_DIR, 'legacy-migration-project')
  const legacyOldDbPath = join(legacyProj, '.pulsemind', 'index.db')
  const legacyDbPath = join(legacyProj, '.pulsemind', 'codeindex', 'index.db')
  mkdirSync(join(legacyProj, '.pulsemind'), { recursive: true })
  const legacy = new Database(legacyOldDbPath)
  legacy.exec(
    'CREATE TABLE code_index_edges (file_id INTEGER NOT NULL REFERENCES code_index_files(id) ON DELETE CASCADE, src_id INTEGER NOT NULL REFERENCES code_index_symbols(id) ON DELETE CASCADE, kind TEXT NOT NULL, target_name TEXT NOT NULL, line INTEGER NOT NULL)',
  )
  legacy.close()
  const store = await import('../src/main/storage/code-symbols.db')
  store.listIndexedFiles(legacyProj)
  check(
    '旧 .pulsemind/index.db 首次打开迁移到 .pulsemind/codeindex/index.db（旧文件已挪走）',
    existsSync(legacyDbPath) && !existsSync(legacyOldDbPath),
    `new=${existsSync(legacyDbPath)} old=${existsSync(legacyOldDbPath)}`,
  )
  const migrated = new Database(legacyDbPath, { readonly: true })
  const edgeCols = migrated
    .prepare('PRAGMA table_info(code_index_edges)')
    .all()
    .map((c) => c.name)
  migrated.close()
  check('旧库迁移：target_symbol_id 经 ALTER 补列成功', edgeCols.includes('target_symbol_id'), edgeCols.join(','))
  check('旧库迁移：receiver 经 ALTER 补列成功（第七刀）', edgeCols.includes('receiver'), edgeCols.join(','))
  check('旧库迁移：semantic 经 ALTER 补列成功（第三刀语义边）', edgeCols.includes('semantic'), edgeCols.join(','))
  const mig2 = new Database(legacyDbPath, { readonly: true })
  const colsOf = (t) => mig2.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
  check(
    '旧库迁移：Java 刀四表新列（files.package_name / symbols.type_name+params_json+locals_json / imports.is_static / edges.arity）',
    colsOf('code_index_files').includes('package_name') && colsOf('code_index_symbols').includes('type_name') && colsOf('code_index_symbols').includes('params_json') && colsOf('code_index_symbols').includes('locals_json') && colsOf('code_index_imports').includes('is_static') && colsOf('code_index_edges').includes('arity'),
    ['code_index_files', 'code_index_symbols', 'code_index_imports', 'code_index_edges'].map((t) => `${t}:${colsOf(t).join(',')}`).join(' | '),
  )
  mig2.close()
  store.deleteProjectIndex(legacyProj)

  // fixture project on disk
  const proj = join(DATA_DIR, 'fixture-project')
  mkdirSync(join(proj, 'src'), { recursive: true })
  mkdirSync(join(proj, 'src', 'aa'), { recursive: true })
  mkdirSync(join(proj, 'src', 'za'), { recursive: true })
  mkdirSync(join(proj, 'src', 'com', 'x', 'y'), { recursive: true })
  mkdirSync(join(proj, 'src', 'com', 'x', 'util'), { recursive: true })
  mkdirSync(join(proj, 'src', 'com', 'example', 'app'), { recursive: true })
  mkdirSync(join(proj, 'node_modules', 'somepkg'), { recursive: true })
  // 项目自带 TS 引擎（解析序 ①；scanner 排除 node_modules 不影响文件数）
  symlinkSync(join(REPO_ROOT, 'node_modules', 'typescript'), join(proj, 'node_modules', 'typescript'), 'dir')
  mkdirSync(join(proj, 'ignored_dir'), { recursive: true })
  writeFileSync(join(proj, 'src', 'tool.ts'), TOOL_TS)
  writeFileSync(join(proj, 'src', 'use.ts'), USE_TS)
  writeFileSync(join(proj, 'src', 'Main.java'), JAVA_MAIN)
  writeFileSync(join(proj, 'src', 'com', 'x', 'y', 'Foo.java'), JAVA_FOO)
  writeFileSync(join(proj, 'src', 'com', 'x', 'y', 'Bar.java'), JAVA_BAR)
  writeFileSync(join(proj, 'src', 'com', 'x', 'y', 'Base.java'), JAVA_BASE)
  writeFileSync(join(proj, 'src', 'com', 'x', 'y', 'Worker.java'), JAVA_WORKER)
  writeFileSync(join(proj, 'src', 'com', 'x', 'y', 'Outer.java'), JAVA_OUTER)
  writeFileSync(join(proj, 'src', 'com', 'x', 'util', 'Utils.java'), JAVA_UTILS)
  writeFileSync(join(proj, 'src', 'com', 'example', 'app', 'Thread.java'), JAVA_THREAD)
  writeFileSync(join(proj, 'src', 'main.py'), PY_MAIN)
  writeFileSync(join(proj, 'src', 'helpers.py'), PY_HELPER)
  writeFileSync(join(proj, 'src', 'pair.ts'), PAIR_TS)
  writeFileSync(join(proj, 'src', 'pair-use.ts'), PAIR_USE_TS)
  writeFileSync(join(proj, 'src', 'foreign.ts'), FOREIGN_TS)
  writeFileSync(join(proj, 'src', 'dyn.tsx'), DYNAMIC_TSX)
  writeFileSync(join(proj, 'src', 'aa', 'agent.test.ts'), AGENT_TEST_TS)
  writeFileSync(join(proj, 'src', 'za', 'agent.ts'), AGENT_PROD_TS)
  writeFileSync(join(proj, 'src', 'huge.ts'), BIG_TS)
  writeFileSync(join(proj, 'README.md'), NOISE_MD)
  // 未支持代码语言（第五刀诚实账本）：不索引但计入 unsupportedCodeFiles/exts
  writeFileSync(join(proj, 'src', 'App.vue'), '<template><div /></template>\n')
  writeFileSync(join(proj, 'src', 'task.rb'), 'def run; end\n')
  writeFileSync(join(proj, 'node_modules', 'somepkg', 'index.ts'), NODEMOD_TS)
  writeFileSync(join(proj, 'ignored_dir', 'x.ts'), IGNORED_TS)
  writeFileSync(join(proj, '.gitignore'), GITIGNORE)

  const { ensureCodeIndex, getCodeIndexStatus, getOutline, findDefinition, findReferences, noteFileWrite, noteFileDeleted, forgetProjectIndex } =
    await import('../src/main/code-index/service')
  // ① scan + exclusions
  const st = await ensureCodeIndex(proj, 20000)
  check('ensure lands ready', st.state === 'ready', st.state)
  check('扫描后索引文件落在 fixture 项目 .pulsemind/codeindex/index.db', existsSync(join(proj, '.pulsemind', 'codeindex', 'index.db')), join(proj, '.pulsemind', 'codeindex', 'index.db'))
  check(
    'only the eighteen code files are indexed (md/big/node_modules/gitignore 均排除)',
    st.filesIndexed === 18,
    `indexed=${st.filesIndexed} skipped=${st.filesSkipped}`,
  )
  check('skippedCount honestly counts the noise', st.filesSkipped >= 3, String(st.filesSkipped))
  check(
    '进度快照：filesTotal/filesDone land on 18 and scanning-only fields are absent when ready',
    st.filesTotal === 18 && st.filesDone === 18 && st.scanPhase === undefined && st.currentFile === undefined,
    `total=${st.filesTotal} done=${st.filesDone} phase=${st.scanPhase}`,
  )
  const skipSum = st.skipStats
    ? st.skipStats.excludedDir + st.skipStats.ignored + st.skipStats.unsupported + st.skipStats.oversize + st.skipStats.unreadable + st.skipStats.capped
    : -1
  check(
    '第五刀：skipStats 分桶入账且总和 = filesSkipped，excludedDir/ignored/unsupported 都有数',
    skipSum === st.filesSkipped && st.skipStats.excludedDir >= 1 && st.skipStats.ignored >= 1 && st.skipStats.unsupported >= 3 && st.skipStats.oversize === 1,
    JSON.stringify({ skipped: st.filesSkipped, skipStats: st.skipStats }),
  )
  check(
    '第五刀：未支持代码语言单独计数（App.vue/task.rb，不混进噪音）',
    st.capReached === false && st.unsupportedCodeFiles === 2 && st.unsupportedCodeExts?.some((e) => e.ext === '.vue') && st.unsupportedCodeExts?.some((e) => e.ext === '.rb'),
    JSON.stringify({ capReached: st.capReached, files: st.unsupportedCodeFiles, exts: st.unsupportedCodeExts }),
  )

  // ② outline
  const outline = getOutline(proj, join(proj, 'src', 'tool.ts'))
  check('outline: lang detected', outline.lang === 'typescript', String(outline.lang))
  const names = outline.nodes.map((n) => `${n.kind}:${n.name}`)
  check(
    'outline: interface/class/function/method/property 都在',
    ['interface:Opts', 'class:ToolBox', 'function:toolRun', 'method:open', 'property:label'].every((k) => names.includes(k)),
    names.join(','),
  )
  const toolBox = outline.nodes.find((n) => n.name === 'ToolBox')
  const openNode = outline.nodes.find((n) => n.name === 'open')
  check(
    'outline: open 的容器是 ToolBox',
    openNode && toolBox && openNode.containerId === toolBox.id,
    `open.container=${openNode?.containerId} ToolBox.id=${toolBox?.id}`,
  )

  // ③ definition — same file（open() 体内的 toolRun(1)：`  open() { return toolRun(1) }`，
  //   'toolRun' 起点是第 18 列）
  const toolPath = join(proj, 'src', 'tool.ts')
  const defSame = findDefinition(proj, toolPath, 8, 18)
  check('definition: word = toolRun', defSame.word === 'toolRun', defSame.word)
  check(
    'definition: 同文件声明命中（function@2，open() 体内调用点在声明之后）',
    defSame.candidates.length >= 1 && defSame.candidates.some((c) => c.kind === 'function' && c.line === 2),
    defSame.candidates.map((c) => `${c.kind}@${c.line}`).join(','),
  )

  // ④ definition — import-directed 跨文件（use.ts:3 的 toolRun(7) → tool.ts）
  const usePath = join(proj, 'src', 'use.ts')
  const defCross = findDefinition(proj, usePath, 3, 11)
  check('definition: 跨文件 word = toolRun', defCross.word === 'toolRun', defCross.word)
  const crossFirst = defCross.candidates[0]
  check(
    'definition: import ./tool 定向到 tool.ts（相对路径解析置顶）',
    crossFirst && crossFirst.path.endsWith('tool.ts'),
    crossFirst ? crossFirst.path : 'none',
  )

  // ⑤ definition — Java FQN（Main 的 import 行 Foo → com/x/y/Foo.java）
  const defJava = findDefinition(proj, join(proj, 'src', 'Main.java'), 2, 16)
  check('definition: Java word = Foo', defJava.word === 'Foo', defJava.word)
  check(
    'definition: FQN 定向到 com/x/y/Foo.java',
    defJava.candidates.length > 0 && defJava.candidates[0].path.endsWith(join('com', 'x', 'y', 'Foo.java')),
    defJava.candidates.map((c) => c.path).join(',') || 'none',
  )
  // Java 定向优化：f.hello() 经局部声明 `Foo f = new Foo()` 收窄到 Foo 容器
  // （行号取自夹具：Java 刀给 JAVA_MAIN 加了 4 条 import，硬编码的 6 已是 `import static` 行）
  const javaPath = join(proj, 'src', 'Main.java')
  const helloLine = lineOf(JAVA_MAIN, 'f.hello();')
  const defJavaHello = findDefinition(proj, javaPath, helloLine, 7)
  check(
    'definition: Java 局部类型推断 f.hello() → Foo.hello (Foo.java:3)',
    defJavaHello.word === 'hello' &&
      defJavaHello.candidates.length === 1 &&
      defJavaHello.candidates[0].path.endsWith(join('com', 'x', 'y', 'Foo.java')) &&
      defJavaHello.candidates[0].line === 3 &&
      defJavaHello.candidates[0].containerName === 'Foo',
    JSON.stringify(defJavaHello.candidates),
  )

  // ⑥ definition — 依赖目录诚实缺席
  const defMiss = findDefinition(proj, toolPath, 1, 8) // Opts 在本文件，其实会命中；改用不存在的名字
  void defMiss
  const defGhost = findDefinition(proj, usePath, 6, 11) // unknown 标识符行（void (0 ...)）
  check(
    'definition: 不存在的词诚实给零候选',
    defGhost.word === '' || defGhost.candidates.length === 0,
    `word=${defGhost.word} cands=${defGhost.candidates.length}`,
  )

  // ⑦ references — rg 候选 + 角色过滤（tool.ts 里有一处字符串内的 toolRun）
  const refs = findReferences(proj, toolPath, 3, 16) // toolRun 声明行
  check('references: word = toolRun', refs.word === 'toolRun', refs.word)
  check('references: 原始命中数 > 过滤后（字符串实例被角色过滤丢掉）', refs.rawTotal > refs.total, `raw=${refs.rawTotal} total=${refs.total}`)
  const refPaths = refs.groups.map((g) => g.path)
  check(
    'references: use.ts 的调用点在列',
    refPaths.some((p) => p.endsWith('use.ts')),
    refPaths.join(','),
  )
  // 角色：代码命中给 declaration/reference（import 绑定名算 declaration），
  // 字符串/注释已被滤掉——rawTotal > total 即过滤生效
  check(
    'references: use.ts 的命中角色都是代码位（非 other）',
    refs.groups.find((g) => g.path.endsWith('use.ts'))?.hits.every((h) => h.role === 'reference' || h.role === 'declaration'),
    JSON.stringify(refs.groups.find((g) => g.path.endsWith('use.ts'))?.hits),
  )

  // ⑦b 符号图（2026-12-31 第二刀）：callers / callees / hierarchy
  const { queryCodeGraph } = await import('../src/main/code-index/service')
  const callers = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun' })
  const callerNames = callers.rows.map((r) => `${r.name}@${r.path.split('/').pop()}`)
  check(
    'graph callers: open（tool.ts）与 useIt（use.ts）都在列',
    callers.rows.some((r) => r.name === 'open') && callers.rows.some((r) => r.name === 'useIt'),
    callerNames.join(','),
  )
  check('graph callers: indexState ready', callers.indexState === 'ready', callers.indexState)
  const callees = queryCodeGraph(proj, { action: 'callees', symbol: 'open' })
  check(
    'graph callees: open 调用 toolRun',
    callees.rows.some((r) => r.name === 'toolRun' && r.relation === 'calls'),
    JSON.stringify({ err: callees.error, rows: callees.rows }),
  )
  const hier = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'ToolBox' })
  check(
    'graph hierarchy: ToolBox implements Opts',
    hier.rows.some((r) => r.relation === 'implements' && r.name === 'Opts'),
    JSON.stringify({ err: hier.error, rows: hier.rows }),
  )
  const hierInv = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'Opts' })
  check(
    'graph hierarchy 反向：Opts 的 implemented-by ToolBox（方向自明）',
    hierInv.rows.some((r) => r.relation === 'implemented-by' && r.name === 'ToolBox'),
    JSON.stringify({ err: hierInv.error, rows: hierInv.rows }),
  )
  const hierCrate = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'Crate' })
  check(
    'hierarchy 空结果（有声明）：明确说 has no indexed extends/implements relations',
    hierCrate.rows.length === 0 &&
      typeof hierCrate.note === 'string' &&
      hierCrate.note.includes('has no indexed extends/implements relations') &&
      !hierCrate.note.includes('no indexed declaration'),
    hierCrate.note,
  )
  const hierMissing = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'NoSuchSymbolZzz' })
  check(
    'hierarchy 空结果（无声明）：提示 no indexed declaration 并指向 search/explore，不再二元噪音',
    hierMissing.rows.length === 0 &&
      typeof hierMissing.note === 'string' &&
      hierMissing.note.includes('no indexed declaration of `NoSuchSymbolZzz`') &&
      hierMissing.note.includes('search`/`explore'),
    hierMissing.note,
  )

  // ⑦d 第四刀：跨文件边解析（target_symbol_id）
  const calleesUseIt = queryCodeGraph(proj, { action: 'callees', symbol: 'useIt' })
  const cu = calleesUseIt.rows.find((r) => r.name === 'toolRun')
  check(
    '跨文件解析：use.ts 的 useIt→toolRun 经 import 连到 tool.ts:2',
    cu && cu.resolved === true && cu.targetPath.endsWith('tool.ts') && cu.targetLine === 2,
    JSON.stringify(cu),
  )
  const calleesUseBox = queryCodeGraph(proj, { action: 'callees', symbol: 'useBox' })
  check(
    'TS 语义裁决：useBox 的 b.open()/c.open() 从语法歧义精确落到 tool.ts:8 ToolBox.open / tool.ts:12 Crate.open',
    calleesUseBox.rows.length === 2 &&
      calleesUseBox.rows.every((r) => r.resolved && r.targetPath === toolPath && r.kind === 'method') &&
      calleesUseBox.rows
        .map((r) => `${r.containerName}:${r.targetLine}`)
        .sort()
        .join(',') === 'Crate:12,ToolBox:8',
    JSON.stringify(calleesUseBox.rows.map((r) => `${r.name}:${r.resolved}:${r.containerName}:${r.targetLine}`)),
  )
  const callersToolRun = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun' })
  check(
    'callers 带目标解析：open（同文件）与 useIt（跨文件）都指向 tool.ts:2',
    callersToolRun.rows.length >= 2 && callersToolRun.rows.every((r) => r.resolved === true && r.targetPath.endsWith('tool.ts') && r.targetLine === 2),
    JSON.stringify(callersToolRun.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`)),
  )
  check(
    'coverage 结构化：每条 ready 查询带已索引计数 + 索引更新时间 + 超大文件点名 + 未支持语言扩展名计数',
    typeof callersToolRun.note === 'string' &&
      callersToolRun.note.includes('coverage: 18 files indexed') &&
      callersToolRun.note.includes('index updated ') &&
      callersToolRun.note.includes('src/huge.ts (1.0 MB)') &&
      callersToolRun.note.includes('source file(s) in unsupported languages were not indexed') &&
      callersToolRun.note.includes('.vue') &&
      callersToolRun.note.includes('.rb'),
    callersToolRun.note,
  )
  check(
    'callers ↔ references 风险自检：出现未进边图的引用时 callers(n) < references(m) 并警告',
    typeof callersToolRun.note === 'string' &&
      /callers\(\d+\) < references\(\d+\)/.test(callersToolRun.note) &&
      callersToolRun.note.includes('some references may not be indexed as call edges') &&
      callersToolRun.note.includes('use `references`/`search` to verify'),
    callersToolRun.note,
  )
  const callersByFile = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun', group_by: 'file' })
  check(
    'group_by=file：聚合桶返回（rows 空、groups 含 src/tool.ts 与 src/use.ts、total 保持行数、note 给下钻提示）',
    callersByFile.groupBy === 'file' &&
      callersByFile.rows.length === 0 &&
      (callersByFile.groups?.length ?? 0) >= 2 &&
      callersByFile.groups.some((g) => g.key.endsWith('src/tool.ts') && g.count >= 1 && g.files >= 1) &&
      callersByFile.groups.some((g) => g.key.endsWith('src/use.ts') && g.count >= 1) &&
      callersByFile.groups.reduce((n, g) => n + g.count, 0) === callersByFile.total &&
      typeof callersByFile.note === 'string' &&
      callersByFile.note.includes('grouped by file') &&
      callersByFile.note.includes('drill down with'),
    JSON.stringify({ groups: callersByFile.groups, total: callersByFile.total, note: callersByFile.note }),
  )
  const callersByDir = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun', group_by: 'dir' })
  check(
    'group_by=dir：src 目录一个桶收齐两处调用',
    callersByDir.groupBy === 'dir' &&
      callersByDir.groups?.length === 1 &&
      callersByDir.groups[0].key === 'src' &&
      callersByDir.groups[0].count === callersByDir.total &&
      callersByDir.rows.length === 0,
    JSON.stringify({ groups: callersByDir.groups }),
  )
  const callersByModuleFallback = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun', group_by: 'module' })
  check(
    'group_by=module（无构建清单）：回落顶层目录并诚实说明',
    callersByModuleFallback.groups?.some((g) => g.key === 'src') &&
      typeof callersByModuleFallback.note === 'string' &&
      callersByModuleFallback.note.includes('no Maven pom.xml / Gradle build.gradle* modules found'),
    JSON.stringify({ groups: callersByModuleFallback.groups, note: callersByModuleFallback.note }),
  )
  const badGroup = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun', group_by: 'bogus' })
  check('group_by 非法值：明确报错', typeof badGroup.error === 'string' && badGroup.error.includes('group_by must be one of file | dir | module'), badGroup.error)
  const exploreGroup = queryCodeGraph(proj, { action: 'explore', symbol: 'toolRun', group_by: 'file' })
  check('group_by 用于 explore：明确报错不静默', typeof exploreGroup.error === 'string' && exploreGroup.error.includes('not supported for explore'), exploreGroup.error)
  const { foldGroupBuckets } = await import('../src/main/code-index/grouping')
  const syntheticGroups = Array.from({ length: 29 }, (_, i) => ({
    key: `bucket-${i}`,
    count: 100 - i,
    files: 1,
    unresolved: i,
    sample: `src/b${i}/f.ts:${i + 1}`,
  }))
  const folded = foldGroupBuckets(syntheticGroups)
  check(
    'group_by 桶折叠：>10 桶折成 top 10 + (other K buckets) 合并行，计数/未解析/文件数求和守恒',
    folded.folded === 19 &&
      folded.groups.length === 11 &&
      folded.groups[10].key === '(other 19 buckets)' &&
      folded.groups[10].count === syntheticGroups.slice(10).reduce((n, g) => n + g.count, 0) &&
      folded.groups[10].files === 19 &&
      folded.groups.reduce((n, g) => n + g.count, 0) === syntheticGroups.reduce((n, g) => n + g.count, 0),
    JSON.stringify({ folded: folded.folded, last: folded.groups[10], length: folded.groups.length }),
  )
  const calleesMain = queryCodeGraph(proj, { action: 'callees', symbol: 'main' })
  check(
    'Java FQN：main 调用的 hello 连到 com/x/y/Foo.java:3',
    calleesMain.rows.some((r) => r.name === 'hello' && r.resolved === true && r.targetPath.endsWith(join('com', 'x', 'y', 'Foo.java')) && r.targetLine === 3),
    JSON.stringify(calleesMain.rows.filter((r) => r.name === 'hello')),
  )
  check(
    'Python：main 调用的 make 连到 helpers.py:1',
    calleesMain.rows.some((r) => r.name === 'make' && r.resolved === true && r.targetPath.endsWith('helpers.py') && r.targetLine === 1),
    JSON.stringify(calleesMain.rows.filter((r) => r.name === 'make')),
  )
  const hierResolved = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'ToolBox' })
  check(
    'hierarchy 带目标解析：ToolBox implements Opts 指向 Opts 声明 tool.ts:1',
    hierResolved.rows.some((r) => r.relation === 'implements' && r.name === 'Opts' && r.resolved === true && r.targetLine === 1),
    JSON.stringify(hierResolved.rows),
  )

  // ⑦c 第三刀：TS 语义层（类型感知跳转 / 精确引用 / hover）
  const { getHover } = await import('../src/main/code-index/service')
  // 语法层的名字级上限：open 在 ToolBox（line 8）与 Crate（line 12）各有一个声明
  const openDecls = store.lookupSymbolsByName(proj, 'open', 10)
  check('语义头条：语法层 open 有两处同名声明（ToolBox/Crate）', openDecls.length === 2, openDecls.map((d) => `${d.containerName}@${d.line}`).join(','))
  const semDefB = findDefinition(proj, usePath, 8, 4) // use.ts:8 `  b.open()` → open
  check('语义跳转：b.open() 词 = open', semDefB.word === 'open', semDefB.word)
  check(
    '语义跳转：b.open() 精确落 ToolBox.open（不是 Crate.open）',
    semDefB.candidates.length === 1 &&
      semDefB.candidates[0].path.endsWith('tool.ts') &&
      semDefB.candidates[0].line === 8 &&
      (semDefB.candidates[0].containerName ?? '').includes('ToolBox'),
    JSON.stringify(semDefB.candidates),
  )
  const semDefC = findDefinition(proj, usePath, 9, 4) // use.ts:9 `  c.open()` → open
  check(
    '语义跳转：c.open() 落 Crate.open（接收者类型区分）',
    semDefC.candidates.length === 1 && semDefC.candidates[0].line === 12 && (semDefC.candidates[0].containerName ?? '').includes('Crate'),
    JSON.stringify(semDefC.candidates),
  )
  const semRefs = findReferences(proj, usePath, 8, 4)
  const semRefHits = semRefs.groups.flatMap((g) => g.hits.map((h) => `${g.path.split('/').pop()}:${h.line}`))
  check('语义引用：精确到类型（total=2，声明+使用）', semRefs.total === 2, `total=${semRefs.total} raw=${semRefs.rawTotal}`)
  check(
    '语义引用：不混入 Crate.open / c.open',
    semRefHits.length === 2 && !semRefHits.some((h) => h === 'tool.ts:12' || h.startsWith('use.ts:9')),
    semRefHits.join(','),
  )
  const hov = getHover(proj, usePath, 8, 4)
  check('hover：语义档出 ToolBox.open 类型签名', hov.source === 'semantic' && (hov.content ?? '').includes('ToolBox.open'), `${hov.source} ${hov.content}`)
  check('hover：kind/container 从语义定义补齐', hov.kind === 'method' && hov.containerName === 'ToolBox', `${hov.kind}/${hov.containerName}`)
  // Java 调用点 hover：目标签名（Foo.hello），不是包含该行的 Main.main
  const hovJava = getHover(proj, javaPath, helloLine, 7)
  check(
    'hover：Java 调用点落到目标声明 Foo.hello（不再错报外层方法签名）',
    hovJava.source === 'syntax' && hovJava.word === 'hello' && hovJava.containerName === 'Foo' && (hovJava.content ?? '').includes('void hello()'),
    `${hovJava.source} ${hovJava.containerName} ${hovJava.content}`,
  )

  // ⑥ 第六刀：TS 语义补全 + 编辑器内存 overlay
  const { getCompletions } = await import('../src/main/code-index/service')
  const unsavedUse = USE_TS.replace('  b.open()', '  b.op')
  const memberCol = unsavedUse.split('\n')[7].length // line 8 `  b.op` 末尾
  const compMember = getCompletions(proj, usePath, 8, memberCol, unsavedUse)
  check('补全：semantic 档可用', compMember.source === 'semantic', String(compMember.source))
  check(
    '补全：未保存文本 b.op → 成员 open（method）',
    compMember.items.some((it) => it.label === 'open' && it.kind === 'method'),
    compMember.items
      .slice(0, 8)
      .map((it) => `${it.label}:${it.kind}`)
      .join(','),
  )
  const unsavedLocal = USE_TS.replace('  c.open()', '  const freshLocal = 1\n  fres')
  const unsavedLines = unsavedLocal.split('\n')
  const localCol = unsavedLines[9].length // line 10 `  fres` 末尾
  const compLocal = getCompletions(proj, usePath, 10, localCol, unsavedLocal)
  check(
    '补全：overlay 新局部变量 freshLocal 可补全（磁盘上不存在）',
    compLocal.items.some((it) => it.label === 'freshLocal'),
    compLocal.items
      .slice(0, 8)
      .map((it) => `${it.label}:${it.kind}`)
      .join(','),
  )
  const compEmpty = getCompletions(proj, join(proj, 'src', 'main.py'), 1, 0, PY_MAIN)
  check(
    '补全：非 TS 无前缀 → source=null（空结果不冒充有补全）',
    compEmpty.source === null && compEmpty.items.length === 0,
    `${compEmpty.source}/${compEmpty.items.length}`,
  )
  const compPy = getCompletions(proj, join(proj, 'src', 'main.py'), 5, 13, PY_MAIN)
  check(
    '补全：非 TS 语法/索引回落（Python ma → make）',
    compPy.source === 'syntax' && compPy.items.some((it) => it.label === 'make'),
    `${compPy.source} ${compPy.items
      .slice(0, 8)
      .map((it) => `${it.label}:${it.kind}`)
      .join(',')}`,
  )
  const javaUnsaved = JAVA_MAIN.replace('f.hello();', 'f.he;')
  const compJava = getCompletions(proj, join(proj, 'src', 'Main.java'), lineOf(JAVA_MAIN, 'f.hello();'), 8, javaUnsaved)
  check(
    '补全：Java 未保存 f.he → hello（import Foo.java 的索引符号）',
    compJava.source === 'syntax' && compJava.items.some((it) => it.label === 'hello'),
    `${compJava.source} ${compJava.items
      .slice(0, 8)
      .map((it) => `${it.label}:${it.kind}`)
      .join(',')}`,
  )
  const compGlobal = getCompletions(proj, usePath, 1, 13, 'const x = Mat\n')
  check(
    '补全：TS 全局候选按前缀筛选（Mat → Math，不再被 200 截断丢掉）',
    compGlobal.source === 'semantic' &&
      compGlobal.items.some((it) => it.label === 'Math') &&
      compGlobal.items.every((it) => it.label.toLowerCase().includes('m')),
    `${compGlobal.source} ${compGlobal.items
      .slice(0, 8)
      .map((it) => it.label)
      .join(',')}`,
  )
  const { getCompletionInfo } = await import('../src/main/code-index/service')
  const compInfo = getCompletionInfo(proj, usePath, 8, 5, 'open', USE_TS)
  check('补全详情：选中 open 返回 TS 签名', (compInfo.content ?? '').includes('ToolBox.open'), String(compInfo.content))

  // ⑦e 第七刀（2027-01-01）：resolved 的证据收口——外部 API 同名 / 全项目唯一 /
  //    同文件唯一都不再把裸调用或带接收者的调用连到方法；限定证据（this / 导入的
  //    具名容器）让旧规则「多候选不猜」的同名方法各自精确。
  const pairPath = join(proj, 'src', 'pair.ts')
  const calleesUsePair = queryCodeGraph(proj, { action: 'callees', symbol: 'usePair' })
  const makeRows = calleesUsePair.rows.filter((r) => r.name === 'make')
  check(
    '限定证据 ②′：Left.make()/Right.make() 同名静态方法经接收者各自精确解析（pair.ts:3 / pair.ts:8）',
    makeRows.length === 2 &&
      makeRows.every((r) => r.resolved && r.targetPath === pairPath) &&
      makeRows
        .map((r) => r.targetLine)
        .sort((a, b) => a - b)
        .join(',') === '3,8',
    JSON.stringify(makeRows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`)),
  )
  const calleesReShut = queryCodeGraph(proj, { action: 'callees', symbol: 'reShut' })
  check(
    '限定证据 ⓪：Left 内 this.shut() 落 Left.shut（同文件另有 Right.shut；旧规则=同文件双候选不猜）',
    calleesReShut.rows.length === 1 && calleesReShut.rows[0].resolved === true && calleesReShut.rows[0].targetLine === 2,
    JSON.stringify(calleesReShut.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`)),
  )
  const calleesUsesPath = queryCodeGraph(proj, { action: 'callees', symbol: 'usesPath' })
  const bareResolve = calleesUsesPath.rows.find((r) => r.name === 'resolve')
  check(
    '裸调用顶层门：resolve(dir)（import 自 path 包）不连到项目里唯一同名方法 ResolverLike.resolve（同文件/全项目唯一都不算）',
    bareResolve && bareResolve.resolved === false && bareResolve.targetPath === null,
    JSON.stringify(bareResolve),
  )
  const calleesNs = queryCodeGraph(proj, { action: 'callees', symbol: 'usesNamespace' })
  const nsResolve = calleesNs.rows.find((r) => r.name === 'resolve')
  check(
    '接收者门：nodePath.resolve() 不连到 ResolverLike.resolve（接收者类型推不出=不猜）',
    nsResolve && nsResolve.resolved === false && nsResolve.targetPath === null,
    JSON.stringify(nsResolve),
  )
  const calleesShutIt = queryCodeGraph(proj, { action: 'callees', symbol: 'shutIt' })
  const wsClose = calleesShutIt.rows.find((r) => r.name === 'close')
  check(
    '同文件唯一对带接收者关闭：ws.close() 不连到同文件的 Own.close（旧 ① 层假阳性）',
    wsClose && wsClose.resolved === false && wsClose.targetPath === null,
    JSON.stringify(wsClose),
  )
  const pyDraw = queryCodeGraph(proj, { action: 'callees', symbol: 'redraw' })
  check(
    'Python ⓪：self.draw() 落 Widget.draw（helpers.py:5）',
    pyDraw.rows.length === 1 && pyDraw.rows[0].resolved === true && pyDraw.rows[0].targetPath.endsWith('helpers.py') && pyDraw.rows[0].targetLine === 5,
    JSON.stringify(pyDraw.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`)),
  )
  const callersResolve = queryCodeGraph(proj, { action: 'callers', symbol: 'resolve' })
  check(
    'callers resolve：两处调用全部未解析、unresolved 如实计数（TS 无答案时保持语法候选 semantic=2）',
    callersResolve.rows.length === 2 && callersResolve.rows.every((r) => !r.resolved) && callersResolve.unresolved === 2,
    JSON.stringify({ rows: callersResolve.rows.length, unresolved: callersResolve.unresolved }),
  )

  // ⑦f 第七刀：code_index 范围参数（container / include / exclude / unique）+ references
  const callersMakeLeft = queryCodeGraph(proj, { action: 'callers', symbol: 'make', container: 'Left' })
  check(
    'container 限定 callers：make in Left → 只剩连到 Left.make 的 4 处（Right.make 的 2 处、Python 的 make 排除）',
    callersMakeLeft.rows.length === 4 && callersMakeLeft.rows.every((r) => r.resolved && r.targetLine === 3) && callersMakeLeft.unresolved === 0,
    JSON.stringify(callersMakeLeft.rows.map((r) => `${r.name}:${r.targetLine}`)),
  )
  // 不带范围：TS 的 6 处（Left ×4 + Right ×2）+ Python main.py 的 make(1) = 7
  const callersMakeAll = queryCodeGraph(proj, { action: 'callers', symbol: 'make' })
  const callersMakeInc = queryCodeGraph(proj, { action: 'callers', symbol: 'make', include: 'src/**' })
  check(
    'include glob（SQL GLOB 侧）：src/** → 7 处全在、与不带范围一致',
    callersMakeAll.rows.length === 7 && callersMakeInc.rows.length === 7,
    `${callersMakeAll.rows.length}/${callersMakeInc.rows.length}`,
  )
  const callersMakeExc = queryCodeGraph(proj, { action: 'callers', symbol: 'make', exclude: '**/pair-use.ts' })
  check(
    'exclude glob：**/pair-use.ts → 只剩 Python main.py 的 make(1)',
    callersMakeExc.rows.length === 1 && callersMakeExc.rows[0].path.endsWith('main.py'),
    JSON.stringify(callersMakeExc.rows.map((r) => `${r.name}@${r.path.split('/').pop()}`)),
  )
  const callersMakeExcDir = queryCodeGraph(proj, { action: 'callers', symbol: 'make', exclude: 'src' })
  check('exclude 目录形态：src → 0 行（归一成 src/**）', callersMakeExcDir.rows.length === 0, String(callersMakeExcDir.rows.length))
  const callersMakeExcRoot = queryCodeGraph(proj, { action: 'callers', symbol: 'make', exclude: 'pair-use.ts' })
  check(
    'glob 根锚定（SQL 侧）：exclude pair-use.ts 不命中 src/pair-use.ts（需 **/pair-use.ts），仍 7 行',
    callersMakeExcRoot.rows.length === 7,
    String(callersMakeExcRoot.rows.length),
  )
  const callersOpenBox = queryCodeGraph(proj, { action: 'callers', symbol: 'open', container: 'ToolBox' })
  check(
    'container 限定 + TS 语义：callers open in ToolBox 只剩 useBox 的 b.open()（解析到 ToolBox.open tool.ts:8，Crate.open 与 noisy 局部变量排除）',
    callersOpenBox.rows.length === 1 &&
      callersOpenBox.unresolved === 0 &&
      callersOpenBox.rows[0].name === 'useBox' &&
      callersOpenBox.rows[0].resolved === true &&
      callersOpenBox.rows[0].path === join(proj, 'src', 'use.ts') &&
      callersOpenBox.rows[0].targetLine === 8 &&
      typeof callersOpenBox.note === 'string' &&
      callersOpenBox.note.includes('source file(s) larger than 1 MB were not indexed') &&
      callersOpenBox.note.includes('src/huge.ts (1.0 MB)'),
    JSON.stringify({ rows: callersOpenBox.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`), unresolved: callersOpenBox.unresolved, note: callersOpenBox.note }),
  )
  const impactOpenBox = queryCodeGraph(proj, { action: 'impact', symbol: 'open', container: 'ToolBox', depth: 1 })
  check(
    'TS 语义 impact：ToolBox.open 的入边含 useBox（depth 1，解析到 tool.ts:8），Crate.open 的 c.open() 不混入',
    impactOpenBox.rows.some((r) => r.name === 'useBox' && r.resolved && r.targetLine === 8 && r.depth === 1) &&
      !impactOpenBox.rows.some((r) => r.targetLine === 12),
    JSON.stringify(impactOpenBox.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}:d${r.depth}`)),
  )
  const impactQualified = queryCodeGraph(proj, { action: 'impact', symbol: 'ToolBox.open', depth: 1 })
  check(
    'impact 限定名：ToolBox.open 自动解析成员并用容器限定词消歧 → useBox（tool.ts:8），note 说明 fallback',
    impactQualified.rows.some((r) => r.name === 'useBox' && r.resolved && r.targetLine === 8 && r.depth === 1) &&
      !impactQualified.rows.some((r) => r.targetLine === 12) &&
      typeof impactQualified.note === 'string' &&
      impactQualified.note.includes('resolved qualified `ToolBox.open` via member `open`'),
    JSON.stringify({ rows: impactQualified.rows.map((r) => `${r.name}:${r.resolved}:${r.targetLine}`), note: impactQualified.note }),
  )
  const callersClose = queryCodeGraph(proj, { action: 'callers', symbol: 'close' })
  check(
    'TS 语义权威 null：ws.close()（内联类型参数签名的局部声明）不进 callers(close)（不再当名字级候选）',
    callersClose.rows.length === 0 && callersClose.unresolved === 0,
    JSON.stringify(callersClose.rows.map((r) => `${r.name}:${r.resolved}`)),
  )
  check(
    '零结果三分法（已声明无调用者）：callers(close) 说明符号已索引但没查到边',
    typeof callersClose.note === 'string' &&
      callersClose.note.includes('is indexed (') &&
      callersClose.note.includes('no indexed callers rows were found'),
    callersClose.note,
  )
  const callersNoDecl = queryCodeGraph(proj, { action: 'callers', symbol: 'NoSuchSymbolZzz' })
  check(
    '零结果三分法（无声明）：callers 说明 no indexed declaration 并指向 search',
    callersNoDecl.rows.length === 0 &&
      typeof callersNoDecl.note === 'string' &&
      callersNoDecl.note.includes('no indexed declaration of `NoSuchSymbolZzz`') &&
      callersNoDecl.note.includes('use `search` to locate it'),
    callersNoDecl.note,
  )
  const calleesRepeat = queryCodeGraph(proj, { action: 'callees', symbol: 'repeat' })
  const calleesRepeatU = queryCodeGraph(proj, { action: 'callees', symbol: 'repeat', unique: true })
  check(
    'callees 默认按调用点出行（4 行）；unique 按目标折叠成 2 行带次数（Left.make ×3 / Right.make ×1，次数降序，行号=最早调用点）',
    calleesRepeat.rows.length === 4 &&
      calleesRepeatU.rows.length === 2 &&
      calleesRepeatU.rows[0].count === 3 &&
      calleesRepeatU.rows[0].targetLine === 3 &&
      calleesRepeatU.rows[0].line === 7 &&
      calleesRepeatU.rows[1].count === 1 &&
      calleesRepeatU.rows[1].targetLine === 8 &&
      calleesRepeatU.rows[1].line === 9,
    JSON.stringify(calleesRepeatU.rows.map((r) => `${r.name}:${r.count}:${r.targetLine}:${r.line}`)),
  )
  const refsAmb = queryCodeGraph(proj, { action: 'references', symbol: 'make' })
  check(
    'references 歧义：同名声明多处（Left.make/Right.make/helpers.py make）回候选清单，rows 为空',
    (refsAmb.ambiguous?.length ?? 0) >= 3 && refsAmb.rows.length === 0 && typeof refsAmb.note === 'string' && refsAmb.note.includes('pass `container`'),
    JSON.stringify(refsAmb.ambiguous?.map((d) => `${d.containerName ?? '-'}:${d.path.split('/').pop()}:${d.line}`)),
  )
  const refsLeftMake = queryCodeGraph(proj, { action: 'references', symbol: 'make', container: 'Left' })
  check(
    'references + container：Left.make 走语义档精确到类型——声明 + 4 处调用、不含 Right.make',
    refsLeftMake.precise === true &&
      refsLeftMake.rows.length === 5 &&
      refsLeftMake.rows.filter((r) => r.relation === 'reference').length === 4 &&
      refsLeftMake.rows.every((r) => r.resolved && r.targetPath === pairPath && r.targetLine === 3),
    JSON.stringify(refsLeftMake.rows.map((r) => `${r.relation}@${r.path.split('/').pop()}:${r.line}`)),
  )
  const refsLeftMakeScoped = queryCodeGraph(proj, { action: 'references', symbol: 'make', container: 'Left', exclude: 'src/pair-use.ts' })
  check(
    'references + exclude：排除 pair-use.ts 后只剩声明本身',
    refsLeftMakeScoped.rows.length === 1 && refsLeftMakeScoped.rows[0].relation === 'declaration',
    JSON.stringify(refsLeftMakeScoped.rows.map((r) => `${r.relation}@${r.path.split('/').pop()}`)),
  )
  const refsPyDraw = queryCodeGraph(proj, { action: 'references', symbol: 'draw' })
  check(
    'references 非 TS：语法档（rg + 角色过滤）如实标 precise=false、行不带目标箭头',
    refsPyDraw.precise === false &&
      refsPyDraw.rows.length === 2 &&
      refsPyDraw.rows.every((r) => !r.resolved && r.targetPath === null) &&
      typeof refsPyDraw.note === 'string',
    JSON.stringify(refsPyDraw.rows.map((r) => `${r.relation}@${r.path.split('/').pop()}:${r.line}`)),
  )
  const refsMissing = queryCodeGraph(proj, { action: 'references', symbol: 'nopeMissing' })
  check(
    'references 空结果：note 说明索引里没有该声明（依赖目录不在索引）',
    refsMissing.rows.length === 0 && typeof refsMissing.note === 'string' && refsMissing.note.includes('no indexed declaration'),
    refsMissing.note,
  )

  // ⑦h 第八刀：动态派发边（callback / prop / renders）+ impact BFS + explore
  const callersDoubleIt = queryCodeGraph(proj, { action: 'callers', symbol: 'doubleIt' })
  check(
    '动态边 callback + calls：doubleIt 的 callers 含 Parent(callback) 与 onPressHandler(calls)，均解析',
    callersDoubleIt.rows.some((r) => r.name === 'Parent' && r.relation === 'callback' && r.resolved && r.targetPath.endsWith('dyn.tsx')) &&
      callersDoubleIt.rows.some((r) => r.name === 'onPressHandler' && r.relation === 'calls' && r.resolved),
    JSON.stringify(callersDoubleIt.rows.map((r) => `${r.relation}:${r.name}:${r.resolved}`)),
  )
  const callersChild = queryCodeGraph(proj, { action: 'callers', symbol: 'Child' })
  check(
    '动态边 renders：callers Child 含 Parent(renders) 且解析到 dyn.tsx:2',
    callersChild.rows.some((r) => r.name === 'Parent' && r.relation === 'renders' && r.resolved && r.targetLine === 2),
    JSON.stringify(callersChild.rows.map((r) => `${r.relation}:${r.name}:${r.resolved}:${r.targetLine}`)),
  )
  const callersOnPress = queryCodeGraph(proj, { action: 'callers', symbol: 'onPressHandler' })
  check(
    '动态边 prop：callers onPressHandler 含 Parent(prop) 且解析',
    callersOnPress.rows.some((r) => r.name === 'Parent' && r.relation === 'prop' && r.resolved),
    JSON.stringify(callersOnPress.rows.map((r) => `${r.relation}:${r.name}:${r.resolved}`)),
  )
  const callersOpenNoisy = queryCodeGraph(proj, { action: 'callers', symbol: 'open' })
  check(
    '未解析动态边不进图：noisy 的局部变量 open（callback）不污染 callers(open)',
    !callersOpenNoisy.rows.some((r) => r.name === 'noisy' || r.path.endsWith('dyn.tsx')),
    JSON.stringify(callersOpenNoisy.rows.map((r) => `${r.relation}:${r.name}`)),
  )
  const impact1 = queryCodeGraph(proj, { action: 'impact', symbol: 'doubleIt', depth: 1 })
  check(
    'impact depth 1：doubleIt ← Parent(callback,d1) + onPressHandler(calls,d1)，不再往下',
    impact1.rows.length === 2 &&
      impact1.rows.every((r) => r.depth === 1) &&
      impact1.rows.some((r) => r.name === 'Parent' && r.relation === 'callback') &&
      impact1.rows.some((r) => r.name === 'onPressHandler' && r.relation === 'calls'),
    JSON.stringify(impact1.rows.map((r) => `${r.name}:${r.relation}:d${r.depth}`)),
  )
  const impact2 = queryCodeGraph(proj, { action: 'impact', symbol: 'doubleIt' })
  check(
    'impact 默认 depth 2：chainTop 经 Parent 的调用在 d2 出现（BFS 多级）',
    impact2.rows.length === 3 &&
      impact2.rows.some((r) => r.name === 'chainTop' && r.relation === 'calls' && r.depth === 2),
    JSON.stringify(impact2.rows.map((r) => `${r.name}:${r.relation}:d${r.depth}`)),
  )
  const explore = queryCodeGraph(proj, { action: 'explore', symbol: 'how does doubleIt work with Parent' })
  const exploreFile = explore.explore?.files.find((f) => f.path.endsWith('dyn.tsx'))
  const exploreText = exploreFile?.blocks.map((b) => b.text).join('\n') ?? ''
  check(
    'explore：查询串命中 dyn.tsx 源码块（doubleIt / Parent 的逐字源码）',
    !!exploreFile &&
      exploreText.includes('export function doubleIt') &&
      exploreText.includes('export function Parent') &&
      exploreFile.blocks.every((b) => b.startLine >= 1 && b.text.length > 0),
    JSON.stringify({ files: explore.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.blocks.length}`), note: explore.note }),
  )
  const dynExpectedLines = DYNAMIC_TSX.endsWith('\n') ? DYNAMIC_TSX.split('\n').length - 1 : DYNAMIC_TSX.split('\n').length
  check(
    'explore：文件带 totalLines（尾换行终止符口径，读台账判断整文件覆盖）',
    exploreFile?.totalLines === dynExpectedLines,
    `${exploreFile?.totalLines}/${dynExpectedLines}`,
  )
  check(
    'explore：符号之间的路径（Parent -> doubleIt callback / Parent -> Child renders / onPressHandler -> doubleIt calls）',
    (explore.explore?.links.length ?? 0) >= 3 &&
      explore.explore.links.some((l) => l.from === 'Parent' && l.to === 'doubleIt' && l.relation === 'callback') &&
      explore.explore.links.some((l) => l.from === 'Parent' && l.to === 'Child' && l.relation === 'renders') &&
      explore.explore.links.some((l) => l.from === 'onPressHandler' && l.to === 'doubleIt' && l.relation === 'calls'),
    JSON.stringify(explore.explore?.links.map((l) => `${l.from}->${l.to}:${l.relation}`)),
  )
  check(
    'explore：依赖面 dependents（doubleIt 有入边计数与调用者样本）',
    explore.explore?.dependents.some((d) => d.name === 'doubleIt' && d.count >= 2 && d.callers.length > 0),
    JSON.stringify(explore.explore?.dependents),
  )
  const exploreFileName = queryCodeGraph(proj, { action: 'explore', symbol: 'dyn.tsx' })
  check(
    'explore：文件名命中带出该文件顶层符号（顶层声明切片）',
    exploreFileName.explore?.files.some((f) => f.path.endsWith('dyn.tsx')) ?? false,
    JSON.stringify(exploreFileName.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.symbols.join(',')}`)),
  )
  const exploreRank = queryCodeGraph(proj, { action: 'explore', symbol: 'run_conversation' })
  const rankFiles = exploreRank.explore?.files ?? []
  check(
    'explore 排序：测试覆写降权（aa/agent.test.ts）、生产定义（za/agent.ts）排第一且测试仍可命中',
    rankFiles.length >= 2 &&
      rankFiles[0].path.endsWith(join('src', 'za', 'agent.ts')) &&
      rankFiles.some((f) => f.path.endsWith(join('src', 'aa', 'agent.test.ts'))),
    JSON.stringify(rankFiles.map((f) => `${f.path.split('/').slice(-2).join('/')}:${f.symbols.join(',')}`)),
  )
  const exploreClassMethod = queryCodeGraph(proj, { action: 'explore', symbol: 'AIAgent run_conversation' })
  check(
    'explore 类名+方法名：容器加分让 "AIAgent run_conversation" 命中生产定义',
    (exploreClassMethod.explore?.files ?? []).some((f) => f.path.endsWith(join('src', 'za', 'agent.ts')) && f.symbols.includes('run_conversation')),
    JSON.stringify(exploreClassMethod.explore?.files.map((f) => `${f.path.split('/').slice(-2).join('/')}:${f.symbols.join(',')}`)),
  )
  const exploreMulti = queryCodeGraph(proj, { action: 'explore', symbol: 'ToolBox Crate Opts' })
  check(
    'explore 多符号：逐名候选组返回（不静默取 container+symbol top match、不返回源码块）',
    (exploreMulti.explore?.files.length ?? 0) === 0 &&
      (exploreMulti.explore?.groups?.length ?? 0) === 3 &&
      exploreMulti.explore.groups.some((g) => g.query === 'ToolBox' && g.candidates.some((c) => c.name === 'ToolBox')) &&
      exploreMulti.explore.groups.some((g) => g.query === 'Crate' && g.candidates.some((c) => c.name === 'Crate')) &&
      exploreMulti.explore.groups.some((g) => g.query === 'Opts' && g.candidates.some((c) => c.name === 'Opts')) &&
      typeof exploreMulti.note === 'string' &&
      exploreMulti.note.includes('multi-symbol query') &&
      !exploreMulti.note.includes('interpreted query as'),
    JSON.stringify({ groups: exploreMulti.explore?.groups, note: exploreMulti.note }),
  )
  const exploreMultiBrief = queryCodeGraph(proj, { action: 'explore', symbol: 'ToolBox Crate Opts', brief: true })
  check(
    'explore 多符号 brief 模式：每组只留首个候选位置（无源码/签名，total 保留，note 声明 brief）',
    (exploreMultiBrief.explore?.files.length ?? 0) === 0 &&
      (exploreMultiBrief.explore?.groups?.length ?? 0) === 3 &&
      exploreMultiBrief.explore.groups.every((g) => g.candidates.length === 1 && g.candidates[0].signature === null) &&
      exploreMultiBrief.explore.groups.some((g) => g.query === 'ToolBox' && g.candidates[0].name === 'ToolBox') &&
      typeof exploreMultiBrief.note === 'string' &&
      exploreMultiBrief.note.includes('brief mode') &&
      exploreMultiBrief.note.includes('multi-symbol query'),
    JSON.stringify({ groups: exploreMultiBrief.explore?.groups, note: exploreMultiBrief.note }),
  )
  const exploreNoSource = queryCodeGraph(proj, {
    action: 'explore',
    symbol: 'how does doubleIt work with Parent',
    include_source: false,
  })
  check(
    'explore include_source=false：摘要层返回符号清单（kind/位置/签名），不带源码块',
    (exploreNoSource.explore?.files.length ?? 0) > 0 &&
      (exploreNoSource.explore?.files ?? []).every((f) => f.blocks.length === 0) &&
      (exploreNoSource.explore?.symbols ?? []).some((s) => s.name === 'doubleIt' && s.path.endsWith('dyn.tsx')) &&
      typeof exploreNoSource.note === 'string' &&
      exploreNoSource.note.includes('source blocks omitted (include_source=false)'),
    JSON.stringify({
      files: exploreNoSource.explore?.files.length,
      symbols: exploreNoSource.explore?.symbols?.map((s) => s.name),
      note: exploreNoSource.note,
    }),
  )
  const exploreNoTests = queryCodeGraph(proj, { action: 'explore', symbol: 'run_conversation', tests: false })
  check(
    'explore tests=false：测试路径整体排除，只剩生产定义 za/agent.ts',
    (exploreNoTests.explore?.files ?? []).some((f) => f.path.endsWith(join('src', 'za', 'agent.ts'))) &&
      !(exploreNoTests.explore?.files ?? []).some((f) => f.path.endsWith(join('src', 'aa', 'agent.test.ts'))),
    JSON.stringify(exploreNoTests.explore?.files.map((f) => `${f.path.split('/').slice(-2).join('/')}:${f.symbols.join(',')}`)),
  )
  const exploreBroad = queryCodeGraph(proj, { action: 'explore', symbol: 'main run open draw make helper convert refresh go' })
  check(
    'explore 截断提示：给出命中候选总数 + 具体下一步（container/include）',
    exploreBroad.truncated === true &&
      typeof exploreBroad.note === 'string' &&
      /candidate symbol\(s\) matched, \d+ shown/.test(exploreBroad.note) &&
      exploreBroad.note.includes('next try'),
    exploreBroad.note,
  )
  const exploreMissing = queryCodeGraph(proj, { action: 'explore', symbol: 'zzzNothingHere' })
  check(
    'explore 空结果：note 诚实说明（不是静默空）+ 披露未支持语言文件数',
    (exploreMissing.explore?.files.length ?? 0) === 0 &&
      typeof exploreMissing.note === 'string' &&
      exploreMissing.note.includes('no indexed') &&
      exploreMissing.note.includes('source file(s) in unsupported languages') &&
      exploreMissing.note.includes('.vue') &&
      exploreMissing.note.includes('.rb'),
    exploreMissing.note,
  )

  // ⑦f 探索召回刀（2027-01-02）：注记 FTS + 中文/驼峰分词 + 签名检索
  const exploreZh = queryCodeGraph(proj, { action: 'explore', symbol: '刷新令牌' })
  check(
    'explore 中文查询：注释里的领域词命中（刷新/令牌 → renewSessionToken）',
    exploreZh.explore?.files.some((f) => f.path.endsWith('tool.ts') && f.symbols.includes('renewSessionToken')) ?? false,
    JSON.stringify(exploreZh.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.symbols.join(',')}`)),
  )
  const explorePyDoc = queryCodeGraph(proj, { action: 'explore', symbol: '恢复会话' })
  check(
    'explore 中文查询：Python docstring 入 FTS（helpers.py 的 refresh_tokens 命中）',
    explorePyDoc.explore?.files.some((f) => f.path.endsWith('helpers.py') && f.symbols.includes('refresh_tokens')) ?? false,
    JSON.stringify(explorePyDoc.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.symbols.join(',')}`)),
  )
  const exploreSig = queryCodeGraph(proj, { action: 'explore', symbol: 'retryBudget' })
  check(
    'explore 签名检索：名字不含、签名含的形参词也能命中（retryBudget → renewSessionToken）',
    exploreSig.explore?.files.some((f) => f.path.endsWith('tool.ts') && f.symbols.includes('renewSessionToken')) ?? false,
    JSON.stringify(exploreSig.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.symbols.join(',')}`)),
  )
  const docMatchLong = store.searchDocMatches(proj, '令牌并', 10)
  check(
    '注记 FTS：≥3 字符走 MATCH 命中且带 doc 原文',
    docMatchLong.some((r) => r.name === 'renewSessionToken' && (r.doc ?? '').includes('刷新会话令牌并重建连接')),
    JSON.stringify(docMatchLong.map((r) => r.name)),
  )
  const docMatchShort = store.searchDocMatches(proj, '刷新', 10)
  check(
    '注记 FTS：2 字符短词回落 LIKE 仍命中',
    docMatchShort.some((r) => r.name === 'renewSessionToken'),
    JSON.stringify(docMatchShort.map((r) => r.name)),
  )

  // ⑦g Java 刀（2027-01-01）：声明类型进索引 + Java 自己的名字查找规则
  const fooPath = join(proj, 'src', 'com', 'x', 'y', 'Foo.java')
  const basePath = join(proj, 'src', 'com', 'x', 'y', 'Base.java')
  const mainPath = join(proj, 'src', 'Main.java')
  const fooSyms = store.getFileSymbols(proj, fooPath)
  const helloOverloads = fooSyms.filter((s) => s.name === 'hello' && s.kind === 'method')
  check(
    '索引带声明类型/形参：Foo.hello 两个重载形参 [] 与 [String]；getBar 返回 Bar；Main.stored 类型 Foo',
    helloOverloads.length === 2 &&
      helloOverloads.some((s) => Array.isArray(s.params) && s.params.length === 0) &&
      helloOverloads.some((s) => Array.isArray(s.params) && s.params.length === 1 && s.params[0] === 'String') &&
      fooSyms.find((s) => s.name === 'getBar')?.typeName === 'Bar' &&
      store.getFileSymbols(proj, mainPath).find((s) => s.name === 'stored')?.typeName === 'Foo',
    JSON.stringify(helloOverloads.map((s) => `${s.line}:${JSON.stringify(s.params)}`)),
  )
  const mainImports = store.getFileImports(proj, mainPath)
  check(
    '导入带 isStatic：`import static …helper` 标静态、普通导入不标；文件级包名 com.example.app',
    mainImports.some((i) => i.name === 'helper' && i.isStatic) && mainImports.some((i) => i.name === 'Foo' && !i.isStatic) && store.getIndexedFile(proj, mainPath)?.packageName === 'com.example.app',
    JSON.stringify(mainImports.map((i) => `${i.name}${i.isStatic ? '(static)' : ''}`)),
  )
  check('Java 局部名表：main 的 f:Foo / run 的 p:Foo / inferred(var):null 都记到方法的 locals', (() => {
    const syms = store.getFileSymbols(proj, mainPath)
    const m = syms.find((s) => s.name === 'main')?.locals ?? []
    const r = syms.find((s) => s.name === 'run')?.locals ?? []
    return m.some((l) => l.name === 'f' && l.type === 'Foo') && r.some((l) => l.name === 'p' && l.type === 'Foo') && r.some((l) => l.name === 'inferred' && l.type === null)
  })())
  const calleesMainJ = queryCodeGraph(proj, { action: 'callees', symbol: 'main' })
  const helloRows = calleesMainJ.rows.filter((r) => r.name === 'hello')
  check(
    '重载按实参个数消歧：f.hello() → Foo.hello/0（line 3）、f.hello("hi") → Foo.hello/1（line 5），接收者 f 是局部变量 Foo',
    helloRows.length === 2 && helloRows.some((r) => r.resolved && r.targetLine === 3) && helloRows.some((r) => r.resolved && r.targetLine === 5),
    JSON.stringify(helloRows.map((r) => `${r.line}:${r.resolved}:${r.targetLine}`)),
  )
  const goRow = calleesMainJ.rows.find((r) => r.name === 'go' && r.line === lineOf(JAVA_MAIN, 'b.go()'))
  check('父类型上溯：b.go()（Bar 自己没有 go）→ Base.go', goRow?.resolved === true && goRow.targetPath === basePath, JSON.stringify(goRow && `${goRow.resolved}:${goRow.targetPath?.split('/').pop()}:${goRow.targetLine}`))
  const helperRow = calleesMainJ.rows.find((r) => r.name === 'helper')
  check('静态导入：裸调用 helper() → Utils.helper（import static com.x.util.Utils.helper）', helperRow?.resolved === true && helperRow.targetPath.endsWith('Utils.java'), JSON.stringify(helperRow && `${helperRow.resolved}:${helperRow.targetLine}`))
  const convertRow = calleesMainJ.rows.find((r) => r.name === 'convert')
  check('泛型方法调用：Utils.<String>convert("x") 的接收者是 Utils → Utils.convert', convertRow?.resolved === true && convertRow.targetPath.endsWith('Utils.java'), JSON.stringify(convertRow && `${convertRow.resolved}`))
  const createRow = calleesMainJ.rows.find((r) => r.name === 'create')
  check('嵌套类导入：Inner.create() → Outer.Inner.create（import com.x.y.Outer.Inner 退一段落 Outer.java）', createRow?.resolved === true && createRow.targetPath.endsWith('Outer.java'), JSON.stringify(createRow && `${createRow.resolved}:${createRow.targetLine}`))
  const chainRow = calleesMainJ.rows.find((r) => r.name === 'go' && r.line === lineOf(JAVA_MAIN, 'f.getBar().go()'))
  check('一跳链式：f.getBar().go() 经 getBar 的返回类型 Bar → Base.go', chainRow?.resolved === true && chainRow.targetPath === basePath, JSON.stringify(chainRow && `${chainRow.resolved}:${chainRow.targetLine}`))
  const calleesRun = queryCodeGraph(proj, { action: 'callees', symbol: 'run' })
  const storedHello = calleesRun.rows.find((r) => r.name === 'hello')
  const storedSize = calleesRun.rows.find((r) => r.name === 'size')
  const inferredHello = calleesRun.rows.find((r) => r.name === 'hello' && r.line === lineOf(JAVA_MAIN, 'inferred.hello()'))
  check(
    '字段接收者：stored.hello() / this.stored.size(null) 落 Foo 的成员；var inferred 的调用保持未解析',
    storedHello?.resolved === true && storedHello.targetLine === 3 && storedSize?.resolved === true && inferredHello?.resolved === false,
    JSON.stringify({ storedHello: storedHello?.targetLine, storedSize: storedSize?.targetLine, inferred: inferredHello?.resolved }),
  )
  const hierWorker = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'Worker' })
  const hierBar = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'Bar' })
  check(
    '包感知类型解析：Worker extends Thread（java.lang，无导入不同包）不连到项目里的 com.example.app.Thread；Bar extends Base 同包连上',
    hierWorker.rows.length === 1 && hierWorker.rows[0].name === 'Thread' && hierWorker.rows[0].resolved === false && hierBar.rows.some((r) => r.name === 'Base' && r.resolved === true),
    JSON.stringify({ worker: hierWorker.rows.map((r) => `${r.name}:${r.resolved}`), bar: hierBar.rows.map((r) => `${r.name}:${r.resolved}`) }),
  )
  const hierThread = queryCodeGraph(proj, { action: 'hierarchy', symbol: 'Thread' })
  check(
    '反向 hierarchy 如实：Thread 的 extended-by Worker 行无箭头（未解析的边不假装确定）',
    hierThread.rows.some((r) => r.relation === 'extended-by' && r.name === 'Worker' && r.resolved === false),
    JSON.stringify(hierThread.rows.map((r) => `${r.relation}:${r.name}:${r.resolved}`)),
  )

  // ⑦h Java 跳转/hover 接入 java-resolve（当前文本 overlay + 索引世界）：
  // 与 code_index 同源；歧义夹具 OtherGo/OtherHelper 确保不是名字级偶然单命中。
  const lineColOf = (src, needle, word) => {
    const raw = src.split('\n').find((l) => l.includes(needle)) ?? ''
    return { line: lineOf(src, needle), col: raw.indexOf(word) + 1 }
  }
  const helloArgAt = lineColOf(JAVA_MAIN, 'f.hello("hi")', 'hello')
  const defHelloArg = findDefinition(proj, javaPath, helloArgAt.line, helloArgAt.col)
  check(
    'Java 跳转：f.hello("hi") 按 arity 精确落 Foo.hello(String)（line 5，单候选；OtherHelper.hello 不混）',
    defHelloArg.candidates.length === 1 &&
      defHelloArg.candidates[0].path.endsWith('Foo.java') &&
      defHelloArg.candidates[0].line === 5,
    JSON.stringify(defHelloArg.candidates),
  )
  const goAt = lineColOf(JAVA_MAIN, 'b.go()', 'go')
  const defGo = findDefinition(proj, javaPath, goAt.line, goAt.col)
  check(
    'Java 跳转：b.go() 沿 Bar extends Base 上溯到 Base.go（OtherGo.go 不混，单候选）',
    defGo.candidates.length === 1 && defGo.candidates[0].path.endsWith('Base.java') && defGo.candidates[0].line === 3 && defGo.candidates[0].containerName === 'Base',
    JSON.stringify(defGo.candidates),
  )
  const chainGoAt = lineColOf(JAVA_MAIN, 'f.getBar().go()', 'go')
  const defChainGo = findDefinition(proj, javaPath, chainGoAt.line, chainGoAt.col)
  check(
    'Java 跳转：一跳链式 f.getBar().go() 经 getBar 返回类型 Bar 上溯 Base.go',
    defChainGo.candidates.length === 1 && defChainGo.candidates[0].path.endsWith('Base.java') && defChainGo.candidates[0].line === 3,
    JSON.stringify(defChainGo.candidates),
  )
  const helperAt = lineColOf(JAVA_MAIN, '    helper();', 'helper')
  const defHelper = findDefinition(proj, javaPath, helperAt.line, helperAt.col)
  check(
    'Java 跳转：静态导入裸调用 helper() → Utils.helper（OtherHelper.helper 不混）',
    defHelper.candidates.length === 1 && defHelper.candidates[0].path.endsWith('Utils.java') && defHelper.candidates[0].line === 4,
    JSON.stringify(defHelper.candidates),
  )
  const hovGo = getHover(proj, javaPath, goAt.line, goAt.col)
  check(
    'Java hover：Go 调用点显示目标声明 Base.go 签名（不是 Main.main）',
    hovGo.source === 'syntax' && hovGo.containerName === 'Base' && (hovGo.content ?? '').includes('void go()'),
    `${hovGo.source} ${hovGo.containerName} ${hovGo.content}`,
  )
  const workerPath = join(proj, 'src', 'com', 'x', 'y', 'Worker.java')
  const threadAt = lineColOf(JAVA_WORKER, 'extends Thread', 'Thread')
  const defThread = findDefinition(proj, workerPath, threadAt.line, threadAt.col)
  check(
    'Java 跳转：Worker extends Thread 不做名字级假阳性回落（不跳项目里的 com.example.app.Thread）',
    defThread.candidates.length === 0,
    JSON.stringify(defThread.candidates),
  )

  // ⑧ agent 写钩子：单文件增量（300ms 防抖）
  const addedFn = `\n/** 新的夜间刷新流程 nightlyRefreshFlow */\nexport function brandNewHelper(): number { return 42 }\n`
  writeFileSync(toolPath, TOOL_TS + addedFn)
  noteFileWrite(toolPath)
  await new Promise((r) => setTimeout(r, 600))
  const fresh = store.lookupSymbolsByName(proj, 'brandNewHelper', 5)
  check('写钩子：新函数落索引（单文件刷新，无需全量重扫）', fresh.length === 1 && fresh[0].path.endsWith('tool.ts'), JSON.stringify(fresh.map((f) => f.path)))
  const exploreFreshDoc = queryCodeGraph(proj, { action: 'explore', symbol: 'nightlyRefreshFlow' })
  check(
    '写钩子同步刷新注记 FTS：新增函数的注释词可被 explore 命中',
    exploreFreshDoc.explore?.files.some((f) => f.path.endsWith('tool.ts') && f.symbols.includes('brandNewHelper')) ?? false,
    JSON.stringify(exploreFreshDoc.explore?.files.map((f) => `${f.path.split('/').pop()}:${f.symbols.join(',')}`)),
  )
  const st2 = getCodeIndexStatus(proj)
  check('写钩子后 indexed 计数稳定（没有重扫膨胀）', st2.filesIndexed === 18, String(st2.filesIndexed))

  // ⑧b 项目根 fs.watch 新鲜度：外部写入/删除（不经 noteFileWrite 钩子）由递归
  //     watcher 在去抖后自动进索引——外部编辑器/git checkout 式改动的通道。
  const waitFor = async (cond, timeoutMs = 5000) => {
    const started = Date.now()
    while (!cond()) {
      if (Date.now() - started > timeoutMs) return false
      await new Promise((r) => setTimeout(r, 100))
    }
    return true
  }
  const extPath = join(proj, 'src', 'ext-watch.ts')
  writeFileSync(extPath, 'export function externalWatchAdded(): number { return 7 }\n')
  const extFound = await waitFor(() => store.lookupSymbolsByName(proj, 'externalWatchAdded', 5).length === 1)
  check(
    'watcher：外部新建源码文件（无写钩子）自动进索引',
    extFound && store.lookupSymbolsByName(proj, 'externalWatchAdded', 5)[0].path === extPath,
    JSON.stringify(store.lookupSymbolsByName(proj, 'externalWatchAdded', 5).map((f) => f.path)),
  )
  rmSync(extPath)
  const extGone = await waitFor(() => store.getIndexedFile(proj, extPath) === null)
  check('watcher：外部删除源码文件自动摘行（无需 noteFileDeleted）', extGone, String(store.getIndexedFile(proj, extPath)))
  const extAfter = getCodeIndexStatus(proj)
  check('watcher 增删收回 indexed 计数（18）', extAfter.filesIndexed === 18, String(extAfter.filesIndexed))

  // ⑨ 删钩子
  rmSync(usePath)
  noteFileDeleted(usePath)
  const afterDel = store.getIndexedFile(proj, usePath)
  check('删钩子：use.ts 行已摘除', afterDel === null, String(afterDel))

  // ⑩ 项目级清理
  forgetProjectIndex(proj)
  check('forgetProjectIndex 删除项目 .pulsemind/codeindex/index.db 文件', !existsSync(join(proj, '.pulsemind', 'codeindex', 'index.db')), join(proj, '.pulsemind', 'codeindex', 'index.db'))
  const wiped = store.countIndexedFiles(proj)
  check('forgetProjectIndex 清空该项目全部索引行', wiped === 0, String(wiped))
  const docsAfterForget = store.searchDocMatches(proj, '刷新', 10)
  check('forgetProjectIndex 同步清理注记 FTS', docsAfterForget.length === 0, String(docsAfterForget.length))
  const telemetryAfterForget = store.summarizeCodeIndexQueries({ projectRoot: proj })
  check('forgetProjectIndex 同步清理项目查询遥测', telemetryAfterForget.calls === 0, String(telemetryAfterForget.calls))

  // ⑦h 模块图（2027-01-02 Netty 反馈刀）：Maven/Gradle 模块发现 + 依赖 + group_by=module
  const moduleProj = join(DATA_DIR, 'module-project')
  mkdirSync(join(moduleProj, 'lib-a', 'src', 'main', 'java', 'demo'), { recursive: true })
  mkdirSync(join(moduleProj, 'app-b', 'src', 'main', 'java', 'demo'), { recursive: true })
  mkdirSync(join(moduleProj, 'mod-g'), { recursive: true })
  writeFileSync(
    join(moduleProj, 'pom.xml'),
    '<project><modelVersion>4.0.0</modelVersion><artifactId>root-mod</artifactId><modules><module>lib-a</module><module>app-b</module></modules></project>\n',
  )
  writeFileSync(
    join(moduleProj, 'lib-a', 'pom.xml'),
    '<project><parent><artifactId>root-mod</artifactId></parent><artifactId>lib-a</artifactId></project>\n',
  )
  writeFileSync(
    join(moduleProj, 'lib-a', 'src', 'main', 'java', 'demo', 'Lib.java'),
    'package demo;\npublic class Lib { public void run() {} }\n',
  )
  writeFileSync(
    join(moduleProj, 'app-b', 'pom.xml'),
    '<project><artifactId>app-b</artifactId><dependencies><dependency><artifactId>lib-a</artifactId></dependency></dependencies></project>\n',
  )
  writeFileSync(
    join(moduleProj, 'app-b', 'src', 'main', 'java', 'demo', 'App.java'),
    'package demo;\nimport demo.Lib;\npublic class App { void go() { new Lib().run(); } }\n',
  )
  writeFileSync(
    join(moduleProj, 'mod-g', 'build.gradle'),
    "dependencies { implementation project(':lib-a') }\n",
  )
  await ensureCodeIndex(moduleProj, 20000)
  const moduleGraph = queryCodeGraph(moduleProj, { action: 'modules', symbol: '' })
  check(
    'modules 动作：发现 Maven/Gradle 模块并解析内部依赖（app-b/mod-g → lib-a，root 无内部依赖）',
    moduleGraph.total === 4 &&
      moduleGraph.modules?.some((m) => m.key === '.' && m.kind === 'maven' && m.artifactId === 'root-mod' && m.dependsOn.length === 0) &&
      moduleGraph.modules?.some((m) => m.key === 'lib-a' && m.kind === 'maven' && m.dependsOn.length === 0) &&
      moduleGraph.modules?.some((m) => m.key === 'app-b' && m.kind === 'maven' && m.dependsOn.includes('lib-a')) &&
      moduleGraph.modules?.some((m) => m.key === 'mod-g' && m.kind === 'gradle' && m.dependsOn.includes('lib-a')),
    JSON.stringify({ total: moduleGraph.total, modules: moduleGraph.modules, note: moduleGraph.note }),
  )
  const callersByModule = queryCodeGraph(moduleProj, { action: 'callers', symbol: 'run', group_by: 'module' })
  check(
    'group_by=module（真实 Maven 模块）：callers run 落到 app-b 桶',
    callersByModule.groupBy === 'module' &&
      callersByModule.rows.length === 0 &&
      callersByModule.groups?.some((g) => g.key === 'app-b' && g.count >= 1),
    JSON.stringify({ groups: callersByModule.groups, note: callersByModule.note }),
  )
  forgetProjectIndex(moduleProj)

  // ⑪ 自愈：忘记索引后的首次 graph 查询自动起扫（本进程从未打开符号面板的
  //    场景——idle 状态直接查是空的，现在必须自愈）
  check(' forgetting 后内存状态回到 idle（模拟重启/未开面板）', getCodeIndexStatus(proj).state === 'idle', getCodeIndexStatus(proj).state)
  const revived = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun' })
  check('自愈：首次查询不再停在 idle（已起扫）', revived.indexState !== 'idle', revived.indexState)
  check(
    '自愈：本次查询即可见落库行（或 scanning 提示），重试后齐全',
    revived.rows.some((r) => r.name === 'open') || revived.indexState === 'scanning',
    JSON.stringify({ state: revived.indexState, rows: revived.rows.map((r) => r.name) }),
  )
  check(
    'scanning 查询附具体进度 note（phase + 文件计数/解析阶段），重建期零行不用 「no indexed declaration」终局措辞',
    typeof revived.note === 'string' &&
      revived.note.includes('workspace index still building') &&
      revived.note.includes('index rebuilding') &&
      revived.note.includes('retry in ~5s') &&
      revived.note.includes('NOT evidence of absence') &&
      !/no indexed (declaration|symbol)/.test(revived.note) &&
      /walking workspace files|scanning \d+\/\d+ files|resolving cross-file edges/.test(revived.note),
    revived.note,
  )
  await waitFor(() => getCodeIndexStatus(proj).state === 'ready')
  const revived2 = queryCodeGraph(proj, { action: 'callers', symbol: 'toolRun' })
  // use.ts 已在 ⑨ 删除，只剩 tool.ts 的 open（正好验证删钩子后的重建不复活旧行）
  check(
    '自愈：扫完 ready，callers 恢复（只剩 tool.ts 的 open，use.ts 已删不复活）',
    revived2.indexState === 'ready' && revived2.rows.some((r) => r.name === 'open') && !revived2.rows.some((r) => r.name === 'useIt'),
    JSON.stringify({ state: revived2.indexState, rows: revived2.rows.map((r) => r.name) }),
  )

  // ⑫ 使用遥测（2027-01-02 第六刀）：queryCodeGraph 每次落一行样本，聚合摘要可用；
  //    空结果标 empty 而非 error；forget 清项目遥测
  const tBefore = store.summarizeCodeIndexQueries({ projectRoot: proj })
  check(
    '遥测：自愈两次 callers 查询入表（calls/action/latency 有数）',
    tBefore.calls === 2 &&
      tBefore.byAction.some((a) => a.action === 'callers' && a.calls === 2 && a.errors === 0) &&
      tBefore.lastAt !== null &&
      tBefore.p95Ms >= 0,
    JSON.stringify({ calls: tBefore.calls, byAction: tBefore.byAction.map((a) => `${a.action}:${a.calls}`), p95: tBefore.p95Ms }),
  )
  const miss = queryCodeGraph(proj, { action: 'explore', symbol: 'definitelyNoSuchSymbolZzz' })
  const tAfterMiss = store.summarizeCodeIndexQueries({ projectRoot: proj })
  const exploreUsage = tAfterMiss.byAction.find((a) => a.action === 'explore')
  check(
    '遥测：空 explore 记 empty=1 且不记 error，样本量 +1',
    miss.total === 0 &&
      !miss.error &&
      tAfterMiss.calls === tBefore.calls + 1 &&
      exploreUsage?.calls === 1 &&
      exploreUsage.empty === 1 &&
      tAfterMiss.errors === 0,
    JSON.stringify({ total: miss.total, calls: tAfterMiss.calls, explore: exploreUsage }),
  )
  check(
    '遥测：lastAt 随新样本推进',
    (tAfterMiss.lastAt ?? 0) >= (tBefore.lastAt ?? 0) && (tAfterMiss.lastAt ?? 0) > 0,
    `${tBefore.lastAt} -> ${tAfterMiss.lastAt}`,
  )

  // 收尾：关掉 watcher（自愈重建时又挂上了）——活着的 FSWatcher 会吊住事件循环
  forgetProjectIndex(proj)
  check('forgetProjectIndex 收尾删除索引文件（读查询不再重建）', !existsSync(join(proj, '.pulsemind', 'codeindex', 'index.db')), join(proj, '.pulsemind', 'codeindex', 'index.db'))
  const tFinal = store.summarizeCodeIndexQueries({ projectRoot: proj })
  check('遥测：forget 后项目样本归零（不影响其它项目行）', tFinal.calls === 0, String(tFinal.calls))
  check('forget 后只读查询不重建索引文件', !existsSync(join(proj, '.pulsemind', 'codeindex', 'index.db')), join(proj, '.pulsemind', 'codeindex', 'index.db'))

  return {}
}

// ── runner（probe-project-color-db.mjs 同款）──
async function launcher() {
  const entry = process.argv[1]
  if (!entry || !existsSync(entry)) throw new Error(`cannot locate this script (argv[1] = ${entry})`)
  const require = createRequire(entry)
  if (!existsSync(join(REPO_ROOT, 'package.json'))) throw new Error(`run from the repo root (no package.json in ${REPO_ROOT})`)

  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }

  const work = mkdtempSync(join(tmpdir(), 'pm-code-index-db-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // sharp/@img 经 storage/index 的提取器导入图拖进来（原生模块，探针不真用）；
    // better-sqlite3 在运行期从 NODE_PATH 解析；esbuild 是打包器自身。
    external: ['better-sqlite3', 'esbuild', 'jsdom', 'playwright-core', 'chromium-bidi', 'sharp', '@img/*'],
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'pm-electron-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'pm-electron-stub' }, () => ({
            contents: `module.exports = { app: { isPackaged: false, getAppPath: () => ${JSON.stringify(REPO_ROOT)} } }`,
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })
  console.log(`harness: ${bundle}\n`)

  const home = mkdtempSync(join(tmpdir(), 'pm-home-cidx-'))
  const report = join(work, 'main.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_PHASE: 'main',
      PM_HOME: home,
      PM_REPORT: report,
      HOME: home,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
    },
  })
  let payload = { checks: [] }
  if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
  const failed = payload.checks.filter((c) => !c.pass).length + (res.status !== 0 ? 1 : 0)
  console.log(`\n${payload.checks.length - payload.checks.filter((c) => !c.pass).length}/${payload.checks.length} checks passed`)
  if (!KEEP) {
    try {
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    } catch {}
  } else {
    console.log(`(kept: ${work} / ${home})`)
  }
  process.exit(failed > 0 ? 1 : 0)
}

const phases = { main: phaseMain }
async function main() {
  if (PHASE) {
    // phase 子进程：直接跑对应阶段，把 check 结果写 PM_REPORT
    const fn = phases[PHASE]
    if (!fn) throw new Error(`unknown phase ${PHASE}`)
    const ret = await fn()
    const { writeFileSync: w } = await import('node:fs')
    w(process.env.PM_REPORT ?? '/tmp/pm-report.json', JSON.stringify({ checks: results, ...(ret ?? {}) }))
    process.exit(results.some((c) => !c.pass) ? 1 : 0)
  }
  await launcher()
}
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
