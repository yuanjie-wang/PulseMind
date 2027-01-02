import { describe, expect, it } from 'vitest'
import { indexTaskRootLabel, indexTaskRowsFromStatuses, isRunningIndexTask } from '../src/renderer/src/components/chat/code-index-task-model'
import type { CodeIndexStatus } from '../src/shared/types/code-index'

const status = (over: Partial<CodeIndexStatus>): CodeIndexStatus => ({
  root: '/w/proj',
  state: 'ready',
  filesIndexed: 0,
  filesSkipped: 0,
  lastScanAt: 1,
  ...over,
})

describe('code index → background task rows (2027-01-02)', () => {
  it('labels roots with their last path segment and falls back to the raw root', () => {
    expect(indexTaskRootLabel('/Users/me/proj/')).toBe('proj')
    expect(indexTaskRootLabel('C:\\work\\proj')).toBe('proj')
    expect(indexTaskRootLabel('/')).toBe('/')
  })

  it('surfaces scanning rows with phase + progress and drops idle/clean roots', () => {
    const rows = indexTaskRowsFromStatuses([
      {
        root: '/w/proj',
        status: status({ state: 'scanning', scanPhase: 'scanning', filesDone: 12, filesTotal: 40, currentFile: 'src/a.ts' }),
      },
      { root: '/w/clean', status: status({ root: '/w/clean', state: 'ready' }) },
      { root: '/w/idle', status: status({ root: '/w/idle', state: 'idle' }) },
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      root: '/w/proj',
      label: 'proj',
      state: 'scanning',
      scanPhase: 'scanning',
      filesDone: 12,
      filesTotal: 40,
      currentFile: 'src/a.ts',
    })
    expect(isRunningIndexTask(rows[0])).toBe(true)
    expect(rows[0].state).toBe('scanning')
  })

  it('surfaces errors, but ready indexes with coverage caveats produce no permanent row', () => {
    const rows = indexTaskRowsFromStatuses([
      { root: '/w/fail', status: status({ root: '/w/fail', state: 'error', error: 'boom' }) },
      {
        root: '/w/partial',
        status: status({
          root: '/w/partial',
          capReached: true,
          skipStats: { excludedDir: 0, ignored: 0, unsupported: 0, oversize: 2, unreadable: 0, capped: 5 },
          unsupportedCodeFiles: 3,
          unsupportedCodeExts: [{ ext: '.groovy', count: 3 }],
        }),
      },
    ])
    expect(rows.map((r) => r.state)).toEqual(['error'])
    expect(rows[0]).toMatchObject({ state: 'error', error: 'boom' })
    expect(rows.map(isRunningIndexTask)).toEqual([false])
  })
})
