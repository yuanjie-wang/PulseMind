import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi } from 'vitest'
import { MessageGroup } from '../src/renderer/src/components/chat/MessageGroup'
import type { AgentMessage } from '../src/renderer/src/types/agent'

vi.mock('../src/renderer/src/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/renderer/src/i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@ant-design/x-markdown', () => ({ default: () => null }))
const noop = () => {}
const message = (id: string): AgentMessage => ({
  id, role: 'assistant', createdAt: '2026-09-17T00:00:00Z',
  contentBlocks: [{ type: 'tool_use', id: 'call', name: 'read', input: { file_path: '/example' } }],
})
function render(id: string) {
  return renderToStaticMarkup(React.createElement(MessageGroup, {
    msg: message(id), actions: 'none', onApproveTool: noop, onRejectTool: noop, onKillTool: noop,
  }))
}

describe('historical tool status', () => {
  // 本文件 mock 了 useTranslation（t 恒等返回 key），渲染产物断言走 key 面。
  it('does not call an unknown historical status instruction generation', () => {
    const html = render('stored-message')
    expect(html).toContain('messageGroup.statusUnknown')
    expect(html).not.toContain('messageGroup.generating')
  })
  it('retains the hint for a genuinely streaming tool message', () => {
    const html = render('streaming-exec')
    expect(html).toContain('messageGroup.generating')
    expect(html).not.toContain('messageGroup.statusUnknown')
  })
})
