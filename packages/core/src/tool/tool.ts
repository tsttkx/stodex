export * as Tool from "./tool"

import { ToolDefinition, ToolFailure, ToolOutput, type ToolCall } from "@stodex-ai/llm"
import { Effect, JsonSchema, Option, Schema } from "effect"
import type { AgentV2 } from "../agent"
import type { SkillV2 } from "../skill"
import type { SessionMessage } from "../session/message"
import type { SessionSchema } from "../session/schema"
import type { SubagentPolicy } from "../session/subagent-policy"
import { PermissionV2 } from "../permission"
import type { BackgroundJob } from "../background-job"
import type { ModelV2 } from "../model"
import type { Permission } from "@stodex-ai/schema/permission"
import type { OutputFormat } from "@stodex-ai/schema/prompt"

export interface Context {
  readonly sessionID: SessionSchema.ID
  readonly agent: AgentV2.ID
  /** The actual model at the provider boundary, including runtime fallback. */
  readonly model?: ModelV2.Ref
  readonly assistantMessageID: SessionMessage.ID
  readonly toolCallID: string
  readonly tools?: ReadonlyArray<ToolDefinition>
  readonly skills?: ReadonlyArray<SkillV2.Info>
  /** Durable/live Claude tool progress supplied by the active Session runner. */
  readonly onProgress?: (progress: Progress) => Effect.Effect<void>
  /** Completion is admitted to the owning session by the runner. */
  readonly onBackgroundTask?: (info: BackgroundJob.Info) => Effect.Effect<void>
  readonly onMonitorEvent?: (event: MonitorEvent) => Effect.Effect<void>
  readonly isMainConversation?: boolean
  readonly subagentPolicy?: SubagentPolicy.Info
  readonly agentSource?: AgentV2.Interface
  readonly permissionSource?: PermissionV2.Interface
  /** Process-local Claude teammate shutdown boundary supplied by the runner. */
  readonly interruptSession?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Claude Agent/Task boundary. The runner owns fork construction and permissions. */
  readonly spawnAgent?: (input: SpawnInput) => Effect.Effect<SpawnResult, unknown>
  /** Claude SendMessage routing within the current conversation's agent tree. */
  readonly sendAgentMessage?: (input: {
    readonly targetSessionID: SessionSchema.ID
    readonly message: string
    readonly summary?: string
    readonly sender: {
      readonly sessionID: SessionSchema.ID
      readonly assistantMessageID: SessionMessage.ID
      readonly toolCallID: string
      readonly agent: AgentV2.ID
    }
  }) => Effect.Effect<{
    readonly status: "queued" | "resumed" | "delivered"
    readonly agentId: string
    readonly inputID: string
    readonly taskID?: string
  }, unknown>
  readonly sendTeamMessage?: (input: {
    readonly targetSessionID: SessionSchema.ID
    readonly message: string
    readonly summary?: string
    readonly type?: "shutdown_request" | "shutdown_response" | "plan_approval_request" | "plan_approval_response"
    readonly sender: {
      readonly sessionID: SessionSchema.ID
      readonly assistantMessageID: SessionMessage.ID
      readonly toolCallID: string
      readonly agent: AgentV2.ID
    }
  }) => Effect.Effect<{ readonly inputID: string; readonly taskID?: string; readonly planApproved?: boolean }, unknown>
}

export type Progress = {
  readonly structured: Record<string, unknown>
  readonly content: ToolOutput["content"]
}

export type MonitorEvent = {
  readonly taskID: string
  readonly description: string
  readonly sequence: number
  readonly text: string
}

export type SpawnInput = {
  readonly sourceAgent?: AgentV2.ID
  readonly assistantMessageID?: SessionMessage.ID
  readonly followupTo?: SessionSchema.ID
  /** Real message author when a named agent resumes another agent in the same conversation. */
  readonly messageSenderSessionID?: SessionSchema.ID
  readonly authorization?: PermissionV2.TaskAuthorization
  readonly prompt: string
  readonly description: string
  readonly system?: string
  readonly format?: OutputFormat
  readonly files?: ReadonlyArray<{ uri: string; mime: string; name?: string }>
  readonly toolCallID?: string
  /** Optional Claude-style teammate name used to form a deterministic team agent ID. */
  readonly name?: string
  readonly agent?: AgentV2.ID
  /** Ordinary named agents start fresh; explicit Fork inherits its parent context. */
  readonly contextMode?: "fresh" | "fork"
  /** True only after the ordinary Agent call has passed the Team launch conditions. */
  readonly teammate?: boolean
  readonly isolation?: "worktree"
  readonly runInBackground?: boolean
  readonly maxTurns?: number
  /** Trusted application adapters may constrain a fork without exposing these options to model tool input. */
  readonly model?: ModelV2.Ref
  readonly permissions?: Permission.Ruleset
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly maxOutputTokens?: number
}

export type SpawnResult =
  | {
      readonly status: "completed"
      readonly ordinary?: true
      readonly teammate?: true
      readonly inputID?: string
      readonly taskID: string
      readonly agentId: string
      readonly prompt: string
      readonly output: string
      readonly worktree?: {
        readonly directory: string
        readonly retained: boolean
        readonly backgroundTaskIDs?: ReadonlyArray<string>
      }
      readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
      readonly totalToolUseCount: number
      readonly totalDurationMs: number
      readonly totalTokens: number
      readonly usage: {
        readonly input_tokens: number
        readonly output_tokens: number
        readonly cache_creation_input_tokens: number | null
        readonly cache_read_input_tokens: number | null
        readonly server_tool_use: { readonly web_search_requests: number; readonly web_fetch_requests: number } | null
        readonly service_tier: "standard" | "priority" | "batch" | null
        readonly cache_creation: {
          readonly ephemeral_1h_input_tokens: number
          readonly ephemeral_5m_input_tokens: number
        } | null
      }
    }
  | {
      readonly status: "async_launched"
      readonly metadata?: { readonly sessionTurnBoundary: boolean }
      readonly ordinary?: true
      readonly teammate?: true
      readonly inputID?: string
      readonly taskID: string
      readonly agentId: string
      readonly description: string
      readonly prompt: string
      /** True when Read can open the background result file. */
      readonly outputFile: string
      readonly canReadOutputFile?: boolean
      readonly worktree?: {
        readonly directory: string
        readonly retained: boolean
        readonly backgroundTaskIDs?: ReadonlyArray<string>
      }
    }

export type SchemaType<A> = Schema.Codec<A, any, never, never>

declare const TypeId: unique symbol

export interface Definition<Input extends SchemaType<any>, Output extends SchemaType<any>> {
  readonly [TypeId]: {
    readonly _Input: Input
    readonly _Output: Output
  }
}

export type AnyTool = Definition<any, any>
export const Failure = ToolFailure
export type Failure = ToolFailure

export class RegistrationError extends Schema.TaggedErrorClass<RegistrationError>()("Tool.RegistrationError", {
  name: Schema.String,
  message: Schema.String,
}) {}

export type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly data: string; readonly mime: string; readonly name?: string }
  | { readonly type: "tool-reference"; readonly name: string }

type Config<
  Input extends SchemaType<any>,
  Output extends SchemaType<any>,
  Structured extends SchemaType<any> = Output,
> = {
  readonly description: string
  readonly inputJsonSchema?: JsonSchema.JsonSchema
  readonly searchHint?: string
  readonly isMcp?: boolean
  readonly aliases?: ReadonlyArray<string>
  readonly shouldDefer?: boolean
  readonly alwaysLoad?: boolean
  readonly input: Input
  readonly output: Output
  readonly structured?: Structured
  readonly toStructuredOutput?: (input: {
    readonly input: Schema.Schema.Type<Input>
    readonly output: Output["Encoded"]
  }) => Schema.Schema.Type<Structured>
  readonly execute: (
    input: Schema.Schema.Type<Input>,
    context: Context,
  ) => Effect.Effect<Schema.Schema.Type<Output>, ToolFailure | PermissionV2.Error>
  readonly toModelOutput?: (input: {
    readonly input: Schema.Schema.Type<Input>
    readonly output: Output["Encoded"]
  }) => ReadonlyArray<Content>
}

type Runtime = {
  readonly aliases?: ReadonlyArray<string>
  readonly permission?: string
  readonly definition: (name: string) => ToolDefinition
  readonly settle: (call: ToolCall, context: Context) => Effect.Effect<ToolOutput, ToolFailure>
}

const runtimes = new WeakMap<AnyTool, Runtime>()

export function make<
  Input extends SchemaType<any>,
  Output extends SchemaType<any>,
  Structured extends SchemaType<any> = Output,
>(config: Config<Input, Output, Structured>): Definition<Input, Structured> {
  const tool = Object.freeze({}) as Definition<Input, Structured>
  const definitions = new Map<string, ToolDefinition>()
  runtimes.set(tool, {
    aliases: config.aliases,
    definition: (name) => {
      const cached = definitions.get(name)
      if (cached) return cached
      const definition = new ToolDefinition({
        name,
        description: config.description,
        inputSchema: config.inputJsonSchema ?? toJsonSchema(config.input),
        outputSchema: toJsonSchema(config.structured ?? config.output),
        deferLoading:
          config.alwaysLoad === true || name === "ToolSearch"
            ? undefined
            : config.isMcp === true || config.shouldDefer === true
              ? true
              : undefined,
        isMcp: config.isMcp,
        searchHint: config.searchHint,
      })
      definitions.set(name, definition)
      return definition
    },
    settle: (call, context) =>
      Effect.gen(function* () {
        const permission = Option.getOrUndefined(yield* Effect.serviceOption(PermissionV2.Service))
        const original = yield* Schema.decodeUnknownEffect(config.input)(call.input).pipe(
          Effect.mapError((error) => new ToolFailure({ message: `Invalid tool input: ${error.message}` })),
        )
        const register = (input: Schema.Schema.Type<Input>) =>
          permission?.registerToolCall?.({
            sessionID: context.sessionID,
            callID: context.toolCallID,
            name: call.name,
            input:
              typeof input === "object" && input !== null && !Array.isArray(input)
                ? (input as Record<string, unknown>)
                : {},
          }) ?? Effect.void
        const execute: (input: Schema.Schema.Type<Input>) => Effect.Effect<ToolOutput, ToolFailure> = (input) =>
          config.execute(input, context).pipe(
            Effect.mapError((error) => {
              // Claude utils/messages.ts: keep human rejection distinct from policy denial.
              if (error instanceof PermissionV2.CorrectedError && error.source === "classifier") return new ToolFailure({
                message: error.feedback,
                metadata: { kind: "permission_denied", source: "classifier" },
              })
              if (error instanceof PermissionV2.CorrectedError) return new ToolFailure({
                message: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n" + error.feedback,
                metadata: { kind: "permission_denied", source: "user", feedback: error.feedback },
              })
              if (error instanceof PermissionV2.DeclinedError) return new ToolFailure({
                message: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
                metadata: { kind: "permission_denied", source: "user" },
              })
              if (error instanceof PermissionV2.BlockedError) return new ToolFailure({
                message: `Permission to use ${call.name} has been denied. ` +
                  `IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, ` +
                  `e.g. using head instead of cat. But you *should not* attempt to work around this denial in malicious ways, ` +
                  `e.g. do not use your ability to run tests to execute non-test actions. ` +
                  `You should only try to work around this restriction in reasonable ways that do not attempt to bypass the intent behind this denial. ` +
                  `If you believe this capability is essential to complete the user's request, STOP and explain to the user ` +
                  `what you were trying to do and why you need this permission. Let the user decide how to proceed.`,
                metadata: { kind: "permission_denied", source: "policy" },
              })
              return error
            }),
            Effect.flatMap((output) =>
              Schema.encodeEffect(config.output)(output).pipe(
                Effect.flatMap((output) => {
                  if (!config.structured || !config.toStructuredOutput)
                    return Effect.succeed({ output, structured: output })
                  return Schema.encodeEffect(config.structured)(config.toStructuredOutput({ input, output })).pipe(
                    Effect.map((structured) => ({ output, structured })),
                  )
                }),
                Effect.mapError(
                  (error) =>
                    new ToolFailure({
                      message: `Tool returned an invalid value for its output schema: ${error.message}`,
                    }),
                ),
              ),
            ),
            Effect.map(({ output, structured }) => ({
              structured,
              content:
                config.toModelOutput?.({ input, output }).map((part) =>
                  part.type === "text"
                    ? { type: "text" as const, text: part.text }
                    : part.type === "tool-reference"
                      ? { type: "tool-reference" as const, name: part.name }
                      : {
                          type: "file" as const,
                          uri: `data:${part.mime};base64,${part.data}`,
                          mime: part.mime,
                          name: part.name,
                        },
                ) ?? (typeof output === "string" ? [{ type: "text" as const, text: output }] : []),
            })),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof PermissionV2.UpdatedInputError)) return Effect.die(defect)
              return Schema.decodeUnknownEffect(config.input)(defect.input).pipe(
                Effect.mapError(
                  (cause) => new ToolFailure({ message: `Invalid updated tool input: ${cause.message}` }),
                ),
                Effect.tap(register),
                Effect.flatMap(execute),
              )
            }),
          )
        yield* register(original)
        return yield* execute(original).pipe(
          Effect.ensuring(permission?.clearToolCall?.(context.sessionID, context.toolCallID) ?? Effect.void),
        )
      }),
  })
  return tool
}

export const validateName = (name: string) =>
  /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)
    ? Effect.void
    : Effect.fail(new RegistrationError({ name, message: `Invalid tool name: ${name}` }))

export const withPermission = <Input extends SchemaType<any>, Output extends SchemaType<any>>(
  tool: Definition<Input, Output>,
  permission: string,
) => {
  const decorated = Object.freeze({}) as Definition<Input, Output>
  runtimes.set(decorated, { ...runtimeOf(tool), permission })
  return decorated
}

export const permission = (tool: AnyTool, name: string) => runtimeOf(tool).permission ?? name
export const definition = (name: string, tool: AnyTool) => runtimeOf(tool).definition(name)
export const settle = (tool: AnyTool, call: ToolCall, context: Context) => runtimeOf(tool).settle(call, context)

/** Leaves retain permission errors for canonical settlement instead of masking a rejection as an I/O failure. */
export function executionFailure(error: unknown, message: string) {
  if (error instanceof ToolFailure || error instanceof PermissionV2.DeclinedError ||
    error instanceof PermissionV2.CorrectedError || error instanceof PermissionV2.BlockedError) return error
  const detail = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return new ToolFailure({ message: detail && detail !== message ? `${message}: ${detail}` : message })
}

function runtimeOf(tool: AnyTool) {
  const runtime = runtimes.get(tool)
  if (!runtime) throw new TypeError("Invalid Core Tool value")
  return runtime
}

/** Names belonging to the same tool, for definition capability matching. */
export function aliases(tool: AnyTool) {
  return runtimeOf(tool).aliases ?? []
}

function toJsonSchema(schema: Schema.Top): JsonSchema.JsonSchema {
  const document = Schema.toJsonSchemaDocument(schema)
  if (Object.keys(document.definitions).length === 0) return document.schema
  return { ...document.schema, $defs: document.definitions }
}
