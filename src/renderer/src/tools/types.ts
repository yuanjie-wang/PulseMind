import type { ToolPreferences } from '../../../shared/types/tool-types'

export type { ToolPreferences }

// --- Tool Definition ---

export interface ToolInputSchema {
  type: 'object'
  properties: Record<
    string,
    {
      type: string
      description: string
      enum?: string[]
      /** Nested array element / object schemas — the wire schema is JSON Schema,
       *  so tool definitions may carry anything it allows (items, oneOf, …). */
      items?: Record<string, unknown>
      default?: unknown
      oneOf?: Array<Record<string, unknown>>
      [key: string]: unknown
    }
  >
  required?: string[]
  /** Root-level JSON Schema combinators (e.g. pick_skill's oneOf variants). */
  oneOf?: Array<Record<string, unknown>>
}

export interface ToolDefinition {
  name: string
  description: string
  category: string
  input_schema: ToolInputSchema
  /** Optional usage protocol: only tools whose non-obvious behavior cannot be
   *  said in the description/schema carry one. */
  instructions?: string
  builtIn?: boolean
  /** Availability mode (PLAN-lazy-tool-call, 2026-12-20): 'always' (default)
   *  rides the session's tools array; 'gated' is LAZY — its schema and manual
   *  never enter the tools array or the system prompt, it is reached through
   *  `pick_tool` (help) + `call` (execution), and its manual rides the help
   *  result once per conversation. */
  availability?: 'always' | 'gated'
}

export interface ToolState {
  definition: ToolDefinition
  enabled: boolean
}

export interface ApiTool {
  name: string
  description: string
  input_schema: ToolInputSchema
}

/** @deprecated Renamed to ApiTool */
export type AnthropicTool = ApiTool
