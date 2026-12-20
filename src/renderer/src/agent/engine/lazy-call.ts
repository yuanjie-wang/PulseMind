/**
 * `call` — the ONE wire surface for every lazy tool (PLAN-lazy-tool-call §5).
 *
 * The model sees a single `call({ name, arguments })` tool; the engine sees
 * only the inner tool. The wrap therefore exists at exactly two places, and
 * this module is both:
 *
 *   - ingest (`unwrapLazyCalls`): a `call` block becomes the inner block —
 *     same id, `name`/`input` replaced, `via: 'call'` + `rawInput` kept —
 *     before ANY consumer reads the name. Grouping, the approval ladder,
 *     steering, persistence and the cards all keep working on inner names.
 *   - outbound (`projectToolUseForWire`): the LLM adapters put the `call`
 *     shape back on the wire, so the history the model re-reads is the
 *     history it wrote (byte-stable — constraint C6).
 *
 * No "help before call" gate (user ruling): arguments are validated against
 * the candidate's schema instead, and a rejection carries that schema, so a
 * wrong call still teaches.
 *
 * Pure: no host, no engine — only the candidate set (engine/lazy-candidates.ts,
 * the permission single source). What that set does not list, `call` cannot
 * reach.
 */
import type { ToolUseBlock } from '../../types/agent'
import type { ToolDefinition } from '../../tools/types'
import type { LazyCandidateSet } from './lazy-candidates'

export const LAZY_CALL_TOOL_NAME = 'call'

/** The tool definition injected into a session's tools array whenever its
 *  candidate set is non-empty and `pick_tool` is present. Lives outside
 *  `BUILT_IN_TOOLS` on purpose: it is not user-toggleable in the capability
 *  center and has no manual (its description is the whole contract). */
export function buildLazyCallTool(): ToolDefinition {
  return {
    name: LAZY_CALL_TOOL_NAME,
    description:
      'Invoke a lazy tool by name — MCP tools and built-in categories that are not in your tool list. ' +
      '`pick_tool` returns each tool\'s schema and manual; pass that input as `arguments`. ' +
      'Wrong arguments come back with the tool\'s schema.',
    category: 'skills',
    input_schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The tool name exactly as pick_tool lists it',
        },
        arguments: {
          type: 'object',
          description: "The tool's input object, matching the schema pick_tool returned",
          additionalProperties: true,
        },
      },
      required: ['name', 'arguments'],
    },
    instructions: '',
  }
}

/** One `call` block's fate. Exactly one of `inner` / `error` is set. */
export interface LazyCallOutcome {
  /** The block as the stream produced it (name `call`). */
  block: ToolUseBlock
  /** The inner-tool block that replaces it in every engine view. */
  inner?: ToolUseBlock
  /** Why the call was rejected. */
  error?: string
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The single named JSON-Schema type of a sub-schema, or null when it is
 *  absent, a union of several non-null types, or anything this validator
 *  does not model (→ the value is accepted, never rejected on a guess). */
function singleTypeOf(schema: { type?: unknown }): string | null {
  const t = schema.type
  if (typeof t === 'string') return t
  if (Array.isArray(t)) {
    const nonNull = t.filter((x): x is string => typeof x === 'string' && x !== 'null')
    return nonNull.length === 1 ? nonNull[0]! : null
  }
  return null
}

function valueMatchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return isPlainObject(value)
    default: return true
  }
}

/** Required keys, top-level property types / enums, and array item types —
 *  enough to catch what models actually get wrong on an unseen schema. Root
 *  combinators (oneOf / $ref) and deeper nesting are not modelled: anything
 *  unrecognized passes rather than rejects on a guess. */
export function validateArgsAgainstSchema(args: Record<string, unknown>, schema: unknown): string[] {
  if (!isPlainObject(schema)) return []
  const problems: string[] = []
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const key of required) {
    if (typeof key === 'string' && args[key] === undefined) problems.push(`missing required \`${key}\``)
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  for (const [key, raw] of Object.entries(properties)) {
    if (!isPlainObject(raw)) continue
    const value = args[key]
    if (value === undefined || value === null) continue
    const type = singleTypeOf(raw)
    if (type && !valueMatchesType(value, type)) {
      problems.push(`\`${key}\` must be ${type}`)
      continue
    }
    if (Array.isArray(raw.enum) && !raw.enum.some((e) => e === value)) {
      problems.push(`\`${key}\` must be one of ${raw.enum.map((e) => String(e)).join(' | ')}`)
      continue
    }
    if (Array.isArray(value) && isPlainObject(raw.items)) {
      const itemType = singleTypeOf(raw.items)
      if (itemType && !value.every((v) => valueMatchesType(v, itemType))) problems.push(`\`${key}\` items must be ${itemType}`)
    }
  }
  return problems
}

/** The candidates as one bounded "name: a, b, c; …" line — what a rejected
 *  `call` points at instead of leaving the model to guess again. */
function listCandidates(set: LazyCandidateSet): string {
  const parts: string[] = []
  for (const [category, defs] of set.byCategory) parts.push(`${category}: ${defs.map((d) => d.name).join(', ')}`)
  for (const entry of set.byServer.values()) parts.push(`${entry.server.id}: ${entry.tools.map((t) => t.name).join(', ') || '(no tools)'}`)
  const text = parts.join('; ')
  return text.length > 600 ? `${text.slice(0, 600)}…` : text
}

function unknownToolError(name: string, set: LazyCandidateSet | null | undefined): string {
  if (set?.directNames.has(name)) {
    return `call("${name}") was rejected: that tool is in your tool list — call it directly, not through \`call\`.`
  }
  const reachable = set ? listCandidates(set) : ''
  return reachable
    ? `call("${name}") was rejected: that tool is not available in this session. Reachable through \`call\` here — ${reachable}. Load a tool's schema with pick_tool, then call it.`
    : `call("${name}") was rejected: no lazy tools are available in this session. Use the tools in your tool list.`
}

function schemaError(name: string, problems: string[], schema: unknown): string {
  const schemaText = isPlainObject(schema) && Object.keys(schema).length > 0 ? JSON.stringify(schema) : '{"type":"object"}'
  return `call("${name}") was rejected — ${problems.join('; ')}.\n\nSchema: ${schemaText}`
}

/**
 * Resolve every `call` block in a batch against the session's candidate set.
 * Order and length match the input; the caller swaps accepted blocks into the
 * message (the mirror identity contract — a replaced object re-signs) and
 * lands one synthetic error result per rejection.
 */
export function unwrapLazyCalls(toolUses: ToolUseBlock[], set: LazyCandidateSet | null | undefined): LazyCallOutcome[] {
  return toolUses.map((block) => {
    if (block.name !== LAZY_CALL_TOOL_NAME) return { block }
    const wrapper = isPlainObject(block.input) ? block.input : {}
    const name = typeof wrapper.name === 'string' ? wrapper.name : ''
    const candidate = name ? set?.byName.get(name) : undefined
    if (!candidate) return { block, error: unknownToolError(name, set) }

    // A string `arguments` is the one wrapper mistake worth forgiving: models
    // trained on tool_calls sometimes nest the JSON text instead of the object.
    let args: unknown = wrapper.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { /* falls through to the rejection below */ }
    }
    if (!isPlainObject(args)) return { block, error: schemaError(name, ['`arguments` must be an object holding the tool\'s input'], candidate.inputSchema) }
    const problems = validateArgsAgainstSchema(args, candidate.inputSchema)
    if (problems.length > 0) return { block, error: schemaError(name, problems, candidate.inputSchema) }

    return {
      block,
      inner: { ...block, name, input: args, via: 'call', rawInput: wrapper },
    }
  })
}

/**
 * The wire shape of a tool_use block. `via: 'call'` blocks replay their
 * original wrapper input; a native block whose tool is lazy in THIS session
 * (history written before the tool turned lazy, or by a narrower session) is
 * wrapped the same way — the projection is one-directional, and the tools
 * array no longer carries that tool, so the model must not see it called
 * directly. Everything else is untouched.
 */
export function projectToolUseForWire(
  block: ToolUseBlock,
  lazyToolNames?: ReadonlySet<string>,
): { name: string; input: Record<string, unknown> } {
  if (block.via === 'call') {
    return { name: LAZY_CALL_TOOL_NAME, input: block.rawInput ?? { name: block.name, arguments: block.input } }
  }
  if (lazyToolNames?.has(block.name)) {
    return { name: LAZY_CALL_TOOL_NAME, input: { name: block.name, arguments: block.input } }
  }
  return { name: block.name, input: block.input }
}
