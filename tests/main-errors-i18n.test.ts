import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatMainError } from '../src/shared/main-errors'

describe('main-process error localization', () => {
  it('formats zh and en templates with parameters', () => {
    expect(formatMainError('zh', 'fileMissing', { path: '/tmp/a.txt' })).toBe('文件不存在或已被移动：/tmp/a.txt')
    expect(formatMainError('en', 'fileMissing', { path: '/tmp/a.txt' })).toBe('File does not exist or has been moved: /tmp/a.txt')
    expect(formatMainError('zh', 'workspaceDirUnavailable', { dir: '/x', reason: 'ENOENT' })).toBe('项目工作区目录不可用（/x）：ENOENT')
    expect(formatMainError('en', 'workspaceDirUnavailable', { dir: '/x', reason: 'ENOENT' })).toBe('Project workspace directory unavailable (/x): ENOENT')
    // unknown locale falls back to zh, missing params stay empty
    expect(formatMainError('fr' as never, 'fileMissing')).toBe('文件不存在或已被移动：')
  })

  it('reads the live settings locale with a zh fallback', async () => {
    const get = vi.fn()
    vi.resetModules()
    vi.doMock('../src/main/storage/settings-store', () => ({
      settingsStore: { get },
    }))
    const { getMainLocale, mainErrorMessage } = await import('../src/main/i18n')
    get.mockResolvedValueOnce({ locale: 'en' })
    await expect(mainErrorMessage('fileMissing', { path: 'p' })).resolves.toBe('File does not exist or has been moved: p')
    get.mockResolvedValueOnce({ locale: 'zh' })
    expect(await getMainLocale()).toBe('zh')
    get.mockResolvedValueOnce({})
    expect(await getMainLocale()).toBe('zh')
    get.mockRejectedValueOnce(new Error('corrupt'))
    expect(await getMainLocale()).toBe('zh')
    vi.doUnmock('../src/main/storage/settings-store')
    vi.resetModules()
  })

  it('the two cited main throws go through mainErrorMessage, not Chinese literals', () => {
    const root = process.cwd()
    const workspace = readFileSync(join(root, 'src/main/storage/conversation-workspace.ts'), 'utf8')
    const appHandler = readFileSync(join(root, 'src/main/ipc/app.handler.ts'), 'utf8')
    expect(workspace).toContain("mainErrorMessage('workspaceDirUnavailable'")
    expect(workspace).not.toContain('项目工作区目录不可用')
    expect(appHandler).toContain("mainErrorMessage('fileMissing'")
    expect(appHandler).not.toContain('文件不存在或已被移动')
  })
})
