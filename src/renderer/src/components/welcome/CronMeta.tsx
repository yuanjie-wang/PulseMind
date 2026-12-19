import React from 'react'
import { describeCron } from '../../utils/schedule-text'

/** Cron description line for welcome routine cards. Lazy-loaded by
 *  WelcomeSuggestions so schedule-text (cron-parser + luxon, ~87 KB) stays out
 *  of the main entry chunk. */
export function CronMeta({ cron }: { cron: string }): React.ReactElement {
  return <>{describeCron(cron)}</>
}
