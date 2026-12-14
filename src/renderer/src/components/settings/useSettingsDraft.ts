// ── Settings draft 脏保护（2026-12-12 Nielsen 审查 批次③）──
// 草稿族（文本/数值 + 保存钮）的分区共用同一套：脏判定、未保存提示、离开拦截。
// 在此之前只有 LlmSettings 有——常规/助手/记忆切走即静默丢稿，且三处各写各的
// （有的即时保存、有的草稿+保存钮、有的 blur 提交），用户形不成「改了要不要
// 保存」的稳定心智模型。
//
// 钩子不碰 antd 与 i18n：确认框由调用方给（它持有 App 级 modal 实例），文案由
// 调用方传已翻译的字符串——与 settings-leave-guard 同一纪律（守卫只认一个
// Promise<boolean>）。
import { useEffect } from 'react'
import { registerSettingsLeaveGuard } from './settings-leave-guard'

export interface SettingsDraftGuard {
  /** 草稿与权威值不同 = 有未保存的更改（保存钮禁用态与提示都由它驱动）。 */
  isDirty: boolean
  /** 离开前问一次（Drawer 关闭等设置页以外的路径）；干净时立即放行。 */
  confirmLeave: () => Promise<boolean>
}

/**
 * @param draft 当前草稿（任意可 JSON 序列化的值）
 * @param persisted 权威值（来自 settings / 磁盘），脏判定的基准
 * @param confirmDiscard 脏时弹的放弃确认；true = 放行
 */
/** 按值序列化（键序无关）：JSON.stringify 的键序敏感会把「同值、键序不同的
 *  新对象」误判成脏——settings 主进程侧会重排/重派生（providers 物化、补丁
 *  写回），一个干净的页面不该因此亮起「有未保存的更改」。undefined 键与
 *  JSON.stringify 同口径（对象里丢弃、数组里落 null）。 */
function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
  return `{${entries.join(',')}}`
}

export function useSettingsDraft(
  draft: unknown,
  persisted: unknown,
  confirmDiscard: () => Promise<boolean>,
): SettingsDraftGuard {
  // 按值比对：这些草稿都是小对象/短文本，成本可忽略，且不会像引用比较那样把
  // 「同值新对象」误判成脏（键序也无关，见 stableStringify）。
  const isDirty = stableStringify(draft) !== stableStringify(persisted)
  const confirmLeave = async (): Promise<boolean> => (isDirty ? confirmDiscard() : true)

  // 每次 render 重注册：守卫必须看到当下的脏态（与 LlmSettings 同纪律——不靠
  // ref 记账、不留陈旧闭包）。设置页同一时刻只挂一个分区，单槽够用。
  useEffect(() => {
    registerSettingsLeaveGuard(confirmLeave)
    return () => registerSettingsLeaveGuard(null)
  })

  return { isDirty, confirmLeave }
}
