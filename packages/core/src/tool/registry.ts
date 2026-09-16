export * as ToolRegistry from "./registry"

import { ToolOutput, type ToolCall, type ToolDefinition, type ToolResultValue } from "@opencode-ai/llm"
import { Context, Effect, Layer, Scope } from "effect"
import { AgentV2 } from "../agent"
import { MCPTools } from "../mcp-tools"
import { PermissionV2 } from "../permission"
import { SessionMessage } from "../session/message"
import { SessionSchema } from "../session/schema"
import { ToolOutputStore } from "../tool-output-store"
import { Wildcard } from "../util/wildcard"
import { ApplicationTools } from "./application-tools"
import { Tool, definition, permission, settle, validateName, type AnyTool, type MonitorEvent, type Progress, type RegistrationError, type SpawnInput, type SpawnResult } from "./tool"
import { Tools } from "./tools"
import { makeLocationNode } from "../effect/app-node"
import type { SkillV2 } from "../skill"
import type { BackgroundJob } from "../background-job"

export type ExecuteInput = {
  readonly sessionID: SessionSchema.ID
  readonly agent: AgentV2.ID
  readonly model?: Tool.Context["model"]
  readonly assistantMessageID: SessionMessage.ID
  readonly call: ToolCall
  readonly definitions?: ReadonlyArray<ToolDefinition>
  readonly skills?: ReadonlyArray<SkillV2.Info>
  readonly onProgress?: (progress: Progress) => Effect.Effect<void>
  readonly onBackgroundTask?: (info: BackgroundJob.Info) => Effect.Effect<void>
  readonly onMonitorEvent?: (event: MonitorEvent) => Effect.Effect<void>
  readonly isMainConversation?: boolean
  readonly subagentPolicy?: Tool.Context["subagentPolicy"]
  readonly agentSource?: Tool.Context["agentSource"]
  readonly permissionSource?: Tool.Context["permissionSource"]
  readonly spawnAgent?: (input: SpawnInput) => Effect.Effect<SpawnResult, unknown>
  readonly sendAgentMessage?: Tool.Context["sendAgentMessage"]
  readonly sendTeamMessage?: Tool.Context["sendTeamMessage"]
  readonly interruptSession?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export interface Interface {
  readonly materialize: (permissions?: PermissionV2.Ruleset) => Effect.Effect<Materialization>
  readonly materializeForSession: (
    sessionID: SessionSchema.ID,
    permissions?: PermissionV2.Ruleset,
  ) => Effect.Effect<Materialization>
  /** Internal registration capability exposed publicly only through Tools.Service. */
  readonly register: (tools: Readonly<Record<string, AnyTool>>) => Effect.Effect<void, RegistrationError, Scope.Scope>
}

export interface Materialization {
  readonly aliases?: ReadonlyMap<string, ReadonlyArray<string>>
  readonly definitions: ReadonlyArray<ToolDefinition>
  readonly settle: (input: ExecuteInput) => Effect.Effect<Settlement, ToolOutputStore.Error>
}

/** Claude AgentTool removes recursive/control tools from child-agent adverts. */
export function without(materialization: Materialization, names: ReadonlySet<string>): Materialization {
  return {
    ...materialization,
    definitions: materialization.definitions.filter((definition) => !names.has(definition.name)),
    settle: (input) =>
      names.has(input.call.name)
        ? Effect.succeed({ result: { type: "error" as const, value: `Tool unavailable in subagent: ${input.call.name}` } })
        : materialization.settle(input),
  }
}

export interface Settlement {
  readonly result: ToolResultValue
  readonly output?: ToolOutput
  readonly outputPaths?: ReadonlyArray<string>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/ToolRegistry") {}

const registryLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const applications = yield* ApplicationTools.Service
    const mcp = yield* MCPTools.Service
    const resources = yield* ToolOutputStore.Service
    type Registration = { readonly identity: object; readonly tool: AnyTool }
    const local = new Map<string, Array<{ readonly token: object; readonly registration: Registration }>>()

    const settleWith = Effect.fn("ToolRegistry.settle")(function* (
      input: ExecuteInput,
      advertised: object | undefined,
      definitions: ReadonlyArray<ToolDefinition>,
    ) {
      const registered = local.get(input.call.name)?.at(-1)?.registration ?? applications.entries().get(input.call.name)
      const mcpTool = registered ? undefined : (yield* mcp.list(input.sessionID)).get(input.call.name)
      const registration = registered ?? (mcpTool ? { identity: mcpTool, tool: mcpTool } : undefined)
      if (!registration)
        return {
          result: {
            type: "error" as const,
            value: advertised ? `Stale tool call: ${input.call.name}` : `Unknown tool: ${input.call.name}`,
          },
        }
      if (advertised && registration.identity !== advertised)
        return { result: { type: "error" as const, value: `Stale tool call: ${input.call.name}` } }
      const pending = yield* settle(registration.tool, input.call, {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        assistantMessageID: input.assistantMessageID,
        toolCallID: input.call.id,
        tools: input.definitions ?? definitions,
        skills: input.skills,
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        onBackgroundTask: input.onBackgroundTask,
        onMonitorEvent: input.onMonitorEvent,
        isMainConversation: input.isMainConversation,
        spawnAgent: input.spawnAgent,
        agentSource: input.agentSource,
        permissionSource: input.permissionSource,
        sendAgentMessage: input.sendAgentMessage,
        sendTeamMessage: input.sendTeamMessage,
        interruptSession: input.interruptSession,
        subagentPolicy: input.subagentPolicy,
      }).pipe(
        Effect.map((output) => ({ output })),
        Effect.catchTag("LLM.ToolFailure", (failure) =>
          Effect.succeed({
            result: { type: "error" as const, value: failure.message },
            ...(failure.metadata ? { output: { structured: { ...failure.metadata, error: failure.message }, content: [] } } : {}),
          }),
        ),
      )
      if ("result" in pending) return pending
      const output = pending.output
      const bounded = yield* resources.bound({
        sessionID: input.sessionID,
        toolCallID: input.call.id,
        toolName: input.call.name,
        output,
      })
      const result = ToolOutput.toResultValue(bounded.output)
      if (result.type === "error")
        return bounded.outputPaths.length > 0 ? { result, outputPaths: bounded.outputPaths } : { result }
      return bounded.outputPaths.length > 0
        ? { result, output: bounded.output, outputPaths: bounded.outputPaths }
        : { result, output: bounded.output }
    })

    const materialize = Effect.fn("ToolRegistry.materialize")(function* (
      sessionID: SessionSchema.ID | undefined,
      permissions: PermissionV2.Ruleset,
    ) {
      const registrations = new Map(applications.entries())
      for (const [name, entries] of local) {
        const registration = entries.at(-1)?.registration
        if (registration) registrations.set(name, registration)
      }
      const sorted = new Map([...registrations].toSorted(([left], [right]) => left.localeCompare(right)))
      for (const [name, tool] of [...(yield* mcp.list(sessionID))].toSorted(([left], [right]) => left.localeCompare(right))) {
        if (!sorted.has(name)) sorted.set(name, { identity: tool, tool })
      }
      for (const [name, registration] of sorted)
        if (!isVisible(permission(registration.tool, name), permissions)) sorted.delete(name)
      const definitions = Array.from(sorted, ([name, registration]) => definition(name, registration.tool))
      return {
        aliases: new Map(Array.from(sorted, ([name, registration]) => [name, Tool.aliases(registration.tool)])),
        definitions,
        settle: (input: ExecuteInput) => {
          const registration = sorted.get(input.call.name)
          if (registration) return settleWith(input, registration.identity, definitions)
          return Effect.succeed({ result: { type: "error" as const, value: `Unknown tool: ${input.call.name}` } })
        },
      }
    })

    return Service.of({
      register: Effect.fn("ToolRegistry.register")(function* (tools) {
        const entries = Object.entries(tools)
        if (entries.length === 0) return
        yield* Effect.forEach(entries, ([name]) => validateName(name), { discard: true })
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const token = {}
            for (const [name, tool] of entries)
              local.set(name, [...(local.get(name) ?? []), { token, registration: { identity: {}, tool } }])
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                for (const [name] of entries) {
                  const registrations = local.get(name)?.filter((registration) => registration.token !== token) ?? []
                  if (registrations.length > 0) local.set(name, registrations)
                  else local.delete(name)
                }
              }),
            )
          }),
        )
      }),
      materialize: (permissions = []) => materialize(undefined, permissions),
      materializeForSession: (sessionID, permissions = []) => materialize(sessionID, permissions),
    })
  }),
)

const layer = Layer.effect(
  Tools.Service,
  Service.use((registry) => Effect.succeed(Tools.Service.of({ register: registry.register }))),
).pipe(Layer.provideMerge(registryLayer))

export function isVisible(action: string, rules: PermissionV2.Ruleset) {
  const rule = rules.findLast((rule) => Wildcard.match(action, rule.action))
  return rule?.resource !== "*" || rule.effect !== "deny"
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [ApplicationTools.node, MCPTools.node, ToolOutputStore.node],
})

export const toolsNode = makeLocationNode({
  service: Tools.Service,
  layer,
  deps: [ApplicationTools.node, MCPTools.node, ToolOutputStore.node],
})
