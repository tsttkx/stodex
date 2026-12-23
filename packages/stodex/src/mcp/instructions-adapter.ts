export * as MCPInstructionsAdapter from "./instructions-adapter"
import { randomUUID } from "node:crypto"
import type { Interface as InstanceStoreInterface } from "@/project/instance-store"
import { Project } from "@/project/project"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import type { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Location } from "@stodex-ai/core/location"
import { buildLocationServiceMap, type HostServices } from "@stodex-ai/core/location-service-layer"
import { FileMutationLsp } from "@/tool/file-mutation-lsp"
import { FileMutationHooks } from "@stodex-ai/core/file-mutation-hooks"
import { ExperienceExtraction } from "@stodex-ai/core/session/runner/experience-extraction"
import { WorkbenchExperience } from "@/workbench/experience-extraction"
import { MCPInstructions } from "@stodex-ai/core/mcp-instructions"
import { MCPResource } from "@stodex-ai/core/mcp-resource"
import { MCPTools } from "@stodex-ai/core/mcp-tools"
import { readDynamicWorkflowSessionPermission } from "@stodex-ai/core/dynamic-workflow/permission"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Hook } from "@stodex-ai/core/hook"
import { QuestionV2 } from "@stodex-ai/core/question"
import { Tool } from "@stodex-ai/core/tool/tool"
import { ToolFailure } from "@stodex-ai/llm"
import type { CallToolResult, ElicitRequestParams, ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { Deferred, Effect, JsonSchema, Layer, Schema } from "effect"
import { MCP } from "."
import { LspV2Tools } from "@/tool/lsp-v2"
import { ConfigV2Tool } from "@/tool/config-v2"
import { WorkbenchV2Tools } from "@/tool/workbench-v2"
import { WorktreeV2Tools } from "@/tool/worktree-v2"
import { CoordinatorV2Tools } from "@/tool/coordinator-v2"
import { WorkflowV2Tools } from "@/tool/workflow-v2"
import type { WorkflowDefinition } from "@/tool/workflow"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { McpRuntime } from "./runtime"
import { Worktree } from "@/worktree"
import path from "node:path"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { EffectFlock } from "@stodex-ai/core/util/effect-flock"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { ConfigMCPV1 } from "@stodex-ai/core/v1/config/mcp"
import { ConfigMcpAgentSource } from "@/config/mcp-agent-source"
import { McpSessionScope } from "./session-scope"
import { McpCatalog } from "./catalog"

const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])
type AdapterInput = {
  readonly mcp: MCP.Interface
  readonly project?: Project.Interface
  readonly instances?: InstanceStoreInterface
}

export const node = (input: AdapterInput) =>
  makeLocationNode({
    service: MCPInstructions.Service,
    layer: Layer.effect(
      MCPInstructions.Service,
      Effect.gen(function* () {
        const location = yield* Location.Service
        const projectService = input.project ?? (yield* Project.Service)
        const scope = yield* McpSessionScope.make(location, projectService)
        return MCPInstructions.Service.of({
          list: (sessionID) =>
            scope.provide(
              Effect.gen(function* () {
                const background = yield* scope.background(sessionID)
                const status = yield* input.mcp.status(sessionID, background)
                const instructions = new Map(
                  (yield* input.mcp.instructions(sessionID, background)).map((server) => [
                    server.name,
                    server.instructions,
                  ]),
                )
                const pending = background && input.mcp.pending ? yield* input.mcp.pending() : []
                return [
                  ...Object.entries(status)
                    .filter((entry) => entry[1].status === "connected")
                    .map((entry) => ({ name: entry[0], instructions: instructions.get(entry[0]) })),
                  ...(pending.length
                    ? [
                        {
                          name: "Connecting MCP servers",
                          instructions: `MCP servers connecting in the background: ${pending.join(", ")}. Ordinary requests can proceed immediately. If you need tools from one of these servers, call WaitForMcpServers with its server name before using its tools; ToolSearch also waits for connecting servers. Do not claim a connecting server has no tools.`,
                        },
                      ]
                    : []),
                ]
              }),
              sessionID,
            ),
        })
      }),
    ),
    deps: [Location.node, Project.node, SessionStore.node],
  })

export const resourceNode = (input: AdapterInput) =>
  makeLocationNode({
    service: MCPResource.Service,
    layer: Layer.effect(
      MCPResource.Service,
      Effect.gen(function* () {
        const location = yield* Location.Service
        const projectService = input.project ?? (yield* Project.Service)
        const scope = yield* McpSessionScope.make(location, projectService)
        return MCPResource.Service.of({
          servers: (sessionID) =>
            scope.provide(input.mcp.clients(sessionID), sessionID).pipe(Effect.map(Object.keys)),
          list: (sessionID) =>
            scope.provide(input.mcp.resources(undefined, sessionID), sessionID).pipe(
              Effect.map((resources) =>
                Object.values(resources).map((resource) => ({
                  server: resource.client,
                  uri: resource.uri,
                  name: resource.name,
                  description: resource.description,
                })),
              ),
            ),
          read: (server, uri, sessionID) => scope.provide(input.mcp.readResource(server, uri, sessionID), sessionID),
        })
      }),
    ),
    deps: [Location.node, Project.node, SessionStore.node],
  })

export const toolsNode = (input: AdapterInput) =>
  makeLocationNode({
    service: MCPTools.Service,
    layer: Layer.effect(
      MCPTools.Service,
      Effect.gen(function* () {
        const location = yield* Location.Service
        const projectService = input.project ?? (yield* Project.Service)
        const permission = yield* PermissionV2.Service
        const hooks = yield* Hook.Service
        const question = yield* QuestionV2.Service
        const jobs = yield* BackgroundJob.Service
        const outputStore = yield* ToolOutputStore.Service
        const fs = yield* FSUtil.Service
        const global = yield* Global.Service
        const flock = yield* EffectFlock.Service
        const locations = yield* Effect.serviceOption(LocationServiceMap.Service)
        const scope = yield* McpSessionScope.make(location, projectService)
        const cache = new Map<string, { readonly source: MCP.McpTool; readonly tool: Tool.AnyTool }>()
        const waits = new Map<string, Tool.AnyTool>()
        const wait = (sessionID: SessionSchema.ID, names?: readonly string[]) =>
          scope.provide(
            Effect.gen(function* () {
              if (!input.mcp.waitForServers) return
              const pending = input.mcp.pending ? yield* input.mcp.pending() : []
              yield* input.mcp.waitForServers(names?.length ? names : pending)
            }),
            sessionID,
          )
        const prepared = new Map<
          string,
          { readonly notices: readonly string[]; readonly additionalTools: readonly string[] }
        >()
        const mutex = KeyedMutex.makeUnsafe<string>()
        return MCPTools.Service.of({
          waitForServers: (sessionID, names) =>
            Effect.gen(function* () {
              if (!(yield* scope.background(sessionID))) return false
              yield* wait(sessionID, names)
              return true
            }),
          prepare: (request) =>
            mutex.withLock(request.sessionID)(
              Effect.gen(function* () {
                const cached = prepared.get(request.sessionID)
                if (cached) return cached
                const notices: string[] = []
                const definition = request.definition
                const inline =
                  definition?.definitionSource?.kind === "plugin"
                    ? []
                    : (definition?.mcpServers ?? []).flatMap((entry) =>
                        typeof entry === "string" ? [] : Object.entries(entry),
                      )
                const owner = yield* scope.owner(request.sessionID)
                const authorize = ConfigMcpAgentSource.authorize({
                  source: definition?.definitionSource,
                  sessionID: owner?.id ?? request.sessionID,
                  interactive: request.interactive,
                  servers: inline.map(([name]) => name),
                }).pipe(
                  Effect.provideService(FSUtil.Service, fs),
                  Effect.provideService(Global.Service, global),
                  Effect.provideService(EffectFlock.Service, flock),
                )
                const trusted =
                  !inline.length ||
                  (yield* owner && locations._tag === "Some" && owner.location.directory !== location.directory
                    ? authorize.pipe(Effect.provide(locations.value.get(owner.location)), Effect.orDie)
                    : authorize.pipe(Effect.provideService(QuestionV2.Service, question)))
                if (!trusted)
                  notices.push(
                    `Inline MCP servers from agent ${definition?.id ?? "definition"} were skipped because the exact source folder has not been trusted: ${definition?.definitionSource?.path ?? "unknown source"}.`,
                  )
                const config: Record<string, ConfigMCPV1.Info> = {}
                for (const [name, server] of trusted ? inline : []) {
                  const missing = new Set<string>()
                  const expand = (value: string) =>
                    value.replace(/\$\{([^}]+)\}/g, (match, expression: string) => {
                      const separator = expression.indexOf(":-")
                      const variable = separator < 0 ? expression : expression.slice(0, separator)
                      const fallback = separator < 0 ? undefined : expression.slice(separator + 2)
                      const resolved = process.env[variable] ?? fallback
                      if (resolved !== undefined) return resolved
                      missing.add(variable)
                      return match
                    })
                  const fields = (values: Readonly<Record<string, string>> | undefined) =>
                    values
                      ? Object.fromEntries(Object.entries(values).map(([key, value]) => [key, expand(value)]))
                      : undefined
                  const mapped: ConfigMCPV1.Info =
                    "command" in server
                      ? {
                          type: "local",
                          command: [expand(server.command), ...(server.args ?? []).map(expand)],
                          environment: fields(server.env),
                          cwd: path.resolve(location.directory, server.cwd ? expand(server.cwd) : "."),
                        }
                      : {
                          type: server.type === "ws" ? "websocket" : "remote",
                          ...(server.type === "ws" ? {} : { transport: server.type, oauth: server.oauth }),
                          url: expand(server.url),
                          headers: fields(server.headers),
                          headersHelper: server.headersHelper,
                        }
                  config[name] = missing.size ? { ...mapped, enabled: false } : mapped
                  if (missing.size)
                    notices.push(
                      `Agent MCP server ${name} was skipped: missing environment variables ${[...missing].join(", ")}.`,
                    )
                }
                const statuses = yield* scope.provide(
                  input.mcp.configureSession(request.sessionID, config, false, {
                    parentID: request.parentID,
                    source: definition?.definitionSource?.kind,
                  }),
                  request.sessionID,
                )
                for (const name of Object.keys(config)) {
                  const status = statuses[name]
                  if (status?.status === "failed") notices.push(`Agent MCP server ${name} was skipped: ${status.error}`)
                }
                for (const entry of definition?.mcpServers ?? [])
                  if (typeof entry === "string" && statuses[entry]?.status !== "connected")
                    notices.push(`Referenced MCP server ${entry} is unavailable in the parent session.`)
                const available = yield* scope.provide(input.mcp.tools(request.sessionID), request.sessionID)
                const inherited = yield* scope.provide(input.mcp.clients(request.parentID), request.sessionID)
                const additionalTools = Object.entries(available)
                  .filter(
                    ([, tool]) =>
                      tool.server !== undefined &&
                      config[tool.server] !== undefined &&
                      tool.client !== inherited[tool.server],
                  )
                  .map(([name]) => name)
                const result = { notices, additionalTools }
                prepared.set(request.sessionID, result)
                return result
              }),
            ),
          release: (sessionID) =>
            mutex.withLock(sessionID)(
              Effect.gen(function* () {
                if (prepared.has(sessionID)) yield* scope.provide(input.mcp.releaseSession(sessionID), sessionID)
                prepared.delete(sessionID)
                waits.delete(sessionID)
                for (const key of cache.keys()) if (key.startsWith(`${sessionID}:`)) cache.delete(key)
              }),
            ),
          list: (sessionID) =>
            Effect.gen(function* () {
              const background = yield* scope.background(sessionID)
              const entries = Object.entries(yield* scope.provide(input.mcp.tools(sessionID, background), sessionID))
              const prefix = `${sessionID ?? ""}:`
              const current = new Set(entries.map(([name]) => name))
              for (const key of cache.keys())
                if (key.startsWith(prefix) && !current.has(key.slice(prefix.length))) cache.delete(key)
              const schemas = entries.length
                ? yield* Effect.promise(() => import("@modelcontextprotocol/sdk/types.js"))
                : undefined
              const Output =
                schemas &&
                Schema.declare<CallToolResult>(
                  (input): input is CallToolResult => schemas.CallToolResultSchema.safeParse(input).success,
                )
              const result = new Map(
                entries.map(([name, source]) => {
                  const cached = cache.get(prefix + name)
                  if (
                    cached &&
                    cached.source.def === source.def &&
                    cached.source.client === source.client &&
                    cached.source.timeout === source.timeout
                  )
                    return [name, cached.tool] as const
                  const inputJsonSchema = {
                    ...source.def.inputSchema,
                    type: "object" as const,
                    properties: source.def.inputSchema.properties ?? {},
                    additionalProperties: false,
                  } as JsonSchema.JsonSchema
                  const aliases = [
                    ...new Set([
                      ...(source.permissionAliases ?? []),
                      `mcp__${source.server}`,
                      `mcp__${source.server}__${source.def.name}`,
                      `mcp__${McpCatalog.sanitize(source.server ?? "")}`,
                      `mcp__${McpCatalog.sanitize(source.server ?? "")}__${McpCatalog.sanitize(source.def.name)}`,
                    ]),
                  ]
                  const tool = Tool.make({
                    description: source.def.description ?? "",
                    searchHint: `use ${source.server ?? "MCP"} tool ${source.def.name}`,
                    isMcp: true,
                    aliases,
                    input: Schema.Unknown,
                    inputJsonSchema,
                    output: Output!,
                    toModelOutput: ({ output }) =>
                      output.content.flatMap((item): Tool.Content[] => {
                        if (item.type === "text") return [{ type: "text", text: item.text }]
                        if (item.type === "image") return [{ type: "file", data: item.data, mime: item.mimeType }]
                        if (item.type !== "resource") return []
                        const text =
                          "text" in item.resource && item.resource.text
                            ? [{ type: "text" as const, text: item.resource.text }]
                            : []
                        if (!("blob" in item.resource) || !item.resource.blob) return text
                        const mime = item.resource.mimeType ?? "application/octet-stream"
                        const size = base64Size(item.resource.blob)
                        if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime))
                          return [
                            ...text,
                            {
                              type: "text",
                              text: `[Binary MCP resource omitted: ${item.resource.uri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
                            },
                          ]
                        if (size > MAX_MCP_RESOURCE_BLOB_BYTES)
                          return [
                            ...text,
                            {
                              type: "text",
                              text: `[Binary MCP resource omitted: ${item.resource.uri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                            },
                          ]
                        return [...text, { type: "file", data: item.resource.blob, mime, name: item.resource.uri }]
                      }),
                    execute: (args, toolContext) =>
                      Effect.gen(function* () {
                        // Renaming an ambiguous catalog key cannot discard its existing restrictions.
                        yield* permission.assert({
                          action: name,
                          denyAliases: aliases,
                          resources: ["*"],
                          save: ["*"],
                          metadata: { args },
                          sessionID: toolContext.sessionID,
                          agent: toolContext.agent,
                          source: {
                            type: "tool",
                            messageID: toolContext.assistantMessageID,
                            callID: toolContext.toolCallID,
                          },
                        })
                        let lastProgressAt = -Infinity
                        let background = false
                        const elicitations = new Set<Promise<unknown>>()
                        const owner = source.server === "computer-control" || name.startsWith("computer-control_")
                          ? yield* scope.owner(toolContext.sessionID) : undefined
                        const editor = readDynamicWorkflowSessionPermission(owner?.metadata)?.filmDelivery === true
                        if (source.server === "computer-control" && source.def.name === "actions") {
                          const { createDesktopActionsInput } = yield* Effect.promise(() => import("./computer-actions"))
                          const sequence = yield* Effect.try({
                            try: () => createDesktopActionsInput().parse(args),
                            catch: (error) => new Tool.Failure({ message: String(error) }),
                          })
                          // Authorizing the batch cannot grant a nested operation that
                          // this session or agent has denied.
                          for (const operation of new Set(sequence.actions.map(step => step.type))) {
                            const action = "computer-control_" + operation
                            yield* permission.assert({
                              action,
                              denyAliases: ["mcp__computer-control__" + operation, "mcp__computer_control__" + operation],
                              resources: ["*"], save: ["*"],
                              metadata: { sequence: name, args: sequence.actions.filter(step => step.type === operation) },
                              sessionID: toolContext.sessionID, agent: toolContext.agent,
                              source: { type: "tool", messageID: toolContext.assistantMessageID, callID: toolContext.toolCallID },
                            })
                          }
                        }
                        if (editor && (source.server !== "computer-control" || !source.invoke || name !== "computer-control_" + source.def.name))
                          return yield* Effect.fail(new Tool.Failure({ message: "The film editor accepts only the built-in Jianying-scoped computer tool." }))
                        const querySignal = source.server === "computer-control" ? yield* MCPTools.QuerySignal : undefined
                        const run = Effect.tryPromise({
                          try: async (signal) => {
                            const serverName = source.server ?? "MCP"
                            const context = {
                              sessionID: toolContext.sessionID,
                              jianyingExport: editor,
                              ask: (
                                questions: Parameters<MCP.ElicitationContext["ask"]>[0],
                                requestSignal?: AbortSignal,
                              ) => {
                                const pending = Effect.runPromise(
                                  question.ask({ sessionID: toolContext.sessionID, questions }),
                                  {
                                    signal: requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
                                  },
                                )
                                elicitations.add(pending)
                                return pending.finally(() => elicitations.delete(pending))
                              },
                              onRequest: async (input: {
                                readonly serverName: string
                                readonly params: ElicitRequestParams
                                readonly signal: AbortSignal
                              }): Promise<ElicitResult | undefined> => {
                                const result = await Effect.runPromise(
                                  hooks.elicitation!({
                                    sessionID: toolContext.sessionID,
                                    serverName: input.serverName,
                                    message: input.params.message,
                                    mode: input.params.mode === "url" ? "url" : "form",
                                    url: "url" in input.params ? input.params.url : undefined,
                                    elicitationID:
                                      "elicitationId" in input.params ? input.params.elicitationId : undefined,
                                    requestedSchema:
                                      "requestedSchema" in input.params ? input.params.requestedSchema : undefined,
                                    signal: input.signal,
                                  }).pipe(Effect.catch(() => Effect.succeed(undefined))),
                                )
                                if (!result) return undefined
                                if (result.blockingErrors.length) return { action: "decline" as const }
                                if (result.response === undefined) return undefined
                                return {
                                  action: result.response.action,
                                  content: result.response.content as ElicitResult["content"],
                                }
                              },
                              onResult: async (input: {
                                readonly serverName: string
                                readonly params: ElicitRequestParams
                                readonly result: ElicitResult
                                readonly signal: AbortSignal
                              }): Promise<ElicitResult | undefined> => {
                                const hookResult = await Effect.runPromise(
                                  hooks.elicitationResult!({
                                    sessionID: toolContext.sessionID,
                                    serverName: input.serverName,
                                    elicitationID:
                                      "elicitationId" in input.params ? input.params.elicitationId : undefined,
                                    mode: input.params.mode === "url" ? "url" : "form",
                                    action: input.result.action,
                                    content: input.result.content,
                                    signal: input.signal,
                                  }).pipe(Effect.catch(() => Effect.succeed(undefined))),
                                )
                                const result = hookResult?.blockingErrors.length
                                  ? { action: "decline" as const }
                                  : hookResult?.response
                                    ? {
                                        action: hookResult.response.action,
                                        content: hookResult.response.content as ElicitResult["content"],
                                      }
                                    : undefined
                                Effect.runFork(
                                  hooks.notification!({
                                    sessionID: toolContext.sessionID,
                                    message: `Elicitation response for server "${input.serverName}": ${result?.action ?? input.result.action}`,
                                    notificationType: "elicitation_response",
                                  }).pipe(Effect.ignore),
                                )
                                return result
                              },
                              onComplete: (input: { readonly serverName: string; readonly elicitationID: string }) => {
                                Effect.runFork(
                                  hooks.notification!({
                                    sessionID: toolContext.sessionID,
                                    message: `MCP server "${input.serverName}" confirmed elicitation ${input.elicitationID} complete`,
                                    notificationType: "elicitation_complete",
                                  }).pipe(Effect.ignore),
                                )
                              },
                            } satisfies MCP.ElicitationContext
                            const options = {
                              resetTimeoutOnProgress: true,
                              signal,
                              timeout: McpRuntime.timeouts(source.timeout, source.transport).idle,
                              maxTotalTimeout: McpRuntime.timeouts(source.timeout, source.transport).overall,
                              onprogress: (progress: { progress: number; total?: number; message?: string }) => {
                                if (signal.aborted || !Number.isFinite(progress.progress)) return
                                if (
                                  background ||
                                  (Date.now() - lastProgressAt < 100 && progress.progress !== progress.total)
                                )
                                  return
                                lastProgressAt = Date.now()
                                if (toolContext.onProgress)
                                  Effect.runFork(
                                    toolContext.onProgress({
                                      structured: {
                                        type: "mcp_progress",
                                        status: "progress",
                                        serverName,
                                        toolName: source.def.name,
                                        progress: progress.progress,
                                        ...(Number.isFinite(progress.total) ? { total: progress.total } : {}),
                                        progressMessage: progress.message,
                                      },
                                      content: [],
                                    }),
                                  )
                              },
                            }
                            if (source.invoke)
                              return await source.invoke((args || {}) as Record<string, unknown>, context, options, querySignal)
                            return await source.client.callTool(
                              { name: source.def.name, arguments: (args || {}) as Record<string, unknown> },
                              schemas!.CallToolResultSchema,
                              options,
                            )
                          },
                          catch: (error) =>
                            new ToolFailure({ message: error instanceof Error ? error.message : String(error) }),
                        })
                        const result = yield* Effect.gen(function* () {
                          const timeout = McpRuntime.timeouts(source.timeout, source.transport).background
                          if (
                            timeout === 0 ||
                            !toolContext.isMainConversation ||
                            !toolContext.onBackgroundTask ||
                            ["1", "true"].includes(
                              process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS?.toLowerCase() ?? "",
                            )
                          )
                            return yield* run
                          const completed = yield* Deferred.make<CallToolResult, ToolFailure>()
                          const file = outputStore.taskFile?.(toolContext.sessionID, randomUUID())
                          const job = yield* jobs.start({
                            type: "mcp",
                            title: `${source.server ?? "MCP"}: ${source.def.name}`,
                            metadata: { sessionID: toolContext.sessionID, background: false, outputFile: file?.path },
                            onPromote: Effect.sync(() => {
                              background = true
                            }).pipe(Effect.andThen(file?.prepare.pipe(Effect.orDie) ?? Effect.void)),
                            onComplete: (info) => {
                              if (info.metadata?.background !== true) return Effect.void
                              const failure =
                                info.error || (info.status === "cancelled" ? "Task was cancelled" : undefined)
                              const write = file && failure ? file.complete(failure).pipe(Effect.ignore) : Effect.void
                              return write.pipe(Effect.andThen(toolContext.onBackgroundTask!(info)))
                            },
                            run: run.pipe(
                              Effect.onExit((exit) => Deferred.done(completed, exit)),
                              Effect.flatMap((output) =>
                                !background
                                  ? Effect.succeed({ output: "", failed: output.isError === true })
                                  : Effect.gen(function* () {
                                      const content = JSON.stringify(output)
                                      if (file) {
                                        yield* file.complete(content)
                                        return {
                                          output:
                                            Buffer.byteLength(content) <= ToolOutputStore.MAX_BYTES
                                              ? content
                                              : `Full output: ${file.path}`,
                                          outputFile: file.path,
                                          failed: output.isError === true,
                                        }
                                      }
                                      const persisted = yield* outputStore.persist({
                                        sessionID: toolContext.sessionID,
                                        toolCallID: toolContext.toolCallID,
                                        content,
                                        isJson: true,
                                      })
                                      return {
                                        output:
                                          Buffer.byteLength(content) > ToolOutputStore.MAX_BYTES
                                            ? ToolOutputStore.buildPersistedOutput(persisted)
                                            : content,
                                        outputFile: persisted.filepath,
                                        failed: output.isError === true,
                                      }
                                    }),
                              ),
                            ),
                          })
                          return yield* Effect.gen(function* () {
                            const observed = yield* jobs.wait({ id: job.id, timeout })
                            if (!observed.timedOut)
                              return yield* Deferred.await(completed).pipe(Effect.ensuring(jobs.forget(job.id)))
                            while (elicitations.size) yield* Effect.promise(() => Promise.allSettled([...elicitations]))
                            const promoted = yield* jobs.promote(job.id)
                            if (!promoted)
                              return yield* Deferred.await(completed).pipe(Effect.ensuring(jobs.forget(job.id)))
                            return {
                              content: [
                                {
                                  type: "text" as const,
                                  text: `MCP tool running in background with ID: ${job.id}. You will be notified when it completes.${file ? ` Read the result from ${file.path}.` : ""}`,
                                },
                              ],
                              task_id: job.id,
                            }
                          }).pipe(
                            Effect.onInterrupt(() => jobs.cancel(job.id).pipe(Effect.andThen(jobs.forget(job.id)))),
                          )
                        })
                        if (result.isError) {
                          // An interrupted action sequence can still return a fresh
                          // observation. Persist it before the failure settles the call.
                          if (toolContext.onProgress && result.content.some(item => item.type === "image"))
                            yield* toolContext.onProgress({
                              structured: { isError: true },
                              content: result.content.flatMap((item): Tool.Progress["content"] => {
                                if (item.type === "text") return [{ type: "text" as const, text: item.text }]
                                if (item.type === "image") return [{ type: "file" as const,
                                  uri: `data:${item.mimeType};base64,${item.data}`, mime: item.mimeType }]
                                return []
                              }),
                            })
                          return yield* new ToolFailure({
                            message:
                              result.content
                                .flatMap((item) => (item.type === "text" ? [item.text] : []))
                                .filter((text) => text.trim())
                                .join("\n\n") || "MCP tool returned an error",
                          })
                        }
                        if (
                          result.content.length > 0 ||
                          result.structuredContent === undefined ||
                          result.structuredContent === null
                        )
                          return result
                        return {
                          ...result,
                          content: [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }],
                        }
                      }).pipe(
                        Effect.mapError((error) => Tool.executionFailure(error, `Unable to execute MCP tool ${name}`)),
                      ),
                  })
                  cache.set(prefix + name, { source, tool })
                  return [name, tool] as const
                }),
              )
              if (background && sessionID && input.mcp.waitForServers) {
                const tool =
                  waits.get(sessionID) ??
                  Tool.make({
                    description:
                      "Wait for MCP servers that are connecting in the background. Call only when the request needs their tools. Specify server names to avoid waiting for unrelated servers. Tools become available on the next model turn.",
                    alwaysLoad: true,
                    input: Schema.Struct({ servers: Schema.Array(Schema.String) }),
                    output: Schema.String,
                    execute: (args, context) =>
                      Effect.gen(function* () {
                        yield* wait(context.sessionID, args.servers)
                        const status = yield* scope.provide(
                          input.mcp.status(context.sessionID, true),
                          context.sessionID,
                        )
                        return JSON.stringify(
                          Object.fromEntries(
                            Object.entries(status).filter(
                              ([name]) => !args.servers.length || args.servers.includes(name),
                            ),
                          ),
                        )
                      }),
                  })
                waits.set(sessionID, tool)
                result.set("WaitForMcpServers", tool)
              }
              return result
            }),
        })
      }),
    ),
    deps: [
      Location.node,
      Project.node,
      PermissionV2.node,
      Hook.node,
      QuestionV2.node,
      BackgroundJob.node,
      ToolOutputStore.node,
      FSUtil.node,
      Global.node,
      EffectFlock.node,
      SessionStore.node,
      LocationServiceMap.node,
    ],
  })

export const services = (input: {
  readonly globals?: LayerNode.Replacements
  readonly mcp: MCP.Interface
  readonly project?: Project.Interface
  readonly instances?: InstanceStoreInterface
  readonly worktree: Worktree.Interface
  readonly background: BackgroundJob.Interface
  readonly staticWorkflow: CoordinatorV2Tools.StaticWorkflow
  readonly workflow?: () => Effect.Effect<WorkflowDefinition>
}): HostServices => ({
  replacements: [
    ...(input.globals ?? []),
    [MCPInstructions.node, node(input)],
    [MCPResource.node, resourceNode(input)],
    [MCPTools.node, toolsNode(input)],
    [FileMutationHooks.node, FileMutationLsp.node],
    [ExperienceExtraction.node, WorkbenchExperience.node],
  ],
  extras: [
    LspV2Tools.node,
    FileMutationLsp.node,
    WorkbenchExperience.node,
    ConfigV2Tool.node,
    WorkbenchV2Tools.node,
    WorktreeV2Tools.node({ worktree: input.worktree }),
    CoordinatorV2Tools.node({
      project: input.project,
      background: input.background,
      staticWorkflow: input.staticWorkflow,
    }),
    ...(input.workflow ? [WorkflowV2Tools.node({ definition: input.workflow, project: input.project })] : []),
  ],
})

export const build = (input: Parameters<typeof services>[0]) => {
  const host = services(input)
  return buildLocationServiceMap(host.replacements, host.extras)
}

function base64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}
