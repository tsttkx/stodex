import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { cachedWorker } from "./tui/worker-cache"

declare const OPENCODE_SOURCE_CLI: string | undefined

export async function launchCommand(input: { executable?: string; entrypoint?: string; source?: URL } = {}) {
  const executable = input.executable ?? process.execPath
  if ((input.entrypoint ?? process.argv[1])?.includes("$bunfs") || !/(?:bun|node)(?:\.exe)?$/i.test(path.basename(executable))) {
    return [executable]
  }
  const source = input.source ?? (typeof OPENCODE_SOURCE_CLI === "string"
    ? pathToFileURL(OPENCODE_SOURCE_CLI)
    : new URL("../cli.ts", import.meta.url))
  const cached = await cachedWorker(new URL("../dist/session-host/cache.json", source))
  // Never compile on a user's restore path. A missing or stale development
  // build falls back to the current source, just like the TUI worker cache.
  return cached ? [cached] : [executable, "run", "--conditions=browser", fileURLToPath(source)]
}
