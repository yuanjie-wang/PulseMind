import { settingsStore } from './storage/settings-store'
import { formatMainError, type MainErrorKey, type MainErrorLocale } from '../shared/main-errors'

/** Read the user's live UI locale for main-process user-facing errors. Falls
 *  back to zh on any settings read failure (the app default). */
export async function getMainLocale(): Promise<MainErrorLocale> {
  try {
    return (await settingsStore.get()).locale === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

/** Format a localized main-process error for the current locale. */
export async function mainErrorMessage(
  key: MainErrorKey,
  params?: Record<string, string>,
): Promise<string> {
  return formatMainError(await getMainLocale(), key, params)
}
