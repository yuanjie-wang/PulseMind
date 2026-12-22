// ── Secondary-window boot flags (PLAN-conversation-popout 2026-10-30;
//    project windows 2026-10-30) ──
// The one place that decides WHICH renderer process this is — parsed from the
// window's query param (main.tsx, before any component mounts) and consumed by
// the few bindings that must behave differently in a secondary window. There
// is no other per-window mode detection in the app: this module is the
// precedent.
//
// Consumers:
//   • main.tsx  — render PopoutApp (conversation popout OR project window)
//     instead of the full workbench App, and fetch the donor's side-window
//     seed (popout/seed.ts) before anything mounts
//   • useBrowserPane — conversation popouts push their own pane state (the
//     window registry is per-window since PLAN-popout-browser-pane 2026-10-31);
//     project windows stay excluded (IS_PROJECT_WINDOW gate there)
//
// Both kinds boot the SAME root component (PopoutApp): a project window is the
// popout bound to a project instead of a fixed conversation. Kept as two
// separate parsers rather than one 「window mode」 union so the popout flag the
// existing pins and probes read stays byte-identical.
let parsed: { convId: string } | null | undefined
let parsedProject: { projectId: string; convId?: string } | null | undefined

export function parsePopoutParam(): { convId: string } | null {
  if (parsed !== undefined) return parsed
  try {
    const id = new URLSearchParams(window.location.search).get('popout')
    parsed = id ? { convId: id } : null
  } catch {
    parsed = null
  }
  return parsed
}

/** `?project=<projectId>` (and optional `&conv=<convId>` — a conversation-row
 *  entry opens the immersive window directly on that conversation). */
export function parseProjectParam(): { projectId: string; convId?: string } | null {
  if (parsedProject !== undefined) return parsedProject
  try {
    const params = new URLSearchParams(window.location.search)
    const id = params.get('project')
    if (!id) {
      parsedProject = null
    } else {
      const convId = params.get('conv')
      parsedProject = convId ? { projectId: id, convId } : { projectId: id }
    }
  } catch {
    parsedProject = null
  }
  return parsedProject
}

export const IS_POPOUT = parsePopoutParam() !== null
export const IS_PROJECT_WINDOW = parseProjectParam() !== null
