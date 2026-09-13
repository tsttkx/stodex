import { z } from 'zod/v4'
import { isRecord } from '../../../src-ink/public/util/record.js'
import { lazySchema } from '../../utils/lazySchema.js'

export const agentToolResultSchema = lazySchema(() =>
  z.object({
    agentId: z.string(),
    // Optional: older persisted sessions won't have this (resume replays
    // results verbatim without re-validation). Used to gate the sync
    // result trailer — one-shot built-ins skip the SendMessage hint.
    agentType: z.string().optional(),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    totalToolUseCount: z.number(),
    totalDurationMs: z.number(),
    totalTokens: z.number().nonnegative().optional(),
    usage: z.object({
      input_tokens: z.number().nonnegative(),
      output_tokens: z.number().nonnegative(),
      cache_creation_input_tokens: z.number().nonnegative().nullable(),
      cache_read_input_tokens: z.number().nonnegative().nullable(),
      server_tool_use: z
        .object({
          web_search_requests: z.number().nonnegative(),
          web_fetch_requests: z.number().nonnegative(),
        })
        .nullable(),
      service_tier: z.enum(['standard', 'priority', 'batch']).nullable(),
      cache_creation: z
        .object({
          ephemeral_1h_input_tokens: z.number().nonnegative(),
          ephemeral_5m_input_tokens: z.number().nonnegative(),
        })
        .nullable(),
    }).optional(),
  }),
)

export type AgentToolResult = z.input<ReturnType<typeof agentToolResultSchema>>

export function parseAgentUsage(value: unknown): AgentToolResult['usage'] {
  if (!isRecord(value)) return undefined
  const schema = agentToolResultSchema().shape.usage.unwrap()
  const core = schema.pick({ input_tokens: true, output_tokens: true }).safeParse(value)
  if (!core.success) return undefined
  return {
    ...core.data,
    cache_creation_input_tokens: parseNullableUsageField(schema.shape.cache_creation_input_tokens, value.cache_creation_input_tokens),
    cache_read_input_tokens: parseNullableUsageField(schema.shape.cache_read_input_tokens, value.cache_read_input_tokens),
    server_tool_use: parseNullableUsageField(schema.shape.server_tool_use, value.server_tool_use),
    service_tier: parseNullableUsageField(schema.shape.service_tier, value.service_tier),
    cache_creation: parseNullableUsageField(schema.shape.cache_creation, value.cache_creation),
  }
}

function parseNullableUsageField<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const result = schema.safeParse(value)
  return result.success ? result.data : null
}
