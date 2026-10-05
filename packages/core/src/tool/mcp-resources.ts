export * as ListMcpResourcesTool from "./mcp-resources"
export * as ReadMcpResourceTool from "./mcp-resources"

import { ToolFailure } from "@opencode-ai/llm"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Global } from "../global"
import { FSUtil } from "../fs-util"
import { makeLocationNode } from "../effect/app-node"
import { MCPResource } from "../mcp-resource"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const listName = "ListMcpResourcesTool"
export const listInput = Schema.Struct({ server: Schema.String.pipe(Schema.optional) })
export const listOutput = Schema.Array(
  Schema.Struct({
    uri: Schema.String,
    name: Schema.String,
    description: Schema.String.pipe(Schema.optional),
    server: Schema.String,
  }),
)

export const readName = "ReadMcpResourceTool"
export const readInput = Schema.Struct({ server: Schema.String, uri: Schema.String })
export const readOutput = Schema.Struct({
  contents: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      mimeType: Schema.String.pipe(Schema.optional),
      text: Schema.String.pipe(Schema.optional),
      blobSavedTo: Schema.String.pipe(Schema.optional),
    }),
  ),
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const resources = yield* MCPResource.Service
    const global = yield* Global.Service
    const fs = yield* FSUtil.Service
    yield* tools
      .register({
        [listName]: Tool.make({
          description: "List resources from connected MCP servers.",
          searchHint: "list resources from connected MCP servers",
          shouldDefer: true,
          input: listInput,
          output: listOutput,
          toModelOutput: ({ output }) => [
            { type: "text", text: output.length === 0 ? "No resources found." : JSON.stringify(output) },
          ],
          execute: (input, context) =>
            resources.list(context.sessionID).pipe(
              Effect.flatMap((items) => {
                if (input.server !== undefined && !items.some((item) => item.server === input.server))
                  return Effect.fail(new ToolFailure({ message: `Server "${input.server}" not found.` }))
                return Effect.succeed(
                  items
                    .filter((item) => input.server === undefined || item.server === input.server)
                    .map((item) => ({
                      uri: item.uri,
                      name: item.name,
                      description: item.description,
                      server: item.server,
                    })),
                )
              }),
              Effect.mapError((error) => new ToolFailure({ message: String(error) })),
            ),
        }),
        [readName]: Tool.make({
          description: "Read a specific MCP resource by URI.",
          searchHint: "read a specific MCP resource by URI",
          shouldDefer: true,
          input: readInput,
          output: readOutput,
          toModelOutput: ({ output }) => [{ type: "text", text: JSON.stringify(output) }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const result = yield* resources.read(input.server, input.uri, context.sessionID)
              if (!result)
                return yield* Effect.fail(
                  new ToolFailure({ message: `Resource not found: ${input.server}/${input.uri}` }),
                )
              const contents: ReadonlyArray<Schema.Schema.Type<typeof readOutput>["contents"][number]> =
                yield* Effect.forEach(result.contents, (content) =>
                  Effect.gen(function* () {
                    if ("text" in content) return { uri: content.uri, mimeType: content.mimeType, text: content.text }
                    const blobSavedTo = path.join(global.tmp, `mcp-resource-${randomUUID()}`)
                    yield* fs.writeWithDirs(blobSavedTo, Buffer.from(content.blob, "base64"))
                    return { uri: content.uri, mimeType: content.mimeType, blobSavedTo }
                  }),
                )
              return { contents }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: String(error) }),
              ),
            ),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/mcp-resources",
  layer,
  deps: [ToolRegistry.node, MCPResource.node, Global.node, FSUtil.node],
})
