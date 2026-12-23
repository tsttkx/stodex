import { Effect, Layer } from "effect"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { ExperienceExtraction } from "@stodex-ai/core/session/runner/experience-extraction"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { saveAutoExperience } from "./auto-experience"
import { sharedPath } from "./shared"
import { WorkbenchTools } from "./tools"

export function make(data: string, directory: string, events?: EventV2.Interface) {
  return ExperienceExtraction.Service.of({
    save: (draft) =>
      Effect.gen(function* () {
        const item = yield* Effect.promise(() => saveAutoExperience(data, { ...draft, directory }))
        if (!item || !events) return
        const root = sharedPath(data)
        yield* events.publish(
          FileSystemWatcher.Event.Updated,
          {
            file: WorkbenchTools.itemResource(root, item.id),
            event: item.createdAt === item.updatedAt ? "add" : "change",
          },
          { location: { directory: AbsolutePath.make(root) } },
        )
      }),
  })
}

const layer = Layer.effect(
  ExperienceExtraction.Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const location = yield* Location.Service
    const events = yield* EventV2.Service
    return make(global.data, location.project.directory, events)
  }),
)

export const node = makeLocationNode({
  service: ExperienceExtraction.Service,
  layer,
  deps: [Global.node, Location.node, EventV2.node],
})

export * as WorkbenchExperience from "./experience-extraction"
