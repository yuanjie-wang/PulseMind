/** Shared main-process error formatters.
 *
 * Main-process throws are surfaced verbatim in renderer toasts, so their text
 * must follow the same zh/en locale as the renderer i18n dictionaries. Keep the
 * templates here (pure, unit-testable) and read the live locale in main via
 * `getMainLocale()` — never hardcode a Chinese sentence in an IPC throw.
 */
export type MainErrorLocale = 'zh' | 'en'
export type MainErrorKey = 'fileMissing' | 'workspaceDirUnavailable'

const TEMPLATES: Record<MainErrorLocale, Record<MainErrorKey, (params: Record<string, string>) => string>> = {
  zh: {
    fileMissing: (p) => `文件不存在或已被移动：${p.path ?? ''}`,
    workspaceDirUnavailable: (p) => `项目工作区目录不可用（${p.dir ?? ''}）：${p.reason ?? ''}`,
  },
  en: {
    fileMissing: (p) => `File does not exist or has been moved: ${p.path ?? ''}`,
    workspaceDirUnavailable: (p) => `Project workspace directory unavailable (${p.dir ?? ''}): ${p.reason ?? ''}`,
  },
}

export function formatMainError(
  locale: MainErrorLocale,
  key: MainErrorKey,
  params: Record<string, string> = {},
): string {
  return TEMPLATES[locale === 'en' ? 'en' : 'zh'][key](params)
}
