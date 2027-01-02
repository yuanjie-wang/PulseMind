// The committed ```html card UI runtime bundle must equal a fresh regeneration
// (same guard as tests/preview-picker-generated.test.ts), and the payload must
// never contain a literal `</script` (it is inlined into every card document).

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const GENERATED = join(ROOT, 'src/shared/ui-surface/runtime-source.generated.ts')

describe('runtime-source.generated.ts', () => {
  const before = readFileSync(GENERATED, 'utf8')

  it('regenerating the bundle does not change the committed file', () => {
    execFileSync(process.execPath, [join(ROOT, 'scripts/build-ui-runtime.mjs')], { cwd: ROOT })
    const after = readFileSync(GENERATED, 'utf8')
    expect(after).toBe(before)
  })

  it('the payload is a non-empty IIFE free of </script with the pm-* components', () => {
    const match = /export const UI_RUNTIME_SCRIPT = ("(?:[^"\\]|\\.)*")\n/.exec(before)
    expect(match).not.toBeNull()
    const code = JSON.parse(match![1]) as string
    expect(code.length).toBeGreaterThan(2000)
    expect(code.startsWith('(()=>')).toBe(true)
    expect(code).not.toMatch(/<\/script/i)
    for (const tag of ['pm-card', 'pm-section', 'pm-tabs', 'pm-table', 'pm-stat', 'pm-kv-item', 'pm-progress', 'pm-image']) {
      expect(code).toContain(tag)
    }
    expect(code).toContain('pm-open-file')
  })
})
