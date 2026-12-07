// ── shared/workspace-path: the project modal's instant verdicts ──
// Format errors answer on every keystroke (the fs probe is main-side and
// debounced), and a blank project name is auto-filled from the path's last
// segment. The main process never expands `~` — ensureWorkspaceDir mkdirs the
// raw string — so a home shorthand must be rejected here, not resolved.

import { describe, it, expect } from 'vitest'
import { checkWorkspacePathFormat, basenameOfPath, shortenPathForDisplay, windowsReservedNameError } from '../src/shared/workspace-path'

describe('checkWorkspacePathFormat', () => {
  it('accepts POSIX absolute and Windows drive/UNC paths', () => {
    expect(checkWorkspacePathFormat('/Users/me/code')).toBeNull()
    expect(checkWorkspacePathFormat('  /Users/me/code  ')).toBeNull()
    expect(checkWorkspacePathFormat('C:\\code\\my-app')).toBeNull()
    expect(checkWorkspacePathFormat('C:/code/my-app')).toBeNull()
    expect(checkWorkspacePathFormat('\\\\server\\share\\proj')).toBeNull()
  })

  it('rejects relative paths', () => {
    expect(checkWorkspacePathFormat('code/my-app')).toContain('绝对路径')
    expect(checkWorkspacePathFormat('./code')).toContain('绝对路径')
    expect(checkWorkspacePathFormat('C:code')).toContain('绝对路径')
  })

  it('rejects ~ shorthand — the main process would mkdir a literal "~" folder', () => {
    expect(checkWorkspacePathFormat('~')).toContain('~')
    expect(checkWorkspacePathFormat('~/code')).toContain('~')
    expect(checkWorkspacePathFormat('~\\code')).toContain('~')
  })

  it('rejects empty input and NUL bytes', () => {
    expect(checkWorkspacePathFormat('')).toContain('请填写')
    expect(checkWorkspacePathFormat('   ')).toContain('请填写')
    expect(checkWorkspacePathFormat('/bad\0path')).toContain('非法')
  })
})

describe('basenameOfPath', () => {
  it('returns the last segment across both separators and trailing slashes', () => {
    expect(basenameOfPath('/Users/me/code/my-app')).toBe('my-app')
    expect(basenameOfPath('/Users/me/code/my-app/')).toBe('my-app')
    expect(basenameOfPath('C:\\code\\my-app\\')).toBe('my-app')
  })

  it('returns "" for roots and separator-only strings — nothing to name a project after', () => {
    expect(basenameOfPath('/')).toBe('')
    expect(basenameOfPath('C:\\')).toBe('')
    expect(basenameOfPath('//')).toBe('')
    expect(basenameOfPath('')).toBe('')
  })
})

describe('shortenPathForDisplay', () => {
  it('keeps the last segments and elides the head of a deep absolute path', () => {
    expect(shortenPathForDisplay('/Users/wangyuanjie/Documents/Code/PulseMind')).toBe('…/Documents/Code/PulseMind')
    expect(shortenPathForDisplay('/Users/me/code/my-app/')).toBe('…/me/code/my-app')
    expect(shortenPathForDisplay('/Users/me/code')).toBe('/Users/me/code')
  })

  it('keeps the drive on Windows paths and preserves the separator', () => {
    expect(shortenPathForDisplay('C:\\Users\\me\\Documents\\Code\\PulseMind')).toBe('C:\\…\\Documents\\Code\\PulseMind')
    expect(shortenPathForDisplay('C:\\Users\\me')).toBe('C:\\Users\\me')
    expect(shortenPathForDisplay('\\\\server\\share\\proj')).toBe('\\\\server\\share\\proj')
  })

  it('hard-caps one enormous folder name in display cells (CJK counts 2)', () => {
    expect(shortenPathForDisplay('/data/' + 'x'.repeat(120))).toBe('…' + 'x'.repeat(33))

    const long = '工作区'.repeat(20)
    const cn = shortenPathForDisplay('/Users/me/项目资料/' + long)
    expect(cn).toBe('…' + [...long].slice(-16).join(''))
  })

  it('leaves roots and blank input alone', () => {
    expect(shortenPathForDisplay('/')).toBe('/')
    expect(shortenPathForDisplay('   ')).toBe('')
  })
})

describe('windowsReservedNameError', () => {
  it('flags reserved device names in any segment, with or without an extension', () => {
    expect(windowsReservedNameError('C:\\code\\CON')).toContain('CON')
    expect(windowsReservedNameError('C:\\NUL.txt\\app')).toContain('NUL')
    expect(windowsReservedNameError('/data/COM1/proj')).toContain('COM1')
  })

  it('accepts names that merely start the same way', () => {
    expect(windowsReservedNameError('C:\\code\\console-app')).toBeNull()
    expect(windowsReservedNameError('C:\\code\\COM10')).toBeNull()
    expect(windowsReservedNameError('/Users/me/normal')).toBeNull()
  })
})
