import type { TuiInput } from "@stodex-ai/tui"
import { Global } from "@stodex-ai/core/global"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Effect } from "effect"
import { preload } from "./preload"

export { preload }

export function run(input: TuiInput) {
  const configDirectory = input.configDirectory ?? Global.make().config
  process.env.STODEX_CONFIG_DIR = configDirectory
  process.env.CLAUDE_CONFIG_DIR = configDirectory
  return Effect.promise(() => preload(configDirectory)).pipe(
    Effect.flatMap((tui) => tui.run({ ...input, configDirectory })),
    Effect.provide(LayerNode.compile(Global.node)),
  )
}
