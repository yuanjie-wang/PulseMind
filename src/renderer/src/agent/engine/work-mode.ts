/**
 * 工作模式（2027-01-01）：靠提示词引导的行为档位，三档：
 *   'auto'    = 不注入任何指令（stateBlock 与无该功能时逐字节等价）
 *   'quality' = 每回合 stateBlock 注入「质量优先」口号段
 *   'speed'   = 每回合 stateBlock 注入「速度优先」口号段
 *
 * 只喊口号、不写具体做法：两段各一句，保留标题字让模型认得出档位。
 * 定位是纯引导层——不改工具 schema、不改模型/wire 参数、不进执行层门禁，
 * 也**不进** cached core prompt（system-prompt-builder 的前缀缓存契约）；
 * 只走 per-turn state block（逐回合重付 = 十几 token）与 spawn 子代理分支
 * （经 opts 展开继承）。
 */
import type { WorkMode } from '../../../../shared/work-mode'

export const WORK_MODE_SECTIONS: Record<'quality' | 'speed', string> = {
  quality: `## Work Mode: Quality First
- Prioritize correctness and completeness; be thorough and verify.`,
  speed: `## Work Mode: Speed First
- Prioritize speed and economy; be direct and concise.`,
}

/** Mode section for the per-turn state block (and the spawn branch). 'auto' /
 *  absent returns null so an auto-mode session's wire bytes are unchanged. */
export function workModePromptSection(mode?: WorkMode): string | null {
  if (mode === 'quality' || mode === 'speed') return WORK_MODE_SECTIONS[mode]
  return null
}
