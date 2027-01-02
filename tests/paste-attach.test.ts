// ── Oversized paste → attachment (OpenCode 2.7 paste→attachment semantics) ──
// 超过 composer 字帽(MAX_USER_INPUT_CHARS=4000)的纯文本粘贴不再被 CLIPPED
// 丢尾:InputArea 的 handlePaste 拦截 → main 的 svcSaveTextPaste 落
// ~/.pulsemind/tmp/paste/ → 路径回附件 chips([file:] ref 随消息上线,内容由
// 模型 read 自取)。三层各钉:
//   - svcSaveTextPaste 真跑(utf8 往返/路径形态/文件名);
//   - 五层接线扫描(通道/service/handler/bridge 契约/preload);
//   - InputArea 粘贴臂、阈值单源、双 locale 标记键。

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { svcSaveTextPaste } from '../src/main/services/file-ops'

// file-ops 的模块链拖入 better-sqlite3(Electron ABI,纯 node 跑不动)——同
// svc-copy-file.test.ts 的 mock 形状,这里没有审计断言,空实现即可。
vi.mock('../src/main/storage/database', () => ({
  getDb: () => ({ prepare: () => ({ run: () => {}, all: () => [] }) }),
  initializeDatabase: async () => {},
  ensureDbHealthy: async () => {},
}))

describe('svcSaveTextPaste', () => {
  it('writes the full text to tmp/paste as paste_<ts>_<rand>.txt and returns the path', async () => {
    const big = '第一行\n' + 'x'.repeat(12_000) + '\n末尾'
    const res = await svcSaveTextPaste(big)
    expect(res.success).toBe(true)
    expect(res.path).toContain(join('tmp', 'paste'))
    expect(basename(res.path)).toMatch(/^paste_\d+_[a-z0-9]+\.txt$/)
    // utf8 往返逐字节相等——中文/结尾符一个不丢,这是「零丢失替代截断」的底线
    expect(readFileSync(res.path, 'utf8')).toBe(big)
  })

  it('each call mints a distinct file (no overwrite of an earlier paste)', async () => {
    const a = await svcSaveTextPaste('same')
    const b = await svcSaveTextPaste('same')
    expect(a.success && b.success).toBe(true)
    expect(a.path).not.toBe(b.path)
  })
})

// ── wiring scans ──

const REPO = process.cwd()
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8')

/** 同 quick-attach.test.ts 的 fnBody:取组件里某个 `const <name> = …` 的
 *  函数体到下一个 2 空格缩进的 const/注释/收尾括号为止。 */
function fnBody(src: string, name: string): string {
  const start = src.indexOf(`const ${name}`)
  expect(start, `const ${name} not found`).toBeGreaterThanOrEqual(0)
  const rest = src.slice(start + 1)
  const next = rest.search(/\n {2}(const |\/\/ |\/\/─|\})/)
  return next < 0 ? rest : rest.slice(0, next)
}

describe('oversized-paste bridge is wired across all five layers', () => {
  it('channel + handler + preload + bridge contract + service', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("UTIL_SAVE_TEXT_PASTE: 'util:save-text-paste'")
    const handler = read('src/main/ipc/file-ops.handler.ts')
    expect(handler).toContain('svcSaveTextPaste')
    expect(handler).toContain('IPC_CHANNELS.UTIL_SAVE_TEXT_PASTE')
    expect(handler).toContain('svcSaveTextPaste(text)')
    expect(read('src/preload/index.ts')).toMatch(
      /saveTextPaste: \(text: string\): Promise<\{ success: boolean; path: string \}> => ipcRenderer\.invoke\(IPC_CHANNELS\.UTIL_SAVE_TEXT_PASTE, text\)/
    )
    expect(read('src/shared/types/electron-bridge.ts')).toMatch(
      /saveTextPaste: \(text: string\) => Promise<\{ success: boolean; path: string \}>/
    )
    // 失败形状与 saveBase64Image 同构(不抛、success:false + Error 文本)
    expect(read('src/main/services/file-ops.ts')).toMatch(
      /export async function svcSaveTextPaste[\s\S]*?success: false[\s\S]*?Error:/
    )
  })
})

describe('InputArea paste arm', () => {
  const src = read('src/renderer/src/components/chat/InputArea.tsx')

  it('handlePaste intercepts over-cap plain text before it reaches the box', () => {
    const body = fnBody(src, 'handlePaste')
    expect(body).toMatch(/text\.length > PASTE_ATTACH_CHARS/)
    expect(body).toMatch(/e\.preventDefault\(\)\s*\n\s*void attachTextPaste\(text\)/)
    // 分支顺序:file → file:// URL → 超帽文本;纯文本帽内落到底(默认粘贴)
    expect(body.indexOf('addQuickFiles')).toBeLessThan(body.indexOf('fileUrlToPath'))
    expect(body.indexOf('fileUrlToPath')).toBeLessThan(body.indexOf('PASTE_ATTACH_CHARS'))
  })

  it('attachTextPaste saves → attaches the chip → leaves an i18n marker line in the box', () => {
    const body = fnBody(src, 'attachTextPaste')
    expect(body).toContain('window.electronAPI.saveTextPaste(text)')
    expect(body).toContain('addAttachments([saved.path])')
    expect(body).toMatch(/chatInput\.pasteAttached/)
    expect(body).toContain('setInputValue')
    // 存盘失败必须静默回落(不 preventDefault 之外的路径)——不能吞掉粘贴
    expect(body).not.toMatch(/notify\.error/)
  })

  it('the threshold is single-sourced from the composer cap', () => {
    expect(src).toMatch(/const PASTE_ATTACH_CHARS = MAX_USER_INPUT_CHARS/)
    expect(src).toMatch(/import \{[^}]*MAX_USER_INPUT_CHARS[^}]*\} from '\.\.\/\.\.\/agent\/engine\/engine-constants'/)
  })
})

describe('both locales carry the marker', () => {
  it('zh and en', () => {
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toMatch(
      /pasteAttached: '粘贴内容较长，已转为附件：\{\{name\}\}'/
    )
    expect(read('src/renderer/src/i18n/locales/en.ts')).toMatch(
      /pasteAttached: 'Long paste saved as attachment: \{\{name\}\}'/
    )
  })
})
