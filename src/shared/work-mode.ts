// ── 工作模式（2027-01-01）──
// 靠提示词引导的会话级行为档位，三档：
//   'auto'    = 不注入任何模式提示（stateBlock 与无该功能时逐字节等价）
//   'quality' = 每回合注入一段口号式「质量优先」引导
//   'speed'   = 每回合注入一段口号式「速度优先」引导
// 纯引导层：不改工具 schema / 模型 / wire 参数 / 执行层门禁，也不进 cached
// core prompt（前缀缓存契约，见 system-prompt-builder）。按会话持久化在
// conversations.work_mode 列（缺失/损坏 = 'auto'）。

export type WorkMode = 'auto' | 'quality' | 'speed'

export const WORK_MODES: readonly WorkMode[] = ['auto', 'quality', 'speed']

/** Coerce persisted or foreign input to a valid WorkMode (anything else = 'auto'). */
export function toWorkMode(value: unknown): WorkMode {
  return value === 'quality' || value === 'speed' ? value : 'auto'
}
