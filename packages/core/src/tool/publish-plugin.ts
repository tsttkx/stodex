export * as PublishPluginTool from "./publish-plugin"

import { Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node"
import { Global } from "../global"
import { Location } from "../location"
import { LocationMutation } from "../location-mutation"
import { PermissionV2 } from "../permission"
import { AgentV2 } from "../agent"
import { CommandV2 } from "../command"
import { SkillV2 } from "../skill"
import { Config } from "../config"
import { Listing, onPersonalPluginEdit, personalPluginFolder, PublishInput, publishDescription, publishPersonalPlugin } from "../plugin/marketplace"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"
import path from "node:path"

export const name = "publish_plugin"
const layer = Layer.effectDiscard(Effect.gen(function* () {
  const tools = yield* Tools.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const mutation = yield* LocationMutation.Service
  const permission = yield* PermissionV2.Service
  const config = yield* Config.Service
  const agents = yield* AgentV2.Service
  const commands = yield* CommandV2.Service
  const skills = yield* SkillV2.Service
  yield* onPersonalPluginEdit(global.data, (id) => Effect.gen(function* () {
    const file = path.join(personalPluginFolder(global.data, id), "package.json")
    if (!(yield* config.entries()).some((entry) => entry.type === "document" && entry.path === file)) return
    if (config.reload) yield* config.reload()
    yield* Effect.all([commands.reload(), skills.reload(), agents.reload()], { concurrency: "unbounded" })
  }))
  yield* tools.register({
    [name]: Tool.withPermission(Tool.make({
      description: publishDescription,
      searchHint: "create publish extend personal marketplace plugin skill slash prompt subagent 创建插件 技能 提示词 子智能体 插件广场",
      input: PublishInput,
      output: Schema.Struct({ ...Listing.fields, changed: Schema.Boolean }),
      toModelOutput: ({ output }) => [{ type: "text", text: JSON.stringify(output) }],
      execute: (input, context) => Effect.gen(function* () {
        const folder = yield* Effect.try({ try: () => personalPluginFolder(global.data, input.id), catch: (error) => Tool.executionFailure(error, "Invalid plugin ID") })
        const target = yield* mutation.resolve({ path: folder, kind: "directory" })
        const source = { type: "tool" as const, messageID: context.assistantMessageID, callID: context.toolCallID }
        if (target.externalDirectory) yield* permission.assert({
          ...LocationMutation.externalDirectoryPermission(target.externalDirectory), sessionID: context.sessionID, agent: context.agent, source,
        })
        yield* permission.assert({
          action: "edit", resources: [target.resource], save: [target.resource], sessionID: context.sessionID, agent: context.agent, source,
        })
        return yield* Effect.tryPromise({ try: () => publishPersonalPlugin(global.data, location.directory, input), catch: (error) => Tool.executionFailure(error, "Could not publish plugin") })
      }).pipe(Effect.mapError((error) => Tool.executionFailure(error, "Could not publish plugin"))),
    }), "edit"),
  }).pipe(Effect.orDie)
}))

export const node = makeLocationNode({ name: "tool/publish-plugin", layer,
  deps: [ToolRegistry.node, Global.node, Location.node, LocationMutation.node, PermissionV2.node, Config.node, AgentV2.node, CommandV2.node, SkillV2.node] })
