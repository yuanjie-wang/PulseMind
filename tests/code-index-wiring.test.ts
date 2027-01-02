// ── 代码符号索引：wiring 扫描（2026-12-31 第一刀）──
//
// 房规的 wiring 钉（ui-surface-wiring 同款手法）：读源码断言接线存在——
// 协议链每一跳（通道 → handler 注册 → preload → bridge 类型）+ 写钩子 +
// 渲染端挂载点 + i18n 双语。断链只有在运行时才炸的，这里提前拦。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const read = (p: string): string => readFileSync(resolve(ROOT, p), 'utf-8')

describe('code-index IPC 协议链', () => {
  it('五通道在 IPC_CHANNELS 且 handler 逐通道注册', () => {
    const channels = read('src/shared/ipc-channels.ts')
    for (const ch of ['code-index:ensure', 'code-index:status', 'code-index:outline', 'code-index:definition', 'code-index:references']) {
      expect(channels).toContain(`'${ch}'`)
    }
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('registerCodeIndexHandlers')
    for (const ch of ['CODE_INDEX_ENSURE', 'CODE_INDEX_STATUS', 'CODE_INDEX_OUTLINE', 'CODE_INDEX_DEFINITION', 'CODE_INDEX_REFERENCES']) {
      expect(handler).toContain(`IPC_CHANNELS.${ch}`)
    }
    const registry = read('src/main/ipc/index.ts')
    expect(registry).toContain("import { registerCodeIndexHandlers } from './code-index.handler'")
    expect(registry).toContain('registerCodeIndexHandlers()')
  })

  it('preload 五个薄包装 + bridge 五个类型成员（链两端同名）', () => {
    const preload = read('src/preload/index.ts')
    const bridge = read('src/shared/types/electron-bridge.ts')
    for (const fn of ['codeIndexEnsure', 'codeIndexStatus', 'codeIndexOutline', 'codeIndexDefinition', 'codeIndexReferences']) {
      expect(preload).toContain(`${fn}:`)
      expect(bridge).toContain(`${fn}:`)
    }
    // 类型契约指向共享类型模块（防 inline 拷贝漂移——project.handler 先例）
    expect(bridge).toContain("import('./code-index')")
    expect(preload).toContain("import('../shared/types/code-index')")
  })
})

describe('code-index 项目本地索引库（2027-01-02 拆库）', () => {
  it('store：按项目根打开 .pulsemind/codeindex/index.db，不再走主库 getDb', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain("CODE_INDEX_DIR_NAME = '.pulsemind'")
    expect(store).toContain("CODE_INDEX_SUBDIR_NAME = 'codeindex'")
    expect(store).toContain("CODE_INDEX_DB_FILENAME = 'index.db'")
    expect(store).toContain('export function codeIndexDirPath(projectRoot: string): string')
    expect(store).toContain('export function codeIndexDbPath(projectRoot: string): string')
    expect(store).toContain('join(resolve(projectRoot), CODE_INDEX_DIR_NAME, CODE_INDEX_SUBDIR_NAME)')
    expect(store).toContain('function migrateLegacyCodeIndex(projectRoot: string): void')
    expect(store).toContain('migrateLegacyCodeIndex(root)')
    expect(store).toContain('const connections = new Map<string, Database.Database>()')
    expect(store).toContain('const persistentConnections = new Set<string>()')
    expect(store).toContain('export function closeProjectIndexDb(projectRoot: string): void')
    expect(store).toContain("from './code-index-schema'")
    expect(store).not.toContain("from './database'")
    expect(store).not.toContain('getDb()')
    expect(store).toContain('function stmt(projectRoot: string, sql: string): IndexStmt')
    expect(store).toContain('openIndexDbForWrite(projectRoot)')
    expect(store).toContain('rmSync(join(dir, name)')
  })

  it('schema 独立模块 + service 透传项目根 + forget 删库文件', () => {
    const schema = read('src/main/storage/code-index-schema.ts')
    expect(schema).toContain('export function ensureCodeIndexSchema(database: Database.Database): void')
    expect(schema).toContain('export const CODE_INDEX_SECONDARY_INDEXES')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('store.setEdgeTargets(root, updates)')
    expect(service).toContain('store.setSemanticEdgeTargets(root, updates)')
    expect(service).toContain('store.beginBulkCodeIndexWrite(root)')
    expect(service).toContain('store.endBulkCodeIndexWrite(root)')
    const forget = service.slice(service.indexOf('export function forgetProjectIndex'))
    expect(forget).toContain('store.deleteProjectIndex(r)')
    expect(forget).not.toContain('store.deleteCodeIndexQueries(r)')
  })

  it('scanner/watch 排除 .pulsemind，主库 database.ts 不含 code_index 表', () => {
    expect(read('src/main/code-index/scanner.ts')).toContain("'.pulsemind'")
    expect(read('src/main/code-index/watch.ts')).toContain('isExcludedRelPath')
    const mainDb = read('src/main/storage/database.ts')
    expect(mainDb).not.toContain('CREATE TABLE IF NOT EXISTS code_index')
    expect(mainDb).toContain('dropLegacyCodeIndexTables')
  })
})

describe('code-index 主进程模块', () => {
  it('DDL 四表进 code-index-schema.ts（每项目 .pulsemind/codeindex/index.db 独立建表）', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    for (const table of ['code_index_files', 'code_index_names', 'code_index_symbols', 'code_index_imports']) {
      expect(db).toContain(`CREATE TABLE IF NOT EXISTS ${table}`)
    }
    expect(db).toContain('idx_code_index_files_root_path')
    expect(db).toContain('ON DELETE CASCADE')
    const mainDb = read('src/main/storage/database.ts')
    expect(mainDb).not.toContain('CREATE TABLE IF NOT EXISTS code_index')
    expect(mainDb).toContain('dropLegacyCodeIndexTables')
  })

  it('file-ops 三个写钩子（write/edit 落盘后刷新；delete/rename 摘行）', () => {
    const fileOps = read('src/main/services/file-ops.ts')
    expect(fileOps).toContain("import { noteFileDeleted, noteFileWrite } from '../code-index/service'")
    // svcWriteFile 与 svcEditFile 各一处 noteFileWrite（同函数名两处调用点）
    expect(fileOps.match(/noteFileWrite\(safePath\)/g)?.length).toBe(2)
    // svcDeletePath 摘行 + svcRenamePath 摘旧+写新
    expect(fileOps).toContain('noteFileDeleted(safePath)')
    expect(fileOps.match(/noteFileDeleted\(/g)?.length).toBeGreaterThanOrEqual(2)
  })

  it('项目删除清索引（PROJECT_DELETE handler 先取 workspaceDir 再删行）', () => {
    const project = read('src/main/ipc/project.handler.ts')
    expect(project).toContain("import { forgetProjectIndex } from '../code-index/service'")
    expect(project).toContain('projectWorkspaceDirs(project)')
    expect(project).toContain('forgetProjectIndex(dir)')
  })

  it('语言注册表：六语言解析器 + TS dialect 机制（非 {typescript:true}）', () => {
    const langs = read('src/main/code-index/langs.ts')
    for (const pkg of ['@lezer/javascript', '@lezer/java', '@lezer/python', '@lezer/go', '@lezer/rust', '@lezer/cpp']) {
      expect(langs).toContain(`from '${pkg}'`)
    }
    expect(langs).toContain("dialect: 'ts'")
    expect(langs).toContain("dialect: 'ts jsx'")
  })

  it('提取器/排序纯函数层不碰 fs 与 DB（vitest 可直测的边界）', () => {
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).not.toMatch(/require\(|readFileSync|getDb/)
    const rank = read('src/main/code-index/rank.ts')
    expect(rank).not.toMatch(/require\(|readFileSync|getDb/)
    // Java 刀的纯解析模块与 glob 模块同属这一层（世界由 service 注入）
    const javaResolve = read('src/main/code-index/java-resolve.ts')
    expect(javaResolve).not.toMatch(/require\(|readFileSync|getDb|storage\//)
    const glob = read('src/main/code-index/path-glob.ts')
    expect(glob).not.toMatch(/require\(|readFileSync|getDb|storage\//)
  })
})

describe('code-index 渲染端接线', () => {
  it('CodeMirrorEditor 挂载跳转扩展（挂载期固定 path）', () => {
    const cm = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    expect(cm).toContain("import { definitionJumpExtension } from './definition-jump'")
    expect(cm).toContain('definitionJumpExtension({ path })')
  })

  it('左侧第三卡：chip、渲染分支、store 变体、OutlinePanel 导入', () => {
    const store = read('src/renderer/src/stores/secondaryLayoutStore.ts')
    expect(store).toContain("'tree' | 'search' | 'outline'")
    const pane = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(pane).toContain("['outline', '符号']")
    expect(pane).toContain("import { OutlinePanel } from './OutlinePanel'")
    expect(pane).toContain('<OutlinePanel workspaceDir={workspaceDir} />')
    const panel = read('src/renderer/src/components/workbench/OutlinePanel.tsx')
    // 跳转与引用都走 openInPreviewPane 的 reveal 管线（零新导航机制）
    expect(panel.match(/openInPreviewPane\(/g)?.length).toBeGreaterThanOrEqual(2)
    expect(panel).toContain("mode: 'line'")
  })

  it('definition-jump：Alt+Left 导航栈 + 覆盖层候选（不走原生 title/tooltip）', () => {
    const jump = read('src/renderer/src/components/preview/definition-jump.ts')
    expect(jump).toContain('Alt-ArrowLeft')
    expect(jump).toContain('openInPreviewPane')
    expect(jump).toContain('tCurrent(')
    // 诚实文案：零候选不静默
    expect(jump).toContain('jump.noDefinition')
    // 工作区根归属调用必须带 import（裸引用会在 Cmd+Click 时抛 ReferenceError）
    expect(jump).toMatch(/import \{[^}]*workspaceRootForPath[^}]*\} from '\.\.\/\.\.\/stores\/previewPaneStore'/)
  })

  it('definition-jump：按住 Cmd/Ctrl 悬停的可跳转标识符变色 + 下划线（走同一条 definition IPC）', () => {
    const jump = read('src/renderer/src/components/preview/definition-jump.ts')
    // 装饰走 CM StateField + Decoration.mark，样式全 inline token（与覆盖层同纪律）
    expect(jump).toContain('StateField.define<DecorationSet>')
    expect(jump).toContain('Decoration.mark({')
    expect(jump).toContain('pm-def-jump-link')
    expect(jump).toContain('color:var(--pm-link)')
    expect(jump).toContain('text-decoration:underline')
    // Cmd/Ctrl 键态 + 鼠标位置 + 离场/失焦清理，ViewPlugin 销毁时摘监听
    expect(jump).toContain("window.addEventListener('keydown', this.onKeyDown, true)")
    expect(jump).toContain("window.addEventListener('keyup', this.onKeyUp, true)")
    expect(jump).toContain("window.addEventListener('blur', this.onBlur)")
    expect(jump).toContain("view.dom.addEventListener('mousemove', this.onMouseMove)")
    expect(jump).toContain("view.dom.addEventListener('mouseleave', this.onMouseLeave)")
    expect(jump).toContain("window.removeEventListener('keydown', this.onKeyDown, true)")
    // 判定复用点击同一条 codeIndexDefinition（有候选才点亮），带 path:line:col 缓存
    expect(jump).toContain('.codeIndexDefinition(workspaceDir, filePath, line, col)')
    expect(jump).toContain('linkCache')
    expect(jump).toContain('res.candidates.length > 0')
    // 过期响应不落妆：seq 护栏 + 悬停词一致性
    expect(jump).toContain('seq !== this.seq')
    expect(jump).toContain('this.lastKey !== key')
    // 防抖：扫过一串标识符不逐字刷 IPC
    expect(jump).toContain('setTimeout(() => {')
    expect(jump).toContain('}, 90)')
  })

  it('i18n 双语齐全（outline / jump 命名空间叶子键集一致）', () => {
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    // 命名空间在两份 locale 都存在
    expect(zh).toContain('outline: {')
    expect(zh).toContain('jump: {')
    expect(en).toContain('outline: {')
    expect(en).toContain('jump: {')
    // 叶子键（嵌套对象文本里以 `key:` 形态出现）
    const leaves = [
      'noFile:',
      'unsupported:',
      'empty:',
      'indexing:',
      'backToOutline:',
      'refsTitle:',
      'refsLoading:',
      'refsEmpty:',
      'refsOnlyNoise:',
      'refsCount:',
      'refsSkipped:',
      'findRefs:',
      'findRefsShort:',
      'noWord:',
      'noDefinition:',
      'failed:',
    ]
    for (const key of leaves) {
      expect(zh).toContain(key)
      expect(en).toContain(key)
    }
    // kind 九类双语键都在（outline.kind.* 的九个叶子）
    for (const kind of ['类', '接口', '枚举', '方法', '函数', '属性', '变量', '模块']) {
      expect(zh).toContain(kind)
    }
    for (const kind of ['Class', 'Iface', 'Enum', 'Type', 'Method', 'Fn', 'Prop', 'Var', 'Module']) {
      expect(en).toContain(kind)
    }
  })

  // （第一刀的「agent 工具面未注册」负扫钉已被第二刀取代——code_index 现已
  //  注册，见下方 describe；按 12-23「旧钉没同步就修钉」先例删除旧钉。）
})

// ── 第二刀：边表 + code_index agent 工具 ──

describe('code-index 第二刀：边表与 code_index 工具', () => {
  it('边表 DDL + 落库带 edges + 三个图查询函数', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('CREATE TABLE IF NOT EXISTS code_index_edges')
    expect(db).toContain('idx_code_index_edges_target')
    const store = read('src/main/storage/code-symbols.db.ts')
    // 落库签名带 edges（缺省 []，旧调用不破）
    expect(store).toContain('edges: ExtractedEdge[] = []')
    expect(store).toContain('lookupCallersByName')
    expect(store).toContain('lookupCalleesByName')
    expect(store).toContain('lookupHierarchyByName')
    // callers 走 target_name 索引方向（调用族：calls + 已解析动态边）
    expect(store).toContain('const CALL_EDGE_KINDS_SQL')
    expect(store).toContain("e.kind IN ('callback','prop','renders') AND e.target_symbol_id IS NOT NULL")
    expect(store).toContain('AND ${CALL_EDGE_KINDS_SQL} AND e.target_name = ?')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('parsed.extract.edges')
    expect(service).toContain('export function queryCodeGraph')
  })

  it('code_index 工具注册链：定义/手册/READ_TIER/executor 分支/host 五跳', () => {
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    expect(tools).toContain("name: 'code_index'")
    expect(tools).toContain('instructions: toolInstructions.code_index')
    expect(tools).toContain("enum: ['callers', 'callees', 'hierarchy', 'references', 'impact', 'explore', 'modules']")
    const manual = read('src/renderer/src/tools/tool-instructions.ts')
    expect(manual).toContain('code_index: `## code_index')
    expect(manual).toContain('Name-level semantics')
    const tiers = read('src/renderer/src/agent/engine/tool-tiers.ts')
    expect(tiers).toContain("'code_index'")
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    expect(executor).toContain("if (t.name === 'code_index')")
    expect(executor).toContain('buildGraphSurface(')
    // 索引未就绪要如实告知模型
    expect(executor).toContain("indexState === 'scanning'")
    // host 五跳：keys 清单 → bridge 类型 → preload → main-host 直连
    const hostKeys = read('src/renderer/src/agent/host/types.ts')
    expect(hostKeys).toContain("'codeIndexGraph'")
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('codeIndexGraph:')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('codeIndexGraph:')
    const mainHost = read('src/main/agent/main-host.ts')
    expect(mainHost).toContain('codeIndexGraph:')
    expect(mainHost).toContain('queryCodeGraph')
    const channels = read('src/shared/ipc-channels.ts')
    expect(channels).toContain('code-index:graph')
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_GRAPH')
  })

  it('AboutPage 计数 37→38→39（四处），toolset-stability 的 lazy 分类不含 code_index（非 gated）', () => {
    const about = read('src/renderer/src/components/settings/AboutPage.tsx')
    expect(about.match(/39 个内置工具|39 built-in tools|39 个默认全开|all 39 on by default/g)?.length).toBe(4)
    expect(about).not.toContain('38 个内置工具')
    expect(about).not.toContain('37 个内置工具')
    // 门禁分类清单（toolset-stability 钉）来自 gated 工具——code_index 常开不进
    const gate = read('src/renderer/src/tools/builtin-gate.ts')
    expect(gate).not.toContain('code_index')
  })

  it('ui-surface 构建器 buildGraphSurface 存在且走同一字节帽收缩', () => {
    const surfaces = read('src/renderer/src/agent/executors/ui-surfaces.ts')
    expect(surfaces).toContain('export function buildGraphSurface')
    expect(surfaces).toContain('SURFACE_MAX_BYTES')
    expect(surfaces).toContain('surfaceId: `code-graph-${input.toolUseId}`')
  })
})

// ── 第三刀：TS 语义层 + hover ──

describe('code-index 第三刀：TS 语义优先 + hover', () => {
  it('ts-service：解析序（项目自带 → dev 回落 → null）与三查询导出', () => {
    const tsService = read('src/main/code-index/ts-service.ts')
    expect(tsService).toContain("join(root, 'package.json')")
    expect(tsService).toContain("join(__dirname, '../../package.json')")
    expect(tsService).toContain('export function loadTsModuleFrom')
    expect(tsService).toContain('export function tsDefinition')
    expect(tsService).toContain('export function tsReferences')
    expect(tsService).toContain('export function tsQuickInfo')
    expect(tsService).toContain('export function disposeTsService')
    // 不直接依赖 DB（vitest 可直测；文件表由 service 注入）
    expect(tsService).not.toContain('storage/code-symbols.db')
    expect(tsService).not.toContain("'./database'")
    expect(tsService).toContain('setTsFileListProvider')
    // 符号门：字符串/注释里的同名词不放行语义层（quickInfo 为 undefined）
    expect(tsService).toContain('hasSymbolAt')
    expect(tsService.match(/if \(!hasSymbolAt\(e, path, offset\)\) return null/g)?.length).toBe(2)
    // 注入点在 service.ts
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('setTsFileListProvider((root) =>')
    expect(service).toContain('store.listIndexedFiles(root)')
  })

  it('service：语义臂在 TS 系文件优先、语法层兜底；getHover 两档', () => {
    const service = read('src/main/code-index/service.ts')
    // findDefinition 语义臂（在 parseAndExtract 之前早返回）
    const defStart = service.indexOf('export function findDefinition')
    const defBody = service.slice(defStart, service.indexOf('export function findReferences'))
    const semIdx = defBody.indexOf('tsDefinition(')
    const syntaxIdx = defBody.indexOf('parseAndExtract(')
    expect(semIdx).toBeGreaterThan(-1)
    expect(syntaxIdx).toBeGreaterThan(semIdx)
    expect(defBody).toContain("lang === 'typescript' || lang === 'tsx' || lang === 'javascript'")
    // findReferences 语义臂（在 rg 之前早返回）
    const refStart = service.indexOf('export function findReferences')
    const refBody = service.slice(refStart, service.indexOf('export function queryCodeGraph'))
    const semRefIdx = refBody.indexOf('tsReferences(')
    expect(semRefIdx).toBeGreaterThan(-1)
    expect(semRefIdx).toBeLessThan(refBody.indexOf("'-n', '--no-heading'"))
    // getHover：语义优先 + 语法回落
    const hoverStart = service.indexOf('export function getHover')
    expect(hoverStart).toBeGreaterThan(-1)
    const hoverBody = service.slice(hoverStart, service.indexOf('export function forgetProjectIndex'))
    expect(hoverBody.indexOf('tsQuickInfo(')).toBeLessThan(hoverBody.indexOf('parseAndExtract('))
    expect(hoverBody).toContain("source = 'semantic'")
    expect(hoverBody).toContain("source = 'syntax'")
    // 项目删除顺带释放 LS
    const forgetBody = service.slice(service.indexOf('export function forgetProjectIndex'))
    expect(forgetBody).toContain('disposeTsService(r)')
  })

  it('hover IPC 链（UI-only）：channel/handler/preload/bridge 四跳，且不进 host 缝', () => {
    const channels = read('src/shared/ipc-channels.ts')
    expect(channels).toContain("CODE_INDEX_HOVER: 'code-index:hover'")
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_HOVER')
    expect(handler).toContain('getHover')
    expect(handler).toContain('getHover(root, path, line, col)')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('CODE_INDEX_HOVER')
    expect(preload).toContain('codeIndexHover:')
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('codeIndexHover:')
    expect(bridge).toContain('HoverResult')
    // 负扫：hover 是纯 UI 能力，不走 agent host 缝（不扩 HOST_METHOD_KEYS）
    const hostKeys = read('src/renderer/src/agent/host/types.ts')
    expect(hostKeys).not.toContain('codeIndexHover')
  })

  it('索引自愈：WorkspacePane 预热 + queryCodeGraph 首次查询起扫', () => {
    const pane = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(pane).toContain('codeIndexEnsure(workspaceDir, 0)')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function startScanIfStale')
    // ensureCodeIndex 与 queryCodeGraph 共用同一段 idle/stale 判定
    expect(service.match(/startScanIfStale\(/g)?.length).toBeGreaterThanOrEqual(3)
    const graphStart = service.indexOf('export function queryCodeGraph')
    const graphBody = service.slice(graphStart, service.indexOf('export function forgetProjectIndex'))
    expect(graphBody).toContain('startScanIfStale(r)')
  })

  it('渲染端 hover 扩展：hoverTooltip 挂载 + IPC 调用 + token 样式', () => {
    const ext = read('src/renderer/src/components/preview/hover-extension.ts')
    expect(ext).toContain('hoverTooltip(')
    expect(ext).toContain('codeIndexHover(workspaceDir, path, line.number, col)')
    expect(ext).toContain('--pm-bg')
    expect(ext).toContain('--pm-tile-border')
    expect(ext).toContain('CODE_FONT')
    expect(ext).toContain('HoverResult')
    // 组件不写盘/不发消息
    expect(ext).not.toContain('writeFile')
    const editor = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    expect(editor).toContain("import { hoverExtension } from './hover-extension'")
    expect(editor).toContain('hoverExtension({ path })')
  })
})

// ── 第四刀：跨文件边解析（target_symbol_id）──

describe('code-index 第四刀：跨文件边解析', () => {
  it('纯解析模块无 fs/DB；service 扫后与单文件刷新都触发解析', () => {
    const resolveMod = read('src/main/code-index/resolve.ts')
    expect(resolveMod).toContain('export function resolveImportFiles')
    expect(resolveMod).not.toMatch(/readFileSync|getDb|from 'node:fs'|storage\//)
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('resolveEdgesAfterRefresh(root, path)')
    expect(service).toContain('resolveProjectEdges(')
    expect(service).toContain('listEdgeOwnerPathsByTargetNames')
    // 裁决序四层都在（同文件/直名 import/任意 import/全项目唯一——第七刀起
    // 四层候选都只认顶层声明）
    for (const layer of ['pickSameFileSymbol', '直名 import 定向', '任意 import 候选文件里的唯一同名**顶层**符号', '全项目唯一同名**顶层**符号兜底']) {
      expect(service).toContain(layer)
    }
  })

  it('大项目卡死修复：解析器索引/缓存复用 + 扫描与边解析异步分片让出事件循环', () => {
    const resolveMod = read('src/main/code-index/resolve.ts')
    expect(resolveMod).toContain('export function createImportResolver')
    expect(resolveMod).toContain('interface ImportResolver')
    expect(resolveMod).toContain('byBasename')
    expect(resolveMod).toContain('byDir')
    expect(resolveMod).toContain('normMap')
    expect(resolveMod).toContain('const cache = new Map<string, string[]>()')
    const scanner = read('src/main/code-index/scanner.ts')
    // 目录遍历/读文件/stat 全异步，且周期性显式让出一拍
    expect(scanner).toContain('export async function scanProject')
    expect(scanner).not.toMatch(/readdirSync|statSync|readFileSync/)
    expect(scanner).toContain('await readdir(dir, { withFileTypes: true })')
    expect(scanner).toContain('await stat(abs)')
    expect(scanner).toContain('WALK_YIELD_EVERY')
    const service = read('src/main/code-index/service.ts')
    // 扫描入口 await 异步 walk；扫描与边解析都按时间预算 yield
    expect(service).toContain('const { files, skippedCount, skipStats, oversizeFiles, capped, unsupportedCodeFiles, unsupportedCodeExts } = await scanProject(root)')
    expect(service).toContain('const YIELD_BUDGET_MS = 12')
    expect(service).toContain('lastYieldAt')
    expect(service).toContain('await yieldLoop()')
    // 边解析一批只建一次解析器（computeEdgeUpdates 不再每次调用全量扫 allFiles）
    expect(service).toContain('resolver: createImportResolver(files)')
    expect(service).toContain('caches.resolver.resolve(imp, lang, path)')
    const computeStart = service.indexOf('function computeEdgeUpdates')
    const computeBody = service.slice(computeStart, service.indexOf('async function resolveEdgesForPaths'))
    expect(computeBody).not.toContain('resolveImportFiles(')
    // 边解析全链 async + 批量事务 + 时间预算 yield
    expect(service).toContain('async function resolveEdgesForPaths')
    expect(service).toContain('async function resolveProjectEdges')
    expect(service).toContain('async function resolveEdgesAfterRefresh')
    expect(service).toContain('const EDGE_UPDATE_BATCH = 2000')
    expect(service).toContain('if (updates.length >= EDGE_UPDATE_BATCH)')
    expect(service).toContain('await resolveProjectEdges(')
    expect(service).toContain('await resolveEdgesAfterRefresh(root, path)')
    // 补全的 import 解析同样复用一次 resolver
    expect(service).toContain('const resolver = createImportResolver(allFiles)')
    expect(service).toContain('resolver.resolve(imp, lang, path)')
  })

  it('DB：target_symbol_id 列 + 旧库 ALTER 迁移 + 索引 + 边查询读写函数', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('target_symbol_id INTEGER REFERENCES code_index_symbols(id) ON DELETE SET NULL')
    expect(db).toContain('ALTER TABLE code_index_edges ADD COLUMN target_symbol_id')
    expect(db).toContain('idx_code_index_edges_target_symbol')
    const store = read('src/main/storage/code-symbols.db.ts')
    for (const fn of ['listFileEdgeRows', 'listEdgeOwnerPathsByTargetNames', 'setEdgeTargets', 'lookupSymbolIdsByName']) {
      expect(store).toContain(`export function ${fn}`)
    }
    // 图查询带目标 join 与解析字段
    expect(store).toContain('LEFT JOIN code_index_symbols ts ON e.target_symbol_id = ts.id')
    expect(store).toContain('resolved: r.target_symbol_id != null')
  })

  it('图查询结果/文本/卡片：resolved + target 字段与目标列', () => {
    const types = read('src/shared/types/code-graph.ts')
    expect(types).toContain('resolved: boolean')
    expect(types).toContain('targetPath: string | null')
    expect(types).toContain('targetLine: number | null')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('resolved: row.resolved')
    expect(service).toContain('targetPath: row.targetPath')
    // callees 解析后报目标 kind/container（不再是调用者上下文）
    expect(service).toContain('row.resolved ? (row.targetKind')
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    expect(executor).toContain(' -> ${row.targetPath}:${row.targetLine ?? 0}')
    expect(executor).toContain('target: row.resolved && row.targetPath')
    expect(executor).toContain("tCurrent('uiSurface.columnTarget')")
    const surfaces = read('src/renderer/src/agent/executors/ui-surfaces.ts')
    expect(surfaces).toContain(`{ key: 'target', label: input.labels.target, kind: 'text' }`)
    expect(surfaces).toContain(`clipCell(r.target ?? '')`)
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    expect(zh).toContain("columnTarget: '目标'")
    expect(en).toContain("columnTarget: 'Target'")
  })
})

// ── 第六刀：TS 语义补全 + 内存 overlay ──

describe('code-index 第六刀：TS 语义补全', () => {
  it('ts-service：内存 overlay 进 LS host 四方法 + tsCompletion 导出', () => {
    const tsService = read('src/main/code-index/ts-service.ts')
    expect(tsService).toContain('setOverlay(path: string, text: string): void')
    expect(tsService).toContain('const isOverlay = (f: string)')
    // host 的四条读路径都先看 overlay（版本/快照/读文件/存在性）
    expect(tsService).toContain('if (isOverlay(f)) return `overlay:${overlayVersion}`')
    expect(tsService).toContain('if (isOverlay(f)) return ts.ScriptSnapshot.fromString(overlayText)')
    expect(tsService).toContain('if (isOverlay(p)) return overlayText')
    expect(tsService).toContain('fileExists: (p) => isOverlay(p) || existsSync(p)')
    expect(tsService).toContain('scriptFiles.add(normalized)')
    expect(tsService).toContain('getScriptFileNames: () => [...scriptFiles]')
    expect(tsService).toContain('export function tsCompletionWith')
    expect(tsService).toContain('export function tsCompletion(')
    expect(tsService).toContain('export function tsCompletionInfoWith')
    expect(tsService).toContain('export function tsCompletionInfo(')
    expect(tsService).toContain('e.ls.getCompletionEntryDetails(')
    expect(tsService).toContain('getCompletionsAtPosition(path, offset')
    expect(tsService).toContain('clearOverlay')
    expect(tsService).toContain('e.clearOverlay()')
    expect(tsService).toContain('includeCompletionsWithInsertText: true')
    // 不直接依赖 DB（vitest 可直测）
    expect(tsService).not.toContain('storage/code-symbols.db')
  })

  it('service：getCompletions TS 语义优先 + 非 TS 语法/索引回落、text overlay 必传、kind 归一化与封顶', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('export function getCompletions(')
    const compStart = service.indexOf('export function getCompletions(')
    const compBody = service.slice(compStart, service.indexOf('export function forgetProjectIndex'))
    expect(compBody).toContain("lang === 'typescript' || lang === 'tsx' || lang === 'javascript'")
    expect(compBody).toContain('tsCompletion(r, path, offset, fileText)')
    expect(compBody).toContain("result.source = 'semantic'")
    expect(compBody).toContain("result.source = 'syntax'")
    expect(compBody).toContain('collectSyntaxCompletions(r, path, lang, fileText, offset, prefix)')
    expect(compBody).toContain('filterTsCompletions(raw, prefix)')
    expect(compBody).toContain('lineColToOffset(computeLineStarts(fileText), line, col)')
    expect(service).toContain('function filterTsCompletions')
    expect(service).toContain('isSubsequence(nameLower, lower)')
    expect(service).toContain('export function getCompletionInfo(')
    expect(service).toContain('tsCompletionInfo(normalizeRoot(root), path, offset, name, fileText, source, data)')
    expect(compBody).toContain('TS_COMPLETION_KIND[item.kind]')
    expect(service).toContain('const MAX_COMPLETIONS = 200')
    expect(service).toContain('return items.slice(0, MAX_COMPLETIONS)')
    // 语法/索引回落四层：当前文件声明 + import 解析索引文件 + 文档词 + 项目前缀
    const fallbackStart = service.indexOf('function collectSyntaxCompletions(')
    const fallbackBody = service.slice(fallbackStart, service.indexOf('export function getCompletions('))
    expect(fallbackBody).toContain('createImportResolver(allFiles)')
    expect(fallbackBody).toContain('resolver.resolve(imp, lang, path)')
    expect(fallbackBody).toContain('store.getFileSymbols(root, p)')
    expect(fallbackBody).toContain('collectDocumentWords(parsed)')
    expect(fallbackBody).toContain('store.searchSymbolsByPrefix(root, prefix, 300)')
    expect(fallbackBody).toContain('if (!prefix) return []')
    // 存储层新增前缀查询
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('export function searchSymbolsByPrefix')
    expect(store).toContain('n.name LIKE ? ESCAPE')
    expect(store).toContain('prefix.replace(/[\\\\%_]/g')
  })

  it('complete IPC 链（UI-only）：channel/handler/preload/bridge 四跳，且不进 host 缝', () => {
    const channels = read('src/shared/ipc-channels.ts')
    expect(channels).toContain("CODE_INDEX_COMPLETE: 'code-index:complete'")
    expect(channels).toContain("CODE_INDEX_COMPLETION_INFO: 'code-index:completion-info'")
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_COMPLETE')
    expect(handler).toContain('getCompletions(root, path, line, col, text)')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_COMPLETION_INFO')
    expect(handler).toContain('getCompletionInfo(root, path, line, col, name, text, source, data)')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('CODE_INDEX_COMPLETE')
    expect(preload).toContain('codeIndexComplete:')
    expect(preload).toContain('codeIndexCompletionInfo:')
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('codeIndexComplete:')
    expect(bridge).toContain('CompletionsResult')
    expect(bridge).toContain('codeIndexCompletionInfo:')
    expect(bridge).toContain('CompletionInfoResult')
    const types = read('src/shared/types/code-index.ts')
    expect(types).toContain('export interface CompletionItem')
    expect(types).toContain('export interface CompletionsResult')
    expect(types).toContain('export interface CompletionInfoResult')
    // 负扫：completion 是纯 UI 能力，不走 agent host 缝（不扩 HOST_METHOD_KEYS）
    const hostKeys = read('src/renderer/src/agent/host/types.ts')
    expect(hostKeys).not.toContain('codeIndexComplete')
    expect(hostKeys).not.toContain('codeIndexCompletionInfo')
  })

  it('渲染端 completion-extension：languageData 补全源 + IPC + validFor + 挂载', () => {
    const ext = read('src/renderer/src/components/preview/completion-extension.ts')
    expect(ext).toContain('EditorState.languageData.of')
    expect(ext).toContain('autocomplete: source')
    expect(ext).toContain('codeIndexComplete(workspaceDir, path, line.number, col, text)')
    expect(ext).toContain('!res.source || res.items.length === 0')
    expect(ext).toContain('java|py|go|rs|cpp')
    expect(ext).toContain('validFor')
    // 手感：boost 保序 + 选中项异步详情（TS）
    expect(ext).toContain('boost: total > 1')
    expect(ext).toContain('codeIndexCompletionInfo(')
    expect(ext).toContain('buildInfoDom')
    expect(ext).toContain('pm-completion-info')
    expect(ext).toContain('context.explicit')
    expect(ext).toContain("prevChar !== '.'")
    expect(ext).toContain('apply: item.insertText')
    // 组件不写盘/不发消息
    expect(ext).not.toContain('writeFile')
    expect(ext).not.toMatch(/sendMessage|sendToSession/)
    const editor = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    // Tab 在补全打开时接受当前项，否则缩进
    expect(editor).toContain('acceptCompletion(view) || indentMore(view)')
    expect(editor).toContain("import { completionExtension } from './completion-extension'")
    expect(editor).toContain('completionExtension({ path })')
  })
})

// ── 第七刀（2027-01-01）：resolved 证据收口 + code_index 范围参数与 references ──

describe('code-index 第七刀：resolved 证据收口 + code_index 范围参数', () => {
  it('边带 receiver：extract 落 ExtractedEdge.receiver、DDL 补列 + 旧库迁移清表、落库/读回都带', () => {
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).toContain('receiver?: string | null')
    expect(extract).toContain("edges.push({ src, target, kind: 'calls', line, receiver, arity })")
    expect(extract).toContain('function receiverOf(rawCallee: string)')
    // 构造调用恒为裸调用
    expect(extract).toContain('if (isNew) return { target: found, receiver: null, arity }')
    // 热循环不再 indexOf（calls×symbols² → calls×symbols）
    expect(extract).not.toContain('symbols.indexOf(s)')
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('ALTER TABLE code_index_edges ADD COLUMN receiver TEXT')
    // 补列成功 = 旧库：索引表整表清空让 receiver 长回来（mtime 快路径会跳过未动文件）
    expect(db).toContain(
      'DELETE FROM code_index_edges; DELETE FROM code_index_imports; DELETE FROM code_index_symbols; DELETE FROM code_index_names; DELETE FROM code_index_files;',
    )
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('INSERT INTO code_index_edges (file_id, src_id, kind, target_name, line, receiver, arity) VALUES (?, ?, ?, ?, ?, ?, ?)')
    expect(store).toContain('insertEdge.run(fileId, rowIds[e.src], e.kind, e.target, e.line, e.receiver ?? null, e.arity ?? null)')
    expect(store).toContain('e.receiver AS receiver')
  })

  it('解析器：裸调用才开 ①④ 弱证据（④ 只认顶层）；带接收者走 ⓪/②′/③′ 限定证据', () => {
    const service = read('src/main/code-index/service.ts')
    const start = service.indexOf('function resolveCall(')
    expect(start).toBeGreaterThan(-1)
    const body = service.slice(start, service.indexOf('/** extends/implements 边'))
    // 带接收者分支在裸调用路径之前
    expect(body.indexOf('if (edge.receiver != null)')).toBeGreaterThan(-1)
    expect(body.indexOf('if (edge.receiver != null)')).toBeLessThan(body.indexOf('// 裸调用'))
    // ⓪ this/self/cls/Self
    for (const needle of ["typescript: ['this']", "python: ['self', 'cls']", "rust: ['self', 'Self']", 'chainMember(own, name, src.containerId)']) {
      expect(service).toContain(needle)
    }
    // ②′ 具名容器 + 命名空间导入回落
    expect(body).toContain('pickSameFileSymbol(own.byName.get(edge.receiver))')
    expect(body).toContain('importCandidates(root, imports, edge.receiver, true, lang, path, caches)')
    expect(body).toContain('for (const m of fileIndex(root, f, caches).byName.get(name) ?? []) if (m.containerId === -1) tops.add(m.id)')
    // ③′ 容器名必须是本文件的导入简单名或同文件声明
    expect(body).toContain('own.byName.has(cname) || imports.some((i) => i.name === cname)')
    // ④ 顶层门：仅裸调用路径调用 lookupSymbolIdsByName(…, true)；①②③ 的裸调用候选同样只认顶层
    expect(body).toContain('projectNameRows(root, name, true, caches)')
    expect(service).toContain('return store.lookupSymbolIdsByName(root, name, topLevelOnly)')
    expect(body).toContain('pickTopLevelSameFile(own.byName.get(name))')
    expect(body.match(/\.filter\(topLevelCandidate\)/g)?.length).toBe(2)
    expect(body).not.toMatch(/^\s*const same = pickSameFileSymbol\(own\.byName\.get\(name\)\)/m)
    // 继承边维持全量口径（不限顶层、不看接收者）
    const typeBody = service.slice(service.indexOf('function resolveType('), service.indexOf('/** 动态派发边'))
    expect(typeBody).toContain('projectNameRows(root, name, false, caches)')
    expect(typeBody).not.toContain('receiver')
    // 截断判定多取一行
    expect(service).toContain('rows = store.lookupCallersByName(r, symbol, CAP + 1, opts)')
    expect(service).toContain('result.truncated = rows.length > CAP')
    expect(service).not.toMatch(/^\s*result\.truncated = rows\.length >= CAP/m)
  })

  it('store：三个图查询接 GraphQueryOpts（container/include/exclude/unique），glob 在 LIMIT 之前过滤', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('export interface GraphQueryOpts')
    expect(store).toContain("import { globToSqlList } from '../code-index/path-glob'")
    expect(store).toContain('function graphScopeSql(projectRoot: string, opts: GraphQueryOpts)')
    expect(store.match(/opts: GraphQueryOpts = \{\}/g)?.length).toBe(3)
    expect(store).toContain("const relExpr = `substr(replace(lower(f.path), char(92), '/'), length(?) + 2)`")
    // callers：未解析行保留作候选、解析到别的容器的行排除
    expect(store).toContain("'AND (ts.id IS NULL OR tcn.name = ?)'")
    // callees：容器限定落在调用者符号上
    expect(store).toContain("'AND cn2.name = ?'")
    // hierarchy：X 一侧符号的容器；未解析的 incoming 保留
    expect(store).toContain("'AND (CASE WHEN sn.name = ? THEN cn.name ELSE tcn.name END = ? OR (sn.name <> ? AND ts.id IS NULL))'")
    // unique 折叠：按目标分组、行号零填充让 MIN 落在真正最早的调用点
    expect(store).toContain('GROUP BY e.target_name, e.target_symbol_id')
    expect(store).toContain("MIN(f.path || ':' || printf('%06d', e.line)) AS first_site")
    expect(store).toContain('COUNT(*) AS count')
    // ④ 顶层门的 store 侧
    expect(store).toContain('lookupSymbolIdsByName(projectRoot: string, name: string, topLevelOnly = false)')
    expect(store).toContain('AND s.container_id IS NULL')
    // 纯 glob 模块无 fs/DB
    const glob = read('src/main/code-index/path-glob.ts')
    expect(glob).not.toMatch(/readFileSync|getDb|from 'node:fs'|storage\//)
    expect(glob).toContain('export function globToSql')
    expect(glob).toContain('export function globToSqlList')
    expect(glob).toContain('export function rootRelativePath')
    expect(glob).toContain('export function matchesGlobs')
  })

  it('code_index 工具面：schema 参数 + 手册覆盖边界 + executor 严格 action/诚实 notes', () => {
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    const def = tools.slice(tools.indexOf("name: 'code_index'"), tools.indexOf('// ── find'))
    for (const prop of ['container:', 'include:', 'exclude:', 'unique:', 'depth:']) expect(def).toContain(prop)
    expect(def).toContain("'callers', 'callees', 'hierarchy', 'references', 'impact', 'explore', 'modules'")
    const manual = read('src/renderer/src/tools/tool-instructions.ts')
    const md = manual.slice(manual.indexOf('code_index: `## code_index'), manual.indexOf('search: `## search'))
    // 手册是模板字面量，源码里的反引号是转义形态
    expect(md).toContain('\\`references\\` = every use')
    expect(md).toContain('\\`container\\`')
    expect(md).toContain('\\`include\\`/\\`exclude\\`')
    expect(md).toContain('\\`unique: true\\`')
    // 第八刀手册：impact BFS + explore 一次给源码 + 动态派发边覆盖边界
    expect(md).toContain('\\`impact\\` = transitive dependents')
    expect(md).toContain('\\`explore\\`')
    expect(md).toContain('dynamic dispatch')
    expect(md).toContain('plain value passes outside those slots are NOT edges')
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    const ex = executor.slice(executor.indexOf("if (t.name === 'code_index')"), executor.indexOf('// ── list_dir'))
    // 非法 action 报错而不是静默当 callers
    expect(ex).toContain('must be one of callers | callees | hierarchy | references | impact | explore | modules')
    expect(ex).not.toContain("? (raw.action as 'callees' | 'hierarchy') : 'callers'")
    // 参数透传（含 depth）
    expect(ex).toContain('const graphInput: CodeGraphInput = {')
    expect(ex).toContain("action === 'impact' && typeof raw.depth === 'number'")
    expect(ex).toContain('getHost().codeIndexGraph(ws, graphInput)')
    expect(ex).toContain('getHost().codeIndexGraph(root, graphInput)')
    // 诚实 notes：error 状态 / 覆盖边界 / 未验证候选 / 可执行的截断提示
    expect(ex).toContain("'[workspace index failed to build — rows may be missing entirely; fall back to search]'")
    expect(ex).toContain('Edge coverage: call expressions')
    expect(ex).toContain('are name-level candidates without a bound target')
    expect(ex).toContain("'[truncated at the row cap — narrow with include/exclude globs, a container qualifier, or a more specific symbol]'")
    expect(ex).not.toContain('narrow with a more specific symbol]')
    expect(ex).toContain("tCurrent('uiSurface.graphTruncatedCallout'")
    expect(ex).toContain("tCurrent('uiSurface.graphUnverifiedCallout'")
    // impact 行带层级（文本 + 卡片）
    expect(ex).toContain('row.depth != null ? `d${row.depth} `')
    // explore：源码块 + 路径 + 依赖面，走 read 同档 token 预算；默认源码文本，
    // 摘要模式/多符号候选组另有表格卡（descriptor 作为第六参）
    expect(ex).toContain("action === 'explore'")
    expect(ex).toContain('Links among shown symbols')
    expect(ex).toContain("'Dependents:'")
    expect(ex).toContain('MAX_READ_RESULT_TOKENS')
    expect(ex).toContain('this.addToolResult(t.id, text, false, undefined, MAX_READ_RESULT_TOKENS, surface?.descriptor)')
    // search 的「加 include/exclude」文案不再借给 code_index 的截断卡
    expect(ex).not.toContain("tCurrent('uiSurface.truncatedCallout'")
    // IPC 三跳共用契约类型
    expect(read('src/main/ipc/code-index.handler.ts')).toContain('input: CodeGraphInput')
    expect(read('src/preload/index.ts')).toContain("input: import('../shared/types/code-graph').CodeGraphInput")
    expect(read('src/shared/types/electron-bridge.ts')).toContain("input: import('./code-graph').CodeGraphInput")
  })

  it('references 动作：声明定位 → findReferences 于名字列；语义/语法档如实标注；歧义回候选清单', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("if (input.action === 'references') {")
    expect(service).toContain('referenceRows(r, symbol, container, include, exclude, result, graphCap)')
    expect(service).toContain('function nameColumnOnLine(')
    const rr = service.slice(service.indexOf('function referenceRows('), service.indexOf('export function getHover'))
    expect(rr).toContain('findReferences(root, d.path, d.line, col)')
    expect(rr).toContain("const precise = refs.source === 'semantic'")
    expect(rr).toContain('resolved: precise')
    expect(rr).toContain('result.ambiguous = decls.slice(')
    expect(rr).toContain('matchesGlobs(rootRelativePath(root, g.path), include, exclude)')
    // findReferences 两臂都报来源档位
    const fr = service.slice(service.indexOf('export function findReferences'), service.indexOf('export function queryCodeGraph'))
    expect(fr).toContain("source: 'semantic'")
    expect(fr).toContain("result.source = total > 0 ? 'syntax' : null")
    const types = read('src/shared/types/code-graph.ts')
    for (const needle of [
      "'references'",
      'container?: string',
      'include?: string',
      'exclude?: string',
      'unique?: boolean',
      'unresolved?: number',
      'precise?: boolean',
      'ambiguous?: CodeGraphDeclaration[]',
      'note?: string',
      'count: number',
    ]) {
      expect(types).toContain(needle)
    }
  })

  it('i18n 双语：code_index 专属的两条卡片 callout', () => {
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of ['graphTruncatedCallout:', 'graphUnverifiedCallout:']) {
      expect(zh).toContain(key)
      expect(en).toContain(key)
    }
    expect(zh).toContain('可用 include/exclude 或 container 缩小范围')
    expect(en).toContain('narrow with include/exclude or a container qualifier')
  })
})

// ── Java 刀（2027-01-01）：包感知类型解析 + 按声明类型解析接收者 ──

describe('code-index Java 刀：声明类型进索引 + Java 自己的名字查找规则', () => {
  it('提取器：字段/返回类型、形参、局部名、record 组件、静态/通配导入、边 arity 都落 Extracted*', () => {
    const extract = read('src/main/code-index/extract.ts')
    for (const needle of [
      'type?: string | null',
      'params?: string[] | null',
      'locals?: ExtractedLocal[] | null',
      'isStatic?: boolean',
      'arity?: number | null',
      'function javaTypeName(',
      'function javaTypeBefore(',
      'function javaLocals(',
      'function javaParams(',
      "case 'RecordDeclaration':",
      "const isStatic = children(node).some((c) => c.name === 'static')",
      "imports.push({ name: '*', source: fqn, line, isStatic })",
      "edges.push({ src, target, kind: 'calls', line, receiver, arity })",
      // 泛型方法的类型实参不是接收者；一跳链式保留原文
      "head = head.replace(/<[^<>]*>$/, '').replace(/\\?$/, '')",
      'const call = head.match(/^([A-Za-z_$][\\w$]*)\\.([A-Za-z_$][\\w$]*)\\([^()]*\\)$/)',
    ]) {
      expect(extract).toContain(needle)
    }
  })

  it('DB：四表新列 + 任一补列成功即清空重扫（与 receiver 共用 wipeCodeIndex）', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    for (const col of [
      'package_name TEXT',
      'type_name    TEXT',
      'params_json  TEXT',
      'locals_json  TEXT',
      'is_static INTEGER NOT NULL DEFAULT 0',
      'arity            INTEGER',
    ]) {
      expect(db).toContain(col)
    }
    for (const stmt of [
      'ALTER TABLE code_index_files ADD COLUMN package_name TEXT',
      'ALTER TABLE code_index_symbols ADD COLUMN type_name TEXT',
      'ALTER TABLE code_index_symbols ADD COLUMN params_json TEXT',
      'ALTER TABLE code_index_symbols ADD COLUMN locals_json TEXT',
      'ALTER TABLE code_index_imports ADD COLUMN is_static INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE code_index_edges ADD COLUMN arity INTEGER',
    ]) {
      expect(db).toContain(stmt)
    }
    expect(db).toContain('if (javaColumnsAdded) database.exec(wipeCodeIndex)')
    // 2 处 ALTER 升级 + 1 处注记 FTS 新表（2027-01-02 探索召回）
    expect(db.match(/database\.exec\(wipeCodeIndex\)/g)?.length).toBe(3)
  })

  it('store：落库/读回带新列；父类型边与跨文件符号查询', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('pkg: string | null = null,')
    expect(store).toContain('INSERT INTO code_index_files (project_root, path, lang, hash, size, mtime_ms, indexed_at, package_name)')
    expect(store).toContain(
      'INSERT INTO code_index_symbols (file_id, name_id, kind, line, col, end_line, container_id, signature, detail, type_name, params_json, locals_json)',
    )
    expect(store).toContain('INSERT INTO code_index_imports (file_id, name, source, line, is_static)')
    expect(store).toContain('INSERT INTO code_index_edges (file_id, src_id, kind, target_name, line, receiver, arity)')
    expect(store).toContain('insertImport.run(fileId, imp.name, imp.source, imp.line, imp.isStatic ? 1 : 0)')
    expect(store).toContain('insertEdge.run(fileId, rowIds[e.src], e.kind, e.target, e.line, e.receiver ?? null, e.arity ?? null)')
    for (const fn of ['listHierarchyBySrc', 'getSymbolsById', 'getFilePackage']) {
      // getFilePackage 已并入 getIndexedFile.packageName——不应再有独立函数
      expect(store.includes(`export function ${fn}`)).toBe(fn !== 'getFilePackage')
    }
    expect(store).toContain('packageName: row.package_name ?? null')
    expect(store).toContain('isStatic: (r.is_static ?? 0) === 1')
    expect(store).toContain('arity: r.arity ?? null')
    expect(store).toContain("e.kind IN ('extends','implements') AND e.src_id IN")
  })

  it('resolve.ts：Java FQN 落空时退一段（嵌套类导入 / 静态导入落外部类或所在类）', () => {
    const resolveMod = read('src/main/code-index/resolve.ts')
    expect(resolveMod).toContain('if (direct.length > 0 || segments.length < 3) return direct')
    expect(resolveMod).toContain("return suffixMatchFiles(ctx, [`${segments.slice(0, -1).join('/')}.java`])")
  })

  it('service：Java 臂整体委托 java-resolve，不再回落名字级弱证据；indexOne 落包名；世界走缓存', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toMatch(/import \{[^}]*resolveJavaCall[^}]*resolveJavaType[^}]*\} from '\.\/java-resolve'/)
    const callStart = service.indexOf('function resolveCall(')
    const callBody = service.slice(callStart, service.indexOf('/** extends/implements 边'))
    expect(callBody.indexOf("if (lang === 'java') return resolveJavaCall(javaWorld(root, caches), path, edge)?.id ?? null")).toBeGreaterThan(-1)
    expect(callBody.indexOf("if (lang === 'java') return resolveJavaCall(")).toBeLessThan(callBody.indexOf('if (!lang) return pickSameFileSymbol'))
    const typeBody = service.slice(service.indexOf('function resolveType('), service.indexOf('function computeEdgeUpdates'))
    expect(typeBody.indexOf("if (lang === 'java') return resolveJavaType(javaWorld(root, caches), path, name)?.id ?? null")).toBeGreaterThan(-1)
    // 裸调用的 ③/④ 层只对非 Java 生效：Java 臂在它们之前早返回
    expect(callBody.indexOf("if (lang === 'java') return resolveJavaCall(")).toBeLessThan(callBody.indexOf('// ④ 全项目唯一同名**顶层**符号兜底'))
    expect(service).toContain('parsed.extract.imports, parsed.extract.edges, parsed.extract.package)')
    expect(service).toContain('function javaWorld(root: string, caches: EdgeResolveCaches): JrWorld')
    for (const needle of [
      "caches.resolver.resolve({ name: imp.name, source: imp.source }, 'java', from)",
      'store.getFileImports(root, p)',
      'store.listHierarchyBySrc(root, [id])',
      'store.getSymbolsById(root, [id])[0] ?? null',
      'caches.allFiles.filter((f) => re.test(f))',
    ]) {
      expect(service).toContain(needle)
    }
    // fileIndex 记 indexed + pkg，符号行带所在文件
    expect(service).toContain('idx = { indexed: rec != null, pkg: rec?.packageName ?? null, byName: new Map(), byId: new Map() }')
    expect(service).toContain('const row: FileSymbolRow = { ...sym, file: path }')
  })

  it('service：Java 跳转/hover 接入 java-resolve（当前文本 overlay + 同源调用裁决 + 类型假阳性回落抑制）', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function javaQueryOverlay(')
    expect(service).toContain('const JAVA_OVERLAY_ID_BASE = 2 ** 40')
    expect(service).toContain('file: (p) => (p === path ? overlayFile : base.file(p))')
    expect(service).toContain('imports: (p) => (p === path ? overlayImports : base.imports(p))')
    expect(service).toContain('if (!overlayOrig.has(id)) return base.supertypes(id)')
    expect(service).toContain('function resolveJavaDefinitionLive(')
    expect(service).toContain('const call = callSiteAt(parsed.tree, text, offset)')
    expect(service).toContain('const srcId = JAVA_OVERLAY_ID_BASE + srcIdx')
    expect(service).toContain('resolveJavaCall(world, path, {')
    expect(service).toContain('const ctor = javaMember(world, target, word, call.arity)')
    expect(service).toContain('const type = resolveJavaType(world, path, word)')
    expect(service).toContain('suppressTypeFallback: true')
    expect(service).toContain('const filtered =')
    expect(service).toContain("c.kind !== 'class' && c.kind !== 'interface' && c.kind !== 'enum' && c.kind !== 'type'")
    expect(service).toContain('refineJavaCandidates(text, offset, word, candidates')
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).toContain('export function callSiteAt(')
    expect(extract).toContain('if (CALL_NODE_NAMES.has(node.name) && node.from <= offset && offset <= node.to)')
  })

  it('service：边解析两趟——类型边整体落库之后才算调用边（Java 调用裁决沿父类型边上溯，读的是已落库的 target_symbol_id）', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("type EdgePhase = 'types' | 'calls'")
    const computeBody = service.slice(service.indexOf('function computeEdgeUpdates'), service.indexOf('async function resolveEdgesForPaths'))
    expect(computeBody).toContain('allEdges = store.listFileEdgeRows(root, path)')
    expect(computeBody).toContain("const edges = allEdges.filter((e) => (phase === 'calls' ? isCallFamilyKind(e.kind) : !isCallFamilyKind(e.kind)))")
    const loopStart = service.indexOf("for (const phase of ['types', 'calls'] as const)")
    expect(loopStart).toBeGreaterThan(-1)
    const loopBody = service.slice(loopStart, service.indexOf('/** 全项目重解析'))
    // 类型趟在前；每趟在循环体内 flush——进调用趟之前类型边已全部落库
    expect(loopBody).toContain('for (const p of paths) {\n      updates.push(...computeEdgeUpdates(root, p, caches, phase))')
    expect(loopBody.indexOf('if (updates.length > 0) store.setEdgeTargets(root, updates)')).toBeGreaterThan(loopBody.indexOf('for (const p of paths)'))
    expect(loopBody.match(/computeEdgeUpdates\(/g)?.length).toBe(1)
    // 单趟形态（循环外最后一次 flush）不允许回潮
    expect(service).not.toMatch(/\n {2}}\n {2}if \(updates\.length > 0\) store\.setEdgeTargets\(root, updates\)\n\}/)
  })
})

describe('code-index 第八刀：动态派发边 + impact BFS + explore', () => {
  it('extract：动态边种类 + 六语言回调实参 + TSX JSX 节点名（@lezer 形状钉）', () => {
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).toContain("kind: 'calls' | 'extends' | 'implements' | 'callback' | 'prop' | 'renders'")
    expect(extract).toContain('const CALLBACK_IDENT_NODES')
    for (const lang of ['ts:', 'java:', 'python:', 'go:', 'rust:', 'cpp:']) expect(extract).toContain(lang)
    expect(extract).toContain("edges.push({ src, target: t, kind: 'callback', line, receiver: null })")
    expect(extract).toContain('function collectTsDynamics(')
    expect(extract).toContain('function valueRefTarget(')
    // JSX 节点名来自真实转储——升级 @lezer/javascript 变了形状这里先红
    expect(extract).toContain("node.name === 'JSXOpenTag' || node.name === 'JSXSelfClosingTag'")
    expect(extract).toContain("c.name === 'JSXMemberExpression'")
    expect(extract).toContain("node.name === 'JSXAttribute'")
    expect(extract).toContain("c.name === 'JSXEscape'")
    expect(extract).toContain("if (/^[A-Z_$]/.test(tag)) pushRef(c, 'renders', tag, null)")
    // 非简单形态（调用结果/下标/三元/可选链）不猜
    expect(extract).toContain("if (t.includes('?.') || t.length > 120) return null")
  })

  it('store：动态边进图门（未解析不进查询）+ impact 入边 + explore 检索/边/计数', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain("const CALL_EDGE_KINDS_SQL = `(e.kind = 'calls' OR (e.kind IN ('callback','prop','renders') AND e.target_symbol_id IS NOT NULL))`")
    // callers/callees/计数多处同口径
    expect(store.match(/\$\{CALL_EDGE_KINDS_SQL\}/g)?.length).toBeGreaterThanOrEqual(4)
    for (const fn of [
      'export function listIncomingEdgesForImpact(',
      'export function searchSymbolsFuzzy(',
      'export function searchFilesByName(',
      'export function listTopLevelSymbolsOfFiles(',
      'export function listOutgoingEdgesForSymbols(',
      'export function countCallersByName(',
    ]) {
      expect(store).toContain(fn)
    }
    // impact：已解析目标 + 未解析名字级候选（只认 calls/extends/implements，动态边未解析是噪声）
    expect(store).toContain("e.target_symbol_id IN (${ids.map(() => '?').join(',')})")
    expect(store).toContain("e.target_symbol_id IS NULL AND e.semantic IN (0, 2) AND e.target_name IN (${names.map(() => '?').join(',')}) AND e.kind IN ('calls','extends','implements')")
    expect(store).toContain("WHEN e.kind = 'extends' THEN 'extended-by'")
    expect(store).toContain("WHEN e.kind = 'implements' THEN 'implemented-by'")
    // 模糊检索：LIKE 转义 + ASCII 小写
    expect(store).toContain("lower(n.name) LIKE ? ESCAPE '\\\\'")
    expect(store).toContain("lower(f.path) LIKE ? ESCAPE '\\\\'")
    // explore 行带 id/end_line（切片源码依赖）
    expect(store).toContain('id: number\n  name: string\n  kind: CodeSymbolKind\n  line: number\n  endLine: number | null')
  })

  it('service：动态边解析只认限定证据（无全项目唯一兜底）+ 调用族分趟', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function resolveValueRef(')
    const rv = service.slice(service.indexOf('function resolveValueRef('), service.indexOf('function isCallFamilyKind('))
    // 不开放 ④ 全项目唯一兜底（与 resolveCall 的关键差别）
    expect(rv).not.toContain('lookupSymbolIdsByName')
    expect(rv).toContain('pickTopLevelSameFile(own.byName.get(name))')
    expect(rv).toContain('importCandidates(root, imports, name, true, lang, path, caches)')
    expect(rv).toContain('importCandidates(root, imports, name, false, lang, path, caches)')
    expect(rv).toContain('SELF_RECEIVERS[lang]')
    expect(rv).toContain('if (nsFiles.size > 0)')
    expect(service).toContain("return kind === 'calls' || kind === 'callback' || kind === 'prop' || kind === 'renders'")
    expect(service).toContain('symbolId = resolveValueRef(root, path, lang, edge, own, imports, caches)')
  })

  it('service：impact 沿已解析边 BFS，depth 1–5 默认 2，未解析仅叶子，行带 depth', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('const IMPACT_DEFAULT_DEPTH = 2')
    expect(service).toContain('const IMPACT_MAX_DEPTH = 5')
    expect(service).toContain('function impactRows(')
    const body = service.slice(service.indexOf('function impactRows('), service.indexOf('// ── explore：'))
    expect(body).toContain('const depth = Math.max(1, Math.min(IMPACT_MAX_DEPTH, rawDepth))')
    expect(body).toContain('store.listIncomingEdgesForImpact(root, ids, names, scope, want)')
    // 名字未解析候选只在该名全项目唯一声明时纳入
    expect(body).toContain('if (store.lookupSymbolIdsByName(root, n).length === 1) names.push(n)')
    // 只沿已解析继续 next 层
    expect(body).toContain('if (e.resolved && !expanded.has(e.srcId))')
    expect(body).toContain('depth: level')
    expect(body).toContain('result.unresolved = rows.filter((row) => !row.resolved).length')
    expect(body).toContain('impact follows resolved edges (calls, callbacks, JSX props/renders, extends/implements)')
    const dispatch = service.slice(service.indexOf('export function queryCodeGraph('), service.indexOf('// ── impact / explore'))
    expect(dispatch).toContain("if (input.action === 'impact') {")
    expect(dispatch).toContain('impactRows(r, symbol, container, include, exclude, input.depth, result, graphCap)')
  })

  it('service：explore 一次给源码切片 + 符号间路径 + 依赖面，预算封顶如实截断', () => {
    const service = read('src/main/code-index/service.ts')
    for (const c of [
      'const EXPLORE_MAX_SYMBOLS = 20',
      'const EXPLORE_MAX_FILES = 12',
      'const EXPLORE_MAX_CHARS = 24_000',
      'const EXPLORE_PER_FILE_CHARS = 8_000',
      'const EXPLORE_PER_BLOCK_LINES = 300',
      'const EXPLORE_MAX_LINKS = 40',
      'const EXPLORE_MAX_DEPENDENTS = 12',
    ]) {
      expect(service).toContain(c)
    }
    expect(service).toContain('function exploreTokens(')
    expect(service).toContain('const EXPLORE_STOPWORDS')
    expect(service).toContain('function exploreRows(')
    const body = service.slice(service.indexOf('function exploreRows('), service.indexOf('export function getHover('))
    // 检索关键词匹配名 + 文件名补顶层符号 + 打分精确>前缀>子串
    expect(body).toContain('store.searchSymbolsFuzzy(root, t, 60)')
    expect(body).toContain('store.searchDocMatches(root, t, 50)')
    expect(body).toContain('store.searchFilesByName(root, t, 4)')
    expect(body).toContain('store.listTopLevelSymbolsOfFiles(root, [p], 8)')
    // 名字命中打分：精确 > 前缀 > 驼峰边界 > 子串（2027-01-02 探索召回刀）
    const scoring = service.slice(service.indexOf('function nameMatchScore('), service.indexOf('function exploreRows('))
    expect(scoring).toContain('if (low === token) return 200')
    expect(scoring).toContain('if (low.startsWith(token)) return 120')
    expect(scoring).toContain('if (camelBoundaryHit(name, low, token)) return 90')
    expect(scoring).toContain('return 60')
    expect(body).not.toContain('low === t ? 200 : low.startsWith(t) ? 120 : 60')
    // 邻居扩展（路径两端都在源码里）
    expect(body).toContain('store.listOutgoingEdgesForSymbols(root, chosenIdsForNeighbors)')
    expect(body).toContain('store.getSymbolsById(root, addIds)')
    // 源码现读磁盘（不看索引缓存）+ 重叠区间合并 + 字符/行预算
    expect(body).toContain("readFileSync(path, 'utf-8').split('\\n')")
    expect(body).toContain('if (last && rg.start <= last.end + 1)')
    expect(body).toContain('const budget = Math.min(EXPLORE_MAX_CHARS - charsUsed, EXPLORE_PER_FILE_CHARS - fileChars)')
    expect(body).toContain('let endLine = Math.min(m.end, m.start + EXPLORE_PER_BLOCK_LINES - 1)')
    // 路径只列两端都在命中集里；依赖面数+名
    expect(body).toContain('const toShown = e.targetSymbolId != null ? chosenIdSet.has(e.targetSymbolId) : nameSet.has(e.targetName)')
    expect(body).toContain('store.countCallersByName(root, row.name, scope)')
    expect(body).toContain('store.lookupCallersByName(root, row.name, 5, scope)')
    // 截断/空结果内的诚实 notes
    expect(body).toContain('output capped at ${EXPLORE_MAX_FILES} files / ${EXPLORE_MAX_SYMBOLS} symbols / ${EXPLORE_MAX_CHARS} chars')
    expect(body).toContain('no edges were found among the shown symbols')
    const dispatch = service.slice(service.indexOf('export function queryCodeGraph('), service.indexOf('// ── impact / explore'))
    expect(dispatch).toContain("if (input.action === 'explore') return exploreRows(r, symbol, container, include, exclude, includeSource, brief, result)")
  })

  it('契约类型 + executor 的 explore/impact 输出接线', () => {
    const types = read('src/shared/types/code-graph.ts')
    expect(types).toContain("'callers' | 'callees' | 'hierarchy' | 'references' | 'impact' | 'explore' | 'modules'")
    expect(types).toContain('depth?: number')
    expect(types).toContain('export interface CodeGraphExplore')
    expect(types).toContain('export interface CodeGraphExploreFile')
    expect(types).toContain('export interface CodeGraphExploreLink')
    expect(types).toContain('export interface CodeGraphExploreDependent')
    expect(types).toContain('explore?: CodeGraphExplore')
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    const ex = executor.slice(executor.indexOf("if (t.name === 'code_index')"), executor.indexOf('// ── list_dir'))
    expect(ex).toContain('explores: okParts.map((part) => part.explore)')
    expect(ex).toContain('const files = r.explores.flatMap((e) => e.files)')
    expect(ex).toContain('const links = r.explores.flatMap((e) => e.links)')
    expect(ex).toContain('const dependents = r.explores.flatMap((e) => e.dependents)')
    expect(ex).toContain('── ${f.path}:${b.startLine}-${b.endLine}')
    expect(ex).toContain('Links among shown symbols:')
    expect(ex).toContain('Dependents:')
  })
})

describe('code-index 进度可视化（2027-01-01：状态快照进度 + 页签条徽标）', () => {
  it('契约 + service：快照携带 filesTotal/filesDone，scanning 时给 scanPhase/currentFile', () => {
    const types = read('src/shared/types/code-index.ts')
    expect(types).toContain("export type CodeIndexScanPhase = 'walking' | 'scanning' | 'resolving'")
    expect(types).toContain('filesTotal?: number')
    expect(types).toContain('filesDone?: number')
    expect(types).toContain('scanPhase?: CodeIndexScanPhase')
    expect(types).toContain('currentFile?: string | null')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('filesTotal: number\n  filesDone: number\n  scanPhase?:')
    expect(service).toContain('filesTotal: st.filesTotal,')
    expect(service).toContain('filesDone: st.filesDone,')
    // 进度字段只在 scanning 时出现在快照里（ready/error 不冒充在扫）
    expect(service).toContain("...(st.status === 'scanning' ? { scanPhase: st.scanPhase ?? 'walking', currentFile: st.currentFile } : {})")
    // 三阶段：walking（枚举）→ scanning（逐文件）→ resolving（边解析）→ ready
    expect(service).toContain("st.scanPhase = 'walking'")
    expect(service).toContain("st.scanPhase = 'scanning'")
    expect(service).toContain("st.scanPhase = 'resolving'")
    expect(service).toContain('st.filesTotal = files.length')
    expect(service).toContain('st.currentFile = relative(root, cand.path)')
    expect(service).toContain("st.scanPhase = undefined\n  st.currentFile = null\n  st.status = 'ready'")
    // 失败也清进度字段
    expect(service).toContain("st.scanPhase = undefined\n      st.currentFile = null\n      st.error =")
  })

  it('后台任务条：status 轮询提到 hook，行模型只归一扫描/失败，旧工作区页签条不再挂徽标', () => {
    const hook = read('src/renderer/src/hooks/useCodeIndexTaskPolling.ts')
    expect(hook).toContain('codeIndexStatus')
    expect(hook).toContain('const SCAN_POLL_MS = 500')
    expect(hook).toContain('const IDLE_POLL_MS = 4000')
    expect(hook).toContain("ok.some((e) => e.status.state === 'scanning') ? SCAN_POLL_MS : IDLE_POLL_MS")
    expect(hook).toContain('setIndexTasks(indexTaskRowsFromStatuses(ok))')
    const model = read('src/renderer/src/components/chat/code-index-task-model.ts')
    expect(model).toContain("status.state === 'scanning'")
    expect(model).toContain("status.state === 'error'")
    expect(model).not.toContain("'partial'")
    expect(model).not.toContain('capReached')
    const strip = read('src/renderer/src/components/chat/BackgroundTasksStrip.tsx')
    expect(strip).toContain('data-pm-index-task={row.state}')
    expect(strip).toContain("t('codeIndex.taskKind')")
    expect(strip).not.toContain("t('codeIndex.indexPartial')")
    expect(strip).not.toContain("t('codeIndex.tooltipCap'")
    expect(strip).not.toContain("t('codeIndex.tooltipUnsupported'")
    expect(strip).toContain("t('codeIndex.indexingProgress', { done: row.filesDone ?? 0, total: row.filesTotal ?? 0 })")
    expect(strip).toContain("t('codeIndex.indexingDeps')")
    expect(strip).toContain("t('codeIndex.indexFailed')")
    expect(strip).toContain("t('codeIndex.tooltipCurrent', { file: row.currentFile })")
    expect(strip).toContain("t('codeIndex.tooltipError', { error: row.error ?? '' })")
    const tabStrip = read('src/renderer/src/components/workbench/WorkspaceTabStrip.tsx')
    expect(tabStrip).not.toContain('IndexStatusBadge')
    expect(tabStrip).not.toContain('indexRoots')
    const view = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('useCodeIndexTaskPolling(indexRoots)')
    expect(view).toContain('const hasIndexTasks = useBackgroundTasksStore((s) => s.indexTasks.length > 0)')
    expect(view).toContain('planStrip || awayFromBottom || hasBgTasks || hasIndexTasks || planApprovalBar')
    const store = read('src/renderer/src/stores/backgroundTasksStore.ts')
    expect(store).toContain('indexTasks: CodeIndexTaskRow[]')
    expect(store).toContain('setIndexTasks')
    // 不新增 IPC：只消费既有 status 通道
    const ipc = read('src/shared/ipc-channels.ts')
    expect(ipc).not.toContain('CODE_INDEX_PROGRESS')
    // i18n 双语齐套
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of ['taskKind', 'indexingProgress', 'indexingDeps', 'indexFailed', 'indexPartial', 'tooltipCap', 'tooltipUnsupported', 'tooltipOversize', 'tooltipDetailScanning', 'tooltipCurrent', 'tooltipError']) {
      expect(zh).toContain(`${key}:`)
      expect(en).toContain(`${key}:`)
    }
  })
})

// ── 刀一（2027-01-02）：TS 诊断 + 波浪线 + 问题条 ──

describe('code-index 诊断刀（2027-01-02）：TS 诊断 + 波浪线 + 问题条', () => {
  it('诊断 IPC 链（UI-only）：channel/handler/preload/bridge 四跳，且不进 host 缝', () => {
    const channels = read('src/shared/ipc-channels.ts')
    expect(channels).toContain("CODE_INDEX_DIAGNOSTICS: 'code-index:diagnostics'")
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_DIAGNOSTICS')
    expect(handler).toContain('getDiagnostics(root, path, text)')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('CODE_INDEX_DIAGNOSTICS')
    expect(preload).toContain('codeIndexDiagnostics:')
    const bridge = read('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('codeIndexDiagnostics:')
    expect(bridge).toContain('DiagnosticsResult')
    const hostKeys = read('src/renderer/src/agent/host/types.ts')
    expect(hostKeys).not.toContain('codeIndexDiagnostics')
  })

  it('ts-service：语法 + 语义诊断 + overlay 清理；service 归一化行列与诚实降级', () => {
    const tsService = read('src/main/code-index/ts-service.ts')
    expect(tsService).toContain('export function tsDiagnosticsWith')
    expect(tsService).toContain('export function tsDiagnostics(')
    expect(tsService).toContain('getSyntacticDiagnostics')
    expect(tsService).toContain('getSemanticDiagnostics')
    expect(tsService).toContain('flattenDiagnosticMessageText')
    expect(tsService).toContain('d.category === cat.Error')
    expect(tsService).toContain('if (hasOverlay) e.clearOverlay()')

    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('export function getDiagnostics(')
    expect(service).toContain('tsDiagnostics(normalizeRoot(root), path')
    expect(service).toContain("result.source = 'semantic'")
    expect(service).toContain('offsetToLineCol(starts, d.start')

    const types = read('src/shared/types/code-index.ts')
    expect(types).toContain('export interface DiagnosticItem')
    expect(types).toContain('export interface DiagnosticsResult')
  })

  it('渲染端：@codemirror/lint 依赖 + diagnostics 扩展挂载 + 状态栏问题条', () => {
    const pkg = read('package.json')
    expect(pkg).toContain('"@codemirror/lint"')
    const ext = read('src/renderer/src/components/preview/diagnostics-extension.ts')
    expect(ext).toContain("from '@codemirror/lint'")
    expect(ext).toContain('linter(source, { delay: LINT_DELAY_MS })')
    expect(ext).toContain('lintGutter()')
    expect(ext).toContain('codeIndexDiagnostics(workspaceDir, path, doc.toString())')
    expect(ext).toContain('reportPreviewCmDiagnostics(path')
    // 过期回包不写计数、不画波浪线
    expect(ext).toContain('if (!view.dom.isConnected || view.state.doc !== doc) return []')
    // 波浪线颜色走应用 token
    expect(ext).toContain('underline wavy var(--pm-error)')
    // 只读回落不跑诊断
    expect(ext).toContain('if (!opts.enabled || !isTsPath(path)) return []')
    expect(ext).not.toContain('writeFile')

    const editor = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    expect(editor).toContain("import { diagnosticsExtension } from './diagnostics-extension'")
    expect(editor).toContain('diagnosticsExtension({ path, enabled: !initialReadOnlyRef.current })')
    expect(editor).toContain('clearPreviewCmDiagnostics(')

    const seam = read('src/renderer/src/components/preview/preview-cm-seam.ts')
    expect(seam).toContain('export function reportPreviewCmDiagnostics')
    expect(seam).toContain('export function subscribePreviewCmDiagnostics')
    expect(seam).toContain('export function clearPreviewCmDiagnostics')

    const bar = read('src/renderer/src/components/preview/EditorStatusBar.tsx')
    expect(bar).toContain('subscribePreviewCmDiagnostics')
    expect(bar).toContain('getPreviewCmDiagnostics')
    expect(bar).toContain('data-pm-editor-problems')
    expect(bar).toContain('data-pm-editor-problems-panel')
    expect(bar).toContain('openInPreviewPane(activePath, { mode: \'line\', line: d.line })')
    expect(bar).toContain('statusProblemsErrors')
    expect(bar).toContain('problemsTitle')

    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of ['problemsTitle:', 'statusProblemsErrors:', 'statusProblemsWarnings:']) {
      expect(zh).toContain(key)
      expect(en).toContain(key)
    }
  })
})

// ── 探索召回刀（2027-01-02）：注释/签名 FTS + 中文/驼峰分词 + IDF 打分 ──

describe('code-index 探索召回刀（2027-01-02）：注记 FTS + 中文/驼峰分词 + IDF 打分', () => {
  it('schema：code_index_docs_fts（trigram + UNINDEXED）DDL + 首次建表清空重扫 + wipe 覆盖', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS code_index_docs_fts USING fts5(')
    expect(db).toContain("doc, signature, file_id UNINDEXED, project_root UNINDEXED, tokenize='trigram'")
    expect(db).toContain('const hadCodeDocsFts = Boolean(')
    expect(db).toContain("name = 'code_index_docs_fts'")
    expect(db).toContain('if (!hadCodeDocsFts) database.exec(wipeCodeIndex)')
    expect(db).toContain('DELETE FROM code_index_docs_fts;')
    // 清空语句在删 symbols/files 之前（先清影子表）
    expect(db.indexOf('DELETE FROM code_index_docs_fts;')).toBeLessThan(db.indexOf('DELETE FROM code_index_symbols;'))
  })

  it('extract：attachDocs 接线（extractFile 出口统一附加）+ 文本启发式不依赖 Lezer 节点名', () => {
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).toContain('doc?: string | null')
    expect(extract).toContain('function attachDocs(')
    expect(extract).toContain('function leadingComment(')
    expect(extract).toContain('function pythonDocstring(')
    expect(extract).toContain('function parseDocstringAt(')
    expect(extract).toContain('const DOC_MAX = 1000')
    // extractFile 出口统一挂 doc（六语言分支统一收口后再 attach）
    const entry = extract.slice(extract.indexOf('export function extractFile('), extract.indexOf('// ── 角色判定'))
    expect(entry).toContain('attachDocs(lang, text, result.symbols)')
    expect(entry).toContain('return result')
    // 装饰器/注解、块注释、python # 注释的跳过/识别
    expect(extract).toContain('function isDecoratorLine(')
    expect(extract).toContain("if (lang === 'rust') return trimmed.startsWith('#[')")
    expect(extract).toContain('function isCommentPrefixLine(')
    expect(extract).toContain('trimmed.endsWith(\'*/\')')
  })

  it('store：注记 FTS 落库（rowid = symbols 行 id）+ 删行/删项目同步 + 检索/计数函数', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('INSERT INTO code_index_docs_fts (rowid, doc, signature, file_id, project_root) VALUES (?, ?, ?, ?, ?)')
    expect(store).toContain('insertDoc.run(rowIds[i], doc, sig, fileId, projectRoot)')
    // 空 doc + 空签名不落行
    expect(store).toContain('if (!doc && !sig) continue')
    // 删除路径：单文件按 file_id 清；项目级删库文件（closeProjectIndexDb + rmSync）
    expect(store).toContain("DELETE FROM code_index_docs_fts WHERE file_id = ?")
    expect(store).toContain('closeProjectIndexDb(root)')
    expect(store).toContain('rmSync(join(dir, name)')
    // 检索：≥3 字符走 FTS MATCH（中英子串），短词回落 LIKE（trigram 不索引 <3 字符）
    expect(store).toContain('export function searchDocMatches(')
    expect(store).toContain('export interface DocMatchRow')
    expect(store).toContain('code_index_docs_fts MATCH ?')
    expect(store).toContain('if (t.length >= 3)')
    expect(store).toContain("lower(code_index_docs_fts.doc) LIKE ? ESCAPE")
    expect(store).toContain("lower(code_index_docs_fts.signature) LIKE ? ESCAPE")
    expect(store).toContain('doc AS doc')
    expect(store).toContain('...fuzzySymbolRow(r), doc: r.doc ?? null')
    expect(store).toContain('export function countDocMatches(')
    expect(store).toContain('export function countSymbolNameMatches(')
    expect(store).toContain('export function countSymbolsInProject(')
  })

  it('service：中文/驼峰分词 + token 权重 + IDF 慢词过滤 + 名字边界打分 + 多词覆盖加成', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function splitIdentifierParts(')
    expect(service).toContain("replace(/([a-z0-9])([A-Z])/g, '$1 $2')")
    expect(service).toContain('interface ExploreToken')
    expect(service).toContain('const EXPLORE_CJK_STOP')
    expect(service).toContain('const EXPLORE_MAX_TOKENS = 20')
    // 中文连续串 → 二元组（长度 2 直接整词）
    const tokensBody = service.slice(service.indexOf('function exploreTokens('), service.indexOf('function nameMatchScore('))
    expect(tokensBody).toContain('EXPLORE_ASCII_TOKEN_RE')
    expect(tokensBody).toContain('EXPLORE_CJK_RUN_RE')
    expect(tokensBody).toContain('if (run.length <= 2)')
    expect(tokensBody).toContain('run.slice(i, i + 2)')
    expect(tokensBody).toContain("if (parts.length > 1) for (const part of parts) push(part, 0.55)")
    expect(tokensBody).toContain('EXPLORE_CJK_STOP.has(low)')
    // 名字打分带驼峰边界档
    expect(service).toContain('function camelBoundaryHit(')
    expect(service).toContain("(/[a-z0-9]/.test(prev) && /[A-Z]/.test(at))")
    // exploreRows：注记命中 + IDF + 覆盖加成 + 无命中 token 跳过 COUNT
    const body = service.slice(service.indexOf('function exploreRows('), service.indexOf('export function getHover('))
    expect(body).toContain('store.searchDocMatches(root, t, 50)')
    expect(body).toContain('store.countSymbolsInProject(root)')
    expect(body).toContain('(nameHits.length > 0 ? store.countSymbolNameMatches(root, t) : 0)')
    expect(body).toContain('(docMatches.length > 0 ? store.countDocMatches(root, t) : 0)')
    expect(body).toContain('Math.log(1 + totalSymbols / (1 + df))')
    expect(body).toContain('Math.max(0.25, Math.min(3.5,')
    expect(body).toContain('if (nameHits.length === 0 && docMatches.length === 0 && filePaths.length === 0)')
    expect(body).toContain('(nameMatchScore(row.name, t) + kindBoost(row.kind)) * idf * tk.weight')
    expect(body).toContain("const sigHit = (row.signature ?? '').toLowerCase().includes(t)")
    expect(body).toContain("const docHit = (row.doc ?? '').toLowerCase().includes(t)")
    expect(body).toContain('const finalScore = (c: { row: store.FuzzySymbolRow; score: number; hits: Set<string> }): number =>')
    expect(body).toContain('c.score * (isTestPath(c.row.path) ? TEST_PATH_PENALTY : 1) * (1 + 0.3 * (c.hits.size - 1))')
    expect(body).toContain('finalScore(b) - finalScore(a)')
  })
})

// ── 刀二（2027-01-02）：格式化 / 重命名 / 快速修复 / 自动导入 ──

describe('code-index 刀二（2027-01-02）：格式化 / 重命名 / 快速修复 / 自动导入', () => {
  it('IPC 链四通道（UI-only）：channel/handler/preload/bridge + 不进 host 缝', () => {
    const channels = read('src/shared/ipc-channels.ts')
    expect(channels).toContain("CODE_INDEX_FORMAT: 'code-index:format'")
    expect(channels).toContain("CODE_INDEX_RENAME: 'code-index:rename'")
    expect(channels).toContain("CODE_INDEX_CODE_ACTIONS: 'code-index:code-actions'")
    expect(channels).toContain("CODE_INDEX_APPLY_EDITS: 'code-index:apply-edits'")
    const handler = read('src/main/ipc/code-index.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_FORMAT')
    expect(handler).toContain('formatDocument(root, path, text, formatOpts)')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_RENAME')
    expect(handler).toContain('renameSymbol(root, path, line, col, newName, text)')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_CODE_ACTIONS')
    expect(handler).toContain('getCodeActions(root, path, line, col, text)')
    expect(handler).toContain('IPC_CHANNELS.CODE_INDEX_APPLY_EDITS')
    expect(handler).toContain('svcApplyTextEdits(root, files)')
    const preload = read('src/preload/index.ts')
    for (const m of ['codeIndexFormat:', 'codeIndexRename:', 'codeIndexCodeActions:', 'codeIndexApplyEdits:']) expect(preload).toContain(m)
    const bridge = read('src/shared/types/electron-bridge.ts')
    for (const m of ['codeIndexFormat:', 'codeIndexRename:', 'codeIndexCodeActions:', 'codeIndexApplyEdits:']) expect(bridge).toContain(m)
    const hostKeys = read('src/renderer/src/agent/host/types.ts')
    for (const m of ['codeIndexFormat', 'codeIndexRename', 'codeIndexCodeActions', 'codeIndexApplyEdits']) expect(hostKeys).not.toContain(m)
  })

  it('apply-edits：纯换算在 shared、落盘走 isUnderRoot + svcWriteFile（不绕写路径）', () => {
    const apply = read('src/main/code-index/apply-edits.ts')
    expect(apply).toContain("import { applyTextEditsToText } from '../../shared/code-index/text-edits'")
    expect(apply).toContain('isUnderRoot(rootResolved, abs)')
    expect(apply).toContain('svcWriteFile({ filePath: abs, content: next })')
    expect(apply).not.toContain('writeFileSync')
    const shared = read('src/shared/code-index/text-edits.ts')
    expect(shared).toContain('export function applyTextEditsToText(')
    expect(shared).not.toMatch(/from 'node:|from '\.\.\/\.\.\/main/)
  })

  it('ts-service / service 刀二导出与跨文件分组', () => {
    const tsService = read('src/main/code-index/ts-service.ts')
    for (const needle of [
      'export function tsFormatWith',
      'export function tsFormat(',
      'export function tsRenameWith',
      'export function tsRename(',
      'export function tsCodeActionsWith',
      'export function tsCodeActions(',
      'includeCompletionsForModuleExports: true',
      'formatSettingsOf',
      'providePrefixAndSuffixTextForRename: true',
    ]) {
      expect(tsService).toContain(needle)
    }
    const service = read('src/main/code-index/service.ts')
    for (const needle of ['export function formatDocument(', 'export function renameSymbol(', 'export function getCodeActions(', 'function groupTsChanges(', 'function toTextEdit(', 'result.imports = files']) {
      expect(service).toContain(needle)
    }
    const types = read('src/shared/types/code-index.ts')
    for (const needle of [
      'export interface TextEdit',
      'export interface TextEditFile',
      'export interface FormatResult',
      'export interface RenameResult',
      'export interface CodeActionItem',
      'export interface CodeActionsResult',
      'export interface ApplyEditsResult',
      'autoImport?: boolean',
    ]) {
      expect(types).toContain(needle)
    }
  })

  it('渲染端 text-edit-actions：三条命令 + 当前文件 dispatch + 其它文件 IPC + 挂载 + i18n', () => {
    const ext = read('src/renderer/src/components/preview/text-edit-actions.ts')
    for (const needle of [
      "key: 'Shift-Alt-f'",
      "key: 'F2'",
      "key: 'Mod-.'",
      'codeIndexFormat(',
      'codeIndexRename(',
      'codeIndexCodeActions(',
      'codeIndexApplyEdits(',
      'view.dispatch({ changes })',
      'textEditsToChanges(',
      'splitTextEditFiles(',
      'pm-rename-prompt',
      'pm-code-actions',
    ]) {
      expect(ext).toContain(needle)
    }
    expect(ext).not.toContain('writeFile(')
    const editor = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
    expect(editor).toContain("import { textEditActionsExtension } from './text-edit-actions'")
    expect(editor).toContain('textEditActionsExtension({ path, enabled: !initialReadOnlyRef.current })')
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of [
      'formatDone:',
      'formatNoEngine:',
      'renamePromptTitle:',
      'renameNoWord:',
      'renameDone:',
      'renameFailed:',
      'codeActionsTitle:',
      'codeActionsEmpty:',
      'quickFixApplied:',
      'editApplyFailed:',
    ]) {
      expect(zh).toContain(key)
      expect(en).toContain(key)
    }
  })

  it('渲染端 completion-extension：自动导入 apply + source/data 回传 + 偏移映射 + IPC 落盘', () => {
    const ext = read('src/renderer/src/components/preview/completion-extension.ts')
    for (const needle of [
      'item.autoImport',
      'item.source, item.data',
      'applyAutoImport',
      'shiftChangesForInsertion(',
      'splitTextEditFiles(',
      'codeIndexApplyEdits(',
      'apply: item.insertText',
    ]) {
      expect(ext).toContain(needle)
    }
  })
})

describe('code-index 新鲜度刀（2027-01-02）：项目根 fs.watch + 回声去重 + 大批升级全量扫', () => {
  it('watch.ts 模块：递归优先 + 非递归降级 + 过滤/去抖/批量阈值 + 关闭通知', () => {
    const watch = read('src/main/code-index/watch.ts')
    for (const needle of [
      "import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs'",
      'export const WATCH_DEBOUNCE_MS = 350',
      'export const WATCH_BULK_THRESHOLD = 40',
      'export function resolveWatchEvent(',
      'export function watchProjectRoot(',
      'watch(root, { recursive: true }, onEvent)',
      'watch(root, onEvent)',
      'recursive watch unavailable for',
      'isExcludedRelPath(raw)',
      "raw === '.gitignore'",
      'isRootGitignored(root, rel)',
      'batch.length >= bulkThreshold',
      "active.on('error'",
      'cb.onClosed?.()',
      'pendingBulk = true',
    ]) {
      expect(watch).toContain(needle)
    }
  })

  it('过滤原语同源：scanner 零同步 fs；根+嵌套 .gitignore 帧匹配共用 ignore-rules，watch 持 mtime 缓存', () => {
    const scanner = read('src/main/code-index/scanner.ts')
    expect(scanner).toContain('export function isExcludedRelPath(')
    expect(scanner).not.toMatch(/readdirSync|statSync|readFileSync/)
    expect(scanner).toContain("from './ignore-rules'")
    const rules = read('src/main/code-index/ignore-rules.ts')
    expect(rules).toContain('export function isIgnoredByFrames')
    expect(rules).toContain('export function makeIgnoreFrame')
    const watch = read('src/main/code-index/watch.ts')
    expect(watch).toContain("import { isExcludedRelPath, isUnderRoot } from './scanner'")
    expect(watch).toContain("from './ignore-rules'")
    expect(watch).toContain('export function isRootGitignored(')
    expect(watch).toContain('rootIgnoreCache')
    expect(watch).toContain('entry.mtimeMs !== st.mtimeMs')
    expect(watch).toContain("endsWith('/.gitignore')")
    expect(watch).toContain("isIgnoredByFrames(frames, parts.join('/'), isDir)")
  })

  it('service 接线：扫描起步挂 watcher、小批逐文件刷新、大批 startScan、forget 关闭', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("import { watchProjectRoot, type RootWatcherHandle } from './watch'")
    expect(service).toContain('const watchers = new Map<string, RootWatcherHandle>()')
    expect(service).toContain('const selfWriteAt = new Map<string, number>()')
    expect(service).toContain('const SELF_WRITE_ECHO_MS = 1500')
    expect(service).toContain('function ensureRootWatcher(root: string): void')
    expect(service).toContain('function closeRootWatcher(root: string): void')
    expect(service).toContain('function onExternalBatch(root: string, paths: string[]): void')
    expect(service).toContain('function onExternalBulk(root: string): void')
    // doScan 起步挂 watcher（先于 scanProject）
    const doScanIdx = service.indexOf('async function doScan(root: string): Promise<void>')
    expect(doScanIdx).toBeGreaterThan(0)
    const doScanHead = service.slice(doScanIdx, doScanIdx + 400)
    expect(doScanHead).toContain('ensureRootWatcher(root)')
    expect(doScanHead.indexOf('ensureRootWatcher(root)')).toBeLessThan(doScanHead.indexOf('await scanProject(root)'))
    // 小批：回声窗口跳过 + scheduleRefresh；扫描中置 dirtyDuringScan
    const batchBody = service.slice(service.indexOf('function onExternalBatch'), service.indexOf('function onExternalBulk'))
    expect(batchBody).toContain('if (st.status === \'scanning\')')
    expect(batchBody).toContain('st.dirtyDuringScan = true')
    expect(batchBody).toContain('now - seen < SELF_WRITE_ECHO_MS')
    expect(batchBody).toContain('scheduleBatchRefresh(root, effective)')
    expect(service).toContain('function scheduleBatchRefresh(root: string, paths: string[]): void')
    expect(service).toContain('async function refreshBatch(root: string, paths: string[]): Promise<void>')
    expect(service).toContain('await resolveEdgesAfterRefreshBatch(root, changedPaths)')
    // 大批：全量增量扫描
    const bulkBody = service.slice(service.indexOf('function onExternalBulk'), service.indexOf('function closeRootWatcher'))
    expect(bulkBody).toContain('startScan(root)')
    // 写钩子记 selfWriteAt 并复用 scheduleRefresh
    const noteBody = service.slice(service.indexOf('export function noteFileWrite'), service.indexOf('export function noteFileDeleted'))
    expect(noteBody).toContain('selfWriteAt.set(abs, Date.now())')
    expect(noteBody).toContain('scheduleRefresh(root, abs)')
    // forgetProjectIndex 先关 watcher 再删库、清回声记录
    const forgetStart = service.indexOf('export function forgetProjectIndex')
    const forgetBody = service.slice(forgetStart, forgetStart + 600)
    expect(forgetBody).toContain('closeRootWatcher(r)')
    expect(forgetBody.indexOf('closeRootWatcher(r)')).toBeLessThan(forgetBody.indexOf('store.deleteProjectIndex(r)'))
    expect(forgetBody).toContain('selfWriteAt.delete(p)')
    // 头注释不再声称无 watcher
    expect(service).not.toContain('无 watcher（fs.watch 只有 task-triggers 在用）')
  })
})

describe('code-index TS 语义边刀（2027-01-02 第三刀）：callers/callees/impact/explore 边语义裁决', () => {
  it('DB：semantic 列进 CREATE 与 ALTER 迁移（旧库默认 0 不清空重扫，wipe 仍三处）', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toMatch(/semantic\s+INTEGER NOT NULL DEFAULT 0/)
    expect(db).toContain('ALTER TABLE code_index_edges ADD COLUMN semantic INTEGER NOT NULL DEFAULT 0')
    expect(db).toContain('旧库补列默认 0，无需清空重扫')
    expect(db.match(/database\.exec\(wipeCodeIndex\)/g)?.length).toBe(3)
  })

  it('store：语义回填写回 semantic=1/2，语法写回清 0；查询侧收语义候选别名并排除权威 null', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    for (const needle of [
      'UPDATE code_index_edges SET target_symbol_id = ?, semantic = 0 WHERE rowid = ?',
      'export function setSemanticEdgeTargets(',
      'UPDATE code_index_edges SET target_symbol_id = ?, semantic = ? WHERE rowid = ?',
      'semantic?: 0 | 1 | 2',
      'export interface SemanticEdgeCandidate',
      "const SEMANTIC_CALL_KINDS_SQL = `e.kind IN ('calls','callback','prop','renders') AND e.semantic = 0`",
      'export function listUnsemanticCallEdgesByTargetName(',
      'export function listUnsemanticCallEdgesBySrcName(',
      'export function listUnsemanticCallEdgesBySrcIds(',
      'export function listUnsemanticIncomingCallEdges(',
      '(e.target_symbol_id IS NOT NULL AND tsn.name = ?)',
      'AND (e.semantic IN (0, 2) OR e.target_symbol_id IS NOT NULL)',
      'e.semantic IN (0, 2) AND e.target_name IN',
    ]) {
      expect(store).toContain(needle)
    }
  })

  it('ts-service：checker 批量裁决（声明目标 + local 标记 + 标识符 AST 定位）', () => {
    const ts = read('src/main/code-index/ts-service.ts')
    for (const needle of [
      'export interface TsDeclTarget',
      'local: boolean',
      'function declKindOf(',
      'function declNameOf(',
      'function declContainerOf(',
      'function declIsLocal(',
      'function identifierNodeAtOffset(',
      'export function tsResolveIdentifiersWith(',
      'export function tsResolveIdentifiers(',
      'checker.getSymbolAtLocation(node)',
      'ts.SymbolFlags.Alias',
      'checker.getAliasedSymbol(sym)',
      'local: declIsLocal(ts, decl)',
    ]) {
      expect(ts).toContain(needle)
    }
  })

  it('service：语义边裁决函数 + 四个图查询接线 + 三态语义标记（1/2/null 权威）', () => {
    const service = read('src/main/code-index/service.ts')
    for (const needle of [
      'tsResolveIdentifiers,',
      'type TsDeclTarget,',
      'const SEMANTIC_REFINE_CAP = 400',
      "const TS_SEMANTIC_LANGS = new Set<CodeIndexLang>(['typescript', 'tsx', 'javascript'])",
      'function locateCallOffsetsOnLine(',
      'function mapTsDeclTargetToSymbol(',
      'function refineSemanticEdges(',
      'store.listUnsemanticCallEdgesByTargetName(r, symbol, SEMANTIC_REFINE_CAP)',
      'store.listUnsemanticCallEdgesBySrcName(r, symbol, container || null, SEMANTIC_REFINE_CAP)',
      'store.listUnsemanticIncomingCallEdges(root, ids, frontierNames, SEMANTIC_REFINE_CAP)',
      'store.listUnsemanticCallEdgesBySrcIds(root, idsPre, SEMANTIC_REFINE_CAP)',
      'store.listUnsemanticIncomingCallEdges(root, idsPre, namesPre, SEMANTIC_REFINE_CAP)',
      'semantic: 2',
      'semantic: 1',
      "sawUnindexed && !sawUnmapped",
    ]) {
      expect(service).toContain(needle)
    }
    // callers/callees 在 ready 时才裁语义（扫描中别抢 program）
    const callersIdx = service.indexOf("if (input.action === 'callers')")
    expect(callersIdx).toBeGreaterThan(0)
    expect(service.slice(callersIdx, callersIdx + 500)).toContain('if (ready)')
  })

  it('工具说明：TS/JS 语义补强与「非 TS 仍是名字级」口径同步', () => {
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('**TS/JS semantic refinement**')
    expect(instructions).toContain('persist the bound targets')
    expect(instructions).toContain('**Name-level semantics outside TS**')
    expect(instructions).not.toContain('syntax-level symbol graph')
  })
})

describe('code-index explore 读台账刀（2027-01-02 第四刀）：explore 源码块回填 read-before-write', () => {
  it('协议：explore 文件带 totalLines；service 按 read 同口径（尾换行终止符）计算并下发', () => {
    const types = read('src/shared/types/code-graph.ts')
    expect(types).toContain('export interface CodeGraphExploreFile')
    expect(types).toContain('totalLines: number')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length")
    expect(service).toContain('symbols: syms.map((s) => s.name), totalLines, blocks')
  })

  it('executor：explore 输出前 await 回填台账（buildReadLedgerEntry + previous/ranges/totalLines）', () => {
    const ex = read('src/renderer/src/agent/tool-executors.ts')
    expect(ex).toContain('CodeGraphExploreFile')
    expect(ex).toContain('async noteExploreReads(files: CodeGraphExploreFile[]): Promise<void>')
    expect(ex).toContain('await this.noteExploreReads(files)')
    const helper = ex.slice(ex.indexOf('async noteExploreReads('), ex.indexOf('async noteCompactionReadPaths('))
    for (const needle of [
      'this.resolveWorkspacePath(f.path)',
      'this.readFilePaths.set(fp, buildReadLedgerEntry({',
      'previous: this.readFilePaths.get(fp)',
      'mtime: st.mtime',
      'size: st.size',
      'totalLines,',
      'ranges,',
      'offset: 1',
      'getFileStat(fp)',
      'best-effort ledger reconciliation',
    ]) {
      expect(helper).toContain(needle)
    }
    // 回填在结果交付前（模型下一回合拿到的就是已登记状态）
    const branch = ex.slice(ex.indexOf("if (action === 'explore')"), ex.indexOf('// 解析到的边带回目标声明位置'))
    expect(branch).toContain('await this.noteExploreReads(files)')
    expect(branch.indexOf('await this.noteExploreReads(files)')).toBeLessThan(branch.indexOf('this.addToolResult'))
  })

  it('工具说明：explore 展示区间登记进读门，整文件覆盖才授权 overwrite/multi', () => {
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('recorded in the read gate')
    expect(instructions).toContain('code_index explore')
    expect(instructions).toContain('whole-file overwrite')
    expect(instructions).toContain('still need a full read')
    expect(instructions).toContain('edits outside them or multi:true still require a full read')
  })
})


describe('code-index 使用遥测刀（2027-01-02 第六刀）：逐次查询落主库 + 聚合摘要', () => {
  it('schema：code_index_queries 表与双索引进项目库 DDL，不随索引 wipe 清空', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('CREATE TABLE IF NOT EXISTS code_index_queries (')
    for (const col of ['ts', 'project_root', 'action', 'index_state', 'total', 'unresolved', 'truncated', 'error', 'duration_ms']) {
      expect(db).toContain(col)
    }
    expect(db).toContain('idx_code_index_queries_ts')
    expect(db).toContain('idx_code_index_queries_root_ts')
    const wipe = db.slice(db.indexOf('const wipeCodeIndex'), db.indexOf('// 跨文件边解析'))
    expect(wipe).not.toContain('code_index_queries')
  })

  it('store：record（5000 行上限）/ list / summarize / delete 接线齐全', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain("from '../code-index/usage-summary'")
    expect(store).toContain('export function recordCodeIndexQuery(')
    expect(store).toContain('export function listCodeIndexQuerySamples(')
    expect(store).toContain('export function summarizeCodeIndexQueries(')
    expect(store).toContain('export function deleteCodeIndexQueries(')
    expect(store).toContain("'INSERT INTO code_index_queries")
    expect(store).toContain('row.m > 5000')
    expect(store).toContain('summarizeCodeIndexUsage(listCodeIndexQuerySamples(filter))')
    expect(store).toContain("'DELETE FROM code_index_queries WHERE project_root = ?'")
    const summary = read('src/main/code-index/usage-summary.ts')
    expect(summary).toContain('percentileNearestRank')
    expect(summary).toContain('export function summarizeCodeIndexUsage')
  })

  it('service：queryCodeGraph 外层 finally 记录样本（不改查询引擎），forget 删项目索引库连带清遥测', () => {
    const service = read('src/main/code-index/service.ts')
    const wrap = service.slice(service.indexOf('export function queryCodeGraph('), service.indexOf('function runCodeGraphQuery('))
    for (const needle of [
      'const t0 = Date.now()',
      'out = runCodeGraphQuery(r, input)',
      'finally {',
      'store.recordCodeIndexQuery({',
      'projectRoot: r',
      "action: String(input?.action ?? 'unknown')",
      'indexState: out?.indexState ?? getState(r).status',
      'total: out?.total ?? 0',
      'unresolved: out?.unresolved ?? 0',
      'truncated: out?.truncated === true',
      'error: out?.error ?? failure',
      'durationMs: Date.now() - t0',
      'usage telemetry write failed',
    ]) {
      expect(wrap).toContain(needle)
    }
    expect(wrap).toContain('try {')
    expect(service).toContain('function runCodeGraphQuery(r: string, input: CodeGraphInput): CodeGraphResult')
    const forget = service.slice(service.indexOf('export function forgetProjectIndex'))
    expect(forget).toContain('store.deleteProjectIndex(r)')
    expect(forget).not.toContain('deleteCodeIndexQueries')
  })
})

describe('code-index 规模与语言诚实刀（2027-01-02 第五刀）：嵌套 ignore + 跳过账本 + cap 披露', () => {
  it('scanner/ignore-rules：嵌套 .gitignore 帧 + 跳过分桶 + 未支持语言 + 可注入上限', () => {
    const scanner = read('src/main/code-index/scanner.ts')
    for (const needle of [
      'export const UNSUPPORTED_CODE_EXTS = new Set([',
      'export interface ScanSkipStats',
      'export interface ScanResult',
      'export interface ScanOptions',
      'maxFiles?: number',
      'maxFileBytes?: number',
      'unsupportedCodeFiles: number',
      'unsupportedCodeExts: ScanUnsupportedExt[]',
      'const nested = await readIgnoreFrame',
      "isIgnoredByFrames(frames, childRel, true)",
      'const rootFrame = await readIgnoreFrame(root',
      'unsupportedCodeCounts.set(ext',
      'capped: overflow || skipStats.capped > 0',
    ]) {
      expect(scanner).toContain(needle)
    }
    expect(scanner).not.toMatch(/readdirSync|statSync|readFileSync/)
    const rules = read('src/main/code-index/ignore-rules.ts')
    expect(rules).toContain('export function makeIgnoreFrame')
    expect(rules).toContain('export function isIgnoredByFrames')
    expect(rules).toContain('verdict.unignored')
  })

  it('service/contract：skipStats/cap/unsupported 进状态；ready 时 cap 才每查询附 note，空结果披露未支持语言', () => {
    const types = read('src/shared/types/code-index.ts')
    for (const needle of ['skipStats?:', 'capReached?:', 'unsupportedCodeFiles?:', 'unsupportedCodeExts?:']) {
      expect(types).toContain(needle)
    }
    const service = read('src/main/code-index/service.ts')
    for (const needle of [
      'skipStats: { ...st.skipStats }',
      'capReached: st.capReached',
      'unsupportedCodeFiles: st.unsupportedCodeFiles',
      'unsupportedCodeExts: st.unsupportedCodeExts.map',
      'st.capReached = capped',
      'st.unsupportedCodeFiles = unsupportedCodeFiles',
      'st.unsupportedCodeExts = unsupportedCodeExts',
      'function indexCoverageCaveat(root: string)',
      'workspace index hit the ${MAX_FILES}-file cap',
      'source file(s) in unsupported languages',
      'use search/read for them',
      'const caveat = indexCoverageCaveat(r)',
      'out.note = out.note ? `${out.note}\\n${extra}` : extra',
      'const extra = notes.join(\'\\n\')',
    ]) {
      expect(service).toContain(needle)
    }
  })

  it('watcher/tool/badge：跨层级 .gitignore 变动走 bulk；手册写明覆盖上限；就绪后不完整索引不再常驻后台任务条', () => {
    const watch = read('src/main/code-index/watch.ts')
    expect(watch).toContain("raw === '.gitignore' || raw.endsWith('/.gitignore')")
    expect(watch).toContain("rel === '.gitignore' || rel.endsWith('/.gitignore')")
    expect(watch).toContain("const bases = ['']")
    expect(watch).toContain("isIgnoredByFrames(frames, parts.join('/'), isDir)")
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('**Coverage limits**')
    expect(instructions).toContain('root/nested')
    expect(instructions).toContain('workspaces over 5000 files')
    expect(instructions).toContain('Other source languages')
    const model = read('src/renderer/src/components/chat/code-index-task-model.ts')
    expect(model).not.toContain('capReached')
    expect(model).not.toContain('unsupportedCodeFiles')
    expect(model).not.toContain('skipStats')
    const strip = read('src/renderer/src/components/chat/BackgroundTasksStrip.tsx')
    expect(strip).toContain('data-pm-index-task={row.state}')
    expect(strip).not.toContain('indexPartial')
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of ['indexPartial', 'tooltipCap', 'tooltipUnsupported', 'tooltipOversize']) {
      expect(zh).toContain(`${key}:`)
      expect(en).toContain(`${key}:`)
    }
  })
})

describe('code-index 体验优化刀（2027-01-02）：1MB 上限 / 锚定 glob / 测试降权 / 限定名 impact / 进度', () => {
  it('大文件上限 1MB：scanner 常量、查询 oversize caveat、手册与徽标文案同步', () => {
    const scanner = read('src/main/code-index/scanner.ts')
    expect(scanner).toContain('export const MAX_FILE_BYTES = 1024 * 1024')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("import { scanProject, isUnderRoot, MAX_FILES, MAX_FILE_BYTES, type ScanOversizeFile } from './scanner'")
    expect(service).toContain('source file(s) larger than ${maxMb} MB were not indexed')
    expect(service).toContain('callers/impact/explore may miss declarations or call sites inside them')
    expect(service).toContain('const maxMb = Math.round(MAX_FILE_BYTES / (1024 * 1024))')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('files over 1 MB')
    expect(instructions).not.toContain('files over 512 KB')
    expect(instructions).toContain('Every ready query note starts with a structured')
    expect(instructions).toContain('skipped oversized files are named with sizes')
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    expect(zh).toContain('超过 1MB 的文件未索引')
    expect(en).toContain('files over 1MB were not indexed')
  })

  it('glob 根锚定：store SQL 走根相对 substr、service 全部走 rootRelativePath；`**/` 零目录分支', () => {
    const glob = read('src/main/code-index/path-glob.ts')
    expect(glob).toContain("new RegExp(`^${re}$`, 'i')")
    expect(glob).toContain('export function rootRelativePath(')
    expect(glob).toContain('export function globToSqlList(')
    expect(glob).toContain("expand(at + 3, acc + pattern.slice(idx, at) + '*/')")
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('function graphScopeSql(projectRoot: string, opts: GraphQueryOpts)')
    expect(store).toContain("const relExpr = `substr(replace(lower(f.path), char(92), '/'), length(?) + 2)`")
    expect(store).toContain('globToSqlList(pattern)')
    expect(store.match(/graphScopeSql\(projectRoot, opts\)/g)?.length).toBe(5)
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('matchesGlobs(rootRelativePath(root, d.path), include, exclude)')
    expect(service).toContain('matchesGlobs(rootRelativePath(root, g.path), include, exclude)')
    expect(service).toContain('matchesGlobs(rootRelativePath(root, row.path), include, exclude)')
    expect(service).toContain('matchesGlobs(rootRelativePath(root, row.file), include, exclude)')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('anchored at the project root')
    expect(instructions).toContain('will NOT match')
  })

  it('explore 排序：测试文件降权 + 类名/容器加分 + 候选池放大；查询词不在名字里得 0 分', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("import { KIND_WEIGHT, isTestPath, rankSameFileSymbols, rankPoolByImport } from './rank'")
    expect(service).toContain('const TEST_PATH_PENALTY = 0.35')
    const body = service.slice(service.indexOf('function exploreRows('), service.indexOf('export function getHover('))
    expect(body).toContain('store.searchSymbolsFuzzy(root, t, 60)')
    expect(body).toContain('store.searchDocMatches(root, t, 50)')
    expect(body).toContain('c.score += best * 0.35')
    expect(body).toContain('c.row.containerName')
    expect(body).toContain('c.score * (isTestPath(c.row.path) ? TEST_PATH_PENALTY : 1) * (1 + 0.3 * (c.hits.size - 1))')
    const scoring = service.slice(service.indexOf('function nameMatchScore('), service.indexOf('function exploreRows('))
    expect(scoring).toContain('if (!low.includes(token)) return 0')
  })

  it('impact 支持 receiver.member 限定名；hierarchy 空结果区分「无关系」与「无声明」；scanning 附进度', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function splitQualifiedSymbol(')
    expect(service).toContain('function qualifierPathScore(')
    expect(service).toContain('let qualifiedFallback = false')
    expect(service).toContain('resolved qualified \\`${symbol}\\` via member')
    expect(service).toContain('let frontier: Array<{ id: number; name: string }> = [{ id: start.id, name: start.name }]')
    expect(service).toContain('has no indexed extends/implements relations')
    expect(service).toContain('no indexed declaration of \\`${symbol}\\`')
    expect(service).toContain("import { indexBuildingNote } from './progress-note'")
    expect(service).toContain('notes.push(indexBuildingNote(basename(r), st))')
    expect(service).toContain('workspace index finished building during this query')
    const exec = read('src/renderer/src/agent/tool-executors.ts')
    expect(exec).toContain("!exploreNotes.some((n) => n.includes('index still building'))")
    expect(exec).toContain("!notes.some((n) => n.includes('index still building'))")
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('receiver.member')
    expect(instructions).toContain('scanning 120/1783 files (7%)')
    expect(instructions).toContain('resolving cross-file edges for 1783 files')
  })
})


describe('code-index 体验优化二刀（2027-01-02）：coverage 结构化 / 0 结果三分 / callers 互校 / tests 开关 / include_source / 截断下一步', () => {
  it('coverage：有已索引计数+时间戳，超大文件样本带路径与大小', () => {
    const scanner = read('src/main/code-index/scanner.ts')
    expect(scanner).toContain('export interface ScanOversizeFile')
    expect(scanner).toContain('oversizeFiles: ScanOversizeFile[]')
    expect(scanner).toContain('if (oversizeFiles.length < MAX_OVERSIZE_SAMPLES) oversizeFiles.push({ path: childRel, size: st.size })')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function formatCoverageTime(')
    expect(service).toContain('function formatOversizeMb(')
    expect(service).toContain('`coverage: ${st.filesIndexed} files indexed · index updated ${formatCoverageTime(st.lastScanAt)}${notIndexed}`')
    expect(service).toContain('source file(s) in unsupported languages were not indexed')
    expect(service).not.toContain('if (empty && st.unsupportedCodeFiles > 0)')
    expect(service).toContain('${st.skipStats.oversize} source file(s) larger than ${maxMb} MB were not indexed${samples ? `: ${samples}${more}` : \'\'}')
    expect(service).toContain('st.oversizeFiles = oversizeFiles.map((f) => ({ ...f }))')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('starts with a structured')
    expect(instructions).toContain('skipped oversized files are named with sizes')
  })

  it('0 结果三分法 + callers↔references 风险自检', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('function indexedDeclarationSummary(')
    expect(service).toContain('no indexed ${input.action} rows were found')
    expect(service).toContain('no indexed declaration of ')
    expect(service).toContain('in the index — it may come from a dependency (not indexed), an unsupported language')
    expect(service).toContain('but has 0 references in indexed files')
    expect(service).toContain('is indexed (${declLoc}) but no dependents were found within ${depth} level(s)')
    expect(service).toContain('const risky = result.total === 0 || st.skipStats.oversize > 0 || st.capReached')
    expect(service).toContain('callers(${result.total}) < references(${refRows.length})')
    expect(service).toContain('some references may not be indexed as call edges')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('callers(n) < references(m)')
  })

  it('tests=false 开关、include_source 摘要层与工具参数/执行器接线', () => {
    const types = read('src/shared/types/code-graph.ts')
    expect(types).toContain('tests?: boolean')
    expect(types).toContain('include_source?: boolean')
    expect(types).toContain('export interface CodeGraphExploreSymbol')
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('const TEST_PATH_EXCLUDE_GLOBS = [')
    expect(service).toContain('if (input.tests === false) {')
    expect(service).toContain("'**/*.test.*',")
    expect(service).toContain('const includeSource = input.include_source !== false')
    expect(service).toContain('if (!includeSource) {')
    expect(service).toContain('result.explore = { files, links: finalLinks, dependents, ...(summarySymbols ? { symbols: summarySymbols } : {}) }')
    expect(service).toContain("'source blocks omitted (include_source=false) — pass include_source=true to return verbatim source'")
    expect(service).toContain("'brief mode: one concise location per hit, no source blocks — call explore without brief (or pass include_source=true) for verbatim source'")
    const exec = read('src/renderer/src/agent/tool-executors.ts')
    expect(exec).toContain('...(raw.tests === false ? { tests: false } : {}),')
    expect(exec).toContain("...(action === 'explore' && raw.include_source === false ? { include_source: false } : {}),")
    expect(exec).toContain('const summarySymbols = r.explores.flatMap((e) => e.symbols ?? [])')
    expect(exec).toContain("summary mode: include_source=false")
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    expect(tools).toContain('Set false to exclude test files (default true).')
    expect(tools).toContain('explore: false returns symbol summary without source (default true).')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('include_source: false')
    expect(instructions).toContain('tests: false')
  })

  it('explore 类名+方法名拆解、测试提示与截断下一步', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('c.score += 240')
    expect(service).toContain('interpreted query as container')
    expect(service).toContain('const testCandidateCount = ranked.filter((c) => isTestPath(c.row.path)).length')
    expect(service).toContain('test-file match(es) were down-ranked')
    expect(service).toContain('candidate symbol(s) matched, ${chosen.length} shown')
    expect(service).toContain('next try ${hints.join(\' or \')} (${restCount} more candidate(s); top unshown: ${rel}:${firstUnshown.row.line})')
    const instructions = read('src/renderer/src/tools/tool-instructions.ts')
    expect(instructions).toContain('decomposed into container + symbol')
    expect(instructions).toContain('When output is capped, the note reports total candidates')
  })
})


describe('code-index 索引加速刀（2027-01-02）：批量写/语句缓存/名字快照/回调门/无变更跳过', () => {
  it('store：prepared statement 缓存 + 批量事务 upsert + 全项目名字快照', () => {
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('const stmtCache = new WeakMap<object, Map<string, IndexStmt>>()')
    expect(store).toContain('function stmt(projectRoot: string, sql: string): IndexStmt')
    expect(store).toContain('export function upsertIndexedFiles(projectRoot: string, files: IndexedFileUpsert[]): void')
    expect(store).toContain('export function loadProjectSymbolNameIds(projectRoot: string): Map<string, ProjectNameIdIndex>')
    expect(store).toContain('export interface ProjectNameIdIndex')
    // 动态 SQL 的容器过滤改成两条静态语句，缓存才命中
    expect(store).toContain('AND s.container_id IS NULL')
  })

  it('DB：edges(file_id) 索引 + 非唯一二级索引清单可撤可建', () => {
    const db = read('src/main/storage/code-index-schema.ts')
    expect(db).toContain('export const CODE_INDEX_SECONDARY_INDEXES')
    expect(db).toContain("idx_code_index_edges_file")
    expect(db).toContain('CREATE INDEX IF NOT EXISTS idx_code_index_edges_file ON code_index_edges(file_id)')
    const store = read('src/main/storage/code-symbols.db.ts')
    expect(store).toContain('export function beginBulkCodeIndexWrite(projectRoot: string): void')
    expect(store).toContain('export function endBulkCodeIndexWrite(projectRoot: string): void')
  })

  it('service：首扫撤索引+批量提交、解析用名字快照、只写变化边、无变更跳过 resolve', () => {
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain('const SCAN_UPSERT_BATCH = 32')
    expect(service).toContain('const BULK_INDEX_DEFER_MIN_FILES = 64')
    expect(service).toContain('const EDGE_SNAPSHOT_MIN_FILES = 8')
    expect(service).toContain('const bulk = prev.size === 0 && files.length >= BULK_INDEX_DEFER_MIN_FILES')
    expect(service).toContain('if (bulk) store.beginBulkCodeIndexWrite(root)')
    expect(service).toContain('if (bulk) store.endBulkCodeIndexWrite(root)')
    expect(service).toContain('store.upsertIndexedFiles(root, pending.splice(0, pending.length))')
    expect(service).toContain('nameSnapshot: paths.length >= EDGE_SNAPSHOT_MIN_FILES ? store.loadProjectSymbolNameIds(root) : null')
    expect(service).toContain('function projectNameRows(')
    expect(service).toContain('if (edge.targetSymbolId === symbolId && edge.semantic === 0) continue')
    expect(service).toContain('const skipResolve = st.lastScanAt !== null && prev.size > 0 && changedCount === 0 && deletedCount === 0')
    expect(service).toContain('if (!skipResolve)')
    // watcher 小批合并成一次落库/一次解析
    expect(service).toContain('function scheduleBatchRefresh(root: string, paths: string[]): void')
    expect(service).toContain('async function refreshBatch(root: string, paths: string[]): Promise<void>')
  })

  it('extract/service：callback 候选门 + 可调用目标过滤', () => {
    const extract = read('src/main/code-index/extract.ts')
    expect(extract).toContain('function callbackGate(symbols: ExtractedSymbol[], imports: ExtractedImport[]): Set<string>')
    expect(extract).toContain('if (callbackAllowed && !callbackAllowed.has(t)) continue')
    expect(extract).toContain("case 'AmbientFunctionDeclaration':")
    const service = read('src/main/code-index/service.ts')
    expect(service).toContain("const CALLBACK_TARGET_KINDS = new Set(['function', 'method'])")
    expect(service).toContain('function isCallableSymbol(')
    expect(service).toContain("edge.kind === 'callback' && !isCallableSymbol(root, symbolId, caches)")
  })
})

describe('code-index Netty 反馈刀（2027-01-02）：group_by 聚合 / 多符号 explore / 模块图 / coverage 扩展名', () => {
  it('类型与工具面：group_by / groups / modules / explore groups 契约 + schema/手册/executor 接线', () => {
    const types = read('src/shared/types/code-graph.ts')
    for (const needle of [
      "export type CodeGraphGroupBy = 'file' | 'dir' | 'module'",
      'group_by?: CodeGraphGroupBy',
      'export interface CodeGraphGroup',
      'export interface CodeGraphModule',
      'export interface CodeGraphExploreGroup',
      'groups?: CodeGraphGroup[]',
      'modules?: CodeGraphModule[]',
      'groups?: CodeGraphExploreGroup[]',
    ]) {
      expect(types).toContain(needle)
    }
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    const def = tools.slice(tools.indexOf("name: 'code_index'"), tools.indexOf('// ── find'))
    expect(def).toContain('group_by:')
    expect(def).toContain("enum: ['file', 'dir', 'module']")
    expect(def).toContain('brief:')
    expect(def).toContain("required: ['action']")
    expect(def).toContain("'callers', 'callees', 'hierarchy', 'references', 'impact', 'explore', 'modules'")
    const manual = read('src/renderer/src/tools/tool-instructions.ts')
    const md = manual.slice(manual.indexOf('code_index: `## code_index'), manual.indexOf('search: `## search'))
    expect(md).toContain('**Aggregation**')
    expect(md).toContain('group_by: "file" | "dir" | "module"')
    expect(md).toContain('folded into the top 10 plus one merged')
    expect(md).toContain('\\`brief: true\\`')
    expect(md).toContain('zero rows during this window are NOT evidence')
    expect(md).toContain('\\`modules\\` = Maven pom.xml / Gradle build.gradle*')
    expect(md).toContain('Do not put a bag of independent symbol names in one explore')
    expect(md).toContain('unsupported-language files are always listed by extension count')
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    const ex = executor.slice(executor.indexOf("if (t.name === 'code_index')"), executor.indexOf('// ── list_dir'))
    expect(ex).toContain("raw.action === 'modules'")
    expect(ex).toContain('action !== \'modules\' && !symbol')
    expect(ex).toContain("...(groupBy ? { group_by: groupBy } : {})")
    expect(ex).toContain("...(action === 'explore' && raw.brief === true ? { brief: true } : {})")
    expect(ex).toContain('const rebuildingEmpty = anyScanning && lines.length === 0 && r.ambiguous.length === 0')
    expect(ex).toContain('⏳ index rebuilding — ${action} of')
    expect(ex).toContain("if (action === 'modules')")
    expect(ex).toContain('grouped by ${r.groupBy}')
    expect(ex).toContain('const exploreGroups = r.explores.flatMap((e) => e.groups ?? [])')
    expect(ex).toContain('## ${g.query} (${g.total} candidate(s))')
    expect(ex).toContain('(+${g.total - 1} more)')
  })

  it('service：聚合/模块/多符号实现与 coverage 恒披露未支持扩展名', () => {
    const service = read('src/main/code-index/service.ts')
    for (const needle of [
      'const GRAPH_GROUP_SCAN_CAP = 5000',
      'function applyGrouping(',
      'function moduleQueryRows(',
      'const groupBy = rawGroupBy as CodeGraphGroupBy | undefined',
      "if (input.action === 'modules') return moduleQueryRows(r, include, exclude, result)",
      'foldGroupBuckets(allGroups, GRAPH_GROUP_MAX_BUCKETS)',
      "const scanning = getState(r).status === 'scanning'",
      "if (!scanning && input.action === 'hierarchy' && result.total === 0)",
      "if (getState(root).status === 'scanning') return result",
    ]) {
      expect(service).toContain(needle)
    }
    expect(service).toContain('import { discoverModules, moduleKeyForPath } from \'./modules\'')
    expect(service).toContain('import { foldGroupBuckets, GRAPH_GROUP_MAX_BUCKETS } from \'./grouping\'')
    expect(service).toContain('function multiSymbolQueryNames(')
    expect(service).toContain('function exploreMultiSymbolRows(')
    expect(service).toContain('const multiNames = multiSymbolQueryNames(query)')
    expect(service).toContain('return exploreMultiSymbolRows(root, multiNames, container, include, exclude, brief, result)')
    expect(service).toContain('const candidateLimit = brief ? 1 : EXPLORE_MULTI_CANDIDATES')
    expect(service).toContain('${st.unsupportedCodeFiles} source file(s) in unsupported languages were not indexed')
    expect(service).not.toContain('if (empty && st.unsupportedCodeFiles > 0)')
  })

  it('可表格分支：group_by / explore 摘要与多符号 / modules 接表格卡', () => {
    const surfaces = read('src/renderer/src/agent/executors/ui-surfaces.ts')
    for (const fn of ['buildGraphGroupsSurface', 'buildExploreSummarySurface', 'buildModulesSurface']) {
      expect(surfaces).toContain(`export function ${fn}(`)
    }
    expect(surfaces).toContain('SURFACE_MAX_TABLE_ROWS')
    expect(surfaces).toContain('code-graph-groups-${input.toolUseId}')
    expect(surfaces).toContain('code-explore-${input.toolUseId}')
    expect(surfaces).toContain('code-modules-${input.toolUseId}')
    const executor = read('src/renderer/src/agent/tool-executors.ts')
    const ex = executor.slice(executor.indexOf("if (t.name === 'code_index')"), executor.indexOf('// ── list_dir'))
    const modulesSlice = ex.slice(ex.indexOf("if (action === 'modules')"), ex.indexOf("if (action === 'explore')"))
    expect(modulesSlice).toContain('buildModulesSurface({')
    expect(modulesSlice).toContain('this.addToolResult(t.id, text, false, undefined, undefined, surface?.descriptor)')
    const exploreSlice = ex.slice(ex.indexOf("if (action === 'explore')"), ex.indexOf('const fmtGraphRow'))
    expect(exploreSlice).toContain('buildExploreSummarySurface({')
    expect(exploreSlice).toContain('exploreGroups.length > 0 || summarySymbols.length > 0')
    expect(exploreSlice).toContain('MAX_READ_RESULT_TOKENS, surface?.descriptor')
    const graphSlice = ex.slice(ex.indexOf('const grouped = !!(r.groupBy && r.groups)'))
    expect(graphSlice).toContain('buildGraphGroupsSurface({')
    expect(graphSlice).toContain('grouped')
    // 默认源码模式仍走纯文本/代码块：surface 只在摘要/多符号分支构建
    expect(exploreSlice).toContain('exploreGroups.length > 0 || summarySymbols.length > 0')
    const zh = read('src/renderer/src/i18n/locales/zh.ts')
    const en = read('src/renderer/src/i18n/locales/en.ts')
    for (const key of [
      'columnGroup', 'columnQuery', 'columnCount', 'columnFiles', 'columnUnresolved', 'columnSample',
      'columnSignature', 'columnModule', 'columnManifest', 'columnArtifact', 'columnDependsOn',
      'noMatch', 'compactTruncatedCallout',
    ]) {
      expect(zh).toContain(`${key}:`)
      expect(en).toContain(`${key}:`)
    }
  })
})
