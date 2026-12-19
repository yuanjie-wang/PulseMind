// ── Custom slash-command files (main process) ──
// Scans a commands directory for Markdown command files:
//   ~/.pulsemind/commands/<name>.md            (scope: user)
//   <workspace>/.pulsemind/commands/<name>.md  (scope: project)
// Subdirectories become `:`-separated namespaces (git/commit.md →
// /git:commit). Only regular .md files are read: hidden entries, symlinks and
// non-Markdown files are skipped. Prompt templates are expanded as ordinary
// user turns — no shell execution, no permission elevation.

import { readdir, readFile, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import {
  commandNameFromRelPath,
  isReservedCommandName,
  mergeChatCommands,
  parseCommandMarkdown,
  type ChatCommand,
  type ChatCommandScope,
} from '../../shared/chat-commands'

const MAX_DEPTH = 3
const MAX_COMMANDS_PER_DIR = 100
const MAX_FILE_BYTES = 64 * 1024

export interface ScanCommandDirResult {
  commands: ChatCommand[]
  warnings: string[]
}

export async function scanCommandDir(rootDir: string, scope: Exclude<ChatCommandScope, 'builtin'>): Promise<ScanCommandDirResult> {
  const commands: ChatCommand[] = []
  const warnings: string[] = []
  const seen = new Set<string>()

  async function walk(dir: string, rel: string[], depth: number): Promise<void> {
    if (commands.length >= MAX_COMMANDS_PER_DIR) return
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return // absent/unreadable dir = no commands
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (commands.length >= MAX_COMMANDS_PER_DIR) return
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH) continue
        await walk(join(dir, entry.name), [...rel, entry.name], depth + 1)
        continue
      }
      if (!entry.isFile()) continue // skips symlinks, sockets, etc.
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      const relPath = [...rel, entry.name].join('/')
      const name = commandNameFromRelPath(relPath)
      if (!name) {
        warnings.push(`skipped ${relPath}: invalid command file name`)
        continue
      }
      if (isReservedCommandName(name)) {
        warnings.push(`skipped ${relPath}: "${name}" is a built-in command`)
        continue
      }
      if (seen.has(name)) {
        warnings.push(`skipped ${relPath}: duplicate command name "${name}"`)
        continue
      }
      const filePath = join(dir, entry.name)
      try {
        const st = await stat(filePath)
        if (st.size > MAX_FILE_BYTES) {
          warnings.push(`skipped ${relPath}: file too large`)
          continue
        }
        const text = await readFile(filePath, 'utf-8')
        const parsed = parseCommandMarkdown(text)
        if (!parsed) {
          warnings.push(`skipped ${relPath}: empty or invalid prompt body`)
          continue
        }
        seen.add(name)
        commands.push({
          name,
          scope,
          kind: 'prompt',
          description: parsed.description,
          argumentHint: parsed.argumentHint,
          template: parsed.template,
          sourcePath: filePath,
        })
      } catch {
        warnings.push(`skipped ${relPath}: unreadable`)
      }
    }
  }

  await walk(rootDir, [], 0)
  return { commands, warnings }
}

export interface LoadChatCommandsResult {
  commands: ChatCommand[]
  warnings: string[]
}

/** Load user + project command files and merge them over the built-ins
 *  (project > user; built-in names reserved). */
export async function loadChatCommandsFromDirs(opts: { userDir?: string; projectDir?: string }): Promise<LoadChatCommandsResult> {
  const empty: ScanCommandDirResult = { commands: [], warnings: [] }
  const user = opts.userDir ? await scanCommandDir(opts.userDir, 'user') : empty
  const project = opts.projectDir ? await scanCommandDir(opts.projectDir, 'project') : empty
  return {
    commands: mergeChatCommands(user.commands, project.commands),
    warnings: [...user.warnings, ...project.warnings],
  }
}
