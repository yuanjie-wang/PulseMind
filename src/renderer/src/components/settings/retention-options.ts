/** Shared retention presets; 0 = keep forever. Single home for the choices —
 *  对话管理 / 日常任务 / 常规·数据清理 all render from this one list (the two old
 *  copies had already drifted: 「7 天」 vs 「保留 7 天」). */
export const RETENTION_OPTIONS: Array<{ days: number }> = [
  { days: 0 },
  { days: 7 },
  { days: 30 },
  { days: 90 },
  { days: 180 },
]

/** Localize the labels without duplicating the choices across settings surfaces. */
export function retentionOptions(t: (key: string, values?: Record<string, string | number>) => string) {
  return RETENTION_OPTIONS.map(({ days }) => ({
    days,
    label: days === 0 ? t('dataRuntime.keepForever') : t('dataRuntime.keepDays', { n: days }),
  }))
}
