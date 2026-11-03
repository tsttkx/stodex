import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { SessionID, MessageID, PartID } from "./schema"
import type { Session } from "./session"
import type { Image } from "@/image/image"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Context, Effect, Schema } from "effect"
import type { Tool } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (
    input: CommandInput,
    execution?: CommandExecution,
  ) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/SessionPrompt") {}

export type CommandExecution = {
  model: (sessionID: SessionID) => Effect.Effect<{ providerID: ProviderV2.ID; modelID: ModelV2.ID }>
  prompt: Interface["prompt"]
  messages: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts[]>
  result: (input: {
    sessionID: SessionID
    command: string
    user: SessionV1.User
    text: string
  }) => Effect.Effect<SessionV1.WithParts>
  summary: (input: CommandInput) => Effect.Effect<{ success: boolean; error?: string; content?: string | null }>
}

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): Tool {
  const { tool, jsonSchema } = require("../util/ai-tool-helpers") as typeof import("../util/ai-tool-helpers")
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
export const node = LayerNode.deferred({
  service: Service,
  load: async () => {
    const { node } = await import("./prompt-runtime")
    return node
  },
  proxy: (service) =>
    Service.of({
      cancel: (...args) => service.pipe(Effect.flatMap((value) => value.cancel(...args))),
      prompt: (...args) => service.pipe(Effect.flatMap((value) => value.prompt(...args))),
      loop: (...args) => service.pipe(Effect.flatMap((value) => value.loop(...args))),
      shell: (...args) => service.pipe(Effect.flatMap((value) => value.shell(...args))),
      command: (...args) => service.pipe(Effect.flatMap((value) => value.command(...args))),
      resolvePromptParts: (...args) => service.pipe(Effect.flatMap((value) => value.resolvePromptParts(...args))),
    }),
  deps: [LocationServiceMap.node],
})

export * as SessionPrompt from "./prompt"
