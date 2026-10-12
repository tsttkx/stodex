import type { TuiInput } from "@stodex-ai/tui"
import { Global } from "@stodex-ai/core/global"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Effect } from "effect"
import { pathToFileURL } from "node:url"
import { cachedWorker } from "./worker-cache"

let pending: Promise<typeof import("@stodex-ai/tui")> | undefined

export async function preload(configDirectory = Global.make().config) {
  // The entrypoint selects the renderer mode before Bun compiles JSX. Never
  // change it here: source fallback must match the process's JSX transform.
  process.env.STODEX_CONFIG_DIR = configDirectory
  process.env.CLAUDE_CONFIG_DIR = configDirectory
  // A process keeps one UI module, including across session navigation. Check
  // the development build once; missing or stale inputs use the current source.
  pending ??= (async () => {
    const cached = process.env.NODE_ENV === "production"
      ? await cachedWorker(new URL("../../../../tui/dist/ink/cache.json", import.meta.url))
      : undefined
    if (cached) return import(pathToFileURL(cached).href) as Promise<typeof import("@stodex-ai/tui")>
    return import("@stodex-ai/tui")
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
