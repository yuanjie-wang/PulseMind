// ── Multi-workspace project (2026-12-31) ──
// One project may own a primary workspace plus additional workspaces:
//   * data layer: JSON column + helpers + store uniqueness/validation + rebind;
//   * runtime: every project workspace joins the session write jail, git
//     roots, terminal cwd check, prompt/spawn env, browser file jail;
//   * UI: ProjectModal extra-dir editor, composer workspace switcher, sidebar
//     and welcome-card display, workbench multi-root tree/search/code index.
// Pure helpers + real prompt build here; the DB/service/UI halves are source
// scans (better-sqlite3 is Electron-ABI and vitest runs in plain Node).
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  normalizeExtraWorkspaceDirs,
  projectWorkspaceDirs,
  PROJECT_OVERVIEW_MAX_LENGTH,
} from '../src/shared/types/project'
import { usePreviewPaneStore, workspaceRootForPath } from '../src/renderer/src/stores/previewPaneStore'

const root = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8')

describe('projectWorkspaceDirs / normalizeExtraWorkspaceDirs', () => {
  it('puts the primary first and appends extras in order without duplicates', () => {
    expect(projectWorkspaceDirs({ workspaceDir: '/p', extraWorkspaceDirs: ['/a', '/b'] })).toEqual(['/p', '/a', '/b'])
    expect(projectWorkspaceDirs({ workspaceDir: '/p', extraWorkspaceDirs: ['/p', '/a', '/a'] })).toEqual(['/p', '/a'])
    expect(projectWorkspaceDirs({ workspaceDir: ' /p ', extraWorkspaceDirs: [' /a '] })).toEqual(['/p', '/a'])
  })

  it('ignores blank/non-string entries and missing extras', () => {
    expect(projectWorkspaceDirs({ workspaceDir: '/p' })).toEqual(['/p'])
    expect(projectWorkspaceDirs({ workspaceDir: '/p', extraWorkspaceDirs: ['', '  ', '/a'] })).toEqual(['/p', '/a'])
    expect(projectWorkspaceDirs({ workspaceDir: '', extraWorkspaceDirs: ['/a'] })).toEqual(['/a'])
  })

  it('normalizes extras against the primary: trim, dedupe, drop primary/non-strings', () => {
    expect(normalizeExtraWorkspaceDirs('/p', ['/a', ' /a ', '/p', '', 42, null, '/b'])).toEqual(['/a', '/b'])
    expect(normalizeExtraWorkspaceDirs('/p', 'not-an-array')).toEqual([])
    expect(normalizeExtraWorkspaceDirs('/p', undefined)).toEqual([])
    expect(normalizeExtraWorkspaceDirs(' /p ', ['/p'])).toEqual([])
  })
})

describe('buildSystemPrompt — project workspaces in session context', () => {
  it('lists additional workspaces with the active workspace kept as the anchor', async () => {
    const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
    const { sessionContext } = await buildSystemPrompt({
      opts: { workspaceDir: '/repo/app', workspaceDirs: ['/repo/app', '/repo/lib'] },
      messages: [],
      plan: null,
    })
    expect(sessionContext).toContain('- Workspace: /repo/app')
    expect(sessionContext).toContain('Additional workspaces of this project')
    expect(sessionContext).toContain('  - /repo/lib')
    // Primary must not be repeated as an additional entry.
    expect(sessionContext).not.toContain('  - /repo/app')
  })

  it('single-workspace output keeps the exact old shape (no extra lines)', async () => {
    const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
    const { sessionContext } = await buildSystemPrompt({
      opts: { workspaceDir: '/repo/app', workspaceDirs: ['/repo/app'] },
      messages: [],
      plan: null,
    })
    expect(sessionContext).toContain('- Workspace: /repo/app')
    expect(sessionContext).not.toContain('Additional workspaces')
  })
})

describe('data layer: schema, store, IPC', () => {
  it('database adds extra_workspace_dirs to fresh schema and migrates old rows', () => {
    const db = read('src/main/storage/database.ts')
    expect(db).toContain('extra_workspace_dirs TEXT')
    expect(db).toContain("ALTER TABLE projects ADD COLUMN extra_workspace_dirs TEXT")
  })

  it('project-store enforces uniqueness across primary + extras, validates/materializes, rebinds removed extras', () => {
    const store = read('src/main/storage/project-store.ts')
    expect(store).toContain('normalizeExtraWorkspaceDirs')
    expect(store).toContain('projectWorkspaceDirs')
    expect(store).toContain('assertWorkspaceDirsFree')
    expect(store).toContain('await validateExtraDirs(extraWorkspaceDirs)')
    expect(store).toContain('INSERT INTO projects (id, name, workspace_dir, extra_workspace_dirs')
    expect(store).toContain("UPDATE projects SET name = ?, extra_workspace_dirs = ?")
    // Removing an extra rebinds the project's conversations back to the primary.
    expect(store).toMatch(/for \(const removed of previousExtras\)[\s\S]{0,260}UPDATE conversations SET workspace_dir = \? WHERE project_id = \? AND workspace_dir = \?/)
    // Extra dirs get the same format + writable-ancestor probe as the primary.
    expect(store).toMatch(/async function validateExtraDirs[\s\S]{0,200}validateWorkspaceDir\(dir\)[\s\S]{0,120}ensureWorkspaceDir\(dir\)/)
  })

  it('project delete forgets the code index for every workspace root', () => {
    const handler = read('src/main/ipc/project.handler.ts')
    expect(handler).toContain("import { DEFAULT_PROJECT_ID, projectWorkspaceDirs")
    expect(handler).toMatch(/for \(const dir of projectWorkspaceDirs\(project\)\)[\s\S]{0,200}forgetProjectIndex\(dir\)/)
  })
})

describe('runtime: agents, jail, git, terminal, browser', () => {
  it('session manager resolves project workspaces into engine options and sandbox context', () => {
    const sm = read('src/main/agent/session-manager.ts')
    expect(sm).toContain('mergeWorkspaceDirs')
    expect(sm).toContain('projectWorkspaces = projectWorkspaceDirs(boundProject)')
    expect(sm).toContain('const workspaceDirs = mergeWorkspaceDirs(workspaceDir, opts.workspaceDirs, projectWorkspaces)')
    expect(sm).toContain('workspaceDir,\n      workspaceDirs,')
    expect(sm).toContain('workspaceDirs, approvalMode, execAllowlist')
    expect(sm).toContain('const workspaceDirs = mergeWorkspaceDirs(activeWorkspaceDir, projectWorkspaces)')
    expect(sm).toContain('if (liveCtx) liveCtx.workspaceDirs = workspaceDirs')
    expect(sm).toContain('workspaceDir: activeWorkspaceDir,\n      workspaceDirs,')
    expect(sm).toContain('this.rebindSessionWorkspace(sessionId, rowDir)')
  })

  it('sandbox jail widens to every project workspace root', () => {
    const guard = read('src/main/sandbox/guard.ts')
    expect(guard).toContain('const projectWorkspaceRoots = await Promise.all(')
    expect(guard).toContain('(ctx?.workspaceDirs ?? [])')
    expect(guard).toContain('...projectWorkspaceRoots,')
    const ctx = read('src/main/sandbox/session-context.ts')
    expect(ctx).toContain('workspaceDirs?: string[]')
  })

  it('git write gate and terminal cwd accept all project workspaces', () => {
    const git = read('src/main/git/git.service.ts')
    expect(git).toContain('...(sandbox.workspaceDirs ?? [])')
    const term = read('src/main/services/terminal.ts')
    expect(term).toContain('[ctx?.workspaceDir, ...(ctx?.workspaceDirs ?? [])]')
  })

  it('prompt, spawn env and browser file jail are multi-workspace aware', () => {
    const prompt = read('src/renderer/src/agent/system-prompt-builder.ts')
    expect(prompt).toContain('buildWorkspaceSection(opts.workspaceDir, opts.workspaceDirs)')
    expect(prompt).toContain('Additional workspaces of this project')
    const spawn = read('src/renderer/src/agent/engine/spawn-manager.ts')
    expect(spawn).toContain('...this.engine.opts')
    expect(spawn).toContain('systemPromptOverride: undefined')
    const browser = read('src/main/browser/BrowserService.ts')
    expect(browser).toContain('getConversationWorkspaceDirs')
    expect(browser).toContain('const wsDirs = await getConversationWorkspaceDirs(scopeId)')
    const convWs = read('src/main/storage/conversation-workspace.ts')
    expect(convWs).toContain('export async function getConversationWorkspaceDirs')
    expect(convWs).toContain('projectWorkspaceDirs(project)')
  })

  it('code_index queries every project workspace and merges rows', () => {
    const te = read('src/renderer/src/agent/tool-executors.ts')
    expect(te).toContain('const graphRoots = [ws, ...(this.opts.workspaceDirs ?? [])]')
    expect(te).toContain('graphRoots.length <= 1')
    expect(te).toContain('Promise.all(graphRoots.map((root) => getHost().codeIndexGraph(root, graphInput)))')
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('workspaceDirs?: string[]')
  })
})

describe('UI: ProjectModal, composer switcher, display', () => {
  it('ProjectModal edits extra workspaces in create and edit, validates and persists them', () => {
    const modal = read('src/renderer/src/components/project/ProjectModal.tsx')
    expect(modal).toContain('projectWorkspaceDirs')
    expect(modal).toContain('const [extraDirs, setExtraDirs]')
    expect(modal).toContain('additionalWorkspacesSection')
    expect(modal).toContain('projectValidateDir(dir)')
    expect(modal).toContain('extraWorkspaceDirs: extraValues')
    expect(modal).toContain('projectWorkspaceDirs(p).includes(effectiveDir)')
  })

  it('composer has a workspace switcher for multi-workspace projects (live + draft)', () => {
    const input = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('projectWorkspaceDirs(composerProject)')
    expect(input).toContain('showWorkspaceSwitch')
    expect(input).toContain('window.electronAPI.setConversationWorkspaceDir(conversationId, dir)')
    expect(input).toContain('useNewTaskStore.getState().setWorkspaceDir(dir)')
    const nt = read('src/renderer/src/stores/newTaskStore.ts')
    expect(nt).toContain('workspaceDir: string | null')
    expect(nt).toContain('setWorkspaceDir: (dir: string | null) => void')
    const ctrl = read('src/renderer/src/hooks/useChatController.ts')
    expect(ctrl).toContain('else if (ntState.workspaceDir)')
    expect(ctrl).toContain('setConversationWorkspaceDir?.(convId, pendingWorkspace)')
  })

  it('sidebar info panel and welcome cards show additional workspaces', () => {
    const panel = read('src/renderer/src/components/layout/sidebar-info-panel.tsx')
    expect(panel).toContain('extraWorkspaceDirs?: string[]')
    expect(panel).toContain("t('conversationSidebar.infoExtraWorkspaces')")
    const sidebar = read('src/renderer/src/components/layout/ProjectSidebarList.tsx')
    expect(sidebar).toContain('extraWorkspaceDirs={project.extraWorkspaceDirs}')
    const cards = read('src/renderer/src/components/welcome/ProjectCards.tsx')
    expect(cards).toContain('extra={project.extraWorkspaceDirs}')
  })

  it('i18n keys exist in both locales', () => {
    for (const locale of ['zh', 'en'] as const) {
      const text = read(`src/renderer/src/i18n/locales/${locale}.ts`)
      for (const key of [
        'additionalWorkspacesLabel',
        'additionalWorkspacesHint',
        'addWorkspace',
        'removeWorkspace',
        'duplicateWorkspace',
        'workspaceUsedByOther',
        'workspaceSwitch',
        'infoExtraWorkspaces',
      ]) {
        expect(text).toContain(`${key}:`)
      }
    }
  })
})

describe('workbench: multi-root tree, search, code index, preview store', () => {
  it('preview store carries workspaceDirs and resolves a file to its owning root', () => {
    usePreviewPaneStore.setState({ workspaceDir: '/p', workspaceDirs: ['/p', '/p/lib', '/other'] })
    expect(workspaceRootForPath('/p/a.ts')).toBe('/p')
    expect(workspaceRootForPath('/p/lib/b.ts')).toBe('/p/lib')
    expect(workspaceRootForPath('/other/c.ts')).toBe('/other')
    expect(workspaceRootForPath('relative.ts')).toBe('/p')
    expect(workspaceRootForPath('/elsewhere/d.ts')).toBeNull()
    const store = read('src/renderer/src/stores/previewPaneStore.ts')
    expect(store).toContain('setWorkspaceDirs: (dirs: string[]) => void')
    expect(store).toContain('workspaceDirs: [],')
  })

  it('ChatView keeps preview store roots in sync; WorkspacePane warms every root index', () => {
    const view = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('projectWorkspaceDirs(composerProject)')
    expect(view).toContain('usePreviewPaneStore.getState().setWorkspaceDirs(dirs)')
    const pane = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(pane).toContain('for (const dir of workspaceDirs)')
    expect(pane).toContain('codeIndexEnsure(dir, 0)')
  })

  it('WorkspaceTree builds multi-root entries, per-root marks/totals, root-aware relist and search', () => {
    const tree = read('src/renderer/src/components/workbench/WorkspaceTree.tsx')
    expect(tree).toContain('const roots = useMemo(() =>')
    expect(tree).toContain('roots.length > 1')
    expect(tree).toContain('RootTitle')
    expect(tree).toContain('function rootForPath(roots: string[], path: string)')
    expect(tree).toContain('function replaceLevel(entries: WorkspaceNode[], roots: string[], dir: string, level: WorkspaceEntry[])')
    expect(tree).toContain('const replaced = keepSubtrees(entries.filter(isOwn), children)')
    expect(tree).toContain('for (const root of roots)')
    expect(tree).toContain('roots.map((root) => walkTreeSearch(root, debounced')
    expect(tree).toContain('const diffCwd = rootForPath(roots, entry.path)')
    expect(tree).toContain('loadedAncestor(cur.entries, root, parentDir(normalized))')
    expect(tree).toContain('rootForPath(roots, selectedPath)')
  })

  it('SearchPanel searches every root and merges hits; Outline/preview resolve per-file root', () => {
    const search = read('src/renderer/src/components/workbench/SearchPanel.tsx')
    expect(search).toContain('const searchRoots = useMemo(() =>')
    expect(search).toContain('Promise.all(')
    expect(search).toContain('searchWorkspace({ query: debounced, dir, caseSensitive, maxResults: DEFAULT_MAX_RESULTS })')
    expect(search).toContain('rows.length > DEFAULT_MAX_RESULTS')
    expect(search).toContain('const displayPath = (path: string): string =>')
    const outline = read('src/renderer/src/components/workbench/OutlinePanel.tsx')
    expect(outline).toContain('const codeIndexRoot = (activePath ? workspaceRootForPath(activePath) : null) ?? workspaceDir')
    for (const file of ['completion-extension.ts', 'hover-extension.ts', 'definition-jump.ts']) {
      const text = read(`src/renderer/src/components/preview/${file}`)
      expect(text).toContain('workspaceRootForPath(path)')
    }
  })
})

// Keep the shared overview cap import honest (same module the store reads).
expect(PROJECT_OVERVIEW_MAX_LENGTH).toBe(50)
