import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Config } from "@stodex-ai/core/config"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { personalCatalog, personalPluginFolder, type PublishInput } from "@stodex-ai/core/plugin/marketplace"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { PublishPluginTool } from "@stodex-ai/core/tool/publish-plugin"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { executeTool, toolIdentity } from "./lib/tool"

test("the V2 chat tool authorizes the canonical destination and reloads installed contributions in the same location", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const data = path.join(tmp.path, "data")
  await mkdir(project)
  const checked: PermissionV2.AssertInput[] = []
  let denyEdit = true
  const permission = Layer.succeed(PermissionV2.Service, PermissionV2.Service.of({
    assert: (input) => {
      checked.push(input)
      return input.action === "edit" && denyEdit ? Effect.fail(new PermissionV2.BlockedError({ rules: [] })) : Effect.void
    },
    ask: () => Effect.die("unexpected prompt"), reply: () => Effect.die("unexpected reply"),
    get: () => Effect.die("unused"), forSession: () => Effect.die("unused"), list: () => Effect.die("unused"),
  }))
  const layer = AppNodeBuilder.build(LayerNode.group([PublishPluginTool.node, ToolRegistry.toolsNode, ToolRegistry.node, Config.node]), [
    [PermissionV2.node, permission],
    [Global.node, Global.layerWith({ data, config: path.join(tmp.path, "config") })],
    [Location.node, Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(project) }))],
  ])
  await Effect.runPromise(Effect.gen(function* () {
    const tools = yield* ToolRegistry.Service
    const config = yield* Config.Service
    const input = { id: "ｎｏｔｅｓ", name: "Notes", description: "Meeting notes" }
    const prompt = { kind: "prompt" as const, name: "brief", description: "Summarize", content: "Summarize $ARGUMENTS" }
    const call = (id: string, resources: PublishInput["resources"]) => executeTool(tools, {
      ...toolIdentity, sessionID: SessionV2.ID.make("ses_publish_plugin_test"),
      call: { type: "tool-call", id, name: PublishPluginTool.name, input: { ...input, resources } },
    })
    expect((yield* call("denied", [prompt])).type).toBe("error")
    expect(checked.map((check) => check.action)).toEqual(["external_directory", "edit"])
    expect(checked.at(-1)?.resources).toEqual([personalPluginFolder(data, "notes").replaceAll("\\", "/")])
    expect((yield* Effect.promise(() => personalCatalog(data))).items).toHaveLength(0)
    denyEdit = false
    expect(yield* call("approved", [prompt])).toMatchObject({ type: "text", value: expect.stringContaining('"id":"notes"') })
    const [item] = (yield* Effect.promise(() => personalCatalog(data))).items
    expect(item?.id).toBe("notes")
    expect(Config.latest(yield* config.entries(), "commands")?.["notes:brief"]).toBeUndefined()
    yield* Effect.promise(() => Bun.write(path.join(project, "stodex.json"), JSON.stringify({ plugin: [item!.spec] })))
    yield* config.reload!()
    expect(Config.latest(yield* config.entries(), "commands")?.["notes:brief"]?.template).toBe(prompt.content)
    expect((yield* call("extend", [{ kind: "agent", name: "review", description: "Review", content: "Check dates." }])).type).toBe("text")
    expect(Config.latest(yield* config.entries(), "agents")?.["notes:review"]).toMatchObject({ mode: "subagent", system: "Check dates." })
    expect(Config.latest(yield* config.entries(), "commands")?.["notes:brief"]?.template).toBe(prompt.content)
  }).pipe(Effect.provide(layer)))
}, 30_000)
