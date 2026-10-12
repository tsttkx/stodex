import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { cachedWorker } from "./tui/worker-cache"

declare const STODEX_SOURCE_CLI: string | undefined

export async function launchCommand(input: { executable?: string; entrypoint?: string; source?: URL } = {}) {
  const executable = input.executable ?? process.execPath
  // Keep Windows hosts' heaps from competing
  // for RAM and expanding the system-drive pagefile before garbage collection.
  const flags = process.platform === "win32" ? ["--smol"] : []
  if ((input.entrypoint ?? process.argv[1])?.includes("$bunfs") || !/(?:bun|node)(?:\.exe)?$/i.test(path.basename(executable))) {
    return [executable]
  }
  const source = input.source ?? (typeof STODEX_SOURCE_CLI === "string"
    ? pathToFileURL(STODEX_SOURCE_CLI)
    : new URL("../cli.ts", import.meta.url))
  const cached = await cachedWorker(new URL("../dist/session-host/cache.json", source))
  // Use the same narrow entry as the executable when a development cache is
  // stale. Loading the interactive CLI here also loads unrelated TUI commands.
  return cached ? [cached] : [executable, "run", ...flags, "--conditions=browser", fileURLToPath(new URL("./cli/session-host-entry.ts", source))]
}
