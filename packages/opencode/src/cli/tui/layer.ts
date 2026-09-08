import type { TuiInput } from "@opencode-ai/tui"
import { Global } from "@opencode-ai/core/global"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Effect } from "effect"

export function run(input: TuiInput) {
  const configDirectory = input.configDirectory ?? Global.make().config
  process.env.STODEX_CONFIG_DIR = configDirectory
  process.env.CLAUDE_CONFIG_DIR = configDirectory
  return Effect.promise(() => import("@opencode-ai/tui")).pipe(
    Effect.flatMap((tui) => tui.run({ ...input, configDirectory })),
    Effect.provide(AppNodeBuilder.build(Global.node)),
  )
}
