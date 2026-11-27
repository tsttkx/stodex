import { Effect } from "effect"
import { Tool } from "./tool"
import { assertExternalDirectoryEffect } from "./external-directory"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@stodex-ai/core/global"
import { personalPluginFolder, PublishInput, publishDescription, publishPersonalPlugin } from "@stodex-ai/core/plugin/marketplace"

export const PublishPluginTool = Tool.define("publish_plugin", Effect.succeed({
  description: publishDescription,
  parameters: PublishInput,
  execute: (input: PublishInput, ctx: Tool.Context) => Effect.gen(function* () {
    const data = Global.make().data
    const folder = personalPluginFolder(data, input.id)
    yield* assertExternalDirectoryEffect(ctx, folder, { kind: "directory" })
    yield* ctx.ask({ permission: "edit", patterns: [folder], always: [folder], metadata: { plugin: input.name } })
    const directory = yield* InstanceState.directory
    const item = yield* Effect.promise(() => publishPersonalPlugin(data, directory, input))
    return { title: item.name, metadata: { id: item.id, revision: item.revision }, output: JSON.stringify(item) }
  }),
}))
