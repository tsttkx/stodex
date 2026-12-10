import { Agent } from "@/agent/agent"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import { MCPTools } from "@stodex-ai/core/mcp-tools"
import { McpCatalog } from "@/mcp/catalog"
import { Permission } from "@/permission"
import { Wildcard } from "@stodex-ai/core/util/wildcard"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { LocalMemoryRecall } from "@/tool/local-memory-recall"
import { Truncate } from "@/tool/truncate"

import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import { Effect } from "effect"
import { MessageV2 } from "./message-v2"
import { Session } from "./session"
import { SessionProcessor } from "./processor"
import { PartID, SessionID } from "./schema"
import { EffectBridge } from "@/effect/bridge"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { isRecord } from "@/util/record"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import {
  DynamicWorkflowPermissionRequiredError,
  dynamicWorkflowApprovalMetadata,
  dynamicWorkflowToolAllowed,
  evaluateDynamicWorkflowToolPermission,
  readDynamicWorkflowSessionPermission,
} from "@/dynamic-workflow/permission"
import { AutoMode } from "./auto-mode"
import type { CanUseToolFn } from "./forked-agent"
import { Hook } from "@stodex-ai/core/hook"

const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
  bypassAgentCheck: boolean
  messages: SessionV1.WithParts[]
  promptOps: TaskPromptOps
  hooks: Pick<Hook.Interface, "permissionDenied">
  canUseTool?: CanUseToolFn
}) {
  const tools: Record<string, AITool> = Object.create(null)
  const run = yield* EffectBridge.make()
  const plugin = yield* Plugin.Service
  const provider = yield* Provider.Service
  const permission = yield* Permission.Service
  const sessions = yield* Session.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const truncate = yield* Truncate.Service
  const flags = yield* RuntimeFlags.Service
  const dynamicWorkflow = readDynamicWorkflowSessionPermission(input.session.metadata)
  const memoryInternal =
    typeof input.session.metadata?.["memoryInternal"] === "string"
      ? input.session.metadata["memoryInternal"]
      : undefined
  const autoApprovedCalls = new Set<string>()

  const autoDirectoryAccess = Effect.fn("SessionTools.autoDirectoryAccess")(
    function* (request: Parameters<Tool.Context["ask"]>[0]) {
      if (request.permission !== "external_directory" || request.metadata?.securityCheck === true) return false
      const current = yield* sessions.get(input.session.id)
      const workflow = current.metadata?.staticWorkflow ?? readDynamicWorkflowSessionPermission(current.metadata)
      // Workflow children use the host's live mode, not a stale launch snapshot.
      const owner =
        isRecord(workflow) && typeof workflow.hostSessionID === "string"
          ? yield* sessions.get(SessionID.make(workflow.hostSessionID))
          : current
      return owner.metadata?.permissionMode === "auto"
    },
  )

  const authorize = Effect.fn("SessionTools.authorizeForkedTool")(function* (toolID: string, args: unknown) {
    const value = toRecord(args)
    if (!input.canUseTool) return value
    const decision = yield* Effect.promise(() => input.canUseTool!({ name: toolID }, value))
    if (decision.behavior === "allow") return decision.updatedInput
    return yield* Effect.fail(new Error(decision.message))
  })

  const context = (toolID: string, args: Record<string, unknown>, options: ToolExecutionOptions): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: {
      model: input.model,
      bypassAgentCheck: input.bypassAgentCheck,
      promptOps: input.promptOps,
      memoryInternal,
    },
    agent: input.agent.name,
    messages: input.messages,
    metadata: (val) =>
      input.processor.updateToolCall(options.toolCallId, (match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args,
            // Progress chunks update the output, not the execution boundary.
            time: { start: match.state.status === "running" ? match.state.time.start : Date.now() },
          },
        }
      }),
    ask: (req) => {
      if (input.canUseTool) return Effect.void
      if (!dynamicWorkflow) {
        return Effect.gen(function* () {
          const request = {
            ...req,
            sessionID: input.session.id,
            tool: { messageID: input.processor.message.id, callID: options.toolCallId },
            ruleset: Permission.merge(input.agent.permission, input.session.permission ?? []),
          }
          const action = yield* permission.check(request)
          if (action === "ask" && (yield* autoDirectoryAccess(req))) return
          if (
            !AutoMode.enabled(input.session.metadata) ||
            req.permission === "workflow.start" ||
            AutoMode.staticWorkflowTool(toolID, args) ||
            action !== "ask"
          ) {
            yield* permission.ask(request)
            if (action === "allow") AutoMode.recordSuccess(input.session.id)
            return
          }
          if (AutoMode.safeTool(toolID)) {
            AutoMode.recordSuccess(input.session.id)
            return
          }
          if (autoApprovedCalls.has(options.toolCallId)) return
          const decision = AutoMode.decide(
            input.session.id,
            yield* AutoMode.classify({
              language: yield* provider.getLanguage(input.model),
              model: input.model,
              sessionID: input.session.id,
              messages: input.messages,
              toolID,
              args,
              abort: options.abortSignal!,
            }),
          )
          if (decision.action === "allow") {
            autoApprovedCalls.add(options.toolCallId)
            return
          }
          if (decision.action === "deny") {
            const hook = yield* input.hooks
              .permissionDenied({
                sessionID: input.session.id,
                permissionMode: "auto",
                agentType: input.agent.name,
                signal: options.abortSignal,
                toolName: AutoMode.claudeToolName(toolID),
                toolInput: args,
                toolUseID: options.toolCallId,
                reason: decision.reason,
              })
              .pipe(Effect.orDie)
            const retry = hook.retry
              ? "\n\nThe PermissionDenied hook indicated this command is now approved. You may retry it if you would like."
              : ""
            return yield* Effect.die(new Error(AutoMode.rejectionMessage(decision.reason) + retry))
          }
          yield* permission.ask({
            ...request,
            metadata: { ...request.metadata, autoModeReason: decision.reason },
          })
        }).pipe(Effect.orDie)
      }
      if (!dynamicWorkflowToolAllowed(dynamicWorkflow, toolID)) {
        return Effect.fail(
          new PermissionV1.DeniedError({
            ruleset: [{ permission: toolID, pattern: "*", action: "deny" }],
          }),
        ).pipe(Effect.orDie)
      }
      const action = evaluateDynamicWorkflowToolPermission({
        permission: req.permission,
        patterns: req.patterns,
        agentPermission: input.agent.permission,
        inheritedPermission: input.session.permission ?? [],
      })
      if (action === "deny") {
        return Effect.fail(
          new PermissionV1.DeniedError({
            ruleset: Permission.merge(input.agent.permission, input.session.permission ?? []).filter(
              (rule) => rule.action === "deny",
            ),
          }),
        ).pipe(Effect.orDie)
      }
      if (action === "allow") return Effect.void
      return Effect.gen(function* () {
        if (yield* autoDirectoryAccess(req)) return
        if (!dynamicWorkflow.interactive) {
          return yield* Effect.fail(
            new DynamicWorkflowPermissionRequiredError({
              workflowID: dynamicWorkflow.workflowID,
              permission: req.permission,
              patterns: [...req.patterns],
              toolID,
            }),
          )
        }
        yield* permission.ask({
          ...req,
          metadata: {
            ...req.metadata,
            ...dynamicWorkflowApprovalMetadata(dynamicWorkflow, toolID),
          },
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          ruleset: [{ permission: req.permission, pattern: "*", action: "ask" }],
        })
      }).pipe(Effect.orDie)
    },
  })

  for (const item of yield* registry.tools({
    modelID: ModelV2.ID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
    permission: input.session.permission,
    memoryInternal,
  })) {
    if (
      item.id === LocalMemoryRecall.ID &&
      (input.session.parentID || input.session.metadata?.["memoryInternal"] !== undefined)
    )
      continue
    if (memoryInternal) {
      const allowed = memoryInternal === "session" ? ["edit"] : ["read", "grep", "glob", "bash", "edit", "write"]
      if (!allowed.includes(item.id)) continue
    }
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item))
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const approved = yield* authorize(item.id, args)
            const ctx = context(item.id, approved, options)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID },
              { args: approved },
            )
            const result = yield* item.execute(approved, ctx)
            if (AutoMode.enabled(input.session.metadata)) AutoMode.recordSuccess(input.session.id)
            const output = {
              ...result,
              attachments: result.attachments?.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args: approved },
              output,
            )
            if (options.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(options.toolCallId, output)
            }
            return output
          }),
        )
      },
    })
  }

  const hasMcpResourceServer = Object.values(yield* mcp.clients()).some(
    (client) => !!client.getServerCapabilities()?.resources,
  )
  if (hasMcpResourceServer) {
    tools[MCP_RESOURCE_TOOLS.list] = tool({
      description:
        "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "Optional MCP server name. When omitted, lists resources from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const approved = yield* authorize(MCP_RESOURCE_TOOLS.list, args)
            const parsed = parseListMcpResourcesArgs(approved)
            const ctx = context(MCP_RESOURCE_TOOLS.list, approved, opts)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args: approved },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const resources = Object.values(yield* mcp.resources(parsed.server))
            const filtered = resources
              .filter((resource) => !parsed.server || resource.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uri).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uri,
                ),
              )
            const content = JSON.stringify({ resources: filtered.map(formatMcpResource) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            const output = {
              title: parsed.server ? `MCP resources: ${parsed.server}` : "MCP resources",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: MCP_RESOURCE_TOOLS.list, sessionID: ctx.sessionID, callID: opts.toolCallId, args: approved },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.listTemplates] = tool({
      description:
        "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description:
                "Optional MCP server name. When omitted, lists resource templates from every connected server.",
            },
          },
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const approved = yield* authorize(MCP_RESOURCE_TOOLS.listTemplates, args)
            const parsed = parseListMcpResourcesArgs(approved)
            const ctx = context(MCP_RESOURCE_TOOLS.listTemplates, approved, opts)
            const clients = yield* mcp.clients()
            const resourceServers = Object.entries(clients)
              .filter((entry) => !!entry[1].getServerCapabilities()?.resources)
              .map((entry) => entry[0])
              .sort((a, b) => a.localeCompare(b))
            if (parsed.server && !resourceServers.includes(parsed.server)) {
              throw new Error(
                resourceServers.length === 0
                  ? `MCP server "${parsed.server}" does not support resources`
                  : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
              )
            }
            const permissionPatterns = parsed.server
              ? [`mcp:${parsed.server}:*`]
              : resourceServers.map((server) => `mcp:${server}:*`)
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.listTemplates, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args: approved },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: parsed.server ? { server: parsed.server } : {},
              patterns: permissionPatterns,
              always: permissionPatterns,
            })

            const templates = Object.values(yield* mcp.resourceTemplates(parsed.server))
            const filtered = templates
              .filter((template) => !parsed.server || template.client === parsed.server)
              .toSorted((a, b) =>
                (a.client + "\u0000" + a.name + "\u0000" + a.uriTemplate).localeCompare(
                  b.client + "\u0000" + b.name + "\u0000" + b.uriTemplate,
                ),
              )
            const content = JSON.stringify({ resourceTemplates: filtered.map(formatMcpResourceTemplate) }, null, 2)
            const truncated = yield* truncate.output(content, {}, input.agent)
            const output = {
              title: parsed.server ? `MCP resource templates: ${parsed.server}` : "MCP resource templates",
              metadata: {
                count: filtered.length,
                servers: resourceServers,
                ...(parsed.server ? { server: parsed.server } : {}),
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: MCP_RESOURCE_TOOLS.listTemplates,
                sessionID: ctx.sessionID,
                callID: opts.toolCallId,
                args: approved,
              },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })

    tools[MCP_RESOURCE_TOOLS.read] = tool({
      description:
        "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: {
              type: "string",
              description: "MCP server name exactly as returned by list_mcp_resources.",
            },
            uri: {
              type: "string",
              description: "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
            },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        }),
      ),
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const approved = yield* authorize(MCP_RESOURCE_TOOLS.read, args)
            const parsed = parseReadMcpResourceArgs(approved)
            const ctx = context(MCP_RESOURCE_TOOLS.read, approved, opts)
            const clients = yield* mcp.clients()
            const client = clients[parsed.server]
            if (!client) {
              throw new Error(`MCP server "${parsed.server}" is not connected`)
            }
            if (!client.getServerCapabilities()?.resources) {
              throw new Error(`MCP server "${parsed.server}" does not support resources`)
            }
            yield* plugin.trigger(
              "tool.execute.before",
              { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId },
              { args: approved },
            )
            yield* ctx.ask({
              permission: "read",
              metadata: { server: parsed.server, uri: parsed.uri },
              patterns: [`mcp:${parsed.server}:${parsed.uri}`],
              always: [`mcp:${parsed.server}:*`],
            })

            const content = yield* mcp.readResource(parsed.server, parsed.uri)
            if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)

            const formatted = formatMcpResourceContent(parsed.server, parsed.uri, content)
            const truncated = yield* truncate.output(formatted.text, {}, input.agent)
            const output = {
              title: `MCP resource: ${parsed.uri}`,
              metadata: {
                server: parsed.server,
                uri: parsed.uri,
                contents: formatted.contents,
                attachments: formatted.attachments.length,
                truncated: truncated.truncated,
                ...(truncated.truncated && { outputPath: truncated.outputPath }),
              },
              output: truncated.content,
              attachments: formatted.attachments.map((attachment) => ({
                ...attachment,
                id: PartID.ascending(),
                sessionID: ctx.sessionID,
                messageID: input.processor.message.id,
              })),
            }
            yield* plugin.trigger(
              "tool.execute.after",
              { tool: MCP_RESOURCE_TOOLS.read, sessionID: ctx.sessionID, callID: opts.toolCallId, args: approved },
              output,
            )
            if (opts.abortSignal?.aborted) {
              yield* input.processor.completeToolCall(opts.toolCallId, output)
            }
            return output
          }),
        )
      },
    })
  }

  if (dynamicWorkflow?.filmDelivery) {
    // A local plugin with a colliding display name does not become an editor capability.
    for (const name of Object.keys(tools)) delete tools[name]
  } else if (flags.experimentalCodeMode) return visibleDynamicWorkflowTools(tools, dynamicWorkflow)

  const querySignal = yield* MCPTools.QuerySignal
  for (const [key, entry] of Object.entries(yield* mcp.tools(input.session.id))) {
    if (dynamicWorkflow?.filmDelivery && (!entry.invoke || entry.server !== "computer-control" ||
      key !== "computer-control_" + entry.def.name || !dynamicWorkflowToolAllowed(dynamicWorkflow, key))) continue
    const item = McpCatalog.convertTool(
      entry.def,
      entry.client,
      entry.timeout,
      entry.invoke ? (args, options) => entry.invoke!(args, dynamicWorkflow?.filmDelivery
        ? { sessionID: input.session.id, jianyingExport: true, ask: async () => { throw new Error("The Jianying-only tool cannot request additional permissions.") } }
        : input.session.id, options, entry.server === "computer-control" ? querySignal : undefined) : undefined,
    )
    const execute = item.execute
    if (!execute) continue

    const schema = yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema))
    const transformed = ProviderTransform.schema(input.model, { ...schema, properties: schema.properties ?? {} })
    item.inputSchema = jsonSchema(transformed)
    item.execute = (args, opts) =>
      run.promise(
        Effect.gen(function* () {
          const approved = yield* authorize(key, args)
          const ctx = context(key, approved, opts)
          yield* plugin.trigger(
            "tool.execute.before",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId },
            { args: approved },
          )
          const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
            for (const alias of entry.permissionAliases ?? []) {
              const ruleset = Permission.merge(input.agent.permission, input.session.permission ?? [])
              const denied = (
                dynamicWorkflow ? [input.agent.permission, input.session.permission ?? []] : [ruleset]
              ).some((rules) => {
                const rule = Permission.evaluate(alias, "*", rules)
                return rule.action === "deny" && !Wildcard.match(key, rule.permission)
              })
              if (denied) return yield* Effect.die(new PermissionV1.DeniedError({ ruleset }))
            }
            yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
            return yield* Effect.promise(() => execute(approved, opts))
          }).pipe(
            Effect.withSpan("Tool.execute", {
              attributes: {
                "tool.name": key,
                "tool.call_id": opts.toolCallId,
                "session.id": ctx.sessionID,
                "message.id": input.processor.message.id,
              },
            }),
          )
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args: approved },
            result,
          )

          const textParts: string[] = []
          const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []
          for (const contentItem of result.content) {
            if (contentItem.type === "text") textParts.push(contentItem.text)
            else if (contentItem.type === "image") {
              attachments.push({
                type: "file",
                mime: contentItem.mimeType,
                url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
              })
            } else if (contentItem.type === "resource") {
              const { resource } = contentItem
              if (resource.text) textParts.push(resource.text)
              if (resource.blob) {
                const mime = resource.mimeType ?? "application/octet-stream"
                const size = base64Size(resource.blob)
                if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                  textParts.push(
                    `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
                  )
                  continue
                }
                if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                  textParts.push(
                    `[Binary MCP resource omitted: ${resource.uri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                  )
                  continue
                }
                attachments.push({
                  type: "file",
                  mime,
                  url: `data:${mime};base64,${resource.blob}`,
                  filename: resource.uri,
                })
              }
            }
          }

          const truncated = yield* truncate.output(textParts.join("\n\n"), {}, input.agent)
          const metadata = {
            ...result.metadata,
            truncated: truncated.truncated,
            ...(truncated.truncated && { outputPath: truncated.outputPath }),
          }

          const output = {
            title: "",
            metadata,
            output: truncated.content,
            attachments: attachments.map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
            content: result.content,
          }
          if (opts.abortSignal?.aborted) {
            yield* input.processor.completeToolCall(opts.toolCallId, output)
          }
          return output
        }),
      )
    tools[key] = item
  }

  return visibleDynamicWorkflowTools(tools, dynamicWorkflow)
})

function visibleDynamicWorkflowTools<T>(
  tools: Record<string, T>,
  permission: ReturnType<typeof readDynamicWorkflowSessionPermission>,
) {
  if (!permission) return tools
  return Object.fromEntries(Object.entries(tools).filter(([toolID]) => dynamicWorkflowToolAllowed(permission, toolID)))
}

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return {}
}

function parseListMcpResourcesArgs(value: unknown) {
  const args = toRecord(value)
  return { server: optionalString(args, "server") }
}

function parseReadMcpResourceArgs(value: unknown) {
  const args = toRecord(value)
  return { server: requiredString(args, "server"), uri: requiredString(args, "uri") }
}

function optionalString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredString(args: Record<string, unknown>, key: string) {
  const value = optionalString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function formatMcpResource(resource: MCP.Resource) {
  const result = Object.fromEntries(Object.entries(resource).filter((entry) => entry[0] !== "client"))
  return { ...result, server: resource.client }
}

function formatMcpResourceTemplate(template: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(template).filter((entry) => entry[0] !== "client"))
  return { ...result, server: template.client }
}

function formatMcpResourceContent(server: string, uri: string, content: { contents: unknown }) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(isRecord)
  const text: string[] = []
  const attachments: Omit<SessionV1.FilePart, "id" | "sessionID" | "messageID">[] = []

  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      const size = base64Size(item.blob)
      if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attachments.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${item.blob}`,
        filename: itemUri,
      })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }

  return {
    contents: items.length,
    attachments,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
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

export * as SessionTools from "./tools"
