import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { Tool as MCPToolDef, CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { JSONSchema7, Tool } from "ai"
import { Effect, Schedule } from "effect"
import { createHash } from "node:crypto"
import { McpRuntime } from "./runtime"

const DEFAULT_TIMEOUT = 30_000
const MAX_LIST_PAGES = 1_000

export async function paginate<T, R extends { nextCursor?: string }>(
  list: (cursor?: string) => Promise<R>,
  items: (result: R) => T[],
) {
  const result: T[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const page = await list(cursor)
    result.push(...items(page))
    if (page.nextCursor === undefined) return result
    if (cursors.has(page.nextCursor)) throw new Error(`MCP list returned duplicate cursor: ${page.nextCursor}`)
    cursors.add(page.nextCursor)
    cursor = page.nextCursor
  }

  throw new Error(`MCP list exceeded ${MAX_LIST_PAGES} pages`)
}

export function defs(client: Client, timeout?: number) {
  return listTools(client, timeout ?? DEFAULT_TIMEOUT).pipe(
    Effect.retry({ times: 2, while: McpRuntime.transient, schedule: Schedule.exponential(1000) }),
    Effect.tapError((error) => Effect.logWarning("MCP tool discovery failed", error)),
    Effect.catch(() => Effect.void),
  )
}

export function convertTool(
  mcpTool: MCPToolDef,
  client: Client,
  timeout?: number,
  invoke?: (args: Record<string, unknown>, options: Parameters<Client["callTool"]>[2]) => Promise<CallToolResult>,
): Tool {
  const { dynamicTool, jsonSchema } = require("../util/ai-tool-helpers") as typeof import("../util/ai-tool-helpers")
  const inputSchema: JSONSchema7 = {
    ...(mcpTool.inputSchema as JSONSchema7),
    type: "object",
    properties: (mcpTool.inputSchema.properties ?? {}) as JSONSchema7["properties"],
    additionalProperties: false,
  }

  return dynamicTool({
    description: mcpTool.description ?? "",
    inputSchema: jsonSchema(inputSchema),
    execute: async (args: unknown, options) => {
      const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js")
      const requestOptions = {
        resetTimeoutOnProgress: true,
        signal: options.abortSignal,
        timeout: McpRuntime.timeouts(timeout).idle,
        maxTotalTimeout: McpRuntime.timeouts(timeout).overall,
        onprogress: () => {},
      }
      const result = invoke
        ? await invoke((args || {}) as Record<string, unknown>, requestOptions)
        : await client.callTool(
            { name: mcpTool.name, arguments: (args || {}) as Record<string, unknown> },
            CallToolResultSchema,
            requestOptions,
          )
      if (result.isError)
        throw new Error(
          result.content
            .flatMap((item) => (item.type === "text" ? [item.text] : []))
            .filter((text) => text.trim())
            .join("\n\n") || "MCP tool returned an error",
        )
      if (result.content.length > 0 || result.structuredContent === undefined || result.structuredContent === null)
        return result
      return {
        ...result,
        content: [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }],
      }
    },
  })
}

export function fetch<T extends { name: string }>(
  clientName: string,
  client: Client,
  list: (client: Client) => Promise<T[]>,
  label: string,
  key?: (item: T) => string,
) {
  return Effect.tryPromise({
    try: () => list(client),
    catch: (error) => error,
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning(`failed to get ${label}`, {
        clientName,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
    Effect.map((items) => {
      const sanitizedClient = sanitize(clientName)
      // Escape both the separator and escape marker so `server:uri` keys remain unambiguous.
      const resourceClient = clientName.replaceAll("%", "%25").replaceAll(":", "%3A")
      return Object.fromEntries(
        items.map((item) => [
          key ? resourceClient + ":" + key(item) : sanitizedClient + ":" + sanitize(item.name),
          { ...item, client: clientName },
        ]),
      )
    }),
    Effect.orElseSucceed(() => undefined),
  )
}

export const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_")

export const toolName = (clientName: string, name: string) => sanitize(clientName) + "_" + sanitize(name)

export const disambiguatedToolName = (server: string, name: string, attempt = 0) =>
  `mcp__${createHash("sha256")
    .update(`${JSON.stringify([server, name])}:${attempt}`)
    .digest("hex")
    .slice(0, 48)}`

export function toolNames(entries: ReadonlyArray<{ server: string; name: string }>) {
  const legacy = entries.map((entry) => toolName(entry.server, entry.name))
  const counts = new Map<string, number>()
  for (const name of legacy) counts.set(name, (counts.get(name) ?? 0) + 1)
  // Keep generated identities out of the legacy namespace, including crafted server/tool names.
  const generated = /^mcp__[a-f0-9]{48}$/
  const reserved = new Set(legacy.filter((name) => !generated.test(name)))
  return entries.map((entry, index) => {
    if (counts.get(legacy[index]!) === 1 && !generated.test(legacy[index]!)) return legacy[index]!
    let attempt = 0
    let name = ""
    do {
      name = disambiguatedToolName(entry.server, entry.name, attempt++)
    } while (reserved.has(name))
    reserved.add(name)
    return name
  })
}

export function prompts(client: Client, timeout?: number) {
  if (!client.getServerCapabilities()?.prompts) return Promise.resolve([])
  return paginate(
    (cursor) =>
      client.listPrompts(cursor === undefined ? undefined : { cursor }, { timeout: timeout ?? DEFAULT_TIMEOUT }),
    (result) => result.prompts,
  )
}

export function resources(client: Client, timeout?: number) {
  if (!client.getServerCapabilities()?.resources) return Promise.resolve([])
  return paginate(
    (cursor) =>
      client.listResources(cursor === undefined ? undefined : { cursor }, { timeout: timeout ?? DEFAULT_TIMEOUT }),
    (result) => result.resources,
  )
}

export function resourceTemplates(client: Client, timeout?: number) {
  if (!client.getServerCapabilities()?.resources) return Promise.resolve([])
  return paginate(
    (cursor) =>
      client.listResourceTemplates(cursor === undefined ? undefined : { cursor }, {
        timeout: timeout ?? DEFAULT_TIMEOUT,
      }),
    (result) => result.resourceTemplates,
  )
}

function listTools(client: Client, timeout: number) {
  return Effect.tryPromise({
    try: () =>
      paginate(
        async (cursor) => {
          const params = cursor === undefined ? undefined : { cursor }
          try {
            return await client.listTools(params, { timeout })
          } catch (error) {
            if (!(error instanceof Error) || !isOutputSchemaValidationError(error)) throw error
            const { ListToolsResultSchema, ToolSchema } = await import("@modelcontextprotocol/sdk/types.js")
            const TolerantListToolsResultSchema = ListToolsResultSchema.extend({
              tools: ToolSchema.omit({ outputSchema: true }).array(),
            })
            return client.request({ method: "tools/list", params }, TolerantListToolsResultSchema, { timeout })
          }
        },
        (result) => result.tools,
      ),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })
}

function isOutputSchemaValidationError(error: Error) {
  return /can't resolve reference|resolves to more than one schema|outputSchema|schema.*reference|reference.*schema/i.test(
    error.message,
  )
}

export * as McpCatalog from "./catalog"
