/**
 * 关于页的数字与 0.5.3 文案（2026-12-01）。
 *
 * 这页每次发布靠手改，数字漂移过：`script` 加入后仍写「35 个内置工具」，
 * `page_execute_js` 从 0.4.0 起就没算进「8 个页面工具」。数字不再靠人眼——
 * 直接对工具定义数组取长度，页面里写错当场红。
 *
 * 断言只看**正文**（剥掉 `//` 注释行）：文件头的发布说明也提到这些词，
 * 不能拿注释给正文背书。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { BUILT_IN_TOOLS, PAGE_BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { PAGE_TOOL_NAMES } from '../src/shared/agent-protocol/page-tools'

const page = readFileSync(new URL('../src/renderer/src/components/settings/AboutPage.tsx', import.meta.url), 'utf8')
const bodyOnly = page
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('//'))
  .join('\n')

describe('AboutPage feature counts (2026-12-01)', () => {
  it('built-in tool count matches the registry', () => {
    const tools = BUILT_IN_TOOLS.length
    expect(tools).toBeGreaterThan(0)
    expect(bodyOnly).toContain(`${tools} 个内置工具`)
    expect(bodyOnly).toContain(`${tools} 个默认全开`)
    expect(bodyOnly).toContain(`${tools} built-in tools`)
    expect(bodyOnly).toContain(`all ${tools} on by default`)
  })

  it('page tool count matches the protocol whitelist', () => {
    const pageTools = PAGE_TOOL_NAMES.length
    // 工具定义数组与协议名单是同一份事实——先自检，再查页面文案
    expect(PAGE_BUILT_IN_TOOLS.length).toBe(pageTools)
    expect(bodyOnly).toContain(`${pageTools} 个页面工具`)
    expect(bodyOnly).toContain(`${pageTools} page tools`)
  })

  it('0.5.3 features are introduced in both languages', () => {
    for (const needle of ['图片输入', 'script', '窗口大小与缩放', '压缩线']) expect(bodyOnly).toContain(needle)
    for (const needle of ['image input', 'script orchestration', 'Viewport and zoom', 'compaction line']) {
      expect(bodyOnly).toContain(needle)
    }
  })

  it('0.5.4 features are introduced in both languages', () => {
    for (const needle of ['按需加载', '斜杠命令', '结构化 Word 生成', '交付检查与预演', '视觉兜底', '沉浸式编辑', '从此分叉', '缓存会话亲和', '来源陈旧提醒']) {
      expect(bodyOnly).toContain(needle)
    }
    for (const needle of [
      'loaded on demand',
      'Slash Commands',
      'Structured Word generation',
      'Delivery checks & dry run',
      'Visual fallback',
      'Immersive editing',
      'cache session affinity',
      'Stale-source marker',
    ]) {
      expect(bodyOnly).toContain(needle)
    }
  })
})
