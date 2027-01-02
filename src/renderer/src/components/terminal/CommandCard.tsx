import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Button, Tooltip, Typography, Space, Spin } from 'antd'
import { DownOutlined, RightOutlined, LeftOutlined, PlayCircleOutlined, CloseCircleOutlined, StopOutlined, LoadingOutlined, CheckCircleOutlined, SendOutlined, CloseOutlined, CheckOutlined, CommentOutlined, SettingOutlined, HourglassOutlined, EditOutlined, ExportOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import type { ToolUseBlock } from '../../types/agent'
import { toolDisplayName, toolObjectSummary } from '../chat/tool-summary'
import { resultSummary } from '../../../../shared/tool-display/result-summary'
import { buildEditDiffModel, countChangedLines, type EditDiffModel, type EditDiffLine } from '../../../../shared/tool-display/edit-diff'
import { deriveEditReveal, deriveReadReveal, type EditRevealTarget } from '../../../../shared/tool-display/edit-reveal'
import { isImeConfirmKey } from '../../../../shared/ui/ime'
import { MESSAGE_CARD_INSET_X } from '../../../../shared/ui/layout-widths'
import { CodeHighlight } from '../common/CodeHighlight'
import { openInPreviewPane } from '../../stores/previewPaneStore'

// Keyframe animation for skeleton pulse effect (injected once)
const pulseKeyframe = `@keyframes pulsemind-skeleton-pulse {
  0% { opacity: 0.4; }
  50% { opacity: 0.8; }
  100% { opacity: 0.4; }
}`
let keyframesInjected = false
if (typeof document !== 'undefined' && !keyframesInjected) {
  const el = document.createElement('style')
  el.textContent = pulseKeyframe
  document.head.appendChild(el)
  keyframesInjected = true
}

// The clickable object path (PLAN-ide-linkage 1c): hover-only underline keeps
// the verbatim-object red line (paths are never restyled into buttons at
// rest); the hover tint reuses the card's add-color. Click = preview pane
// (the FileRefChip pathway, resolved against the on-screen workspace).
const pathLinkSheet = `.pm-card-pathlink { cursor: pointer; }
.pm-card-pathlink:hover { text-decoration: underline; text-underline-offset: 3px; color: #4ec9b0; }`
let pathSheetInjected = false
if (typeof document !== 'undefined' && !pathSheetInjected) {
  const el = document.createElement('style')
  el.textContent = pathLinkSheet
  document.head.appendChild(el)
  pathSheetInjected = true
}

/** Tools whose object line is (or begins with) the verbatim `file_path` —
 *  that prefix becomes the jump. office_export is excluded: its object line
 *  leads with the format, and the deliverable force-opens itself on completion. */
const OBJECT_PATH_TOOLS = new Set([
  'read', 'write', 'edit',
  'office_edit', 'office_read', 'office_search',
  // Retired names riding persisted transcripts — history keeps its jumps.
  'docx_edit', 'xlsx_edit', 'pptx_edit',
])

/** The reveal a card click carries: read jumps to its range start, a
 *  COMPLETED edit to its change anchor (a failed edit's input describes a
 *  change that never landed — no anchor). */
function cardReveal(block: ToolUseBlock): EditRevealTarget | undefined {
  if (block.name === 'read') return deriveReadReveal(block.input) ?? undefined
  if (block.name === 'edit' && block.status === 'completed') return deriveEditReveal(block.input) ?? undefined
  return undefined
}

const { Text } = Typography

interface CommandCardProps {
  block: ToolUseBlock
  /** Live background spawn_agent ledger row (M3 visualization): passed by the
   *  transcript card while the background task is queued/running. */
  backgroundAgent?: { status?: string; progress?: string }
  onApprove?: () => void
  onReject?: () => void
  onKill?: () => void
  /** 运行中「转入后台」（PLAN-background-tasks A）：与终止同位、运行中常驻
   *  （裁定：短命令转了无害，最简且语义诚实）。前置存在性由宿主判定。 */
  onPromote?: () => void
  onToolResponse?: (toolUseId: string, response: string) => void
}

const cardStyle: React.CSSProperties = {
  background: '#1e1e1e',
  borderRadius: 8,
  padding: 12,
  marginTop: 8,
  marginBottom: 4,
  fontFamily: "'SF Mono', 'Menlo', 'Consolas', monospace",
  fontSize: 13,
  lineHeight: 1.5
}

const headerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 8,
  color: '#e0e0e0'
}

const commandLineStyle: React.CSSProperties = {
  color: '#89d185',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  marginBottom: 8,
  background: '#252526',
  border: '1px solid #333',
  borderRadius: 4,
  padding: '8px 10px'
}

const outputStyle: React.CSSProperties = {
  color: '#d4d4d4',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  maxHeight: 300,
  overflowY: 'auto',
  background: '#252526',
  border: '1px solid #333',
  padding: 8,
  borderRadius: 4,
  fontSize: 12,
  marginBottom: 4
}

const sectionLabelStyle: React.CSSProperties = {
  // 主题灰（暗色 token 同为 #999，亮色 #6a6a6a 比写死的 #8a8a8a 更可读）。
  color: 'var(--pm-text-quiet)',
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: 0.5,
  marginBottom: 4,
  userSelect: 'none'
}

// ── ask_user inline interaction ──────────────────────────────────────
// 2026-10-06 redesign after the AskUserQuestion line of agent UIs (ZCode /
// Claude Code's AskUserQuestion, Cline's follow-up suggestions): choices are
// full-width option ROWS with a radio (single) / checkbox (multi) affordance
// instead of loose antd buttons, and the custom answer is the list's last row
// (same shape) instead of a detached 300px input. The skin is one injected
// sheet — inline styles cannot hover, and antd Buttons cannot take a
// per-instance hover accent. Rows are plain buttons carrying ONLY the choice
// text: both ask probes read textContent verbatim (chat `^(生产|…)$`,
// panel `allTextContents`), so the affordance must stay a childless span.
const askUserSheet = `
.pm-ask-rows { display: flex; flex-direction: column; gap: 6px; }
.pm-ask-row {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 7px 12px; border: 1px solid var(--pm-border-soft);
  border-radius: 8px; background: var(--pm-elevated); color: var(--pm-ink);
  font-size: 13px; line-height: 1.5; text-align: left; font-family: inherit;
  cursor: pointer; transition: border-color 0.15s, background 0.15s;
}
.pm-ask-row:hover { border-color: var(--pm-link); background: var(--pm-link-bg); }
.pm-ask-row:focus-visible { outline: 2px solid var(--pm-link); outline-offset: 1px; }
.pm-ask-afford { width: 14px; height: 14px; flex-shrink: 0; border: 1.5px solid var(--pm-text-faint); position: relative; transition: border-color 0.15s, background 0.15s; }
.pm-ask-afford-radio { border-radius: 50%; }
.pm-ask-afford-check { border-radius: 4px; }
.pm-ask-row:hover .pm-ask-afford { border-color: var(--pm-link); }
.pm-ask-row:hover .pm-ask-afford-radio::after { content: ''; position: absolute; inset: 3px; border-radius: 50%; background: var(--pm-link); }
.pm-ask-row-on, .pm-ask-row-on:hover { border-color: var(--pm-link); background: var(--pm-link-bg); }
.pm-ask-row-on .pm-ask-afford {
  border-color: var(--pm-link);
  background: var(--pm-link) center / 8px no-repeat
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3.5 8.5l3 3 6-7' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
}
/* Dark: --pm-elevated and --pm-fill are both #1f1f1f, so an elevated row on
   the fill card would vanish into it — light's white-on-grey step needs the
   dark counterpart of the same role. --pm-sunk (#333) is that documented rung
   ("one step off the surface it sits on — darker in light, lighter in dark"),
   with --pm-border (#424242) above it or the #333 border-soft would dissolve
   into the row's own ground. */
html[data-theme='dark'] .pm-ask-row,
html[data-theme='dark'] .pm-ask-customrow { background: var(--pm-sunk); border-color: var(--pm-border); }
html[data-theme='dark'] .pm-ask-row-on, html[data-theme='dark'] .pm-ask-row-on:hover { border-color: var(--pm-link); }
.pm-ask-customrow {
  display: flex; align-items: center; gap: 8px; padding: 5px 8px 5px 12px;
  border: 1px solid var(--pm-border-soft); border-radius: 8px;
  background: var(--pm-elevated); transition: border-color 0.15s, box-shadow 0.15s;
}
.pm-ask-customrow:focus-within { border-color: var(--pm-link); box-shadow: 0 0 0 3px var(--pm-link-bg); }
.pm-ask-customrow .pm-ask-editicon { color: var(--pm-text-faint); font-size: 13px; flex-shrink: 0; }
.pm-ask-customrow input { flex: 1; min-width: 0; height: 24px; border: none; outline: none; background: transparent; color: var(--pm-ink); font-family: inherit; font-size: 13px; }
.pm-ask-customrow input::placeholder { color: var(--pm-text-quiet); }
.pm-ask-send {
  flex-shrink: 0; width: 24px; height: 24px; display: flex; align-items: center;
  justify-content: center; border: none; border-radius: 6px; background: transparent;
  color: var(--pm-text-faint); font-size: 13px; cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.pm-ask-send:not(:disabled):hover { background: var(--pm-link-bg); color: var(--pm-link); }
.pm-ask-send:disabled { opacity: 0.45; cursor: default; }
`
let askSheetInjected = false
if (typeof document !== 'undefined' && !askSheetInjected) {
  const el = document.createElement('style')
  el.textContent = askUserSheet
  document.head.appendChild(el)
  askSheetInjected = true
}

const askPromptStyle: React.CSSProperties = {
  color: 'var(--pm-ink)',
  marginBottom: 10,
  fontSize: 14,
  lineHeight: 1.6,
  fontWeight: 500
}

// The ask card shell: message-layer surfaces (PLAN-dark-mode M2/T2 — the
// terminal body does not follow the theme), and the font with them —
// cardStyle's monospace family is the terminal's, not the ask card's.
const askCardStyle: React.CSSProperties = {
  ...cardStyle,
  background: 'var(--pm-fill)',
  color: 'var(--pm-ink)',
  fontFamily: 'inherit',
  padding: 14,
  // 左右各内收一档（2026-12-30，user「ask user 块增加左右两侧的 12px margin」；
  // 2026-12-31「三者要等宽，都要居中」起与 ui / html 卡共用 MESSAGE_CARD_INSET_X
  // 单源）：问题卡不是终端卡，从消息列两侧再让一档；纵向间距沿用 cardStyle 的
  // marginTop/marginBottom 不动。
  marginLeft: MESSAGE_CARD_INSET_X,
  marginRight: MESSAGE_CARD_INSET_X
}

// Small header badge (可多选 / 第 x/y 题): 11px quiet ink on a fill-hover pill.
const askBadgeStyle: React.CSSProperties = {
  color: 'var(--pm-text-quiet)',
  fontSize: 11,
  fontWeight: 400,
  background: 'var(--pm-fill-hover)',
  padding: '1px 8px',
  borderRadius: 4,
  lineHeight: '16px'
}

function AskUserChoices({
  block,
  onToolResponse,
  selected: selectedProp,
  onSelectedChange,
  customInput: customInputProp,
  onCustomInputChange
}: {
  block: ToolUseBlock
  onToolResponse?: (toolUseId: string, response: string) => void
  // 批卡（AskUserBatchCard）的受控通道：多选勾选与自定义输入挂在批卡上按
  // blockId 记账，切页签卸载重挂后半截答案不丢。缺省 = 内部 state，单题
  // CommandCard 路径的行为不变。
  selected?: Set<string>
  onSelectedChange?: (next: Set<string>) => void
  customInput?: string
  onCustomInputChange?: (next: string) => void
}): React.ReactElement {
  const prompt = String(block.input?.prompt || '')
  const choicesStr = String(block.input?.choices || '')
  const multi = block.input?.multi === true
  const choices = choicesStr.split(',').map((c) => c.trim()).filter(Boolean)
  // 受控值缺席时回落内部 state——两条路径共用同一份代码。
  const [selectedInner, setSelectedInner] = useState<Set<string>>(new Set())
  const selected = selectedProp ?? selectedInner
  const setSelected = (next: Set<string>): void => {
    setSelectedInner(next)
    onSelectedChange?.(next)
  }
  const [customInputInner, setCustomInputInner] = useState('')
  const customInput = customInputProp ?? customInputInner
  const setCustomInput = (next: string): void => {
    setCustomInputInner(next)
    onCustomInputChange?.(next)
  }
  // compositionend 时刻 —— isImeConfirmKey 的第三层判据（macOS 上确认上屏时
  // compositionend 先于 keydown，前两层判据在那里都看不见）。
  const imeEndedAtRef = useRef(0)
  const { t } = useTranslation()

  if (block.status === 'completed') {
    return (
      <>
        {/* Prompt */}
        <div style={askPromptStyle}>
          {prompt}
        </div>
        {block.output && (
          <div style={{ color: 'var(--pm-text-body)', marginBottom: 4, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
            <CheckCircleOutlined style={{ color: 'var(--pm-success)', fontSize: 14 }} />
            <span>{t('commandCard.selected', { value: block.output })}</span>
          </div>
        )}
      </>
    )
  }

  if (block.status === 'rejected') {
    return (
      <>
        <div style={askPromptStyle}>
          {prompt}
        </div>
        <Text style={{ color: 'var(--pm-error)', fontSize: 12 }}><CloseOutlined style={{marginRight:4,fontSize:12}} />{t('commandCard.skippedByUser')}</Text>
      </>
    )
  }

  // Running / awaiting user input. Single choice answers on click (established
  // behavior, both probes pin the immediate report); multi toggles rows and
  // confirms explicitly. The column is capped at 420px — full chat-column
  // width would stretch one-word options into bars.
  const submitCustom = () => {
    const val = customInput.trim()
    if (val) onToolResponse?.(block.id, val)
  }
  return (
    <>
      {/* Prompt */}
      <div style={{ ...askPromptStyle, marginBottom: 12 }}>
        {prompt}
      </div>

      <div style={{ maxWidth: 420 }}>
        {/* Option rows */}
        <div className="pm-ask-rows">
          {choices.map((choice) =>
            multi ? (
              <button
                key={choice}
                type="button"
                className={`pm-ask-row${selected.has(choice) ? ' pm-ask-row-on' : ''}`}
                onClick={() => {
                  const next = new Set(selected)
                  if (next.has(choice)) {
                    next.delete(choice)
                  } else {
                    next.add(choice)
                  }
                  setSelected(next)
                }}
              >
                <span className="pm-ask-afford pm-ask-afford-check" />
                <span>{choice}</span>
              </button>
            ) : (
              <button
                key={choice}
                type="button"
                className="pm-ask-row"
                onClick={() => onToolResponse?.(block.id, choice)}
              >
                <span className="pm-ask-afford pm-ask-afford-radio" />
                <span>{choice}</span>
              </button>
            )
          )}
        </div>

        {/* Confirm button for multi-select — persistent (user 2026-10-06:
            appear-on-first-pick made the button's location jump right as the
            user started clicking), disabled until a pick, and the count is
            gone from the label — the checked rows ARE the count. */}
        {multi && (
          <Button
            size="small"
            type="primary"
            icon={<CheckCircleOutlined />}
            style={{ marginTop: 8 }}
            disabled={selected.size === 0}
            onClick={() => onToolResponse?.(block.id, Array.from(selected).join(', '))}
          >
            {t('commandCard.confirm')}
          </Button>
        )}

        {/* Custom answer — the list's last row, same shape as the options */}
        <div className="pm-ask-customrow" style={{ marginTop: 8 }}>
          <EditOutlined className="pm-ask-editicon" />
          <input
            placeholder={t('commandCard.customInputPlaceholder')}
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
            onCompositionEnd={() => { imeEndedAtRef.current = Date.now() }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              // 输入法「确认上屏」的那一下回车不是提交答案：拼音模式下它把组合
              // 串（含用户输入的英文）上屏，漏挡就直接把半截内容当答案发出去了，
              // 不可逆。三层判据见 shared/ui/ime.ts。
              if (isImeConfirmKey(e.nativeEvent, imeEndedAtRef.current)) return
              submitCustom()
            }}
          />
          <button
            type="button"
            className="pm-ask-send"
            disabled={!customInput.trim()}
            onClick={submitCustom}
          >
            <SendOutlined />
          </button>
        </div>
      </div>
    </>
  )
}

// ── merged multi-question card (2026-10-06; tabs 2026-12-30) ─────────
// One turn can dispatch several ask_user calls in a single batch; N separate
// cards scatter the decision surface and bury the 「还有下一题」 signal. The
// batch card merges them into ONE card (MessageGroup mounts it at the first
// ask block's position). Since 2026-12-30 the walk is not lock-step: with 2+
// unsettled questions a light ‹ x/y › pager sits in the header (user's second
// ruling the same day: the tab-chip strip felt heavy — arrows only) and the
// user answers them in ANY order; settled ones stay collapsed to a summary
// line (no pager entry — the summary already carries the answer, and an
// all-settled history card reads as a compact Q&A record). Auto-advance
// survives: answering drops the manual
// override and the pane falls back to the first unsettled question. Three
// load-bearing behaviors: the advance latches LOCALLY (`localAnswers`) — the
// engine's tool_status patch lands a beat later and the stepper must not wait
// for it (the extension panel's answeredRef lesson) — in-progress multi-select
// picks and custom input ride on the batch card keyed by block id so a pager
// switch doesn't lose them — and the card swallows clicks for a beat after
// each answer, because the auto-advance re-renders under the pointer and the
// second click of a double click would land on the NEXT question's rows.
// Desktop-only: the extension panel lists tool blocks individually by design
// and keeps its per-block cards.

export function AskUserBatchCard({ blocks, onToolResponse }: {
  blocks: ToolUseBlock[]
  onToolResponse?: (toolUseId: string, response: string) => void
}): React.ReactElement {
  const { t } = useTranslation()
  const [localAnswers, setLocalAnswers] = useState<Record<string, string>>({})
  // 进行中的多选勾选 / 自定义输入按 blockId 挂在批卡上：AskUserChoices 随
  // 翻页切换卸载重挂，受控通道让半截答案不丢。
  const [draftSelections, setDraftSelections] = useState<Record<string, Set<string>>>({})
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({})
  // 手动切到的题（null = 跟随自动步进）；指向的题一旦被答掉即失效回落。
  const [manualIdx, setManualIdx] = useState<number | null>(null)
  const lockUntilRef = useRef(0)
  // 切页/作答的视觉锚定（2026-12-30，user「切换问题时不要上下移动页面」）：
  // 点击时记下卡片的视口位置，提交后把滚动容器拨回去——提问卡是表单，高度
  // 随交互变化不该拖动整页。awaiting 期间尾部跟随的自动钉底已被 ChatView 的
  // shouldSnap 否决，这里的补偿不会被回写；要拨的只有收缩方向浏览器对
  // scrollTop 的夹取（放大方向 scrollTop 不动，卡片本就不移位）。
  const cardRef = useRef<HTMLDivElement>(null)
  const anchorTopRef = useRef<number | null>(null)
  const captureAnchor = (): void => {
    const el = cardRef.current
    anchorTopRef.current = el ? el.getBoundingClientRect().top : null
  }
  useLayoutEffect(() => {
    const top = anchorTopRef.current
    if (top == null) return
    anchorTopRef.current = null
    const el = cardRef.current
    if (!el) return
    const delta = el.getBoundingClientRect().top - top
    if (delta === 0) return
    let p: HTMLElement | null = el.parentElement
    while (p) {
      const oy = getComputedStyle(p).overflowY
      if (oy === 'auto' || oy === 'scroll') { p.scrollTop += delta; break }
      p = p.parentElement
    }
  })

  const settled = (b: ToolUseBlock): boolean =>
    b.status === 'completed' || b.status === 'rejected' || localAnswers[b.id] != null
  const firstUnsettled = blocks.findIndex((b) => !settled(b))
  const allSettled = firstUnsettled === -1
  // 活跃题：手动切换优先（未答题才可点），否则回落第一个未答题——作答后
  // manualIdx 置空，自动步进到下一题的习惯保留。
  const activeIdx = manualIdx != null && manualIdx < blocks.length && !settled(blocks[manualIdx])
    ? manualIdx
    : firstUnsettled
  const current = allSettled ? null : blocks[activeIdx]
  // 轻量翻页器（2026-12-30 二轮，user「页签模式有点重，改成左右切换箭头」）：
  // ‹/› 只在未答题间步进（‹ 找活跃题之前最近的未答题，› 找之后最近的），
  // 到端点置灰；只剩一个未答题时整个翻页器不出现（单题卡同形态）。
  const navCount = blocks.filter((b) => !settled(b)).length
  let prevIdx: number | null = null
  for (let i = Math.max(activeIdx, 0) - 1; i >= 0; i--) {
    if (!settled(blocks[i])) { prevIdx = i; break }
  }
  let nextIdx: number | null = null
  for (let i = activeIdx + 1; i < blocks.length; i++) {
    if (!settled(blocks[i])) { nextIdx = i; break }
  }
  // 「整理中」的唯一正当理由：choices 还没流完整、渲染不出选项行。不能按
  // status 判——保存时 status 被剥掉（runtime-only），未回答的 ask 恢复后
  // status 是 undefined，按 status 判会把恢复的未答题永远卡在整理中
  // （user 实报 2026-12-30「重启后没有展示选项」）。choices 在 = 行可渲染。
  const currentStreaming = current != null && !String(current.input?.choices || '').trim()

  const answer = (id: string, response: string): void => {
    if (localAnswers[id] != null) return
    captureAnchor()
    lockUntilRef.current = Date.now() + 350
    setLocalAnswers((prev) => ({ ...prev, [id]: response }))
    setManualIdx(null)
    onToolResponse?.(id, response)
  }

  return (
    <div
      ref={cardRef}
      data-ask-batch=""
      {...(allSettled ? {} : { 'data-ask-pending': '' })}
      style={askCardStyle}
      onClickCapture={(e) => {
        if (Date.now() < lockUntilRef.current) {
          e.stopPropagation()
          e.preventDefault()
        }
      }}
    >
      <div style={headerStyle}>
        <span style={{ fontSize: 16 }}>
          <CommentOutlined style={{ color: 'var(--pm-text-secondary)' }} />
        </span>
        <Text strong style={{ color: 'var(--pm-ink)', fontSize: 13 }}>
          {t('commandCard.question')}
        </Text>
        {/* 轻量翻页器：‹ x/y ›，只在未答题间步进（未答题 ≥2 才出现）。
            悬停标签走 antd Tooltip（design-ladder 规范：裸 title 的纯图标
            按钮会红），0.4s 延迟同 WorkspaceTabStrip 关闭钮。 */}
        {navCount >= 2 && (
          <>
            <Tooltip title={t('commandCard.prevQuestion')} mouseEnterDelay={0.4}>
              <button
                type="button"
                data-ask-prev=""
                className="pm-ask-send"
                aria-label={t('commandCard.prevQuestion')}
                disabled={prevIdx == null}
                style={{ marginLeft: 2 }}
                onClick={() => { captureAnchor(); if (prevIdx != null) setManualIdx(prevIdx) }}
              >
                <LeftOutlined style={{ fontSize: 11 }} />
              </button>
            </Tooltip>
            <span style={askBadgeStyle}>
              {t('commandCard.questionProgress', { current: activeIdx + 1, total: blocks.length })}
            </span>
            <Tooltip title={t('commandCard.nextQuestion')} mouseEnterDelay={0.4}>
              <button
                type="button"
                data-ask-next=""
                className="pm-ask-send"
                aria-label={t('commandCard.nextQuestion')}
                disabled={nextIdx == null}
                onClick={() => { captureAnchor(); if (nextIdx != null) setManualIdx(nextIdx) }}
              >
                <RightOutlined style={{ fontSize: 11 }} />
              </button>
            </Tooltip>
          </>
        )}
        {blocks.length > 1 && navCount < 2 && (
          <span style={askBadgeStyle}>
            {t('commandCard.questionProgress', { current: allSettled ? blocks.length : activeIdx + 1, total: blocks.length })}
          </span>
        )}
        {current?.input?.multi === true && (
          <span style={askBadgeStyle}>{t('commandCard.multiSelectHint')}</span>
        )}
      </div>

      {/* Settled questions: one summary line each */}
      {blocks.filter(settled).map((b) => {
        const rejected = b.status === 'rejected'
        return (
          <div key={b.id} style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--pm-ink)' }}>
              {rejected
                ? <CloseOutlined style={{ color: 'var(--pm-error)', fontSize: 12 }} />
                : <CheckCircleOutlined style={{ color: 'var(--pm-success)', fontSize: 13 }} />}
              <span>{String(b.input?.prompt || '')}</span>
            </div>
            <div style={{ marginLeft: 19, fontSize: 12, color: rejected ? 'var(--pm-error)' : 'var(--pm-text-muted)' }}>
              {rejected
                ? t('commandCard.skippedByUser')
                : t('commandCard.selected', { value: b.output || localAnswers[b.id] || '' })}
            </div>
          </div>
        )
      })}

      {/* The active question carries the rows */}
      {current && (
        currentStreaming ? (
          <Text style={{ color: 'var(--pm-text-muted)', fontSize: 12, fontStyle: 'italic' }}>
            {t('commandCard.askGenerating')}
          </Text>
        ) : (
          <AskUserChoices
            key={current.id}
            block={current}
            onToolResponse={answer}
            selected={draftSelections[current.id]}
            onSelectedChange={(next) => setDraftSelections((prev) => ({ ...prev, [current.id]: next }))}
            customInput={draftInputs[current.id]}
            onCustomInputChange={(next) => setDraftInputs((prev) => ({ ...prev, [current.id]: next }))}
          />
        )
      )}
    </div>
  )
}

// ── Edit diff / write preview (PLAN-tool-ux T3, D3-C; rewritten P0-4) ──
// The edit card renders a REAL diff via shared/tool-display/edit-diff.ts —
// hunks with context and line numbers, both input modes (diff / search-replace) —
// and never silently truncates: long diffs fold behind an explicit
// 「共 N 行变更 (+a / −d)」 header that expands to the full text. Colors reuse
// the card's theme tokens (--pm-success / --pm-error) — no new skin. The extension
// panel consumes the SAME shared model (ui/MessageBlocks.tsx); only styling
// differs there.

const DIFF_FOLD_PREVIEW_LINES = 6

/** Memoized model computation: the LCS guard bounds worst-case inputs, but the
 *  generator must still not re-run on every parent render. The model is pure —
 *  the raw strings are the only dependency. */
const EditDiffCard = React.memo(function EditDiffCard({ input }: { input: Record<string, unknown> }): React.ReactElement | null {
  const model = useMemo(
    () => buildEditDiffModel(input),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- identity of the strings is the input
    [input.diff, input.old_str, input.new_str]
  )
  if (model.lines.length === 0 && !model.error) return null
  return <EditDiffView model={model} />
})

/** Exported for the 回合改动报告's row expansion (DeliverableRows): the same
 *  model renderer the tool cards use, so a turn's inline diffs can never
 *  drift from what the call cards show. */
export function EditDiffView({ model }: { model: EditDiffModel }): React.ReactElement {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const { added, removed } = countChangedLines(model.lines)
  if (model.error) {
    return (
      <div style={{ marginBottom: 8 }}>
        <div style={sectionLabelStyle}>Diff</div>
        <div className="pm-selectable" style={{ background: 'var(--pm-code-bg)', border: '1px solid var(--pm-tile-border)', borderRadius: 4, padding: '6px 8px', fontSize: 12, color: 'var(--pm-warn)' }}>
          {model.error}
        </div>
      </div>
    )
  }
  const total = model.lines.length
  const foldable = total > DIFF_FOLD_PREVIEW_LINES
  const visible = foldable && !expanded ? model.lines.slice(0, DIFF_FOLD_PREVIEW_LINES) : model.lines
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={sectionLabelStyle}>
        Diff{total > 0 && t('commandCard.diffStat', { added, removed })}
      </div>
      <div className="pm-selectable" style={{ background: 'var(--pm-code-bg)', border: '1px solid var(--pm-tile-border)', borderRadius: 4, padding: '6px 8px', fontSize: 12 }}>
        {visible.map((line, i) => (
          <EditDiffRow key={i} line={line} />
        ))}
        {total === 0 && (
          <div style={{ color: 'var(--pm-text-quiet)', fontSize: 11 }}>{t('commandCard.noChanges')}</div>
        )}
      </div>
      {foldable && (
        <Button
          type="text"
          size="small"
          onClick={() => setExpanded(!expanded)}
          style={{ color: 'var(--pm-text-quiet)', fontSize: 11, padding: '0 4px' }}
        >
          {expanded
            ? t('commandCard.collapse')
            : t('commandCard.expandAll', { total, lines: added + removed, added, removed })}
        </Button>
      )}
    </div>
  )
}

function EditDiffRow({ line }: { line: EditDiffLine }): React.ReactElement {
  const rowStyle: React.CSSProperties = { display: 'flex', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }
  if (line.type === 'meta') {
    return <div style={{ ...rowStyle, color: 'var(--pm-warn)' }}>{line.text}</div>
  }
  const gutter: React.CSSProperties = {
    flexShrink: 0,
    width: 68,
    textAlign: 'right',
    paddingRight: 8,
    color: '#6e6e6e',
    userSelect: 'none',
    fontSize: 11,
    lineHeight: 'inherit'
  }
  if (line.type === 'ctx') {
    return (
      <div style={{ ...rowStyle, color: 'var(--pm-text-muted)' }}>
        <span style={gutter}>{line.oldNo != null ? `${line.oldNo}\u2002${line.newNo ?? ''}` : ''}</span>
        <span>{line.text}</span>
      </div>
    )
  }
  const isAdd = line.type === 'add'
  return (
    <div style={{
      ...rowStyle,
      // 主题 token（2026-12-27 user「回合卡 diff 的绿色是蓝绿色，和其它地方
      // 不一致」）：#4ec9b0 是 VS Code 暗色 teal，与应用绿 --pm-success 不同
      // 色相；行底浓度对齐审阅 diff 的 8%。
      color: isAdd ? 'var(--pm-success)' : 'var(--pm-error)',
      background: isAdd
        ? 'color-mix(in srgb, var(--pm-success) 8%, transparent)'
        : 'color-mix(in srgb, var(--pm-error) 8%, transparent)'
    }}>
      <span style={gutter}>{isAdd ? line.newNo : line.oldNo}</span>
      <span style={{ whiteSpace: 'pre-wrap' }}>{`${isAdd ? '+' : '-'} ${line.text}`}</span>
    </div>
  )
}

// Write preview keeps its own short cap (whole-file writes need no reviewable
// history — the file itself is the artifact).
const MAX_WRITE_PREVIEW_LINES = 8

function WritePreview({ content }: { content: string }): React.ReactElement {
  const { t } = useTranslation()
  const lines = content.split('\n')
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ ...sectionLabelStyle, color: 'var(--pm-success)' }}>{t('commandCard.addedLines', { count: lines.length })}</div>
      <div className="pm-selectable" style={{ background: 'var(--pm-code-bg)', border: '1px solid var(--pm-tile-border)', borderRadius: 4, padding: '6px 8px', fontSize: 12 }}>
        {lines.slice(0, MAX_WRITE_PREVIEW_LINES).map((l, i) => (
          <div key={i} style={{ color: 'var(--pm-success)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            {`+ ${l}`}
          </div>
        ))}
        {lines.length > MAX_WRITE_PREVIEW_LINES && (
          <div style={{ color: 'var(--pm-text-quiet)', fontSize: 11 }}>… {lines.length - MAX_WRITE_PREVIEW_LINES} more</div>
        )}
      </div>
    </div>
  )
}

/** ScriptCard（PLAN-code-mode）：脚本的源码默认折叠（显示行数与首行摘要），
 *  点开走 CodeHighlight 语法高亮——「脚本对用户透明」的落点。输出框照旧走
 *  通用 Result/Console 渲染，不在这里重复。 */
function ScriptCard({ code }: { code: string }): React.ReactElement {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const lines = code.split('\n')
  const firstLine = (lines.find((l) => l.trim()) ?? '').trim()
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
        <Button
          type="text"
          size="small"
          onClick={() => setOpen((v) => !v)}
          style={{ color: '#8a8a8a', fontSize: 11, padding: '0 4px' }}
          aria-label={open ? t('commandCard.collapseSource') : t('commandCard.expandSource')}
        >
          {open ? <DownOutlined /> : <RightOutlined />} {t('commandCard.sourceLabel', { count: lines.length })}
        </Button>
        {!open && firstLine && (
          <span style={{ color: '#6a6a6a', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            {firstLine.slice(0, 80)}
          </span>
        )}
      </div>
      {open && (
        <div style={{ background: '#252526', border: '1px solid #333', borderRadius: 4, padding: '8px 10px', fontSize: 12, maxHeight: 320, overflowY: 'auto' }}>
          <CodeHighlight code={code} lang="javascript" />
        </div>
      )}
    </div>
  )
}

// ── Command summary helper ────────────────────────────────────────────

function buildCommandSummary(t: (key: string, params?: any) => string, block: ToolUseBlock): string {
  const input = block.input
  if (!input) return ''
  switch (block.name) {
    case 'exec':
      return String(input.command || '')
    case 'write': {
      const filePath = String(input.file_path || '')
      const content = String(input.content || '')
      if (filePath && content) {
        return `${t('commandCard.writeTo')}${filePath} (${(content.length / 1024).toFixed(1)} KB)`
      }
      if (filePath) {
        return `${t('commandCard.writeTo')}${filePath} (content truncated)`
      }
      return 'write (truncated \u2014 empty input)'
    }
    default:
      // The object half — path / query / host, the same string the 对象行 shows —
      // not `toolName(k=v, …)`; the raw k=v form only survives for tools the
      // family table doesn't know (MCP / user tools).
      return toolObjectSummary(block) || (() => {
        const entries = Object.entries(input)
          .filter(([k]) => k !== 'description')
          .map(([k, v]) => `${k}=${formatParam(v)}`)
        return entries.length ? `${block.name}(${entries.join(', ')})` : block.name
      })()
  }
}

function formatParam(v: unknown): string {
  if (typeof v === 'string') {
    if (v.length > 60) return v.slice(0, 57) + '...'
    return v
  }
  if (typeof v === 'object' && v !== null) return JSON.stringify(v).slice(0, 60)
  return String(v)
}

// ── Main component ────────────────────────────────────────────────────

const CommandCard = React.memo(function CommandCard({ block, backgroundAgent, onApprove, onReject, onKill, onPromote, onToolResponse }: CommandCardProps): React.ReactElement {
  const { t } = useTranslation()
  const command = String(block.input?.command || '')
  const description = String(block.input?.description || '')

  // For non-exec tools, derive a human-readable summary from the input fields
  const commandLabel = command || buildCommandSummary(t, block)

  // Determine if we're still streaming this tool_use block (pending but no buttons yet)
  const isStreaming = block.status === 'pending' && !onApprove

  // Check if input has partial content (still being streamed)
  const hasPartialInput = block.input && Object.keys(block.input).length > 0 && !command

  // Detect truncated write tools (content was lost during SSE streaming or max_tokens hit)
  const isTruncatedWrite = block.name === 'write' && !isStreaming && (
    (block as any)._jsonTruncated === true ||
    (commandLabel === 'write (truncated \u2014 empty input)') ||
    (commandLabel.includes('content truncated'))
  )

  const isAskUser = block.name === 'ask_user'
  // ask_user waits for the user's choices, not for a process — 'queued' (its
  // dispatch-time state since the 排队中/执行中 split) must count as live here,
  // or the empty action row renders an 8px gap under the waiting card.
  const isAskUserRunning = isAskUser && (block.status === 'running' || block.status === 'queued' || block.status === 'pending' && onApprove)

  // 对象行（T3）: the parsed object half of the input, one mono line.
  const objectLine = toolObjectSummary(block)

  // The jump prefix (PLAN-ide-linkage 1c): the verbatim path when the tool's
  // object line leads with it and the card has settled (a streaming path is
  // still growing — clicking half a path opens the wrong file).
  const inputFilePath = typeof block.input?.file_path === 'string' ? block.input.file_path : ''
  const clickablePath = !isStreaming && inputFilePath && OBJECT_PATH_TOOLS.has(block.name) && objectLine.startsWith(inputFilePath)
    ? inputFilePath
    : null

  // 结果摘要（T3/D3-B）+ 折叠状态。流式/运行中永远展开（跟随滚动就是进度）。
  const summaryLine = resultSummary(block.name, block.output)?.line ?? null
  const [showFullOutput, setShowFullOutput] = useState(false)

  // ── Auto-scroll output container when output changes (streaming) ──
  const outputRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight
    }
  }, [block.output])

  return (
    // ask_user is not a terminal card: it asks a question in the chat's own
    // voice, so it takes the message layer's surfaces while every other tool
    // keeps the terminal skin (PLAN-dark-mode M2/T2 — the terminal body does
    // not follow the theme).
    // 待答提问卡钩子（2026-12-30）：ChatView 的可见性门据此盯住卡片——
    // 卡片在视区内时隐藏输入框上方的「有一个问题等你回答」条，与审批条的
    // data-approval-area 同一先例（探测钩 + 定位锚两用）。不能只认
    // isAskUserRunning：恢复的未答题 status 是 undefined（保存时剥掉），
    // 漏了它恢复卡的提示条门就失效。
    <div
      style={isAskUser ? askCardStyle : cardStyle}
      {...(isAskUser && !isStreaming && block.status !== 'completed' && block.status !== 'rejected'
        ? { 'data-ask-pending': '' }
        : {})}
    >

      {/* Header */}
      <div style={headerStyle}>
        <span style={{ fontSize: 16 }}>
          {isStreaming ? (
            <LoadingOutlined style={{ color: '#1677ff' }} />
          ) : block.status === 'running' && !isAskUser ? (
            <Spin indicator={<LoadingOutlined style={{ fontSize: 16, color: '#1677ff' }} />} />
          ) : block.status === 'queued' && !isAskUser ? (
            // Queued behind batch-mates — hourglass, not the executing spinner
            // (user 2026-09-30: hourglass 明确为排队中). Same grey as the gear.
            <HourglassOutlined style={{ color: 'var(--pm-text-muted)' }} />
          ) : isAskUser ? (
            <CommentOutlined style={{color:'var(--pm-text-secondary)'}} />
          ) : (
            <SettingOutlined style={{color:'var(--pm-text-muted)'}} />
          )}
        </span>
        <Text strong style={{ color: isAskUser ? 'var(--pm-ink)' : '#e0e0e0', fontSize: 13 }}>
          {isStreaming
            ? (isAskUser ? t('commandCard.askGenerating') : t('commandCard.generating'))
            : block.status === 'running' && !isAskUser
              ? t('commandCard.running')
              : isAskUser
                ? t('commandCard.question')
                : toolDisplayName(block.name, t)}
        </Text>
        {/* Multi-select hint — the checkbox rows say it too; the label says it
            before the first hover (ZCode marks multiSelect in its header). */}
        {isAskUser && block.input?.multi === true && (
          <span style={askBadgeStyle}>
            {t('commandCard.multiSelectHint')}
          </span>
        )}
      </div>

      {/* Command — show skeleton pulse while streaming (hidden for ask_user) */}
      {!isAskUser && (
        <>
          <div style={sectionLabelStyle}>{t('commandCard.input')}</div>
          <div className="pm-selectable" style={{ ...commandLineStyle, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: '#6a9955', userSelect: 'none' }}>$ </Text>
              <Text style={{ color: isTruncatedWrite ? '#f44747' : '#89d185' }}>
                {isStreaming ? (
                  <span
                    style={{
                      color: '#aaa',
                      fontStyle: 'italic',
                      animation: 'pulsemind-skeleton-pulse 1.5s ease-in-out infinite'
                    }}
                  >
                    {t('commandCard.receiving')}
                  </span>
                ) : isTruncatedWrite ? (
                  <span style={{ color: '#f44747' }}>
                    {t('commandCard.writeTruncated')}
                  </span>
                ) : commandLabel || (
                  <Text style={{ color: '#888', fontStyle: 'italic' }}>
                    {t('commandCard.preparing')}
                  </Text>
                )}
              </Text>
            </div>
          </div>
        </>
      )}

      {/* Object line for non-exec tools (PLAN-tool-ux T3, D3 content layer): the
          parsed object — path / query / host — instead of the raw JSON dump.
          While streaming it still shows (animated), because the dump's growth IS
          the live progress; once settled, one mono line. File-path tools
          (PLAN-ide-linkage 1c) render the verbatim path as a jump into the
          preview pane — read lands on its range, a completed edit on its
          change; the text after the path (write's size suffix) rides verbatim. */}
      {!isAskUser && hasPartialInput && (
        <pre style={{
          color: '#d4d4d4',
          fontSize: 12,
          margin: '0 0 8px 0',
          padding: '6px 8px',
          background: '#252526',
          border: '1px solid #333',
          borderRadius: 4,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          maxHeight: isStreaming ? 200 : undefined,
          overflowY: isStreaming ? 'auto' as const : 'visible' as const,
          animation: isStreaming ? 'pulsemind-skeleton-pulse 1.5s ease-in-out infinite' : undefined
        }}>
          {isStreaming
            ? JSON.stringify(block.input, null, 2)
            : clickablePath
              ? (
                <span>
                  <span
                    className="pm-card-pathlink"
                    title={t('commandCard.openInPreview')}
                    onClick={() => openInPreviewPane(clickablePath, cardReveal(block))}
                  >
                    {clickablePath}
                  </span>
                  {objectLine.slice(clickablePath.length)}
                </span>
              )
              : (objectLine || JSON.stringify(block.input, null, 2))}
        </pre>
      )}

      {/* Streaming progress hint */}
      {isStreaming && (
        <div style={{ marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
          <Spin indicator={<LoadingOutlined style={{ fontSize: 12, color: '#1677ff' }} />} />
          <Text style={{ color: '#888', fontSize: 11, fontStyle: 'italic' }}>
            {hasPartialInput
              ? t('commandCard.contentStreaming')
              : t('commandCard.waitingModel')}
          </Text>
        </div>
      )}

      {/* Running progress hint (non-ask_user, no output yet) */}
      {!isAskUser && block.status === 'running' && !block.output && (
        <div style={{ marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
          <Spin indicator={<LoadingOutlined style={{ fontSize: 12, color: '#1677ff' }} />} />
          <Text style={{ color: '#888', fontSize: 11, fontStyle: 'italic' }}>
            {t('commandCard.executing')}
          </Text>
        </div>
      )}

      {/* Show error description for truncated writes */}
      {isTruncatedWrite && (
        <Text style={{ color: '#f44747', fontSize: 12, display: 'block', marginBottom: 8 }}>
          {t('commandCard.writeTruncatedDesc')}
        </Text>
      )}

      {/* Edit diff / write preview (T3/D3-C, P0-4): a REAL diff — both edit
          modes (unified diff / search-replace) produce hunks with context and
          line numbers; long diffs fold behind an explicit header instead of the
          old silent 8-line cut. Computed off the raw input strings, memoized:
          the generator's LCS guard keeps inputs sane, and this must not re-run
          per render. */}
      {!isAskUser && !isStreaming && !isTruncatedWrite && block.name === 'edit' && (
        <EditDiffCard input={block.input || {}} />
      )}
      {!isAskUser && !isStreaming && !isTruncatedWrite && block.name === 'write' &&
        typeof block.input?.content === 'string' && (block.input.content as string).length > 0 && (
          <WritePreview content={String(block.input.content)} />
        )}
      {/* ScriptCard（PLAN-code-mode）：源码折叠 + 高亮；空 code（自检清单）
          没有源码可看，不出这块。 */}
      {!isAskUser && !isStreaming && block.name === 'script' &&
        typeof block.input?.code === 'string' && (block.input.code as string).trim().length > 0 && (
          <ScriptCard code={String(block.input.code)} />
        )}

      {/* Description */}
      {description && !isTruncatedWrite && (
        <Text style={{ color: '#a0a0a0', fontSize: 12, display: 'block', marginBottom: 8 }}>
          {description}
        </Text>
      )}

      {/* ── ask_user inline choices (hidden while streaming) ── */}
      {isAskUser && !isStreaming && (
        <AskUserChoices block={block} onToolResponse={onToolResponse} />
      )}

      {/* Output (hidden for ask_user — shown inline in AskUserChoices). A
          confident family count (T3/D3-B) collapses the raw text behind
          查看完整输出; no parse → the raw output as before. While the tool is
          still streaming, the full output stays visible — the auto-scroll
          follow IS the live progress. */}
      {!isAskUser && block.output && (
        <>
          <div style={{ ...sectionLabelStyle, marginTop: 8 }}>
            {t('commandCard.output')}{summaryLine ? ` · ${summaryLine}` : ''}
          </div>
          {summaryLine && block.status === 'completed' && !showFullOutput ? (
            <Button
              type="text"
              size="small"
              onClick={() => setShowFullOutput(true)}
              style={{ color: '#8a8a8a', fontSize: 11, padding: '0 4px', marginBottom: 4 }}
            >
              {t('commandCard.viewFullOutput')}
            </Button>
          ) : (
            <div className="pm-selectable" style={outputStyle} ref={outputRef}>
              {block.output}
            </div>
          )}
        </>
      )}

      {/* Background strip (PLAN-coding-contract P0-3 #16): the result settled at
          spawn, so this is a STATIC status — whether the process is still alive
          is discovered via exec_logs, not pushed here. kill routes through the
          pid channel, never the foreground-process scalar. */}
      {!isAskUser && block.backgroundPid != null && block.status === 'completed' && (
        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Text style={{ color: '#4ec9b0', fontSize: 12 }}>
            <CheckOutlined style={{ marginRight: 4 }} />
            {t('commandCard.backgroundRunning', { pid: block.backgroundPid })}
          </Text>
          {onKill && (
            <Button size="small" danger icon={<StopOutlined />} onClick={onKill}>
              {t('commandCard.kill')}
            </Button>
          )}
        </div>
      )}

      {/* Background sub-agent marker (M3 visualization): the spawn tool block
          settles immediately with the background envelope, so this live line
          + stop action comes from the ledger row instead of the block. */}
      {!isAskUser && backgroundAgent && block.status === 'completed' && (
        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
          <Text style={{ color: '#4ec9b0', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
            <LoadingOutlined spin />
            <span>{t('commandCard.backgroundAgentRunning')}</span>
            {backgroundAgent.progress && (
              <span
                title={backgroundAgent.progress}
                style={{ color: 'var(--pm-text-muted)', maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                · {backgroundAgent.progress}
              </span>
            )}
          </Text>
          {onKill && (
            <Button size="small" danger icon={<StopOutlined />} onClick={onKill}>
              {t('commandCard.kill')}
            </Button>
          )}
        </div>
      )}

      {/* Result badge (hidden for ask_user). Success shows no number (T3/D3-A);
          the exit code value is only exposed on failure, where it means something.
          A background block's exit code is the SPAWN's, not the process's end —
          the strip above speaks for it instead. */}
      {!isAskUser && block.backgroundPid == null && !backgroundAgent && block.exitCode !== undefined && block.exitCode !== null && (
        <div style={{ marginTop: 4 }}>
          <Text
            style={{
              color: block.exitCode === 0 ? '#4ec9b0' : '#f44747',
              fontSize: 12
            }}
          >
            {block.exitCode === 0
              ? <><CheckOutlined style={{ color: '#4ec9b0' }} /> {t('commandCard.success')}</>
              : <><CloseOutlined style={{ color: '#f44747' }} /> {t('commandCard.failed')} · exit {block.exitCode}</>}
          </Text>
        </div>
      )}

      {/* Action buttons (hidden for ask_user running state — choices replace them) */}
      {!isAskUserRunning && (
        <div style={{ marginTop: 8 }}>
          {block.status === 'pending' && onApprove && onReject && !isTruncatedWrite && (
            <Space size="small">
              <Button
                size="small"
                icon={<CloseCircleOutlined />}
                onClick={onReject}
                style={{ color: '#e0e0e0', borderColor: '#555', background: 'transparent' }}
              >
                {t('commandCard.skip')}
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={onApprove}
              >
                {t('commandCard.run')}
              </Button>
            </Space>
          )}
          {isTruncatedWrite && block.status !== 'completed' && (
            <Text style={{ color: '#f44747', fontSize: 12 }}>
              <CloseOutlined style={{marginRight:4,fontSize:12}} />{t('commandCard.writeCannotRun')}
            </Text>
          )}
          {block.status === 'running' && onKill && (
            <Space size="small">
              {onPromote && (
                // 转入后台（PLAN-background-tasks A）：运行中常驻，与终止同位。
                // 前台进程才可转——backgroundPid 块走的是后台通道，按钮不出现。
                <Button
                  size="small"
                  icon={<ExportOutlined />}
                  onClick={onPromote}
                >
                  {t('commandCard.promoteToBackground')}
                </Button>
              )}
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                onClick={onKill}
              >
                {t('commandCard.kill')}
              </Button>
            </Space>
          )}
          {/* ask_user's own body already renders 已由用户跳过 — the duplicated
              line here showed it twice (completed carries !isAskUser; this
              branch was missing it). */}
          {block.status === 'rejected' && !isAskUser && (
            <Text style={{ color: '#f44747', fontSize: 12 }}><CloseOutlined style={{marginRight:4,fontSize:12}} />{t('commandCard.skippedByUser')}</Text>
          )}
          {block.status === 'completed' && !isAskUser && block.backgroundPid == null && !backgroundAgent && (
            <Text style={{ color: '#4ec9b0', fontSize: 12 }}>
              {(block.exitCode === 0 || block.exitCode == null) ? <><CheckOutlined style={{marginRight:4}} />{t('commandCard.completed')}</> : <><CloseOutlined style={{marginRight:4,fontSize:12}} />{t('commandCard.failed')}</>}
            </Text>
          )}
        </div>
      )}
    </div>
  )
})

export default CommandCard