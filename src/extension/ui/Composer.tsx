/** Panel composer: the desktop's input card in miniature.
 *
 * Visual source: components/chat/Composer.tsx (the `Sender` override block —
 * pill radius, frosted white, `0 5px 20px 2px rgb(80 100 200 / 20%)` shadow,
 * 24px primary circle send button) and components/chat/InputArea.tsx for the two
 * footer controls: 授权 (in the prefix slot there: icon + label + caret, a
 * dropdown of the three levels with a one-line explanation each) and 模型 (in
 * the trailing slot there: label + caret, a dropdown of `settings.profiles`).
 *
 * What is deliberately absent: attachments and expert @-mentions. Those need
 * the desktop's file dialogs and profile store; the panel's job is 说一句话 —
 * the M4 side panel is where they land. */

import { Fragment, useEffect, useRef, useState } from 'react'
import { MAX_USER_INPUT_CHARS } from '../../renderer/src/agent/engine/engine-constants'
import { DEFAULT_APPROVAL_MODE, type SandboxApprovalMode } from '../../shared/sandbox/policy'
import { fullModelLabel, modelLabel, type ModelState, type ModelOption } from '../../shared/agent-protocol'
import { Icon } from './icons'
import { trustedOnly } from './trusted'
import { useDropdown } from './useDropdown'

const MAX_HEIGHT_PX = 160

// ── 输入帽（2026-09-30 桌面裁定「给输入框一个4k的上限」）的面板镜像 ──
// 同一个常量：桌面 Composer 也从 engine-constants 取（AgentEngine 是 de-facto
// 共享代码，常量必须住在引擎侧才两边都够得着）。引擎端 prepareTurn 本来就会
// 对没有 UI 钳的客户端兜底裁切——但那是静默的：这里钳在 onChange 上，超限粘
// 贴被裁头，计数器告诉用户发生了什么。剪裁而非拒绝，与桌面同款。
export const COMPOSER_MAX_CHARS = MAX_USER_INPUT_CHARS

/** 计数器八成满时出现（桌面 COMPOSER_COUNT_VISIBLE_AT 同款算式）。 */
export const COMPOSER_COUNT_VISIBLE_AT = Math.floor(COMPOSER_MAX_CHARS * 0.8)

export function clampComposerInput(value: string): string {
  return value.length > COMPOSER_MAX_CHARS ? value.slice(0, COMPOSER_MAX_CHARS) : value
}

/** Approval levels, most restrictive first — the chat's order, wording and
 *  one-line explanations (InputArea's APPROVAL_LEVELS + 授权文案 /
 *  chatView.approval.desc.*). Three steps, one axis: everything asks → nothing
 *  asks but the workspace jail holds → nothing asks and the jail is lifted.
 *  (The 2026-12-04 ruling removed the middle 'only commands ask' rung.) */
const APPROVAL_LEVELS: Array<{
  mode: SandboxApprovalMode
  label: string
  desc: string
  icon: 'lock' | 'thunderbolt' | 'unlock'
}> = [
  { mode: 'always-ask', label: '全部确认', desc: '每次写入和执行都要确认', icon: 'lock' },
  { mode: 'auto', label: '自主模式', desc: '工具自动执行，写入仍限工作区', icon: 'thunderbolt' },
  { mode: 'no-sandbox', label: '完全访问', desc: '写入不限工作区，敏感目录仍拦截', icon: 'unlock' },
]

/** The desktop composer's 模型分组 rule, verbatim (InputArea `modelItems`):
 *  group by `providerName` when MORE THAN ONE distinct provider is in play
 *  (first-appearance order; a missing providerName groups under ''), a single
 *  provider stays flat — a lone group header is noise. The panel renders the
 *  groups as `.pm-model-group-title` rows, the desktop as antd `type:'group'`. */
function modelMenuGroups(profiles: ModelOption[]): Array<{ provider: string; items: ModelOption[] }> {
  const providerNames: string[] = []
  for (const p of profiles) {
    const provider = p.providerName ?? ''
    if (!providerNames.includes(provider)) providerNames.push(provider)
  }
  if (providerNames.length <= 1) return []
  return providerNames.map((provider) => ({
    provider,
    items: profiles.filter((p) => (p.providerName ?? '') === provider),
  }))
}

/** One dropdown's plumbing (open state + anchor + composedPath outside-click
 *  close) lives in ui/useDropdown.ts — the header's 历史会话 menu is the third
 *  consumer. */
export function Composer({ busy, disabled, approvalMode, model, onSend, onStop, onChangeApprovalMode, onSelectModel }: {
  busy: boolean
  disabled: boolean
  /** The conversation's current level; undefined until the desktop reports it. */
  approvalMode?: SandboxApprovalMode
  /** The selectable models + the active one; undefined until the service reports
   *  them (or while it is unreachable), which keeps the picker off the footer. */
  model?: ModelState
  onSend: (text: string) => void
  onStop: () => void
  onChangeApprovalMode: (mode: SandboxApprovalMode) => void
  onSelectModel: (profileId: string) => void
}): React.JSX.Element {
  const [text, setText] = useState('')
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const approvalMenu = useDropdown()
  const modelMenu = useDropdown()

  // Grow with the content up to a cap, then scroll (antd autoSize minRows 1).
  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`
  }, [text])

  const submit = (): void => {
    const value = text.trim()
    if (!value || busy || disabled) return
    setText('')
    onSend(value)
  }

  // Until the desktop reports a level (no session yet, or the service is
  // unreachable) the button shows the shared default rather than a hardcoded
  // 'auto': a brand-new session is held at 全部确认, and the panel must not
  // claim it is unrestricted while the ladder is gating its calls. A level the
  // ladder no longer has (retired 'outside-ask' from an old desktop build)
  // misses the first find and lands on the same default.
  const active =
    APPROVAL_LEVELS.find((l) => l.mode === approvalMode) ??
    APPROVAL_LEVELS.find((l) => l.mode === DEFAULT_APPROVAL_MODE) ??
    APPROVAL_LEVELS[0]
  // Same two-step as the desktop's own button (InputArea also labels the active
  // pick with the bare modelLabel): the collapsed button drops the 供应商 prefix
  // — the footer row is too tight for it, and the tooltip still names it. The
  // MENU items are bare modelLabel too — the group header names the provider
  // when grouped, and a single provider has nothing to disambiguate — with
  // fullModelLabel surviving only as the hover title (2026-10-08 ruling).
  const profiles = model?.profiles ?? []
  const activeProfile = profiles.find((p) => p.id === model?.activeId) ?? profiles[0]
  const activeModelLabel = activeProfile ? modelLabel(activeProfile) : '选择模型'
  const activeModelFullLabel = activeProfile ? fullModelLabel(activeProfile) : activeModelLabel

  /** Desktop-identical item row: the bare modelLabel (the group header already
   *  names the provider when grouped; the tooltip keeps the full label), with
   *  the selected model's check pinned at the right edge — same as the chat's
   *  model menu (InputArea `modelItems`): the selected background only tints
   *  the row, the check is what reads as "this one is in force". */
  const renderModelItem = (profile: ModelOption): React.JSX.Element => {
    const selected = profile.id === model?.activeId
    return (
      <button
        key={profile.id}
        className={`pm-model-item${selected ? ' pm-model-item-active' : ''}`}
        role="menuitemradio"
        aria-checked={selected}
        title={fullModelLabel(profile)}
        onClick={() => {
          modelMenu.close()
          onSelectModel(profile.id)
        }}
      >
        <span className="pm-model-item-label">{modelLabel(profile)}</span>
        {selected && (
          <span className="pm-model-item-check" aria-hidden="true">
            <Icon name="check" />
          </span>
        )}
      </button>
    )
  }
  const modelGroups = modelMenuGroups(profiles)

  // 自主模式 = 工具调用不再经过批准，是唯一「无人拦截」的一档，所以它的图标和
  // 文案一起转警示橙（InputArea 的 UNRESTRICTED_COLOR，同一值同一用意）。加在
  // 按钮 / 菜单项这些容器上，图标与文案由样式表的后代选择器一起染色。
  // 完全访问再进一步（连 workspace 写监狱一起解），所以单独用红
  // （InputArea 的 NO_SANDBOX_COLOR / --pm-error）：橙 = 不问，红 = 不关。
  const autoTint = (mode: SandboxApprovalMode): string =>
    mode === 'no-sandbox' ? ' pm-approval-nosandbox' : mode === 'auto' ? ' pm-approval-auto' : ''

  return (
    <div className="pm-composer">
      <div className="pm-input-card">
        <textarea
          ref={areaRef}
          className="pm-input"
          aria-label="输入消息"
          rows={1}
          placeholder={disabled ? '未连接桌面端' : '问点什么…（Enter 发送，Shift+Enter 换行）'}
          value={text}
          disabled={disabled}
          onChange={(e) => setText(clampComposerInput(e.target.value))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="pm-input-footer">
          {/* 授权：与桌面端同一个按钮语义 —— 决定工具调用是否需要批准，写在
              conversations.approval_mode 上，下一条消息生效。 */}
          <span className={`pm-approval-anchor${approvalMenu.open ? ' pm-approval-open' : ''}`} ref={approvalMenu.anchorRef}>
            <button
              className={`pm-approval${approvalMenu.open ? ' pm-approval-active' : ''}${autoTint(active.mode)}`}
              title={`${active.label} · 工具调用审批`}
              aria-label={`工具调用审批：${active.label}`}
              aria-haspopup="menu"
              aria-expanded={approvalMenu.open}
              onClick={(e) => { if (trustedOnly(e)) approvalMenu.toggle() }}
            >
              <span className="pm-approval-icon">
                <Icon name={active.icon} />
              </span>
              <span className="pm-approval-label">{active.label}</span>
              <span className="pm-approval-caret">
                <Icon name="down" />
              </span>
            </button>
            {approvalMenu.open && (
              <div className="pm-approval-menu" role="menu" aria-label="工具调用审批">
                {APPROVAL_LEVELS.map((level) => (
                  <button
                    key={level.mode}
                    role="menuitemradio"
                    aria-checked={level.mode === active.mode}
                    className={`pm-approval-item${level.mode === active.mode ? ' pm-approval-item-active' : ''}${autoTint(level.mode)}`}
                    onClick={(e) => {
                      // 授权级别是安全动作（full_20261011 M13-P0-1）：只认
                      // 真实用户手势，合成 click 不能把会话静默改成「自动」。
                      if (!trustedOnly(e)) return
                      approvalMenu.close()
                      onChangeApprovalMode(level.mode)
                    }}
                  >
                    <span className="pm-approval-item-icon">
                      <Icon name={level.icon} />
                    </span>
                    <span className="pm-approval-item-text">
                      <span className="pm-approval-item-label">{level.label}</span>
                      <span className="pm-approval-item-desc">{level.desc}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </span>
          <span className="pm-input-spacer" />
          {/* 模型：与桌面端同一个按钮语义 —— 写 settings.activeProfileId（全局），
              服务端顺手把活跃会话换到新模型上，下一条消息即生效。顺序也照抄
              桌面端 trailing 槽：模型在发送按钮左边。 */}
          {activeProfile && (
            <span className={`pm-model-anchor${modelMenu.open ? ' pm-model-open' : ''}`} ref={modelMenu.anchorRef}>
              <button
                className={`pm-model${modelMenu.open ? ' pm-model-active' : ''}`}
                title={activeModelFullLabel}
                aria-label={`模型：${activeModelFullLabel}`}
                aria-haspopup="menu"
                aria-expanded={modelMenu.open}
                onClick={modelMenu.toggle}
              >
                <span className="pm-model-label">{activeModelLabel}</span>
                <span className="pm-model-caret">
                  <Icon name="down" />
                </span>
              </button>
              {modelMenu.open && (
                <div className="pm-model-menu" role="menu" aria-label="选择模型">
                  {/* 桌面 InputArea 同款分组（2026-10-08，用户：列表视觉与桌面
                      一致；2026-12-21 用户：供应商与模型名区分度不够大 → 分组头
                      改章节标题样式）：条目用裸 modelLabel（分组头已经报过
                      供应商），超过一家供应商时按 providerName 插 antd
                      type:'group' 头，只有一家时保持平铺——孤零零一个头是噪音。
                      分组判定与桌面逐字对齐（首现顺序、providerName 缺省按 '' 归组）。 */}
                  {modelGroups.length > 0
                    ? modelGroups.map((group) => (
                        <Fragment key={`provider_group_${group.provider}`}>
                          <div className="pm-model-group-title">{group.provider}</div>
                          {group.items.map(renderModelItem)}
                        </Fragment>
                      ))
                    : profiles.map(renderModelItem)}
                </div>
              )}
            </span>
          )}
          {/* 到线计数（桌面 Composer 的 nearLimit 计数器，同款 inline 样式与
              值）：#d46b08 是到线琥珀（InputArea 的 UNRESTRICTED_COLOR），
              #999 是弱化墨色。八成满才出现，粘贴被裁头时它就是那个说明。 */}
          {text.length >= COMPOSER_COUNT_VISIBLE_AT && (
            <span
              className="pm-composer-count"
              style={{
                fontSize: 11,
                lineHeight: 1,
                color: text.length >= COMPOSER_MAX_CHARS ? '#d46b08' : '#999',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              }}
            >
              {text.length}/{COMPOSER_MAX_CHARS}
            </span>
          )}
          {busy ? (
            <button className="pm-send pm-send-busy" title="停止" aria-label="停止" onClick={onStop}>
              <span className="pm-send-stop" aria-hidden="true" />
            </button>
          ) : (
            <button className="pm-send" title="发送" aria-label="发送" disabled={disabled || !text.trim()} onClick={submit}>
              <Icon name="arrowUp" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
