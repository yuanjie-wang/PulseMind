// ── AX tree → AriaNode tree (Playwright AI-mode shape) for raw CDP ──
// Guest snapshots are built from Chromium's Accessibility.getFullAXTree over
// the root target plus each attached OOPIF/same-process frame. Refs are
// assigned service-side (never written to the DOM) and recorded in the
// RefRegistry so `aria-ref=` locators can resolve the exact backend node,
// including frame-prefixed addresses for child frames.

import type { AriaNode } from '../snapshot-refs'

export interface RawAxNode {
  nodeId?: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  description?: { value?: string }
  properties?: Array<{ name?: string; value?: { type?: string; value?: unknown } }>
  childIds?: string[]
  backendDOMNodeId?: number
  frameId?: string
  parentId?: string
}

export interface RefTarget {
  token: string
  frameKey: string
  sessionId?: string
  frameId?: string
  backendNodeId: number
}

export class RefRegistry {
  private tokenByNode = new Map<string, string>()
  private targetByToken = new Map<string, RefTarget>()
  private counters = new Map<string, number>()
  private framePrefixes = new Map<string, string>()
  private nextFrame = 1

  reset(): void {
    this.tokenByNode.clear()
    this.targetByToken.clear()
    this.counters.clear()
    this.framePrefixes.clear()
    this.nextFrame = 1
  }

  /** Main frame has no prefix; child frames get a persistent `fN` prefix. */
  prefixForFrame(frameKey: string): string {
    if (frameKey === 'main') return ''
    let prefix = this.framePrefixes.get(frameKey)
    if (!prefix) {
      prefix = `f${this.nextFrame++}`
      this.framePrefixes.set(frameKey, prefix)
    }
    return prefix
  }

  assign(
    frameKey: string,
    backendNodeId: number,
    sessionId?: string,
    frameId?: string,
  ): string {
    const key = `${frameKey}:${backendNodeId}`
    const existing = this.tokenByNode.get(key)
    if (existing) return existing
    const prefix = this.prefixForFrame(frameKey)
    const next = (this.counters.get(prefix) ?? 0) + 1
    this.counters.set(prefix, next)
    const token = `${prefix}e${next}`
    this.tokenByNode.set(key, token)
    this.targetByToken.set(token, { token, frameKey, sessionId, frameId, backendNodeId })
    return token
  }

  get(token: string): RefTarget | null {
    return this.targetByToken.get(token) ?? null
  }

  /** Clear refs for a child frame that navigated (keep its prefix). */
  resetFrame(frameKey: string): void {
    const prefix = this.framePrefixes.get(frameKey)
    if (prefix) this.counters.set(prefix, 0)
    for (const [key, token] of [...this.tokenByNode]) {
      if (key.startsWith(`${frameKey}:`)) {
        this.tokenByNode.delete(key)
        this.targetByToken.delete(token)
      }
    }
  }
}

const ROLE_MAP: Record<string, string> = {
  RootWebArea: 'document',
  WebArea: 'document',
  document: 'document',
  Iframe: 'iframe',
  iframe: 'iframe',
  StaticText: 'text',
  InlineTextBox: 'text',
  LineBreak: 'text',
  none: 'none',
  presentation: 'none',
}

function normalizeRole(raw: string | undefined): string | null {
  if (!raw) return null
  if (ROLE_MAP[raw]) {
    const m = ROLE_MAP[raw]
    return m === 'none' ? null : m === 'text' ? '__text__' : m
  }
  return raw.toLowerCase()
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

export interface BuildAriaOptions {
  frameKey: string
  sessionId?: string
  frameId?: string
}

export interface BuiltAria {
  tree: AriaNode[]
  nodesByBackendId: Map<number, AriaNode>
}

interface WalkContext extends BuildAriaOptions {
  registry: RefRegistry
  byNodeId: Map<string, RawAxNode>
  nodesByBackendId: Map<number, AriaNode>
  rawByNode: WeakMap<AriaNode, RawAxNode>
  seen: Set<string>
}

function buildNode(raw: RawAxNode, ctx: WalkContext): Array<AriaNode | string> {
  if (raw.nodeId && ctx.seen.has(raw.nodeId)) return []
  if (raw.nodeId) ctx.seen.add(raw.nodeId)
  const role = normalizeRole(raw.role?.value)
  const childIds = raw.childIds ?? []
  const children: Array<AriaNode | string> = []
  for (const childId of childIds) {
    const child = ctx.byNodeId.get(childId)
    if (!child) continue
    children.push(...buildNode(child, ctx))
  }
  if (raw.ignored) {
    // Ignored containers disappear; their children promote to the parent.
    return children
  }
  if (!role) return children
  if (role === '__text__') {
    const text = cleanText(raw.name?.value)
    return text ? [text] : []
  }
  const name = cleanText(raw.name?.value)
  const node: AriaNode = { role }
  if (name) node.name = name
  const props = new Map<string, unknown>()
  for (const prop of raw.properties ?? []) {
    if (prop.name) props.set(prop.name, prop.value?.value)
  }
  const checkedRaw = props.get('checked')
  if (checkedRaw === true || checkedRaw === 'true') node.checked = true
  else if (checkedRaw === 'mixed' || checkedRaw === 'Mixed') node.checked = 'mixed'
  else if (checkedRaw === false || checkedRaw === 'false') node.checked = false
  if (props.get('disabled') === true || props.get('disabled') === 'true') node.disabled = true
  if (props.get('selected') === true || props.get('selected') === 'true') node.selected = true
  const level = props.get('level')
  if (typeof level === 'number' && Number.isFinite(level)) node.level = level
  else if (typeof level === 'string' && /^\d+$/.test(level)) node.level = Number(level)
  const url = props.get('url') ?? props.get('linkUrl')
  if (typeof url === 'string' && url) node.url = url
  // Own text: children static text / inline strings. Nameless prose prints via
  // node.text; when a name exists we keep the strings as children as well so
  // mixed content (labels wrapping controls) is still structurally present.
  const textParts = children.filter((c): c is string => typeof c === 'string').map(cleanText).filter(Boolean)
  if (textParts.length > 0 && !name) node.text = cleanText(textParts.join(' '))
  const nodeChildren = children.filter((c): c is AriaNode => typeof c !== 'string')
  const allChildren: Array<AriaNode | string> = []
  for (const c of children) {
    if (typeof c === 'string') {
      const t = cleanText(c)
      if (t) allChildren.push(t)
    } else {
      allChildren.push(c)
    }
  }
  if (allChildren.length > 0) node.children = allChildren
  // Empty generic containers with no name/text/children are noise; keep nodes
  // that have a backend id? Playwright's AI tree omits empty wrappers.
  if (!name && !node.text && nodeChildren.length === 0) {
    return []
  }
  ctx.rawByNode.set(node, raw)
  return [node]
}

/** Find the tree root node(s). getFullAXTree returns a flat list; the root is
 *  the WebArea with no parent, or nodes not referenced as children. */
function rootNodes(nodes: RawAxNode[]): RawAxNode[] {
  const childIds = new Set<string>()
  for (const n of nodes) for (const c of n.childIds ?? []) childIds.add(c)
  const roots = nodes.filter((n) => !n.parentId && (!n.nodeId || !childIds.has(n.nodeId)))
  const web = roots.find((n) => {
    const r = String(n.role?.value ?? '')
    return r === 'RootWebArea' || r === 'WebArea' || r === 'document'
  })
  if (web) return [web]
  const rootNoParent = nodes.filter((n) => n.parentId === undefined)
  return rootNoParent.length > 0 ? rootNoParent : roots.length > 0 ? roots : nodes.slice(0, 1)
}

export function buildAriaForest(nodes: RawAxNode[], opts: BuildAriaOptions & { registry: RefRegistry }): BuiltAria {
  const byNodeId = new Map<string, RawAxNode>()
  for (const node of nodes) {
    if (node.nodeId) byNodeId.set(node.nodeId, node)
  }
  const ctx: WalkContext = {
    frameKey: opts.frameKey,
    sessionId: opts.sessionId,
    frameId: opts.frameId,
    registry: opts.registry,
    byNodeId,
    nodesByBackendId: new Map(),
    rawByNode: new WeakMap(),
    seen: new Set(),
  }
  const tree: AriaNode[] = []
  for (const root of rootNodes(nodes)) {
    const built = buildNode(root, ctx)
    for (const item of built) {
      if (typeof item !== 'string') tree.push(item)
    }
  }
  // Refs are assigned in document pre-order AFTER empty wrappers are dropped:
  // the root document must take e1 and dropped nodes must not consume tokens.
  const stack = [...tree].reverse()
  while (stack.length) {
    const node = stack.pop()!
    const raw = ctx.rawByNode.get(node)
    const backendId = raw?.backendDOMNodeId
    if (typeof backendId === 'number' && backendId > 0 && !node.ref) {
      node.ref = ctx.registry.assign(ctx.frameKey, backendId, ctx.sessionId, ctx.frameId)
      ctx.nodesByBackendId.set(backendId, node)
    }
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i]
        if (typeof child !== 'string') stack.push(child)
      }
    }
  }
  return { tree, nodesByBackendId: ctx.nodesByBackendId }
}

/** Merge a child frame's AX tree into an owner node (the iframe AX node)
 *  found by its backendDOMNodeId. Returns false if the owner node is absent. */
export function attachChildTree(
  rootTree: AriaNode[],
  ownerBackendNodeId: number | null,
  childTree: AriaNode[],
  nodesByBackendId: Map<number, AriaNode>,
): boolean {
  if (childTree.length === 0) return false
  if (ownerBackendNodeId != null) {
    const owner = nodesByBackendId.get(ownerBackendNodeId)
    if (owner) {
      owner.children = [...(owner.children ?? []), ...childTree]
      return true
    }
    // Search tree by backend map fallback (new child tree nodes not in map)
    const stack = [...rootTree]
    while (stack.length) {
      const n = stack.pop()!
      if (n.children) {
        for (const c of n.children) {
          if (typeof c === 'string') continue
          if (c.role === 'iframe' && !c.children?.length) {
            c.children = [...(c.children ?? []), ...childTree]
            return true
          }
          stack.push(c)
        }
      }
    }
  }
  const doc = rootTree[0]
  if (doc) {
    doc.children = [...(doc.children ?? []), ...childTree]
    return true
  }
  return false
}
