import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { MCPResource } from "../src/mcp-resource"
import { SessionSchema } from "../src/session/schema"
import { ToolOutputStore } from "../src/tool-output-store"
import { ReadMcpResourceTool } from "../src/tool/mcp-resources"
import { ToolRegistry } from "../src/tool/registry"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

test("MCP binary resources stay in temporary storage and preserve earlier reads with repeated call IDs", async () => {
  await using directory = await tmpdir()
  const root = path.join(directory.path, "artifacts")
  const payloads = [Buffer.from([0, 255, 42]), Buffer.from("second resource")]
  const owners: Array<string | undefined> = []
  const layer = AppNodeBuilder.build(LayerNode.group([ReadMcpResourceTool.node, ToolRegistry.node]), [
    [Global.node, Global.layerWith({ data: directory.path, state: directory.path, tmp: root })],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    [
      MCPResource.node,
      Layer.succeed(
        MCPResource.Service,
        MCPResource.Service.of({
          list: () => Effect.succeed([]),
          read: (_server, uri, sessionID) =>
            Effect.sync(() => {
              owners.push(sessionID)
              return {
                contents: [
                  { uri, mimeType: "application/octet-stream", blob: payloads[owners.length - 1]!.toString("base64") },
                  { uri: "resource:text", mimeType: "text/plain", text: "Literal $& text" },
                ],
              }
            }),
        }),
      ),
    ],
  ])
  await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      const saved: string[] = []
      for (const sessionID of ["ses_resource_first", "ses_resource_second"]) {
        const settled = yield* settleTool(registry, {
          ...toolIdentity,
          sessionID: SessionSchema.ID.make(sessionID),
          call: {
            type: "tool-call",
            id: "segment/../../escaped",
            name: ReadMcpResourceTool.readName,
            input: { server: "docs", uri: "resource:binary" },
          },
        })
        const output = Schema.decodeUnknownSync(ReadMcpResourceTool.readOutput)(settled.output?.structured)
        expect(output.contents[1]).toEqual({ uri: "resource:text", mimeType: "text/plain", text: "Literal $& text" })
        saved.push(output.contents[0]!.blobSavedTo!)
      }
      expect(owners).toEqual(["ses_resource_first", "ses_resource_second"])
      expect(saved.every((file) => path.dirname(path.resolve(file)) === root)).toBe(true)
      expect(new Set(saved).size).toBe(2)
      for (const [index, file] of saved.entries())
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(file).arrayBuffer()))).toEqual(payloads[index])
      expect(yield* Effect.promise(() => Bun.file(path.join(directory.path, "escaped-0")).exists())).toBe(false)
    }).pipe(Effect.provide(layer)),
  )
}, 30_000)

test("MCP resource storage failures return a tool error", async () => {
  await using directory = await tmpdir()
  const blocked = path.join(directory.path, "blocked")
  await Bun.write(blocked, "Existing file")
  const layer = AppNodeBuilder.build(LayerNode.group([ReadMcpResourceTool.node, ToolRegistry.node]), [
    [Global.node, Global.layerWith({ data: directory.path, state: directory.path, tmp: blocked })],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    [
      MCPResource.node,
      Layer.succeed(
        MCPResource.Service,
        MCPResource.Service.of({
          list: () => Effect.succeed([]),
          read: () => Effect.succeed({ contents: [{ uri: "resource:binary", blob: "AA==" }] }),
        }),
      ),
    ],
  ])
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* ToolRegistry.Service
      return yield* settleTool(registry, {
        ...toolIdentity,
        sessionID: SessionSchema.ID.make("ses_resource_failure"),
        call: {
          type: "tool-call",
          id: "storage-failure",
          name: ReadMcpResourceTool.readName,
          input: { server: "docs", uri: "resource:binary" },
        },
      })
    }).pipe(Effect.provide(layer)),
  )
  expect(result.result).toMatchObject({ type: "error" })
  expect(await Bun.file(blocked).text()).toBe("Existing file")
}, 30_000)
