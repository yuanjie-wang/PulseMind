// ── Raw-CDP AX snapshot across the main frame and child frames ───────────
// Chromium's getFullAXTree only covers the target's main frame. Child frames
// are merged into the owning `iframe` node (matching Playwright's AI tree):
// same-process frames via root + frameId, OOPIFs via their attached session.

import type { AriaNode } from '../snapshot-refs'
import {
  attachChildTree,
  buildAriaForest,
  type RawAxNode,
  type RefRegistry,
} from './cdp-aria'

export interface CdpFrameRecord {
  id: string
  parentId?: string
  url: string
  name?: string
  loaderId?: string
  sessionId?: string
}

export interface SnapshotHost {
  send(
    method: string,
    params?: Record<string, unknown>,
    opts?: { sessionId?: string },
  ): Promise<unknown>
  listFrames(): CdpFrameRecord[]
  mainFrameId(): string | undefined
}

function isAriaNode(v: AriaNode | string): v is AriaNode {
  return typeof v !== 'string'
}

async function fetchAxTree(
  host: SnapshotHost,
  frame: CdpFrameRecord | null,
  sessionId: string | undefined,
): Promise<RawAxNode[]> {
  const params = frame ? { frameId: frame.id } : {}
  try {
    const res = (await host.send('Accessibility.getFullAXTree', params, sessionId ? { sessionId } : undefined)) as {
      nodes?: RawAxNode[]
    }
    return Array.isArray(res.nodes) ? res.nodes : []
  } catch {
    if (frame) {
      try {
        const res = (await host.send(
          'Accessibility.getFullAXTree',
          {},
          sessionId ? { sessionId } : undefined,
        )) as { nodes?: RawAxNode[] }
        return Array.isArray(res.nodes) ? res.nodes : []
      } catch {
        return []
      }
    }
    return []
  }
}

export async function pullRawAriaTree(host: SnapshotHost, registry: RefRegistry): Promise<AriaNode[]> {
  const mainId = host.mainFrameId()
  const rootNodes = await fetchAxTree(host, null, undefined)
  const built = buildAriaForest(rootNodes, { frameKey: 'main', registry, frameId: mainId })
  const rootTree = built.tree
  const nodesByBackendId = built.nodesByBackendId

  const frames = host.listFrames()
  const childrenOf = new Map<string, CdpFrameRecord[]>()
  for (const f of frames) {
    if (!f.parentId) continue
    const list = childrenOf.get(f.parentId) ?? []
    list.push(f)
    childrenOf.set(f.parentId, list)
  }
  const ordered: CdpFrameRecord[] = []
  const visit = (parentId: string): void => {
    for (const f of childrenOf.get(parentId) ?? []) {
      ordered.push(f)
      visit(f.id)
    }
  }
  if (mainId) visit(mainId)

  for (const frame of ordered) {
    if (frame.id === mainId) continue
    const sessionId = frame.sessionId
    const childNodes = await fetchAxTree(host, frame, sessionId)
    if (childNodes.length === 0) continue
    const backendIds = childNodes
      .map((n) => n.backendDOMNodeId)
      .filter((id): id is number => typeof id === 'number' && id > 0)
    // Same-process frames are sometimes already embedded in the root AX tree.
    if (backendIds.length > 0 && backendIds.every((id) => nodesByBackendId.has(id) || built.nodesByBackendId.has(id))) {
      // Still make sure tokens exist in the registry for pre-order? They were
      // already assigned by the root forest build.
      continue
    }
    const childBuilt = buildAriaForest(childNodes, {
      frameKey: frame.id,
      sessionId,
      frameId: frame.id,
      registry,
    })
    if (childBuilt.tree.length === 0) continue
    for (const [k, v] of childBuilt.nodesByBackendId) nodesByBackendId.set(k, v)

    let ownerId: number | null = null
    const parent = frame.parentId ? frames.find((f) => f.id === frame.parentId) : null
    const ownerSession = parent?.sessionId
    try {
      const owner = (await host.send(
        'DOM.getFrameOwner',
        { frameId: frame.id },
        ownerSession ? { sessionId: ownerSession } : undefined,
      )) as { backendNodeId?: number }
      ownerId = typeof owner.backendNodeId === 'number' ? owner.backendNodeId : null
    } catch {
      ownerId = null
    }
    let attachTree = childBuilt.tree
    if (attachTree.length === 1 && attachTree[0].role === 'document' && attachTree[0].children?.length) {
      const kids = attachTree[0].children.filter(isAriaNode)
      if (kids.length > 0) attachTree = kids
    }
    attachChildTree(rootTree, ownerId, attachTree, nodesByBackendId)
  }
  return rootTree
}
