import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { isDefaultSessionTitle, isSessionTitlePrompt } from "@stodex-ai/core/session/runner/session-title"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionRetry } from "./retry"
import { CompletionCheck } from "./completion-check"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@stodex-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { Shell } from "@stodex-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { createProcessOutputDecoder } from "@stodex-ai/core/util/process-output"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Deferred, Effect, Exit, Fiber, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Hook } from "@stodex-ai/core/hook"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-services"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { Database } from "@stodex-ai/core/database/database"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { eq } from "drizzle-orm"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { LLMEvent } from "@stodex-ai/llm"
import { Token } from "@/util/token"
import { ContextProfile } from "./context-profile"
import { AgentMemory } from "@/memory/agent-memory"
import { MemoryExtraction } from "@/memory/extraction"
import { MemoryExtractionPrompt } from "@/memory/extraction-prompt"
import { MemoryPaths } from "@/memory/paths"
import { MemoryPrompt } from "@/memory/prompt"
import { MemoryRelevance } from "@/memory/relevance"
import { MemoryScan } from "@/memory/scan"
import { SessionMemory } from "@/memory/session-memory"
import { SessionMemoryPrompt } from "@/memory/session-prompt"
import { MemoryDream } from "@/memory/dream"
import { MemoryDreamLock } from "@/memory/dream-lock"
import { MemoryDreamPrompt } from "@/memory/dream-prompt"
import { MemoryDreamTranscripts } from "@/memory/dream-transcripts"
import { MemoryRememberPrompt } from "@/memory/remember-prompt"
import { StatusLine } from "@stodex-ai/core/status-line"
import { BatchPrompt } from "@stodex-ai/core/plugin/command/batch"
import { MemoryLocalCommand } from "@/memory/local-command"
import { EffectBridge } from "@/effect/bridge"
import { ForkedAgent } from "./forked-agent"
import { CacheSafeParamsSlot } from "./cache-safe-params-slot"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

const MEMORY_RELEVANCE_AGENT: Agent.Info = {
  name: "memory-relevance",
  mode: "primary",
  native: true,
  hidden: true,
  prompt: MemoryRelevance.SELECT_SYSTEM_PROMPT,
  permission: [{ permission: "*", pattern: "*", action: "deny" }],
  options: {},
}

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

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

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const locations = yield* LocationServiceMap.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const { db } = database
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
      } satisfies TaskPromptOps
    })
    const dreamAbortControllers = new Map<
      SessionID,
      { abortController: AbortController; completed: Deferred.Deferred<void> }
    >()

    const hooksFor = (session: Session.Info): Pick<Hook.Interface, "permissionDenied"> => ({
      permissionDenied: (input) =>
        Hook.Service.pipe(
          Effect.flatMap((hooks) => hooks.permissionDenied(input)),
          Effect.provide(
            locations
              .get(
                Location.Ref.make({
                  directory: AbsolutePath.make(session.directory),
                  workspaceID: session.workspaceID,
                }),
              )
              .pipe(Layer.orDie),
          ),
        ),
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      const dream = dreamAbortControllers.get(sessionID)
      if (dream) {
        dream.abortController.abort()
        yield* Deferred.await(dream.completed)
        return
      }
      yield* state.cancel(sessionID)
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!isDefaultSessionTitle(input.session.title) || input.session.metadata?.manualTitle === input.session.title)
        return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" &&
        m.parts.some(
          (p) =>
            (p.type === "text" && !p.synthetic && !p.ignored && isSessionTitlePrompt(p.text)) || p.type === "subtask",
        )
      const context = input.history
        .filter(real)
        .filter((_, index, messages) => index < 10 || index === messages.length - 1)
      const firstUser = context[0]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [
            {
              role: "user",
              content:
                "Generate a title for this conversation. Use the user's language and concrete task. If there is only a greeting or readiness check, return no title.\n",
            },
            ...msgs,
          ],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned || isDefaultSessionTitle(cleaned)) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      const current = yield* sessions.get(input.session.id)
      if (current.title !== input.session.title || current.metadata?.manualTitle === current.title) return
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t, automatic: true })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              const decoder = createProcessOutputDecoder()
              const append = (chunk: string) => {
                if (!chunk) return Effect.void
                return Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output }
                    yield* sessions.updatePart(part)
                  }
                })
              }
              yield* Stream.runForEach(handle.all, (bytes) => append(decoder.write(bytes)))
              yield* append(decoder.end())
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      const current = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (
        current.agent !== info.agent ||
        current.model?.providerID !== info.model.providerID ||
        current.model?.id !== info.model.modelID ||
        (current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant
      ) {
        yield* sessions.setAgentModel({
          sessionID: input.sessionID,
          agent: info.agent,
          model: {
            id: info.model.modelID,
            providerID: info.model.providerID,
            variant: info.model.variant ?? "default",
          },
          time: info.time.created,
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)

      return { info, parts }
    }, Effect.scoped)

    const prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      yield* revert.cleanup(session)
      const message = yield* createUserMessage(input)
      yield* sessions.touch(input.sessionID)

      const permissions: PermissionV1.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (input.noReply === true) return message
      return yield* loop({ sessionID: input.sessionID })
    })

    const prefetchRelevantMemories = Effect.fn("SessionPrompt.prefetchRelevantMemories")(
      function* (input: {
        session: Session.Info
        user: SessionV1.User
        messages: SessionV1.WithParts[]
        memoryDir: string
        directory: string
      }) {
        const query =
          input.messages
            .findLast((message) => message.info.role === "user" && message.info.id === input.user.id)
            ?.parts.filter((part): part is SessionV1.TextPart => part.type === "text" && !part.synthetic)
            .map((part) => part.text)
            .join("\n") ?? ""
        if (!query || !/\s/.test(query.trim())) return []
        const surfaced = MemoryRelevance.collectSurfaced(input.messages)
        if (surfaced.totalBytes >= MemoryRelevance.MAX_SESSION_BYTES) return []
        const alreadyInContext = new Set([
          ...surfaced.paths,
          ...MemoryRelevance.contextPaths(input.messages, input.memoryDir, input.directory),
        ])
        const headers = (yield* Effect.promise(() =>
          MemoryScan.files(input.memoryDir, new AbortController().signal),
        )).filter((memory) => !alreadyInContext.has(memory.filePath))
        if (!headers.length) return []
        const model =
          (yield* provider.getSmallModel(input.user.model.providerID)) ??
          (yield* provider.getModel(input.user.model.providerID, input.user.model.modelID))
        const output = yield* llm
          .stream({
            agent: MEMORY_RELEVANCE_AGENT,
            user: input.user,
            system: [],
            small: true,
            tools: {},
            model,
            sessionID: input.session.id,
            retries: 2,
            messages: [
              {
                role: "user",
                content: MemoryRelevance.request(
                  query,
                  headers,
                  MemoryRelevance.recentSuccessfulTools(input.messages, input.user.id),
                ),
              },
            ],
          })
          .pipe(
            Stream.filter(LLMEvent.is.textDelta),
            Stream.map((event) => event.text),
            Stream.mkString,
          )
        return yield* Effect.promise(() => MemoryRelevance.read(MemoryRelevance.selected(output, headers)))
      },
      Effect.catchCause(() => Effect.succeed([] as MemoryRelevance.Surfaced[])),
    )

    const attachRelevantMemories = Effect.fn("SessionPrompt.attachRelevantMemories")(function* (
      messages: SessionV1.WithParts[],
      memories: MemoryRelevance.Surfaced[],
      memoryDir: string,
      directory: string,
    ) {
      if (!memories.length) return
      const user = messages.findLast((message) => message.info.role === "user")
      if (!user) return
      const existing = new Set([
        ...MemoryRelevance.collectSurfaced(messages).paths,
        ...MemoryRelevance.contextPaths(messages, memoryDir, directory),
      ])
      yield* Effect.forEach(
        memories.filter((memory) => !existing.has(memory.path)),
        Effect.fnUntraced(function* (memory) {
          const part = yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: user.info.id,
            sessionID: user.info.sessionID,
            type: "text",
            text: MemoryRelevance.reminder(memory),
            synthetic: true,
            metadata: {
              memoryRelevantPath: memory.path,
              memoryMtimeMs: memory.mtimeMs,
              memoryRelevantBytes: memory.content.length,
              ...(memory.limit ? { memoryLimit: memory.limit } : {}),
            },
          } satisfies SessionV1.TextPart)
          user.parts.push(part)
        }),
        { concurrency: "unbounded", discard: true },
      )
    })

    const attachMemorySaved = Effect.fn("SessionPrompt.attachMemorySaved")(function* (
      messages: SessionV1.WithParts[],
      writtenPaths: string[],
      verb: "Saved" | "Improved" = "Saved",
    ) {
      if (!writtenPaths.length) return
      const assistant = messages.findLast((message) => message.info.role === "assistant")
      if (!assistant) return
      const count = writtenPaths.length
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.info.id,
        sessionID: assistant.info.sessionID,
        type: "text",
        text: `${verb} ${count} ${count === 1 ? "memory" : "memories"}`,
        metadata: { memorySavedPaths: writtenPaths, memorySavedVerb: verb },
      } satisfies SessionV1.TextPart)
    })

    const processMemoryExtraction = Effect.fn("SessionPrompt.processMemoryExtraction")(function* (input: {
      extraction: MemoryExtraction.Input
      instance: Parameters<typeof MemoryPrompt.readEntrypoint>[0]["instance"]
      user: SessionV1.User
      cacheSafeParams: ForkedAgent.CacheSafeParams
    }) {
      if (MemoryExtraction.hasDirectWrite(input.extraction)) {
        MemoryExtraction.advance(input.extraction)
        return
      }
      const headers = yield* Effect.promise(() =>
        MemoryScan.files(input.extraction.memoryDir, new AbortController().signal),
      )
      const result = yield* Effect.promise(() =>
        ForkedAgent.runForkedAgent({
          promptMessages: [
            ForkedAgent.createUserMessage({
              content: MemoryExtractionPrompt.autoOnly(
                MemoryExtraction.count(input.extraction),
                MemoryScan.manifest(headers),
                MemoryPrompt.SKIP_MEMORY_INDEX,
              ),
              cacheSafeParams: input.cacheSafeParams,
            }),
          ],
          cacheSafeParams: input.cacheSafeParams,
          canUseTool: MemoryExtraction.canUseTool(input.instance.worktree, input.extraction.memoryDir),
          querySource: "extract_memories",
          forkLabel: "extract_memories",
          skipTranscript: true,
          maxTurns: 5,
        }),
      )
      yield* attachMemorySaved(
        input.extraction.messages,
        MemoryExtraction.writtenPaths(result.messages).filter(
          (writtenPath) => path.basename(writtenPath) !== MemoryPaths.ENTRYPOINT_NAME,
        ),
      )
      MemoryExtraction.advance(input.extraction)
    })

    const runMemoryExtraction = Effect.fn("SessionPrompt.runMemoryExtraction")(function* (
      input: MemoryExtraction.Context,
    ) {
      if (!MemoryExtraction.enqueue(input)) return
      const drain: (current: MemoryExtraction.Context) => Effect.Effect<void> = Effect.fnUntraced(function* (
        current: MemoryExtraction.Context,
      ) {
        yield* processMemoryExtraction(current).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("memory extraction failed", {
              sessionID: current.extraction.sessionID,
              cause,
            }),
          ),
        )
        const next = MemoryExtraction.next(current.extraction.sessionID)
        if (!next) return
        yield* drain(next)
      })
      yield* drain(input).pipe(Effect.ensuring(Effect.sync(() => MemoryExtraction.release(input.extraction.sessionID))))
    })

    const extractSessionMemory = Effect.fn("SessionPrompt.extractSessionMemory")(function* (input: {
      session: Session.Info
      messages: SessionV1.WithParts[]
      user: SessionV1.User
      instance: Parameters<typeof MemoryPrompt.readEntrypoint>[0]["instance"]
      cacheSafeParams: ForkedAgent.CacheSafeParams
      force?: boolean
    }) {
      const release = yield* Effect.promise(() => SessionMemory.acquire(input.session.id))
      return yield* Effect.gen(function* () {
        if (!input.force && !SessionMemory.shouldExtract(input.session.id, input.messages)) {
          return { success: false as const, skipped: true as const }
        }
        SessionMemory.started(input.session.id)
        return yield* Effect.gen(function* () {
          const current = yield* Effect.promise(() =>
            SessionMemory.setup({ instance: input.instance, sessionID: input.session.id }),
          )
          const model = yield* getModel(input.user.model.providerID, input.user.model.modelID, input.session.id)
          const update = yield* Effect.promise(() =>
            SessionMemoryPrompt.update({
              currentNotes: current.currentMemory,
              notesPath: current.memoryPath,
              model: `${model.providerID}/${model.id}`,
              effort: input.user.model.variant ?? "default",
              cwd: input.instance.directory,
            }),
          )
          yield* Effect.promise(() =>
            ForkedAgent.runForkedAgent({
              promptMessages: [
                ForkedAgent.createUserMessage({ content: update, cacheSafeParams: input.cacheSafeParams }),
              ],
              cacheSafeParams: input.cacheSafeParams,
              canUseTool: SessionMemory.canUseTool(current.memoryPath),
              querySource: "session_memory",
              forkLabel: "session_memory",
            }),
          )
          SessionMemory.record(input.session.id, input.messages)
          return { success: true as const, memoryPath: current.memoryPath }
        }).pipe(
          Effect.ensuring(Effect.sync(() => SessionMemory.completed(input.session.id))),
          Effect.catchCause((cause) =>
            Effect.logWarning("session memory extraction failed", { sessionID: input.session.id, cause }).pipe(
              Effect.as({ success: false as const, error: String(Cause.squash(cause)) }),
            ),
          ),
        )
      }).pipe(Effect.ensuring(Effect.sync(release)))
    })

    const localCommandResult = Effect.fn("SessionPrompt.localCommandResult")(function* (input: {
      sessionID: SessionID
      command: string
      user: SessionV1.User
      text: string
    }) {
      const ctx = yield* InstanceState.context
      const user = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: input.sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: input.user.agent,
        model: input.user.model,
      })
      const userPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: user.id,
        sessionID: input.sessionID,
        type: "text",
        text: `/${input.command}`,
        synthetic: true,
        metadata: { memoryCommandOutput: true },
      } satisfies SessionV1.TextPart)
      const assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: input.sessionID,
        parentID: user.id,
        role: "assistant",
        mode: input.user.agent,
        agent: input.user.agent,
        modelID: input.user.model.modelID,
        providerID: input.user.model.providerID,
        variant: input.user.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now(), completed: Date.now() },
        finish: "stop",
      } satisfies SessionV1.Assistant)
      const assistantPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: input.sessionID,
        type: "text",
        text: input.text,
        metadata: { memoryCommandOutput: true },
      } satisfies SessionV1.TextPart)
      yield* sessions.touch(input.sessionID)
      return { info: assistant, parts: [assistantPart] } satisfies SessionV1.WithParts
    })

    const writeDreamTranscripts = Effect.fn("SessionPrompt.writeDreamTranscripts")(function* (input: {
      sessionIDs: SessionID[]
      directory: string
      messages?: CommandExecution["messages"]
    }) {
      const transcripts = yield* Effect.forEach(
        input.sessionIDs,
        Effect.fnUntraced(function* (sessionID) {
          return {
            sessionID,
            messages: input.messages
              ? yield* input.messages(sessionID)
              : yield* sessions.messages({ sessionID }).pipe(Effect.orDie),
          }
        }),
        { concurrency: 4 },
      )
      yield* Effect.promise(() => MemoryDreamTranscripts.write(input.directory, transcripts))
    })

    const runAutoDream = Effect.fn("SessionPrompt.runAutoDream")(function* (input: {
      session: Session.Info
      user: SessionV1.User
      instance: Parameters<typeof MemoryPrompt.readEntrypoint>[0]["instance"]
      globalConfig: Parameters<typeof MemoryPrompt.readEntrypoint>[0]["globalConfig"]
      cacheSafeParams: ForkedAgent.CacheSafeParams
    }) {
      if (!MemoryPaths.enabled(input.globalConfig) || !MemoryPaths.dreamEnabled(input.globalConfig)) return
      const memoryRoot = MemoryPaths.auto({ instance: input.instance, globalConfig: input.globalConfig })
      const due = yield* Effect.promise(() => MemoryDream.due(memoryRoot))
      if (!due) return
      const candidates = yield* sessions.list({ roots: true, start: due.lastAt, limit: 10_000 })
      const acquired = yield* Effect.promise(() =>
        MemoryDream.acquire({
          memoryRoot,
          currentSessionID: input.session.id,
          sessionIDs: candidates.map((candidate) => candidate.id),
          due,
        }),
      )
      if (!acquired) return

      const abortController = new AbortController()
      const completed = yield* Deferred.make<void>()
      const dream = yield* sessions
        .create({
          parentID: input.session.id,
          title: "dreaming",
          agent: input.user.agent,
          model: {
            id: input.user.model.modelID,
            providerID: input.user.model.providerID,
            variant: input.user.model.variant,
          },
          metadata: {
            memoryInternal: "dream",
            memoryDream: {
              status: "running",
              sessionsReviewing: acquired.sessionIDs.length,
              priorMtime: acquired.priorMtime,
              startTime: Date.now(),
            },
          },
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.promise(() => MemoryDreamLock.rollback(memoryRoot, acquired.priorMtime)).pipe(
              Effect.andThen(Effect.failCause(cause)),
            ),
          ),
        )
      dreamAbortControllers.set(dream.id, { abortController, completed })
      const dreamBridge = yield* EffectBridge.make()
      yield* Effect.gen(function* () {
        const transcriptDir = MemoryPaths.transcripts(input.instance)
        yield* writeDreamTranscripts({
          sessionIDs: acquired.sessionIDs.map((sessionID) => SessionID.make(sessionID)),
          directory: transcriptDir,
        })
        const extra = `**Tool constraints for this run:** Bash is restricted to read-only commands (\`ls\`, \`find\`, \`grep\`, \`cat\`, \`stat\`, \`wc\`, \`head\`, \`tail\`, and similar). Anything that writes, redirects to a file, or modifies state will be denied. Plan your exploration with this in mind — no need to probe.

Sessions since last consolidation (${acquired.sessionIDs.length}):
${acquired.sessionIDs.map((sessionID) => `- ${sessionID}`).join("\n")}`
        const result = yield* Effect.promise(() =>
          ForkedAgent.runForkedAgent({
            promptMessages: [
              ForkedAgent.createUserMessage({
                content: MemoryDreamPrompt.build(memoryRoot, transcriptDir, extra),
                cacheSafeParams: input.cacheSafeParams,
              }),
            ],
            cacheSafeParams: input.cacheSafeParams,
            canUseTool: MemoryExtraction.canUseTool(input.instance.worktree, memoryRoot),
            querySource: "auto_dream",
            forkLabel: "auto_dream",
            maxTurns: 20,
            skipTranscript: true,
            overrides: { abortController },
            onMessage: (message) =>
              dreamBridge.promise(
                Effect.gen(function* () {
                  yield* sessions.updateMessage({ ...message.info, sessionID: dream.id })
                  yield* Effect.forEach(
                    message.parts,
                    (part) => sessions.updatePart({ ...part, sessionID: dream.id }),
                    { discard: true },
                  )
                }),
              ),
          }),
        )
        yield* sessions.setMetadata({
          sessionID: dream.id,
          metadata: {
            ...dream.metadata,
            memoryInternal: "dream",
            memoryDream: {
              status: "completed",
              sessionsReviewing: acquired.sessionIDs.length,
              priorMtime: acquired.priorMtime,
              startTime: dream.time.created,
              endTime: Date.now(),
            },
          },
        })
        yield* attachMemorySaved(
          yield* sessions.messages({ sessionID: input.session.id }).pipe(Effect.orDie),
          MemoryExtraction.writtenPaths(result.messages),
          "Improved",
        )
        yield* sessions.remove(dream.id).pipe(Effect.ignore)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const killed = abortController.signal.aborted
            yield* sessions.setMetadata({
              sessionID: dream.id,
              metadata: {
                ...dream.metadata,
                memoryInternal: "dream",
                memoryDream: {
                  status: killed ? "killed" : "failed",
                  sessionsReviewing: acquired.sessionIDs.length,
                  priorMtime: acquired.priorMtime,
                  startTime: dream.time.created,
                  endTime: Date.now(),
                  ...(killed ? {} : { error: String(Cause.squash(cause)) }),
                },
              },
            })
            yield* sessions.remove(dream.id).pipe(Effect.ignore)
            yield* Effect.promise(() => MemoryDreamLock.rollback(memoryRoot, acquired.priorMtime))
            if (!killed) yield* Effect.logWarning("auto dream failed", { sessionID: input.session.id, cause })
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            dreamAbortControllers.delete(dream.id)
            yield* Deferred.succeed(completed, undefined)
          }),
        ),
      )
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const hasSessionTurnBoundary = Effect.fnUntraced(function* (sessionID: SessionID, messageID: MessageID) {
      const match = yield* sessions
        .findMessage(sessionID, (message) => message.info.id === messageID)
        .pipe(Effect.orDie)
      if (Option.isNone(match)) return false
      return match.value.parts.some(
        (part) =>
          part.type === "tool" &&
          part.state.status === "completed" &&
          part.state.metadata?.sessionTurnBoundary === true,
      )
    })

    // CCB queryContext fallback: rebuild the main request boundary when a
    // resumed Session has not completed a provider turn in this process yet.
    const rebuildCacheSafeParams = Effect.fn("SessionPrompt.rebuildCacheSafeParams")(function* (input: {
      session: Session.Info
      messages: SessionV1.WithParts[]
      user: SessionV1.User
    }) {
      const hooks = hooksFor(input.session)
      const ctx = yield* InstanceState.context
      const globalConfig = yield* config.getGlobal()
      const model = yield* getModel(input.user.model.providerID, input.user.model.modelID, input.session.id)
      const baseAgent = yield* agents.get(input.user.agent)
      if (!baseAgent) {
        const available = (yield* agents.list()).filter((agent) => !agent.hidden).map((agent) => agent.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        throw new NamedError.Unknown({ message: `Agent not found: "${input.user.agent}".${hint}` })
      }
      const mainMemory =
        !input.session.parentID &&
        input.session.metadata?.["memoryInternal"] === undefined &&
        MemoryPaths.enabled(globalConfig)
      const agent = yield* Effect.promise(() =>
        AgentMemory.enrich({ agent: baseAgent, instance: ctx, globalConfig, main: mainMemory }),
      )
      const lastMessage = input.messages.at(-1)
      const forkContextMessages =
        lastMessage?.info.role === "assistant" && !lastMessage.info.time.completed
          ? input.messages.slice(0, -1)
          : input.messages
      const lastUserMessage = forkContextMessages.findLast((message) => message.info.role === "user")
      const bypassAgentCheck = lastUserMessage?.parts.some((part) => part.type === "agent") ?? false
      const promptOps = yield* ops()
      const assistant: SessionV1.Assistant = {
        id: MessageID.ascending(),
        parentID: input.user.id,
        role: "assistant",
        mode: agent.name,
        agent: agent.name,
        variant: input.user.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.id,
        providerID: model.providerID,
        time: { created: Date.now() },
        sessionID: input.session.id,
      }
      const forkBridge = yield* EffectBridge.make()
      const tools = yield* SessionTools.resolve({
        agent,
        session: input.session,
        model,
        processor: {
          message: assistant,
          updateToolCall: () => Effect.succeed(undefined),
          completeToolCall: () => Effect.void,
        },
        bypassAgentCheck,
        messages: forkContextMessages,
        promptOps,
        hooks,
      }).pipe(
        Effect.provideService(Session.Service, sessions),
        Effect.provideService(Plugin.Service, plugin),
        Effect.provideService(Permission.Service, permission),
        Effect.provideService(ToolRegistry.Service, registry),
        Effect.provideService(MCP.Service, mcp),
        Effect.provideService(Truncate.Service, truncate),
        Effect.provideService(RuntimeFlags.Service, flags),
        Effect.provideService(Provider.Service, provider),
      )
      const [skills, env, instructions, mcpInstructions] = yield* Effect.all([
        sys.skills(agent),
        sys.environment(model),
        instruction.system(mainMemory ? { instance: ctx, globalConfig } : undefined).pipe(Effect.orDie),
        sys.mcp(agent, input.session.permission),
      ])
      return ForkedAgent.createCacheSafeParams({
        system: [...env, ...instructions, ...(mcpInstructions ? [mcpInstructions] : []), ...(skills ? [skills] : [])],
        toolUseContext: {
          session: input.session,
          user: input.user,
          agent,
          model,
          tools,
          abortController: new AbortController(),
          toModelMessages: (messages) => forkBridge.promise(MessageV2.toModelMessagesEffect(messages, model)),
          resolveTools: (fork) =>
            forkBridge.promise(
              SessionTools.resolve({
                agent,
                session: input.session,
                model,
                processor: fork.processor,
                bypassAgentCheck,
                messages: fork.messages,
                promptOps,
                hooks,
                canUseTool: fork.canUseTool,
              }).pipe(
                Effect.provideService(Session.Service, sessions),
                Effect.provideService(Plugin.Service, plugin),
                Effect.provideService(Permission.Service, permission),
                Effect.provideService(ToolRegistry.Service, registry),
                Effect.provideService(MCP.Service, mcp),
                Effect.provideService(Truncate.Service, truncate),
                Effect.provideService(RuntimeFlags.Service, flags),
                Effect.provideService(Provider.Service, provider),
              ),
            ),
          stream: (streamInput) =>
            forkBridge.promise(
              llm.stream(streamInput).pipe(
                Stream.runCollect,
                Effect.map((events) => Array.from(events)),
              ),
            ),
        },
        forkContextMessages,
      })
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        const ctx = yield* InstanceState.context
        const forkBridge = yield* EffectBridge.make()
        let structured: unknown
        let step = 0
        const completion = { feedbacks: 0 }
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        const hooks = hooksFor(session)
        const globalConfig = yield* config.getGlobal()
        const mainMemory =
          !session.parentID && session.metadata?.["memoryInternal"] === undefined && MemoryPaths.enabled(globalConfig)
        const enrichedAgents = new Map<string, Agent.Info>()
        let relevantStarted = false
        let relevantFiber: Fiber.Fiber<MemoryRelevance.Surfaced[], never> | undefined
        let cacheSafeParams: ForkedAgent.CacheSafeParams | undefined

        const consumeRelevantMemories = Effect.fnUntraced(function* (messages: SessionV1.WithParts[]) {
          if (!relevantFiber) return
          const result = relevantFiber.pollUnsafe()
          if (!result) return
          relevantFiber = undefined
          if (!Exit.isSuccess(result)) return
          yield* attachRelevantMemories(
            messages,
            result.value,
            MemoryPaths.auto({ instance: ctx, globalConfig }),
            ctx.directory,
          )
        })

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logInfo("loop", { "session.id": sessionID, step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")

          if (mainMemory && MemoryPrompt.SKIP_MEMORY_INDEX) {
            if (!relevantStarted) {
              relevantStarted = true
              relevantFiber = yield* prefetchRelevantMemories({
                session,
                user: lastUser,
                messages: msgs,
                memoryDir: MemoryPaths.auto({ instance: ctx, globalConfig }),
                directory: ctx.directory,
              }).pipe(Effect.forkIn(scope))
            }
            yield* consumeRelevantMemories(msgs)
          }

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false

          if (
            lastAssistant?.finish &&
            // A truncated provider stream can leave partial reasoning/tool input
            // with an unknown finish. Continue from persisted history instead of
            // ending the child job and forcing a full coordinator redispatch.
            (lastAssistant.finish !== "unknown" || lastAssistant.error) &&
            !["tool-calls"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastUser.id < lastAssistant.id
          ) {
            if (!lastAssistant.error && CompletionCheck.active(sessionID)) {
              // Compaction changes the model's context, not the tool receipts
              // available to submission checks for this child session.
              const checked = yield* Effect.exit(Effect.gen(function* () {
                const transcript = yield* sessions.messages({ sessionID })
                return yield* CompletionCheck.evaluate(sessionID, transcript)
              }))
              if (Exit.isFailure(checked)) {
                if (Cause.hasInterruptsOnly(checked.cause)) return yield* Effect.interrupt
                lastAssistant.error = new SessionV1.APIError({
                  message: `Submission verification unavailable: ${String(Cause.squash(checked.cause))}`,
                  isRetryable: false,
                }).toObject()
                lastAssistant.finish = "error"
                yield* sessions.updateMessage(lastAssistant)
                yield* events.publish(Session.Event.Error, { sessionID, error: lastAssistant.error })
                break
              }
              const decision = checked.value
              if (!decision.ok) {
                if (completion.feedbacks >= 2) {
                  lastAssistant.error = new SessionV1.APIError({
                    message: `Submission verification incomplete after two feedback rounds: ${decision.reason}`,
                    isRetryable: false,
                  }).toObject()
                  lastAssistant.finish = "error"
                  yield* sessions.updateMessage(lastAssistant)
                  yield* events.publish(Session.Event.Error, { sessionID, error: lastAssistant.error })
                  break
                }
                completion.feedbacks++
                const message = yield* sessions.updateMessage({
                  ...lastUser, id: MessageID.ascending(), time: { created: Date.now() },
                })
                yield* sessions.updatePart({
                  id: PartID.ascending(), messageID: message.id, sessionID,
                  type: "text", synthetic: true,
                  text: `Task submission feedback (${completion.feedbacks}/2):\n${decision.feedback}`,
                  metadata: { completionFeedback: true },
                } satisfies SessionV1.TextPart)
                // Stay in this drain: no new child, no tool replay, and no reset
                // of the existing provider-turn allowance or role permissions.
                continue
              }
            }
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }

          const incomplete = msgs
            .filter((message) => message.info.role === "assistant" && message.info.id > lastUser.id)
            .slice(-SessionRetry.RETRY_MAX_ATTEMPTS)
          if (
            lastAssistant &&
            incomplete.length === SessionRetry.RETRY_MAX_ATTEMPTS &&
            incomplete.every((message) => message.info.role === "assistant" && message.info.finish === "unknown" && !message.info.error)
          ) {
            lastAssistant.error = new SessionV1.APIError({
              message: "Provider streams repeatedly ended without a completion event",
              isRetryable: false,
            }).toObject()
            lastAssistant.finish = "error"
            yield* sessions.updateMessage(lastAssistant)
            yield* events.publish(Session.Event.Error, { sessionID, error: lastAssistant.error })
            break
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.type === "compaction") {
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const baseAgent = yield* agents.get(lastUser.agent)
          if (!baseAgent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const cachedAgent = enrichedAgents.get(baseAgent.name)
          const agent =
            cachedAgent ??
            (yield* Effect.promise(() =>
              AgentMemory.enrich({ agent: baseAgent, instance: ctx, globalConfig, main: mainMemory }),
            ))
          if (!cachedAgent) enrichedAgents.set(agent.name, agent)
          const internalMaxSteps = session.metadata?.["memoryMaxSteps"]
          const requestedMaxTurns = session.metadata?.["maxTurns"]
          const maxSteps = Math.min(
            agent.steps ?? Infinity,
            typeof internalMaxSteps === "number" && internalMaxSteps > 0 ? internalMaxSteps : Infinity,
            typeof requestedMaxTurns === "number" && requestedMaxTurns > 0 ? requestedMaxTurns : Infinity,
          )
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const promptOps = yield* ops()

            const tools = yield* SessionTools.resolve({
              agent,
              session,
              model,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
              promptOps,
              hooks,
            }).pipe(
              Effect.provideService(Session.Service, sessions),
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(RuntimeFlags.Service, flags),
              Effect.provideService(Provider.Service, provider),
            )

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            // CCB consumes settled memory prefetches at the attachment boundary
            // immediately before collecting the main model request.
            if (mainMemory && MemoryPrompt.SKIP_MEMORY_INDEX) yield* consumeRelevantMemories(msgs)

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            const [skills, env, instructions, mcpInstructions, modelMsgs] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model),
              instruction.system(mainMemory ? { instance: ctx, globalConfig } : undefined).pipe(Effect.orDie),
              sys.mcp(agent, session.permission),
              MessageV2.toModelMessagesEffect(msgs, model),
            ])
            const system = [
              ...env,
              ...instructions,
              ...(mcpInstructions ? [mcpInstructions] : []),
              ...(skills ? [skills] : []),
            ]
            cacheSafeParams = ForkedAgent.createCacheSafeParams({
              system,
              toolUseContext: {
                session,
                user: lastUser,
                agent,
                model,
                tools,
                abortController: new AbortController(),
                toModelMessages: (messages) => forkBridge.promise(MessageV2.toModelMessagesEffect(messages, model)),
                resolveTools: (fork) =>
                  forkBridge.promise(
                    SessionTools.resolve({
                      agent,
                      session,
                      model,
                      processor: fork.processor,
                      bypassAgentCheck,
                      messages: fork.messages,
                      promptOps,
                      hooks,
                      canUseTool: fork.canUseTool,
                    }).pipe(
                      Effect.provideService(Session.Service, sessions),
                      Effect.provideService(Plugin.Service, plugin),
                      Effect.provideService(Permission.Service, permission),
                      Effect.provideService(ToolRegistry.Service, registry),
                      Effect.provideService(MCP.Service, mcp),
                      Effect.provideService(Truncate.Service, truncate),
                      Effect.provideService(RuntimeFlags.Service, flags),
                      Effect.provideService(Provider.Service, provider),
                    ),
                  ),
                stream: (streamInput) =>
                  forkBridge.promise(
                    llm.stream(streamInput).pipe(
                      Stream.runCollect,
                      Effect.map((events) => Array.from(events)),
                    ),
                  ),
              },
              forkContextMessages: msgs,
            })
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            if (ContextProfile.active(sessionID)) {
              const estimate = (value: unknown) => {
                try {
                  return Token.estimate(
                    typeof value === "string"
                      ? value
                      : JSON.stringify(value, (_, item) => (typeof item === "function" ? undefined : item)),
                  )
                } catch {
                  return 0
                }
              }
              const toolTokens = Object.fromEntries(
                Object.entries(tools).map(([name, item]) => [
                  name,
                  estimate({ description: item.description, inputSchema: item.inputSchema }),
                ]),
              )
              ContextProfile.record(sessionID, {
                step,
                tool_schema_stage: "registered",
                components: {
                  agent_prompt: estimate(agent.prompt ?? ""),
                  environment: estimate(env),
                  instructions: estimate(instructions),
                  mcp_instructions: estimate(mcpInstructions ?? ""),
                  skills: estimate(skills ?? ""),
                  messages: estimate(modelMsgs),
                  tool_schema: Object.values(toolTokens).reduce((sum, value) => sum + value, 0),
                },
                tools: toolTokens,
              })
            }
            const dynamicWorkflow = session.metadata?.["dynamicWorkflow"]
            const outputTokenBudget =
              dynamicWorkflow && typeof dynamicWorkflow === "object" && "outputTokenBudget" in dynamicWorkflow
                ? dynamicWorkflow.outputTokenBudget
                : undefined
            const usedOutputTokens =
              typeof outputTokenBudget === "number"
                ? msgs.reduce(
                    (total, message) =>
                      total +
                      (message.info.role === "assistant" &&
                      (!("usageKnown" in message.info) || message.info.usageKnown !== false)
                        ? message.info.tokens.output + message.info.tokens.reasoning
                        : 0),
                    0,
                  )
                : 0
            const maxOutputTokens =
              typeof outputTokenBudget === "number"
                ? Math.max(0, Math.floor(outputTokenBudget) - usedOutputTokens)
                : undefined
            if (maxOutputTokens === 0) {
              handle.message.finish = "length"
              handle.message.time.completed = Date.now()
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }
            const result = yield* handle.process({
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              priority:
                session.metadata?.staticWorkflow || session.metadata?.memoryInternal ? "background" : undefined,
              system,
              messages: modelMsgs,
              tools,
              model,
              maxOutputTokens,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            })

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            if (yield* hasSessionTurnBoundary(sessionID, handle.message.id)) {
              const latestUser = yield* sessions
                .findMessage(sessionID, (message) => message.info.role === "user")
                .pipe(Effect.orDie)
              if (Option.isSome(latestUser) && latestUser.value.info.id > lastUser.id) return "continue" as const
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") return "break" as const
            if (result === "compact") {
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish,
              })
            }
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          if (step >= maxSteps) break
          continue
        }

        const finalMessages = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
          Effect.provideService(Database.Service, database),
        )
        const finalUser = MessageV2.latest(finalMessages).user
        const finalCacheSafeParams = cacheSafeParams
          ? ForkedAgent.createCacheSafeParams({ ...cacheSafeParams, forkContextMessages: finalMessages })
          : undefined
        if (finalCacheSafeParams) CacheSafeParamsSlot.saveCacheSafeParams(sessionID, finalCacheSafeParams)
        if (
          finalUser &&
          finalCacheSafeParams &&
          !session.parentID &&
          session.metadata?.["memoryInternal"] === undefined
        ) {
          if (MemoryPaths.enabled(globalConfig)) {
            yield* runMemoryExtraction({
              extraction: {
                sessionID,
                messages: finalMessages,
                memoryDir: MemoryPaths.auto({ instance: ctx, globalConfig }),
                worktree: ctx.worktree,
              },
              instance: ctx,
              user: finalUser,
              cacheSafeParams: finalCacheSafeParams,
            }).pipe(Effect.forkIn(scope))
          }
          if ((yield* config.get()).compaction?.auto !== false) {
            yield* extractSessionMemory({
              session,
              messages: finalMessages,
              user: finalUser,
              instance: ctx,
              cacheSafeParams: finalCacheSafeParams,
            }).pipe(Effect.forkIn(scope))
          }
          yield* runAutoDream({
            session,
            user: finalUser,
            instance: ctx,
            globalConfig,
            cacheSafeParams: finalCacheSafeParams,
          }).pipe(Effect.forkIn(scope))
        }
        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      },
    )

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      return yield* state.ensureRunning(input.sessionID, lastAssistant(input.sessionID), runLoop(input.sessionID))
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput, execution?: CommandExecution) {
      yield* Effect.logInfo("command", {
        "session.id": input.sessionID,
        command: input.command,
        agent: input.agent,
      })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      if (input.command === Command.Default.SUMMARY) {
        const ctx = yield* InstanceState.context
        const messages = execution
          ? yield* execution.messages(input.sessionID)
          : yield* MessageV2.filterCompactedEffect(input.sessionID).pipe(
              Effect.provideService(Database.Service, database),
            )
        const user = MessageV2.latest(messages).user
        if (!user) {
          const model = input.model
            ? Provider.parseModel(input.model)
            : yield* (execution?.model ?? currentModel)(input.sessionID)
          const agent = input.agent ?? (yield* agents.defaultInfo()).name
          const fallback: SessionV1.User = {
            id: MessageID.ascending(),
            sessionID: input.sessionID,
            role: "user",
            time: { created: Date.now() },
            agent,
            model: { providerID: model.providerID, modelID: model.modelID },
          }
          return yield* (execution?.result ?? localCommandResult)({
            sessionID: input.sessionID,
            command: input.command,
            user: fallback,
            text: "No messages to summarize.",
          })
        }
        const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        const cacheSafeParams = execution
          ? undefined
          : (CacheSafeParamsSlot.getLastCacheSafeParams(input.sessionID) ??
            (yield* rebuildCacheSafeParams({ session, messages, user })))
        const result = execution
          ? yield* execution.summary(input)
          : yield* extractSessionMemory({
              session,
              messages,
              user,
              instance: ctx,
              cacheSafeParams: cacheSafeParams!,
              force: true,
            })
        const content = execution
          ? "content" in result
            ? result.content
            : undefined
          : result.success
            ? yield* Effect.promise(() => SessionMemory.content({ instance: ctx, sessionID: input.sessionID }))
            : null
        const text = !result.success
          ? `Failed to generate session summary: ${"error" in result ? result.error : "unknown error"}`
          : !content?.trim()
            ? "Session summary was updated, but the content is empty."
            : `Session summary updated.\n\n${content}`
        const output = yield* (execution?.result ?? localCommandResult)({
          sessionID: input.sessionID,
          command: input.command,
          user,
          text,
        })
        yield* events.publish(Command.Event.Executed, {
          name: input.command,
          sessionID: input.sessionID,
          arguments: input.arguments,
          messageID: output.info.id,
        })
        return output
      }
      if (input.command === Command.Default.LOCAL_MEMORY || input.command === Command.Default.LOCAL_MEMORY_ALIAS) {
        const messages = execution
          ? yield* execution.messages(input.sessionID)
          : yield* MessageV2.filterCompactedEffect(input.sessionID).pipe(
              Effect.provideService(Database.Service, database),
            )
        const current = MessageV2.latest(messages).user
        const model = input.model
          ? Provider.parseModel(input.model)
          : yield* (execution?.model ?? currentModel)(input.sessionID)
        const user: SessionV1.User = current ?? {
          id: MessageID.ascending(),
          sessionID: input.sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: input.agent ?? (yield* agents.defaultInfo()).name,
          model: { providerID: model.providerID, modelID: model.modelID },
        }
        const output = yield* (execution?.result ?? localCommandResult)({
          sessionID: input.sessionID,
          command: input.command,
          user,
          text: MemoryLocalCommand.execute(input.arguments),
        })
        yield* events.publish(Command.Event.Executed, {
          name: input.command,
          sessionID: input.sessionID,
          arguments: input.arguments,
          messageID: output.info.id,
        })
        return output
      }
      const dream = input.command === Command.Default.DREAM
      const remember = input.command === Command.Default.REMEMBER
      const dreamContext = dream ? yield* InstanceState.context : undefined
      const dreamGlobalConfig = dream ? yield* config.getGlobal() : undefined
      if (dream && dreamContext && dreamGlobalConfig) {
        const memoryRoot = MemoryPaths.auto({ instance: dreamContext, globalConfig: dreamGlobalConfig })
        const transcriptDir = MemoryPaths.transcripts(dreamContext)
        const candidates = yield* sessions.list({ roots: true, limit: 10_000 })
        yield* writeDreamTranscripts({
          sessionIDs: candidates.map((candidate) => candidate.id),
          directory: transcriptDir,
          messages: execution?.messages,
        })
        yield* Effect.promise(() => MemoryDreamLock.record(memoryRoot))
      }
      const agentName = cmd.agent ?? input.agent

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
      const batch = input.command === "batch" && cmd.template === BatchPrompt.template
      const templateCommand = batch
        ? BatchPrompt.command(input.arguments, (yield* InstanceState.context).project.vcs === "git")
        : input.command === Command.Default.STATUSLINE
          ? StatusLine.commandPrompt(input.arguments)
          : dream && dreamContext && dreamGlobalConfig
            ? MemoryDreamPrompt.manual(
                MemoryPaths.auto({ instance: dreamContext, globalConfig: dreamGlobalConfig }),
                MemoryPaths.transcripts(dreamContext),
                input.arguments,
              )
            : remember
              ? MemoryRememberPrompt.build(input.arguments)
              : yield* Effect.promise(async () => cmd.template)

      const placeholders = batch ? [] : (templateCommand.match(placeholderRegex) ?? [])
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = batch
        ? templateCommand
        : templateCommand.replaceAll(placeholderRegex, (_, index) => {
            const position = Number(index)
            const argIndex = position - 1
            if (argIndex >= args.length) return ""
            if (position === last) return args.slice(argIndex).join(" ")
            return args[argIndex]
          })
      const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
      // Batch already embeds the literal instruction; it is not another command template.
      let template = batch ? withArgs : withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (
        !batch &&
        !dream &&
        !remember &&
        placeholders.length === 0 &&
        !usesArgumentsPlaceholder &&
        input.arguments.trim()
      ) {
        template = template + "\n\n" + input.arguments
      }

      const shellMatches = batch ? [] : ConfigMarkdown.shell(template)
      if (shellMatches.length > 0) {
        const { buffer } = yield* Effect.promise(() => import("node:stream/consumers"))
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const results = yield* Effect.forEach(
          shellMatches,
          ([, cmd]) =>
            Effect.acquireUseRelease(
              Effect.sync(() => Process.spawn([cmd], { shell: sh, stdout: "pipe", stderr: "pipe" })),
              (proc) =>
                Effect.promise(async () => {
                  const [, stdout] = await Promise.all([proc.exited, buffer(proc.stdout!), buffer(proc.stderr!)])
                  return stdout.toString()
                }),
              (proc) => Effect.promise(() => Process.stop(proc)),
            ),
          { concurrency: "unbounded" },
        )
        let index = 0
        template = template.replace(bashRegex, () => results[index++])
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* (execution?.model ?? currentModel)(input.sessionID)
      })

      if (!execution) yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const inputFiles = new Set(
        input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
      )
      const uniqueTemplateParts = templateParts.filter(
        (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
      )
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...uniqueTemplateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* (execution?.model ?? currentModel)(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* (execution?.prompt ?? prompt)({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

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

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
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
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    EventV2Bridge.node,
    LocationServiceMap.node,
    RuntimeFlags.node,
    Database.node,
  ],
})

export * as SessionPrompt from "./prompt"
