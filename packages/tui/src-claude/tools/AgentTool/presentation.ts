import { z } from 'zod/v4'
import type { AgentToolProgress, ShellProgress } from '../../types/tools.js'
import { lazySchema } from '../../utils/lazySchema.js'

// Presentation-only copy of the Agent tool contracts used by UI.tsx.  The
// executable AgentTool module owns orchestration and provider calls; importing
// it from the transcript renderer would pull that runtime into the TUI.
export const inputSchema = lazySchema(() =>
  z
    .object({
      description: z.string(),
      prompt: z.string(),
      subagent_type: z.string().optional(),
      model: z.string().optional(),
      run_in_background: z.boolean().optional(),
      name: z.string().optional(),
      team_name: z.string().optional(),
      mode: z.string().optional(),
      isolation: z.string().optional(),
      cwd: z.string().optional(),
    })
    .passthrough(),
)

const usageSchema = z
  .object({
    input_tokens: z.number().default(0),
    output_tokens: z.number().default(0),
    cache_creation_input_tokens: z.number().default(0),
    cache_read_input_tokens: z.number().default(0),
  })
  .passthrough()

export const outputSchema = lazySchema(() =>
  z.discriminatedUnion('status', [
    z
      .object({
        status: z.literal('completed'),
        agentId: z.string().default('agent'),
        totalDurationMs: z.number().default(0),
        totalToolUseCount: z.number().default(0),
        totalTokens: z.number().default(0),
        usage: usageSchema.default({
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
        content: z.array(z.object({ type: z.string(), text: z.string() })).default([]),
        prompt: z.string().default(''),
      })
      .passthrough(),
    z
      .object({
        status: z.literal('async_launched'),
        agentId: z.string().default('agent'),
        description: z.string().default(''),
        prompt: z.string().default(''),
        outputFile: z.string().default(''),
        canReadOutputFile: z.boolean().optional(),
      })
      .passthrough(),
  ]),
)

export type RemoteLaunchedOutput = {
  status: 'remote_launched'
  taskId: string
  sessionUrl: string
  description: string
  prompt: string
  outputFile: string
}

export type Progress = AgentToolProgress | ShellProgress
