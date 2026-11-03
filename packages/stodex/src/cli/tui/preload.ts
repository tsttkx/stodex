import { GlobalPaths } from "@stodex-ai/core/global-paths"
import { pathToFileURL } from "node:url"
import { cachedWorker } from "./worker-cache"

let pending: Promise<typeof import("@stodex-ai/tui")> | undefined

export async function preload(configDirectory = GlobalPaths.make().config) {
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
