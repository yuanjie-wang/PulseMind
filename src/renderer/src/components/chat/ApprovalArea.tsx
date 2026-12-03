/**
 * The approval area: the 跳过 / 运行 pair for calls the ladder is holding, laid out
 * under a *collapsed* header so answering never needs an expansion. Those two
 * buttons otherwise live only in the tool card — at the bottom of two collapsed
 * layers (the execution segment, then the tool card) — which made 审批 cost two
 * clicks: "需要展开折叠的消息至最里层".
 *
 * It renders only while the layer that owns it is collapsed, and expanding hands
 * the decision back to the card, so the pair is never on screen twice. It is a
 * sibling of the header, not a child: clicking a button must not toggle anything.
 *
 * Shared by the execution segment (one row per held call) and the tool block (a
 * single call) — hence `identity`, since the segment's collapsed header names
 * nothing while the tool block's own header sits directly above the area.
 */
import React from 'react'
import { Button, Space } from 'antd'
import { CheckCircleOutlined, CloseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons'
import type { ToolUseBlock } from '../../types/agent'
import { useTranslation } from '../../i18n/useTranslation'
import { getCachedMcpServers, subscribeCache } from '../../agent/mcp-cache'
import { toolDetailSummary, toolDisplayName } from './tool-summary'
import { APPROVAL_IN_ANIM } from './motion'

// The amber of the held tool headers (CollapsibleToolBlock's needsAction tint and
// ExecutionSegment's header text), so the area reads as the same state. The
// entrance (slide + a two-beat edge pulse) marks the moment a decision becomes
// yours; it replays on remount, which is only ever a deliberate re-open of the
// collapsed layer — never on its own.
const areaStyle: React.CSSProperties = {
  margin: '4px 0',
  padding: '8px 10px',
  background: 'var(--pm-warn-bg)',
  border: '1px solid var(--pm-warn-border)',
  borderRadius: 6,
  animation: APPROVAL_IN_ANIM
}

const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0
}

const nameStyle: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--pm-text-strong)',
  flexShrink: 0
}

const summaryStyle: React.CSSProperties = {
  fontSize: 12,
  color: 'var(--pm-text-muted)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  flex: 1
}

// The 「本次授权也覆盖 MCP」 line under a held script card (2026-12-02, A
// 整卡覆盖): without it the user has no way to know that approving the script
// also approves calls into servers that would otherwise each ask. Deliberately
// quiet (muted text, no icon) — it is information for the decision already on
// screen, not a second decision.
const mcpNoticeStyle: React.CSSProperties = {
  marginTop: 6,
  fontSize: 11,
  lineHeight: 1.5,
  color: 'var(--pm-text-muted)'
}

export function ApprovalArea({
  blocks,
  onApproveTool,
  onRejectTool,
  identity = false
}: {
  blocks: ToolUseBlock[]
  /** alwaysAllow: store the command's stable prefix in the session's
   *  本会话总是允许 list, then approve (PLAN-coding-contract P0-2 #7). Only the
   *  shell ladder carries it — MCP/page blocks simply never pass true. */
  onApproveTool: (toolUseId: string, alwaysAllow?: boolean) => void
  onRejectTool: (toolUseId: string) => void
  /** Repeat the tool name and its one-line summary in every row: the execution
   *  segment needs it (its collapsed header names nothing), the tool block's own
   *  header sits directly above and already shows both. */
  identity?: boolean
}): React.ReactElement | null {
  const { t, locale } = useTranslation()
  // Live MCP roster: the cache is seeded at engine construction and refreshed
  // on the main-process broadcast, so this stays right without extra IPC here.
  const mcpServers = React.useSyncExternalStore(subscribeCache, getCachedMcpServers)
  if (blocks.length === 0) return null
  return (
    // data-approval-area: the probe hook (scripts/probe-chat-approval.mjs). The
    // amber background is shared with a held tool header, so counting "amber boxes"
    // cannot tell the two apart — this can.
    <div style={areaStyle} data-approval-area="">
      {blocks.map((block, i) => {
        // The engine stamps the stable prefix only when it actually HELD an
        // exec call whose command can be allowlisted (ruling D3: desktop only —
        // the extension panel's mirror deliberately ships neither the stamp
        // nor this button).
        const allowKey = (block as { _allowKey?: string })._allowKey
        // Option A (user 2026-12-02): the ONE script card covers its MCP calls,
        // so name the servers that would otherwise each ask. Only connected ones
        // are callable, so only they are worth warning about.
        const mcpApprovalNames =
          block.name === 'script'
            ? mcpServers
                .filter((s) => s.config.requireApproval === true && s.status === 'connected')
                .map((s) => s.name)
            : []
        return (
          <div key={block.id} style={{ marginTop: i === 0 ? 0 : 6 }}>
            <div style={rowStyle}>
              {identity && <span style={nameStyle}>{toolDisplayName(block.name, t)}</span>}
              {identity && (
                // The full description on hover: the detail is one line, truncated.
                <span style={summaryStyle} title={String(block.input?.description ?? '')}>
                  {toolDetailSummary(block)}
                </span>
              )}
              <Space size="small" style={{ marginLeft: 'auto', flexShrink: 0 }}>
                <Button size="small" icon={<CloseCircleOutlined />} onClick={() => onRejectTool(block.id)}>
                  {t('commandCard.skip')}
                </Button>
                {!!allowKey && (
                  <Button size="small" icon={<CheckCircleOutlined />} onClick={() => onApproveTool(block.id, true)} title={allowKey}>
                    {t('commandCard.alwaysAllow')}
                  </Button>
                )}
                <Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={() => onApproveTool(block.id)}>
                  {t('commandCard.run')}
                </Button>
              </Space>
            </div>
            {mcpApprovalNames.length > 0 && (
              <div style={mcpNoticeStyle} data-script-mcp-notice="">
                {t('commandCard.scriptMcpNotice', {
                  servers: mcpApprovalNames.join(locale === 'zh' ? '、' : ', ')
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
