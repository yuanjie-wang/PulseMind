// 输入框指令注册器与自定义命令文件（2026-12-17）：`
// `/` 指令（内置 init/compact/new + 用户/项目 .md 命令）· `@` 专家 · `$` 技能。
// Pure pieces (registry, matching, template expansion, markdown parser, merge,
// directory loader) are tested directly; the composer popup and send-path
// wiring are source-scanned — vitest here is node-env, neither the engine nor
// the composer can be mounted.

import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BUILTIN_CHAT_COMMANDS,
  buildInitPrompt,
  commandArgument,
  commandNameFromRelPath,
  expandCommandTemplate,
  matchChatCommand,
  mergeChatCommands,
  parseCommandArguments,
  parseCommandMarkdown,
  type ChatCommand,
} from '../src/shared/chat-commands'
import { loadChatCommands } from '../src/renderer/src/agent/chat-commands'
import { loadChatCommandsFromDirs, scanCommandDir } from '../src/main/services/chat-command-files'
import { formatForcedSkillsForPrompt, parseSkillMentions } from '../src/shared/expert-context'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8')

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulsemind-cmds-'))
  tempDirs.push(dir)
  return dir
}
afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

const promptCmd = (name: string, extra: Partial<ChatCommand> = {}): ChatCommand => ({
  name,
  scope: 'user',
  kind: 'prompt',
  description: `${name} desc`,
  template: 'Do $ARGUMENTS',
  ...extra,
})

describe('matchChatCommand', () => {
  it('matches a bare command and one followed by an argument', () => {
    expect(matchChatCommand('/init')?.name).toBe('init')
    expect(matchChatCommand('/init 重点关注测试流程')?.name).toBe('init')
    expect(matchChatCommand('/compact')?.name).toBe('compact')
    expect(matchChatCommand('  /compact 保留需求讨论  ')?.name).toBe('compact')
  })

  it('rejects prefixes, mid-text tokens and unknown commands', () => {
    expect(matchChatCommand('/inits')).toBeNull()
    expect(matchChatCommand('/compaction')).toBeNull()
    expect(matchChatCommand('/newer')).toBeNull()
    expect(matchChatCommand('请执行 /init')).toBeNull()
    expect(matchChatCommand('/help')).toBeNull()
    expect(matchChatCommand('')).toBeNull()
  })

  it('matches custom commands, namespaces and the longest prefix', () => {
    const commands = [promptCmd('review'), promptCmd('git'), promptCmd('git:commit')]
    expect(matchChatCommand('/review src/app.ts 焦点', commands)?.name).toBe('review')
    expect(matchChatCommand('/git status', commands)?.name).toBe('git')
    expect(matchChatCommand('/git:commit 修复', commands)?.name).toBe('git:commit')
    expect(matchChatCommand('/git:unknown', commands)).toBeNull()
  })

  it('the built-in registry holds init, compact and new, each with an i18n description key', () => {
    expect(BUILTIN_CHAT_COMMANDS.map((c) => c.name)).toEqual(['init', 'compact', 'new'])
    expect(BUILTIN_CHAT_COMMANDS.every((c) => c.kind === 'builtin' && c.scope === 'builtin')).toBe(true)
    for (const c of BUILTIN_CHAT_COMMANDS) {
      expect(c.descKey).toMatch(/^chatView\.command\./)
      expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain(c.descKey!.split('.').pop()!)
      expect(read('src/renderer/src/i18n/locales/en.ts')).toContain(c.descKey!.split('.').pop()!)
    }
    expect(BUILTIN_CHAT_COMMANDS.find((c) => c.name === 'compact')?.requiresConversation).toBe(true)
  })

  it('commandArgument returns the trimmed rest', () => {
    expect(commandArgument('/init  重点测试 ', 'init')).toBe('重点测试')
    expect(commandArgument('/init', 'init')).toBe('')
    expect(matchChatCommand('/new 帮我写周报')?.name).toBe('new')
    expect(commandArgument('/new 帮我写周报', 'new')).toBe('帮我写周报')
    expect(commandArgument('/git:commit 修复登录', 'git:commit')).toBe('修复登录')
  })
})

describe('command argument parsing and template expansion', () => {
  it('splits words with quotes grouping and quotes removed', () => {
    expect(parseCommandArguments('src/app.ts "two words" \'single quoted\'')).toEqual(['src/app.ts', 'two words', 'single quoted'])
    expect(parseCommandArguments('  ')).toEqual([])
    expect(parseCommandArguments('""')).toEqual([''])
  })

  it('expands $ARGUMENTS, $ARGUMENTS[N] and positional $N', () => {
    expect(expandCommandTemplate('Review $ARGUMENTS now', '  src/a.ts "a b" ')).toBe('Review src/a.ts "a b" now')
    expect(expandCommandTemplate('file=$1 note=$2 missing=$3', 'src/a.ts note')).toBe('file=src/a.ts note=note missing=')
    expect(expandCommandTemplate('all=$ARGUMENTS second=$ARGUMENTS[2]', 'one "two words" three')).toBe('all=one "two words" three second=two words')
  })

  it('appends ARGUMENTS when the template has no placeholder; leaves escaped dollars literal', () => {
    expect(expandCommandTemplate('Run the tests', 'only unit')).toBe('Run the tests\n\nARGUMENTS: only unit')
    expect(expandCommandTemplate('Run the tests', '   ')).toBe('Run the tests')
    expect(expandCommandTemplate('Costs \\$1 and $1', 'x')).toBe('Costs $1 and x')
  })

  it('missing positional placeholders become empty strings', () => {
    expect(expandCommandTemplate('[$2]', 'one')).toBe('[]')
  })
})

describe('parseCommandMarkdown', () => {
  it('parses frontmatter description/argument-hint plus body', () => {
    const parsed = parseCommandMarkdown('---\ndescription: "Review a change"\nargument-hint: <path> [focus]\n---\n\nReview $ARGUMENTS carefully.\n')
    expect(parsed).toEqual({
      description: 'Review a change',
      argumentHint: '<path> [focus]',
      template: 'Review $ARGUMENTS carefully.',
    })
  })

  it('accepts a body without frontmatter and normalizes CRLF', () => {
    const parsed = parseCommandMarkdown('Line one\r\nLine two\r\n')
    expect(parsed?.template).toBe('Line one\nLine two')
    expect(parsed?.description).toBeUndefined()
  })

  it('rejects empty bodies, unclosed frontmatter and oversized templates', () => {
    expect(parseCommandMarkdown('---\ndescription: x\n---\n   \n')).toBeNull()
    expect(parseCommandMarkdown('---\ndescription: x\nbody without close')).toBeNull()
    expect(parseCommandMarkdown('x'.repeat(33_000))).toBeNull()
  })
})

describe('command names and registry merge', () => {
  it('derives names from paths and namespaces subdirectories with a colon', () => {
    expect(commandNameFromRelPath('deploy.md')).toBe('deploy')
    expect(commandNameFromRelPath('git/commit.md')).toBe('git:commit')
    expect(commandNameFromRelPath('team/release/notes.md')).toBe('team:release:notes')
    expect(commandNameFromRelPath('Deploy.MD')).toBe('deploy')
    expect(commandNameFromRelPath('bad name.md')).toBeNull()
    expect(commandNameFromRelPath('notes.txt')).toBeNull()
    expect(commandNameFromRelPath('a/b/c/d.md')).toBeNull()
  })

  it('merges project > user over built-ins and keeps built-in names reserved', () => {
    const user = [promptCmd('review', { description: 'user review' }), promptCmd('init', { description: 'shadow init' })]
    const project = [promptCmd('review', { description: 'project review', scope: 'project' }), promptCmd('deploy', { scope: 'project' })]
    const merged = mergeChatCommands(user, project)
    expect(merged.map((c) => c.name)).toEqual(['init', 'compact', 'new', 'deploy', 'review'])
    expect(merged.find((c) => c.name === 'review')?.description).toBe('project review')
    expect(merged.find((c) => c.name === 'review')?.scope).toBe('project')
    expect(merged.find((c) => c.name === 'init')?.kind).toBe('builtin')
  })
})

describe('command file loader', () => {
  it('scans nested markdown files and skips hidden/symlink/reserved/non-md/invalid', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir()
    await writeFile(join(outside, 'secret.md'), 'SECRET')
    await mkdir(join(root, 'git'), { recursive: true })
    await mkdir(join(root, '.hidden'), { recursive: true })
    await writeFile(join(root, 'review.md'), '---\ndescription: Review code\nargument-hint: <path>\n---\nReview $1')
    await writeFile(join(root, 'git', 'commit.md'), 'Write a commit message for $ARGUMENTS')
    await writeFile(join(root, 'init.md'), 'cannot shadow builtin')
    await writeFile(join(root, 'readme.txt'), 'ignore')
    await writeFile(join(root, '.hidden', 'x.md'), 'hidden')
    await writeFile(join(root, 'bad name.md'), 'invalid name')
    await writeFile(join(root, 'empty.md'), '   ')
    try {
      await symlink(join(outside, 'secret.md'), join(root, 'link.md'))
    } catch {
      /* symlink unsupported on this FS — other assertions still hold */
    }

    const res = await scanCommandDir(root, 'user')
    expect(res.commands.map((c) => c.name)).toEqual(['git:commit', 'review'])
    const review = res.commands.find((c) => c.name === 'review')!
    expect(review).toMatchObject({
      scope: 'user',
      kind: 'prompt',
      description: 'Review code',
      argumentHint: '<path>',
      template: 'Review $1',
    })
    expect(review.sourcePath).toBe(join(root, 'review.md'))
    expect(res.warnings.some((w) => w.includes('init.md'))).toBe(true)
    expect(res.warnings.some((w) => w.includes('empty.md'))).toBe(true)
  })

  it('merges user and project directories with project taking precedence', async () => {
    const userDir = await makeTempDir()
    const projectDir = await makeTempDir()
    await writeFile(join(userDir, 'review.md'), 'user body')
    await writeFile(join(userDir, 'deploy.md'), 'user deploy')
    await writeFile(join(projectDir, 'review.md'), 'project body')
    await writeFile(join(projectDir, 'ship.md'), 'project ship')

    const loaded = await loadChatCommandsFromDirs({ userDir, projectDir })
    expect(loaded.commands.map((c) => c.name)).toEqual(['init', 'compact', 'new', 'deploy', 'review', 'ship'])
    expect(loaded.commands.find((c) => c.name === 'review')).toMatchObject({ scope: 'project', template: 'project body' })
    expect(loaded.commands.find((c) => c.name === 'deploy')).toMatchObject({ scope: 'user', template: 'user deploy' })
  })

  it('the renderer loader falls back to built-ins without an IPC bridge', async () => {
    const list = await loadChatCommands()
    expect(list.map((c) => c.name)).toEqual(['init', 'compact', 'new'])
  })
})

describe('/new send-path wiring (source scan)', () => {
  const ctrl = read('src/renderer/src/hooks/useChatController.ts')
  const block = ctrl.slice(ctrl.indexOf("activeCommand?.name === 'new'"), ctrl.indexOf("activeCommand?.name === 'init'"))

  it('sits after /compact and before the /init rewrite and the mention parses', () => {
    expect(block.length).toBeGreaterThan(0)
    expect(ctrl.indexOf("activeCommand?.name === 'compact'")).toBeLessThan(ctrl.indexOf("activeCommand?.name === 'new'"))
    expect(ctrl.indexOf("activeCommand?.name === 'new'")).toBeLessThan(ctrl.indexOf('parseExpertMentions(content'))
  })

  it('picks the same kind: browser task → browser form, project → that project preselected, else chat', () => {
    expect(block).toContain("conversationPrimaryOf(current) === 'browser'")
    expect(block).toContain("task.setMode('browser')")
    expect(block).toContain("task.setMode('project')")
    expect(block).toContain('task.setProjectId(currentProjectId)')
    expect(block).toContain("task.setMode('chat')")
    expect(block).toContain('await persistence.createNewConversation()')
  })

  it('refuses in secondary windows and at the session cap; a bare /new is consumed, trailing text becomes the first message', () => {
    expect(block).toContain('options.savesEnabled === false')
    expect(block).not.toContain('MAX_SESSIONS')
    expect(block).toContain('if (!firstMessage) return { ok: true }')
    expect(block).toContain("convId = ''")
    expect(block).toContain('content = firstMessage')
  })
})

describe('buildInitPrompt', () => {
  it('teaches the .pulsemind/AGENTS.md write contract', () => {
    const p = buildInitPrompt()
    expect(p).toContain('.pulsemind/AGENTS.md')
    // 2026-11-19 放开指令文件写入：root AGENTS.md 教学从「read-only」改为
    // 「shared context（其他工具也在读）」， PulseMind 专属约定仍路由到 .pulsemind。
    expect(p).toContain('other coding tools also read')
    expect(p).toMatch(/never delete or reword/)
    expect(p).not.toContain('Additional focus')
  })

  it('surveys the four README-absent dimensions, grounded in real files and depth-budgeted (2026-11-09)', () => {
    const p = buildInitPrompt()
    expect(p).toContain('Code layering')
    expect(p).toContain('Comment conventions')
    expect(p).toContain('Testing habits')
    expect(p).toContain('External dependencies')
    // 防编造 + 防硬凑 + 防膨胀——三道闸都写进 prompt 本身。
    expect(p).toContain('read real files, not just directory names')
    expect(p).toContain('Omit any topic the workspace does not have')
    expect(p).toContain('Keep it tight')
    expect(p).toContain('this file rides every request')
  })

  it('appends the user focus only when given', () => {
    expect(buildInitPrompt('  测试命令  ')).toContain('Additional focus from the user: 测试命令')
    expect(buildInitPrompt('   ')).not.toContain('Additional focus')
  })

  it('carries no $ or @ token — the canned text must not trip the mention parsers', () => {
    expect(buildInitPrompt('x')).not.toMatch(/[$@]/)
  })
})

describe('parseSkillMentions', () => {
  const SKILLS = ['office', 'office-pro', 'coding-workflow', 'browser']

  it('resolves $ tokens, keeps them in the text and cuts them from task', () => {
    const r = parseSkillMentions('用 $office 帮我整理这份报告', SKILLS)
    expect(r.skills).toEqual(['office'])
    expect(r.text).toBe('用 $office 帮我整理这份报告')
    expect(r.task).toBe('用 帮我整理这份报告')
    expect(r.spans).toEqual([{ start: 2, end: 9 }])
  })

  it('longest name wins, several skills are collected in mention order, duplicates dropped', () => {
    const r = parseSkillMentions('$office-pro 和 $browser 再 $office-pro 一下', SKILLS)
    expect(r.skills).toEqual(['office-pro', 'browser'])
  })

  it('leaves non-skill dollars alone ($100, shell vars)', () => {
    const r = parseSkillMentions('预算 $100，echo $HOME', SKILLS)
    expect(r.skills).toEqual([])
    expect(r.task).toBe('预算 $100，echo $HOME')
    expect(r.spans).toEqual([])
  })

  it('skips claimed spans (expert parse wins)', () => {
    const text = '@专家$office 看看'
    // Pretend the expert parse claimed the whole `@专家$office` token.
    const r = parseSkillMentions(text, SKILLS, [{ start: 0, end: 10 }])
    expect(r.skills).toEqual([])
  })

  it('a bare pin has an empty task (the send path refuses it)', () => {
    expect(parseSkillMentions('$office', SKILLS).task).toBe('')
  })
})

describe('formatForcedSkillsForPrompt', () => {
  it('null for no pins', () => {
    expect(formatForcedSkillsForPrompt(null)).toBeNull()
    expect(formatForcedSkillsForPrompt([])).toBeNull()
    expect(formatForcedSkillsForPrompt(['  '])).toBeNull()
  })

  it('names every pinned skill and orders pick_skill + application', () => {
    const s = formatForcedSkillsForPrompt(['office', 'browser'])!
    expect(s).toContain('## Forced Skills')
    expect(s).toContain('`office`, `browser`')
    expect(s).toContain('pick_skill')
    expect(s).toMatch(/apply/)
  })
})

describe('forcedSkills per-turn wiring (source scan)', () => {
  it('the ask chain carries forcedSkills through all five stations', () => {
    expect(read('src/shared/types/electron-bridge.ts')).toMatch(/agentSessionAsk: \([^)]*forcedSkills\?: string\[\] \| null\)/)
    expect(read('src/preload/index.ts')).toContain('AGENT_SESSION_ASK, sessionId, content, summon, knowledgeBase, forcedSkills')
    expect(read('src/main/ipc/agent-session.handler.ts')).toContain(
      'agentSessionManager.ask(sessionId, content, undefined, summon, knowledgeBase, forcedSkills)',
    )
    expect(read('src/main/agent/session-manager.ts')).toContain('entry.engine.setForcedSkills(forcedSkills ?? null)')
    expect(read('src/renderer/src/hooks/useConversationEngine.ts')).toContain('agentSessionAsk(convId, content, summon, knowledgeBase, forcedSkills)')
  })

  it('prepareTurn consumes the staged pins for exactly one turn and the state block renders them', () => {
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('this.opts.forcedSkills = this.stagedForcedSkills')
    expect(engine).toContain('this.stagedForcedSkills = null')
    expect(engine).toContain('forcedSkills: this.opts.forcedSkills ?? null')
    expect(read('src/renderer/src/agent/system-prompt-builder.ts')).toContain('formatForcedSkillsForPrompt(forcedSkills ?? null)')
  })

  it('the send path rewrites /init, parses $ after experts, chains claimed spans and passes the pins', () => {
    const ctrl = read('src/renderer/src/hooks/useChatController.ts')
    expect(ctrl).toContain("activeCommand?.name === 'init'")
    expect(ctrl).toContain("buildInitPrompt(commandArgument(content, 'init'))")
    expect(ctrl).toContain("activeCommand?.kind === 'prompt'")
    expect(ctrl).toContain('expandCommandTemplate(activeCommand.template, commandArgument(content, activeCommand.name))')
    expect(ctrl).toContain('loadChatCommands({')
    expect(ctrl.indexOf('parseExpertMentions(content')).toBeLessThan(ctrl.indexOf('parseSkillMentions(content'))
    expect(ctrl.indexOf('parseSkillMentions(content')).toBeLessThan(ctrl.indexOf('parseKnowledgeBaseMention(content'))
    expect(ctrl).toContain('[...mentions.spans, ...skillMentions.spans]')
    expect(ctrl).toContain("t('chatView.skill.needTask')")
    expect(ctrl).toContain('startLoop(content, knowledgeBase, forcedSkills)')
    expect(ctrl).toContain('startSummonedLoop(content, mentioned, knowledgeBase, forcedSkills)')
    // /compact stays intercepted BEFORE the /init rewrite — it is never a turn.
    expect(ctrl.indexOf("activeCommand?.name === 'compact'")).toBeLessThan(ctrl.indexOf("activeCommand?.name === 'init'"))
  })
})

describe('composer trigger popup (source scan)', () => {
  const inputArea = read('src/renderer/src/components/chat/InputArea.tsx')

  it('arms on /, @ and $ with the rightmost trigger winning', () => {
    expect(inputArea).toContain("inputValue.startsWith('/')")
    expect(inputArea).toContain("wordStartIdx('@')")
    expect(inputArea).toContain("wordStartIdx('$')")
    expect(inputArea).toContain('Math.max(slashIdx, atIdx, dollarIdx)')
  })

  it('loads commands through the async loader and skills from disk minus the disabled list', () => {
    expect(inputArea).toContain("import { BUILTIN_CHAT_COMMANDS, loadChatCommands, type ChatCommand } from '../../agent/chat-commands'")
    expect(inputArea).toContain('loadChatCommands({ workspaceDir, projectId: gitProjectId })')
    expect(inputArea).toContain('listImportedSkills()')
    expect(inputArea).toContain('prefs?.disabledSkills')
  })

  it('renders custom command descriptions with scope tags and argument hints', () => {
    expect(inputArea).toContain("chatView.command.scopeProject")
    expect(inputArea).toContain("chatView.command.scopeUser")
    expect(inputArea).toContain('c.argumentHint')
    expect(inputArea).toContain('.filter((c) => byPrefix(c.name))')
  })

  it('skills and commands are full-chat features (reuse sites pass a features object without them)', () => {
    expect(inputArea).toContain('const showSkills = features?.skills ?? features === undefined')
    expect(inputArea).toContain('const showCommands = features?.commands ?? features === undefined')
  })

  it('a fully typed command lets Enter submit instead of re-inserting itself', () => {
    expect(inputArea).toContain("triggerKind === 'command' && inputValue.trim() === picked.title")
  })

  it('one sectioned list: empty query shows every section, a typed query keeps only the triggered one', () => {
    expect(inputArea).toContain("const TRIGGER_SECTION_ORDER: TriggerKind[] = ['command', 'expert', 'skill']")
    expect(inputArea).toContain('const kinds: TriggerKind[] = q ? [triggerKind] : TRIGGER_SECTION_ORDER')
    expect(inputArea).toContain('data-trigger-section={section.kind}')
  })

  it('a typed query matches by exact name PREFIX only — no description/substring match', () => {
    expect(inputArea).toContain('name.toLowerCase().startsWith(q)')
    expect(inputArea).not.toMatch(/description[^\n]*\.includes\(q\)/)
    expect(inputArea).not.toMatch(/name\.toLowerCase\(\)\.includes\(q\)/)
  })

  it('the list opens on the triggered section: highlight its first row, scroll its header to the top', () => {
    expect(inputArea).toContain('setMentionNavIdx(triggerFocusIdx)')
    expect(inputArea).toContain('[data-trigger-section="${triggerKind}"]')
    // The header-scroll effect must run AFTER the row-reveal effect in the same
    // commit, or the reveal would leave the section header scrolled off.
    expect(inputArea.indexOf('popup.scrollTop = header ? header.offsetTop : 0')).toBeGreaterThan(inputArea.indexOf('[data-mention-idx="${mentionNavIdx}"]'))
  })

  it('commands are offered only when nothing precedes the trigger (they execute only at message start)', () => {
    expect(inputArea).toContain("const atStart = inputValue.slice(0, triggerIdx).trim() === ''")
    expect(inputArea).toContain('if (!showCommands || !atStart) return []')
  })

  it('a parked dismissal (selection/Escape) clears on the next edit or reset — re-typing the same trigger re-arms', () => {
    expect(inputArea).toContain('setMentionDismissedValue(inputValue)')
    const start = inputArea.indexOf('const handleInputChange = (v: string): void => {')
    expect(start).toBeGreaterThan(-1)
    const body = inputArea.slice(start, inputArea.indexOf('\n  }', start))
    expect(body).toContain('setInputValue(v)')
    expect(body).toContain('setMentionDismissedValue(null)')
    expect(inputArea).toMatch(/setInputValue\(''\)\n\s+setMentionDismissedValue\(null\)/)
  })
})
