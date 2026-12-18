// Node (document-less) import: the hook module must stay safe to import in
// pure-logic tests (stylesheet injection guarded on `document`).
import { describe, expect, it } from 'vitest'
import { useColumnDrag } from '../src/renderer/src/hooks/useColumnDrag'

describe('useColumnDrag module import without DOM', () => {
  it('exports the hook without touching document', () => {
    expect(typeof useColumnDrag).toBe('function')
  })
})
