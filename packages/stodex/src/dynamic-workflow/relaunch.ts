import { Effect } from "effect"
import { ToolCall } from "@stodex-ai/llm"
import { AgentV2 } from "@stodex-ai/core/agent"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { Hook } from "@stodex-ai/core/hook"
import { Location } from "@stodex-ai/core/location"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionRunner } from "@stodex-ai/core/session/runner"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SubagentPolicy } from "@stodex-ai/core/session/subagent-policy"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import type { WorkflowInput } from "@stodex-ai/workflow-engine"
import { VisualWorkflowLaunch } from "@/workbench/launch"

/** Panel launches use the registered workflow tool, including its real launch approval. */
export const relaunchDynamicWorkflow = (sessionID: SessionSchema.ID, input: WorkflowInput, visual = false) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore.Service
    const runner = yield* SessionRunner.Service
    const registry = yield* ToolRegistry.Service
    const background = yield* BackgroundJob.Service
    if (!runner.fork) return yield* Effect.fail(new Error("Workflow requires the V2 fork runner"))
    const fork = runner.fork
    const context = yield* Effect.context<
      AgentV2.Service | Database.Service | EventV2.Service | Hook.Service | Location.Service | SessionStore.Service
    >()
    const parent = yield* sessions.get(sessionID)
    if (!parent) return yield* Effect.fail(new Error("Workflow host session was not found"))
    const permissions = yield* sessions.permissions(sessionID)
    const cache = yield* runner.cacheSafeParams(sessionID)
    const tools = yield* registry.materializeForSession(sessionID, permissions)
    const result = yield* tools.settle({
      sessionID,
      agent: parent.agent ?? AgentV2.ID.make("general"),
      model: {
        providerID: ProviderV2.ID.make(cache.toolUseContext.model.provider),
        id: ModelV2.ID.make(cache.toolUseContext.model.id),
      },
      subagentPolicy: SubagentPolicy.resolve(true),
      assistantMessageID: SessionMessage.ID.create(),
      call: ToolCall.make({
        id: `workflow_${SessionMessage.ID.create()}`,
        name: "workflow",
        // The permission API serializes these tool arguments as JSON.
        input: Object.fromEntries(Object.entries(input).filter((entry) => entry[1] !== undefined)),
      }),
      spawnAgent: (spawn) =>
        Effect.gen(function* () {
          const started = Date.now()
          const childID = SessionSchema.ID.create()
          const agent = spawn.agent ?? AgentV2.ID.make("general")
          // Same SessionFork boundary used by the runner's Workflow spawn callback.
          const result = yield* fork(
            {
              id: childID,
              isolation: spawn.isolation,
              contextMode: spawn.contextMode,
              parent,
              prompt: Prompt.make({ text: spawn.prompt, system: spawn.system, files: spawn.files, format: spawn.format }),
              cacheSafeParams: { ...cache, toolUseContext: { ...cache.toolUseContext, agent } },
              querySource: `agent:builtin:${agent}`,
              forkLabel: spawn.description,
              agent,
              model: spawn.model,
              permissions: spawn.permissions,
              metadata: spawn.metadata,
              maxTurns: spawn.maxTurns,
              maxOutputTokensOverride: spawn.maxOutputTokens,
              runStopHooks: false,
              useExactTools: false,
            },
          ).pipe(
            Effect.onInterrupt(() =>
              background.list().pipe(
                Effect.flatMap((jobs) =>
                  Effect.forEach(
                    jobs.filter(
                      (job) =>
                        job.type === "monitor" && job.status === "running" && job.metadata?.sessionID === childID,
                    ),
                    (job) => background.cancel(job.id),
                    { discard: true },
                  ),
                ),
              ),
            ),
          )
          const last = result.messages.findLast(
            (message) => message.type === "assistant" && message.content.some((part) => part.type === "text"),
          )
          const content =
            last?.type === "assistant"
              ? last.content.flatMap((part) =>
                  part.type === "text" ? [{ type: "text" as const, text: part.text }] : [],
                )
              : []
          const tokens = result.totalUsage.tokens
          return {
            status: "completed" as const,
            taskID: result.session.id,
            worktree: result.worktree,
            agentId: result.agentId,
            prompt: spawn.prompt,
            output: content.map((part) => part.text).join("\n"),
            content,
            totalToolUseCount: result.messages.reduce(
              (count, message) =>
                count +
                (message.type === "assistant" ? message.content.filter((part) => part.type === "tool").length : 0),
              0,
            ),
            totalDurationMs: Date.now() - started,
            totalTokens:
              tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write,
            usage: {
              input_tokens: tokens.input,
              output_tokens: tokens.output + tokens.reasoning,
              cache_creation_input_tokens: tokens.cache.write,
              cache_read_input_tokens: tokens.cache.read,
              server_tool_use: null,
              service_tier: null,
              cache_creation: null,
            },
          }
        }).pipe(Effect.provide(context)),
    }).pipe(Effect.provideService(VisualWorkflowLaunch, visual))
    if (result.result.type === "error") return yield* Effect.fail(new Error(String(result.result.value)))
    const structured = result.output?.structured
    const metadata =
      typeof structured === "object" && structured !== null && "metadata" in structured
        ? structured.metadata
        : undefined
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !("runId" in metadata) ||
      typeof metadata.runId !== "string"
    )
      return yield* Effect.fail(new Error("Workflow did not return a run ID"))
    return { runId: metadata.runId }
  })
