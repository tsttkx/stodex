export * as AgentMemory from "./agent"

import { Effect, Schema } from "effect"
import path from "node:path"
import type { AgentV2 } from "../agent"
import { Config } from "../config"
import type { FSUtil } from "../fs-util"
import type { Global } from "../global"
import type { Location } from "../location"
import { SystemContext } from "../system-context/index"
import { MemoryPaths } from "./paths"
import { MemoryPrompt } from "./prompt"

export const heading = "# Persistent Agent Memory"

export const load = Effect.fn("AgentMemory.load")(function* (input: {
  agent: AgentV2.Selection
  config: Config.Interface
  fs: FSUtil.Interface
  global: Global.Interface
  location: Location.Interface
}) {
  const scope = input.agent.info?.memory
  if (!scope || !MemoryPaths.enabled(Config.latest(yield* input.config.entries(), "autoMemoryEnabled")))
    return SystemContext.empty
  const directory = MemoryPaths.agent({
    config: input.global.config,
    directory: input.location.directory,
    project: input.location.project.directory,
    name: input.agent.id,
    scope,
  })
  return SystemContext.make({
    key: SystemContext.Key.make("core/agent-memory"),
    codec: Schema.toCodecJson(Schema.String),
    load: Effect.gen(function* () {
      yield* input.fs.ensureDir(directory)
      const content = yield* input.fs.readFileStringSafe(path.join(directory, MemoryPaths.ENTRYPOINT_NAME))
      const scopeNote =
        scope === "user"
          ? "- Since this memory is user-scope, keep learnings general since they apply across all projects"
          : scope === "project"
            ? "- Since this memory is project-scope and shared with your team via version control, tailor your memories to this project"
            : "- Since this memory is local-scope (not checked into version control), tailor your memories to this project and machine"
      return [
        ...MemoryPrompt.buildMemoryLines(
          "Persistent Agent Memory",
          directory,
          MemoryPrompt.extraGuidelines([scopeNote]),
          false,
          path.join(input.global.data, "session-transcripts"),
        ),
        "## MEMORY.md",
        "",
        content?.trim()
          ? MemoryPrompt.truncateEntrypointContent(content).content
          : "Your MEMORY.md is currently empty. When you save new memories, they will appear here.",
      ].join("\n")
    }).pipe(Effect.catch(() => Effect.succeed(SystemContext.unavailable))),
    baseline: (value) => value,
    update: (_previous, value) => value,
    removed: () => "Persistent Agent Memory is disabled for this agent.",
  })
})

export function isPrompt(text: string) {
  return text.startsWith(heading + "\n")
}
