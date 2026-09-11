export * as SystemContextBuiltIns from "./builtins"

import { makeLocationNode } from "../effect/app-node"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Location } from "../location"
import { SystemContext } from "./index"
import { InstructionContext } from "../instruction-context"
import { SystemContextRegistry } from "./registry"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { ConfigDirectory } from "../config/directory"
import { Flag } from "../flag/flag"
import path from "node:path"

const builtIns = Layer.effectDiscard(
  Effect.gen(function* () {
    const location = yield* Location.Service
    const global = yield* Global.Service
    const registry = yield* SystemContextRegistry.Service
    const environment = [
      "<env>",
      "  Application: Stodex",
      `  Working directory: ${location.directory}`,
      `  Workspace root folder: ${location.project.directory}`,
      `  Is directory a git repo: ${location.vcs?.type === "git" ? "yes" : "no"}`,
      `  Platform: ${process.platform}`,
      `  Stodex global config directory: ${global.config}`,
      `  Stodex project config directory: ${path.join(location.directory, ConfigDirectory.primary)}`,
      "  Stodex config filenames: stodex.json or stodex.jsonc (also supported at the project root)",
      `  Stodex config file override: ${Flag.STODEX_CONFIG ?? Flag.OPENCODE_CONFIG ?? "none"}`,
      "  Project MCP configuration: .mcp.json in the working directory and its parent directories",
      "  Stodex settings and permissions: settings.json and settings.local.json in the Stodex configuration directories",
      "  Use these Stodex configuration locations when giving configuration advice. Other applications' config files are not Stodex defaults.",
      "  In replies, refer to Workflows and subagents by their existing names, titles or labels. Internal run, execution, session and agent IDs are for tool control, not display names; show them only when the user asks for identifiers or diagnostics.",
      "</env>",
    ].join("\n")
    const context = SystemContext.combine([
      SystemContext.make({
        key: SystemContext.Key.make("core/environment"),
        codec: Schema.toCodecJson(Schema.String),
        load: Effect.succeed(environment),
        baseline: (environment) =>
          ["Here is some useful information about the environment you are running in:", environment].join("\n"),
        update: (_previous, environment) => ["The environment you are running in is now:", environment].join("\n"),
      }),
      SystemContext.make({
        key: SystemContext.Key.make("core/date"),
        codec: Schema.toCodecJson(Schema.String),
        load: DateTime.nowAsDate.pipe(Effect.map((date) => date.toDateString())),
        baseline: (date) => `Today's date: ${date}`,
        update: (_previous, date) => `Today's date is now: ${date}`,
      }),
    ])

    yield* registry.register({ key: SystemContext.Key.make("core/builtins"), load: Effect.succeed(context) })
  }),
)

export const node = makeLocationNode({
  name: "system-context-builtins",
  layer: builtIns,
  deps: [Location.node, SystemContextRegistry.node, InstructionContext.node, FSUtil.node, Global.node],
})
