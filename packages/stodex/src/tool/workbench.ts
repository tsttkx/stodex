import path from "node:path"
import { Effect } from "effect"
import { Global } from "@stodex-ai/core/global"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import { WorkbenchTools } from "@/workbench/tools"
import { Tool } from "./tool"

export const WorkspaceReadTool = Tool.define(
  "workspace_read",
  Effect.gen(function* () {
    const global = yield* Global.Service
    return {
      description: WorkbenchTools.readDescription,
      parameters: WorkbenchTools.ReadInput,
      execute: (input: typeof WorkbenchTools.ReadInput.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const target = yield* Effect.promise(() => WorkbenchTools.readTarget(global.data, instance.directory, input))
          yield* ctx.ask({
            permission: "read",
            patterns: [WorkbenchTools.itemResource(target.directory, input.id)],
            always: [path.join(WorkbenchTools.itemDirectory(target.directory), "*")],
            metadata: {},
          })
          const result = yield* Effect.promise(() => WorkbenchTools.read(target, input, global.cache))
          return { title: "Workspace", metadata: {}, output: JSON.stringify(result) }
        }),
    }
  }),
)

export const WorkspaceWriteTool = Tool.define(
  "workspace_write",
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const global = yield* Global.Service
    return {
      description: WorkbenchTools.writeDescription,
      parameters: WorkbenchTools.WriteInput,
      execute: (input: typeof WorkbenchTools.WriteInput.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const target = yield* Effect.promise(() => "action" in input
            ? WorkbenchTools.readTarget(global.data, instance.directory, { id: input.id, scope: "library" })
            : WorkbenchTools.writeTarget(global.data, instance.directory, input.data.kind, input.id, input.copyFileToLibrary))
          const source = "action" in input ? undefined : yield* Effect.promise(() => WorkbenchTools.libraryCopySource(instance.directory, input))
          if (source) yield* ctx.ask({
            permission: "read",
            patterns: [source.file],
            always: [source.file],
            metadata: {},
          })
          yield* ctx.ask({
            permission: "edit",
            patterns: [WorkbenchTools.itemResource(target.directory, input.id)],
            always: [path.join(WorkbenchTools.itemDirectory(target.directory), "*")],
            metadata: "action" in input ? { action: input.action } : { title: input.title, kind: input.data.kind },
          })
          const item = yield* Effect.promise(() => "action" in input
            ? WorkbenchTools.updateLibraryTrash(target, input)
            : source
            ? WorkbenchTools.writeLibraryCopy(target, source, input, ctx.sessionID)
            : WorkbenchTools.write(target, input, ctx.sessionID))
          yield* events.publish(FileSystemWatcher.Event.Updated, {
            file: WorkbenchTools.itemResource(target.directory, item.id),
            event: input.id ? "change" : "add",
          }, target.dataDirectory ? { location: { directory: AbsolutePath.make(target.directory) } } : undefined)
          return { title: item.title, metadata: { id: item.id, revision: item.revision }, output: JSON.stringify(item) }
        }),
    }
  }),
)
