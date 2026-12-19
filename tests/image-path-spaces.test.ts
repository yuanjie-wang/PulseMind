/**
 * IMAGE_PATH_RE 空格路径（2026-12-15，Windows 实报「路径含空格图片相关链路坏」）：
 * MCP/浏览器工具回传文本里的图片路径要整条被认出并拷进 tmp/screenshot。
 * `D:\My Projects\shot.png`、`C:\Users\John Smith\.pulsemind\tmp\…` 这类含空格
 * 路径此前被字符类里的 `\s` 一票否决——最坏只捕到 `\shot.png` 尾巴——拷贝从不
 * 发生，聊天里图片渲染不出。规矩：空白不再是路径字符类的终点（换行/Tab 仍是）；
 * 散文误匹配由下游 copyFileToTmp 的失败兜底（success=false 不改写正文）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { PulseHost } from '../src/renderer/src/agent/host/types'

const { setHost } = await import('../src/renderer/src/agent/host')
const { saveImagesInText } = await import('../src/renderer/src/agent/image-utils')

const EXISTING = new Set<string>([
  'D:\\My Projects\\shot.png',
  '/home/my pics/photo.png',
  'D:\\no space\\pic.jpg',
  'C:\\Users\\John Smith\\.pulsemind\\tmp\\screenshot\\x.jpg',
  // MCP 结果常以 JSON 形态到达：反斜杠在 JSON 文本里翻倍
  'D:\\\\My Projects\\\\a.png',
  'D:\\a b\\x.png',
  '/notes .jpg',
])
let tmpSeq = 0
const copied: string[] = []

beforeEach(() => {
  copied.length = 0
  tmpSeq = 0
  setHost({
    copyFileToTmp: async (p: string) => {
      copied.push(p)
      if (!EXISTING.has(p)) return { success: false, path: '' }
      return { success: true, path: `~/.pulsemind/tmp/screenshot/off_${++tmpSeq}.png` }
    },
    saveBase64Image: async () => ({ success: false, path: '' }),
  } as unknown as PulseHost)
})

describe('saveImagesInText：含空格的图片路径整条捕获（2026-12-15）', () => {
  it('windows 空格路径整条拷贝并改写为 tmp 路径（不再截成 \\shot.png 尾巴）', async () => {
    const text = '截图已保存：D:\\My Projects\\shot.png，请查看。'
    const out = await saveImagesInText(text)
    expect(copied).toEqual(['D:\\My Projects\\shot.png'])
    expect(out).not.toContain('D:\\My Projects\\shot.png')
    expect(out).toContain('~/.pulsemind/tmp/screenshot/off_1.png')
  })

  it('unix 空格路径同样整条捕获', async () => {
    const out = await saveImagesInText('saved at /home/my pics/photo.png for review')
    expect(copied).toEqual(['/home/my pics/photo.png'])
    expect(out).toContain('~/.pulsemind/tmp/screenshot/off_1.png')
  })

  it('无空格路径回归：行为不变', async () => {
    const out = await saveImagesInText('done: D:\\no space\\pic.jpg')
    expect(copied).toEqual(['D:\\no space\\pic.jpg'])
    expect(out).toContain('~/.pulsemind/tmp/screenshot/off_1.png')
  })

  it('JSON 转义形态（双反斜杠）的空格路径也整条捕获并原位改写', async () => {
    const text = '{"screenshot": "D:\\\\My Projects\\\\a.png"}'
    const out = await saveImagesInText(text)
    expect(copied).toEqual(['D:\\\\My Projects\\\\a.png'])
    expect(out).toContain('~/.pulsemind/tmp/screenshot/off_1.png')
  })

  it('tmp 下的绝对路径（用户名带空格）整条捕获', async () => {
    const out = await saveImagesInText('C:\\Users\\John Smith\\.pulsemind\\tmp\\screenshot\\x.jpg')
    expect(copied).toEqual(['C:\\Users\\John Smith\\.pulsemind\\tmp\\screenshot\\x.jpg'])
    expect(out).toContain('~/.pulsemind/tmp/screenshot/off_1.png')
  })

  it('散文误匹配无害：copy 失败不改写正文', async () => {
    const text = 'see /the docs about .png files for details'
    const out = await saveImagesInText(text)
    expect(copied).toEqual(['/the docs about .png'])
    expect(out).toBe(text)
  })

  it('换行仍是终点：两行各自成候选，互不粘连', async () => {
    const text = 'one: D:\\a b\\x.png\nsecond line mentions /notes .jpg file'
    const out = await saveImagesInText(text)
    expect(copied).toContain('D:\\a b\\x.png')
    expect(copied).toContain('/notes .jpg')
    expect(out).toContain('~/.pulsemind/tmp/screenshot/')
  })
})
