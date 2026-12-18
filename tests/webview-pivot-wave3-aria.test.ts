// PLAN-webview-pivot wave 3: AX tree → AriaNode forest, refs, child-frame merge.
import { describe, expect, it, vi } from 'vitest'
import {
  RefRegistry,
  attachChildTree,
  buildAriaForest,
  type RawAxNode,
} from '../src/main/browser/backends/cdp-aria'
import {
  pullRawAriaTree,
  type CdpFrameRecord,
  type SnapshotHost,
} from '../src/main/browser/backends/cdp-snapshot'

const n = (
  nodeId: string,
  role: string,
  opts: Partial<RawAxNode> & { props?: Record<string, unknown>; children?: string[] } = {},
): RawAxNode => {
  const props = opts.props ?? {}
  return {
    nodeId,
    role: { value: role },
    ...(opts.name ? { name: { value: opts.name.value ?? opts.name } } : {}),
    ...(opts.ignored ? { ignored: true } : {}),
    ...(opts.backendDOMNodeId ? { backendDOMNodeId: opts.backendDOMNodeId } : {}),
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
    childIds: opts.children ?? opts.childIds ?? [],
    properties: Object.entries(props).map(([name, value]) => ({ name, value: { value } })),
  }
}

describe('RefRegistry', () => {
  it('assigns pre-order tokens per frame with persistent fN prefixes', () => {
    const reg = new RefRegistry()
    expect(reg.prefixForFrame('main')).toBe('')
    expect(reg.assign('main', 101)).toBe('e1')
    expect(reg.assign('main', 102)).toBe('e2')
    expect(reg.assign('main', 101)).toBe('e1')
    expect(reg.prefixForFrame('child-a')).toBe('f1')
    expect(reg.assign('child-a', 201, 'sess', 'child-a')).toBe('f1e1')
    expect(reg.prefixForFrame('child-a')).toBe('f1')
    expect(reg.prefixForFrame('child-b')).toBe('f2')
    expect(reg.get('f1e1')).toEqual({
      token: 'f1e1',
      frameKey: 'child-a',
      sessionId: 'sess',
      frameId: 'child-a',
      backendNodeId: 201,
    })
    expect(reg.get('missing')).toBeNull()
  })

  it('resetFrame clears only that frame while keeping its prefix', () => {
    const reg = new RefRegistry()
    reg.assign('main', 1)
    reg.assign('child-a', 2)
    reg.assign('child-a', 3)
    reg.resetFrame('child-a')
    expect(reg.get('f1e2')).toBeNull()
    expect(reg.get('e1')).not.toBeNull()
    expect(reg.assign('child-a', 4)).toBe('f1e1')
    reg.resetFrame('unknown-frame')
    reg.reset()
    expect(reg.get('e1')).toBeNull()
    expect(reg.prefixForFrame('child-c')).toBe('f1')
    expect(reg.assign('child-c', 9)).toBe('f1e1')
  })
})

describe('buildAriaForest', () => {
  it('builds an AI-mode tree, drops ignored/empty nodes, and assigns pre-order refs', () => {
    const reg = new RefRegistry()
    const nodes: RawAxNode[] = [
      n('root', 'RootWebArea', { name: '  Main   Page ', backendDOMNodeId: 1, children: ['ignored', 'btn', 'empty', 'none'] }),
      n('ignored', 'generic', { ignored: true, children: ['heading'] }),
      n('heading', 'heading', { name: 'Title', backendDOMNodeId: 2, props: { level: 2 }, children: ['htext'] }),
      n('htext', 'StaticText', { name: 'Title text' }),
      n('btn', 'button', { name: 'Save', backendDOMNodeId: 3, props: { disabled: true, checked: 'mixed' }, children: ['btext'] }),
      n('btext', 'InlineTextBox', { name: 'Save' }),
      n('empty', 'generic', { backendDOMNodeId: 99 }),
      n('none', 'presentation', { name: 'gone', children: ['para'] }),
      n('para', 'paragraph', { backendDOMNodeId: 4, children: ['ptext'] }),
      n('ptext', 'StaticText', { name: ' Hello \n  world ' }),
    ]
    const { tree, nodesByBackendId } = buildAriaForest(nodes, { frameKey: 'main', registry: reg })
    expect(tree).toHaveLength(1)
    const doc = tree[0]
    expect(doc).toMatchObject({ role: 'document', name: 'Main Page', ref: 'e1' })
    const children = doc.children ?? []
    expect(children[0]).toMatchObject({ role: 'heading', name: 'Title', level: 2, ref: 'e2' })
    expect((children[0] as { children?: unknown[] }).children).toEqual(['Title text'])
    expect(children[1]).toMatchObject({ role: 'button', name: 'Save', disabled: true, checked: 'mixed', ref: 'e3' })
    expect(children[2]).toMatchObject({ role: 'paragraph', text: 'Hello world', ref: 'e4' })
    expect(nodesByBackendId.get(2)?.name).toBe('Title')
    expect(nodesByBackendId.has(99)).toBe(false)
    expect(reg.get('e1')?.backendNodeId).toBe(1)
    expect(reg.get('e4')?.backendNodeId).toBe(4)
  })

  it('normalizes roles, text nodes, properties and nameless prose', () => {
    const reg = new RefRegistry()
    const nodes: RawAxNode[] = [
      n('root', 'WebArea', { name: 'P', backendDOMNodeId: 1, children: ['cb', 'sel', 'link', 'br', 'emptyText'] }),
      n('cb', 'checkbox', { name: 'A', backendDOMNodeId: 2, props: { checked: true, selected: 'true', disabled: 'true' } }),
      n('sel', 'combobox', { name: 'B', backendDOMNodeId: 3, props: { checked: false, level: '3', linkUrl: 'https://x' } }),
      n('link', 'link', { name: '', backendDOMNodeId: 4, props: { url: 'https://u', level: 'bad' }, children: ['ltext'] }),
      n('ltext', 'LineBreak', { name: 'Link' }),
      n('br', 'none', { name: 'hidden', backendDOMNodeId: 5 }),
      n('emptyText', 'StaticText', { name: '   ' }),
    ]
    const { tree, nodesByBackendId } = buildAriaForest(nodes, { frameKey: 'main', registry: reg })
    const kids = tree[0].children ?? []
    expect(kids[0]).toMatchObject({ role: 'checkbox', checked: true, selected: true, disabled: true })
    expect(kids[1]).toMatchObject({ role: 'combobox', checked: false, level: 3, url: 'https://x' })
    expect(kids[2]).toMatchObject({ role: 'link', url: 'https://u', text: 'Link' })
    expect(kids[2]).not.toHaveProperty('level')
    expect(nodesByBackendId.has(5)).toBe(false)
  })

  it('tolerates cycles, missing children and roots without a WebArea', () => {
    const reg = new RefRegistry()
    const cyclic: RawAxNode[] = [
      n('a', 'button', { name: 'A', backendDOMNodeId: 1, children: ['a', 'missing'] }),
    ]
    const built = buildAriaForest(cyclic, { frameKey: 'main', registry: reg })
    expect(built.tree).toHaveLength(1)
    expect(built.tree[0].name).toBe('A')

    const reg2 = new RefRegistry()
    const noRoot: RawAxNode[] = [
      n('b', 'button', { name: 'B', backendDOMNodeId: 2, children: [] }),
      n('c', 'button', { name: 'C', backendDOMNodeId: 3, children: [] }),
    ]
    const built2 = buildAriaForest(noRoot, { frameKey: 'main', registry: reg2 })
    expect(built2.tree.map((x) => x.name)).toEqual(['B', 'C'])

    const reg3 = new RefRegistry()
    const onlyDeep: RawAxNode[] = [n('x', 'button', { name: 'X', parentId: 'parent' })]
    const built3 = buildAriaForest(onlyDeep, { frameKey: 'main', registry: reg3 })
    expect(built3.tree).toHaveLength(1)
    expect(buildAriaForest([], { frameKey: 'main', registry: reg3 }).tree).toEqual([])
  })
})

describe('attachChildTree', () => {
  it('attaches under the owner backend id, else an empty iframe, else the document', () => {
    const owner = { role: 'iframe' as const, ref: 'e1' }
    const doc = { role: 'document', children: [owner] }
    const map = new Map([[5, owner]])
    expect(attachChildTree([doc], 5, [{ role: 'button', name: 'C' }], map)).toBe(true)
    expect(owner).toMatchObject({ children: [{ role: 'button', name: 'C' }] })

    const bareOwner = { role: 'iframe' as const }
    const doc2 = { role: 'document', children: [bareOwner] }
    expect(attachChildTree([doc2], 999, [{ role: 'button', name: 'D' }], new Map())).toBe(true)
    expect(bareOwner).toMatchObject({ children: [{ role: 'button', name: 'D' }] })

    const doc3 = { role: 'document' as const }
    expect(attachChildTree([doc3], null, [{ role: 'button', name: 'E' }], new Map())).toBe(true)
    expect(doc3).toMatchObject({ children: [{ role: 'button', name: 'E' }] })

    expect(attachChildTree([doc3], 1, [], new Map())).toBe(false)
    expect(attachChildTree([], null, [{ role: 'button', name: 'F' }], new Map())).toBe(false)
  })
})

function makeHost(options: {
  frames?: CdpFrameRecord[]
  mainFrameId?: string
  send: (method: string, params?: Record<string, unknown>, opts?: { sessionId?: string }) => Promise<unknown>
}): SnapshotHost & { send: ReturnType<typeof vi.fn>; listFrames: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (method: string, params?: Record<string, unknown>, opts?: { sessionId?: string }) =>
    options.send(method, params, opts),
  )
  return {
    send,
    listFrames: vi.fn(() => options.frames ?? []),
    mainFrameId: () => options.mainFrameId ?? 'main',
  }
}

describe('pullRawAriaTree', () => {
  it('merges an OOPIF child frame into its owner iframe node with frame-prefixed refs', async () => {
    const reg = new RefRegistry()
    const host = makeHost({
      mainFrameId: 'main',
      frames: [
        { id: 'main', url: 'https://a.test/' },
        { id: 'child', parentId: 'main', url: 'https://a.test/frame', sessionId: 'childSession' },
      ],
      send: async (method, params, opts) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (opts?.sessionId === 'childSession') {
            return {
              nodes: [
                n('cdoc', 'RootWebArea', { name: 'Child Doc', backendDOMNodeId: 20, children: ['cbtn'] }),
                n('cbtn', 'button', { name: 'Child Button', backendDOMNodeId: 21 }),
              ],
            }
          }
          expect(params).toEqual({})
          return {
            nodes: [
              n('doc', 'RootWebArea', { name: 'Top', backendDOMNodeId: 1, children: ['btn', 'iframe'] }),
              n('btn', 'button', { name: 'Top Button', backendDOMNodeId: 2 }),
              n('iframe', 'Iframe', { name: 'frame', backendDOMNodeId: 3 }),
            ],
          }
        }
        if (method === 'DOM.getFrameOwner') {
          expect(params).toEqual({ frameId: 'child' })
          return { backendNodeId: 3 }
        }
        throw new Error(`unexpected ${method}`)
      },
    })
    const tree = await pullRawAriaTree(host, reg)
    expect(tree[0]).toMatchObject({ role: 'document', name: 'Top', ref: 'e1' })
    const kids = tree[0].children ?? []
    expect(kids[1]).toMatchObject({ role: 'iframe', ref: 'e3' })
    expect((kids[1] as { children?: unknown[] }).children).toEqual([
      expect.objectContaining({ role: 'button', name: 'Child Button', ref: 'f1e2' }),
    ])
    expect(reg.get('f1e2')).toMatchObject({ backendNodeId: 21, sessionId: 'childSession', frameId: 'child' })
    expect(reg.get('f1e1')).toMatchObject({ backendNodeId: 20, sessionId: 'childSession' })
  })

  it('skips same-process child nodes already present in the root tree', async () => {
    const reg = new RefRegistry()
    const host = makeHost({
      frames: [{ id: 'child', parentId: 'main', url: 'https://a.test/frame' }],
      send: async (method, _params, opts) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (opts?.sessionId) throw new Error('no session')
          if (_params?.frameId === 'child') {
            return { nodes: [n('same', 'button', { name: 'Embedded', backendDOMNodeId: 12 })] }
          }
          return {
            nodes: [
              n('doc', 'RootWebArea', { name: 'Top', backendDOMNodeId: 1, children: ['inner'] }),
              n('inner', 'button', { name: 'Embedded', backendDOMNodeId: 12 }),
            ],
          }
        }
        if (method === 'DOM.getFrameOwner') throw new Error('should not ask owner')
        throw new Error(method)
      },
    })
    const tree = await pullRawAriaTree(host, reg)
    expect(host.send).not.toHaveBeenCalledWith('DOM.getFrameOwner', expect.anything(), expect.anything())
    expect((tree[0].children ?? [])).toHaveLength(1)
    expect(reg.get('f1e1')).toBeNull()
  })

  it('falls back to an unfiltered AX pull, then attaches to the document if getFrameOwner fails', async () => {
    const reg = new RefRegistry()
    const calls: Array<{ method: string; params?: Record<string, unknown>; opts?: { sessionId?: string } }> = []
    const host = makeHost({
      frames: [
        { id: 'main', url: 'https://a.test/' },
        { id: 'child', parentId: 'main', url: 'https://a.test/f', sessionId: 'cs' },
      ],
      send: async (method, params, opts) => {
        calls.push({ method, params, opts })
        if (method === 'Accessibility.getFullAXTree') {
          if (opts?.sessionId === 'cs') {
            if (params?.frameId) throw new Error('frame filter unsupported')
            return { nodes: [n('cdoc', 'RootWebArea', { name: 'C', backendDOMNodeId: 30, children: ['cb'] }), n('cb', 'button', { name: 'B', backendDOMNodeId: 31 })] }
          }
          return { nodes: [n('doc', 'RootWebArea', { name: 'Top', backendDOMNodeId: 1, children: ['iframe'] }), n('iframe', 'iframe', { name: 'f', backendDOMNodeId: 3 })] }
        }
        if (method === 'DOM.getFrameOwner') throw new Error('owner missing')
        throw new Error(method)
      },
    })
    const tree = await pullRawAriaTree(host, reg)
    expect(calls.filter((c) => c.method === 'Accessibility.getFullAXTree' && c.opts?.sessionId === 'cs')).toHaveLength(2)
    const docChildren = tree[0].children ?? []
    expect(docChildren.some((c) => typeof c !== 'string' && c.role === 'button' && c.name === 'B')).toBe(true)
  })

  it('orders nested frames and queries the parent session for a child frame owner', async () => {
    const reg = new RefRegistry()
    const ownerCalls: Array<{ params?: Record<string, unknown>; opts?: { sessionId?: string } }> = []
    const host = makeHost({
      frames: [
        { id: 'main', url: 'https://a.test/' },
        { id: 'f1', parentId: 'main', url: 'https://a.test/1', sessionId: 's1' },
        { id: 'f2', parentId: 'f1', url: 'https://a.test/2', sessionId: 's2' },
        { id: 'orphan', url: 'https://a.test/orphan' },
      ],
      send: async (method, params, opts) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (opts?.sessionId === 's1') {
            return { nodes: [n('d1', 'RootWebArea', { name: 'F1', backendDOMNodeId: 10, children: ['if1'] }), n('if1', 'iframe', { name: 'f2', backendDOMNodeId: 11 })] }
          }
          if (opts?.sessionId === 's2') {
            return { nodes: [n('d2', 'RootWebArea', { name: 'F2', backendDOMNodeId: 20, children: ['btn2'] }), n('btn2', 'button', { name: 'B2', backendDOMNodeId: 21 })] }
          }
          if (params?.frameId) return { nodes: [] }
          return { nodes: [n('doc', 'RootWebArea', { name: 'Top', backendDOMNodeId: 1, children: ['if1main'] }), n('if1main', 'iframe', { name: 'f1', backendDOMNodeId: 3 })] }
        }
        if (method === 'DOM.getFrameOwner') {
          ownerCalls.push({ params, opts })
          if (params?.frameId === 'f1') return { backendNodeId: 3 }
          if (params?.frameId === 'f2') return { backendNodeId: 11 }
        }
        throw new Error(method)
      },
    })
    const tree = await pullRawAriaTree(host, reg)
    expect(ownerCalls.map((c) => c.params?.frameId)).toEqual(['f1', 'f2'])
    expect(ownerCalls[0].opts).toBeUndefined()
    expect(ownerCalls[1].opts).toEqual({ sessionId: 's1' })
    type NodeShape = { role: string; name?: string; children?: NodeShape[] }
    const iframe1 = (tree[0].children ?? []).find((c) => typeof c !== 'string' && c.role === 'iframe') as NodeShape
    const innerIframe = iframe1.children?.find((c) => c.role === 'iframe')
    expect(innerIframe?.children?.some((c) => c.role === 'button' && c.name === 'B2')).toBe(true)
  })

  it('returns an empty tree when AX pulls fail and skips empty child frames', async () => {
    const reg = new RefRegistry()
    const host = makeHost({
      frames: [{ id: 'child', parentId: 'main', url: 'https://f' }],
      send: async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (host.listFrames().length && method) {
            // Child fails both filtered and unfiltered; root has no frames to distinguish,
            // so return empty nodes.
            return { nodes: [] }
          }
          return { nodes: [] }
        }
        throw new Error(method)
      },
    })
    await expect(pullRawAriaTree(host, reg)).resolves.toEqual([])
    const failing = makeHost({
      mainFrameId: undefined,
      frames: [{ id: 'child', parentId: 'main', url: 'https://f' }],
      send: async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          if (arguments.length > 1) throw new Error('nope')
          throw new Error('nope')
        }
        throw new Error(method)
      },
    })
    await expect(pullRawAriaTree(failing, reg)).resolves.toEqual([])
  })
})
