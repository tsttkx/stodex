import type { TuiInput } from "@opencode-ai/tui"
import { Global } from "@opencode-ai/core/global"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { pathToFileURL } from "node:url"
import { cachedWorker } from "./worker-cache"

let pending: Promise<typeof import("@opencode-ai/tui")> | undefined

export async function preload(configDirectory = Global.make().config) {
  process.env.STODEX_CONFIG_DIR = configDirectory
  process.env.CLAUDE_CONFIG_DIR = configDirectory
  // A process keeps one UI module, including across session navigation. Check
  // the development build once; missing or stale inputs use the current source.
  pending ??= (async () => {
    const cached = await cachedWorker(new URL("../../../../tui/dist/ink/cache.json", import.meta.url))
    if (cached) return import(pathToFileURL(cached).href) as Promise<typeof import("@opencode-ai/tui")>
    return import("@opencode-ai/tui")
  })()
  return pending
}

export function run(input: TuiInput) {
  const configDirectory = input.configDirectory ?? Global.make().config
  process.env.STODEX_CONFIG_DIR = configDirectory
  process.env.CLAUDE_CONFIG_DIR = configDirectory
  return Effect.promise(() => preload(configDirectory)).pipe(
    Effect.flatMap((tui) => tui.run({ ...input, configDirectory })),
    Effect.provide(LayerNode.compile(Global.node)),
  )
}
