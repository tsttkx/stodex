import { plugin } from "bun"
import path from "node:path"
import { readFileSync } from "node:fs"

let spawned = false
const loaded: string[] = []
await plugin({
  name: "real-host-sdk-boundary",
  setup(build) {
    build.onLoad({ filter: /[\\/]node_modules[\\/]effect[\\/]/ }, (args) => {
      if (!spawned) throw new Error("EFFECT_BEFORE_REAL_HOST_SPAWN: " + args.path)
      return { contents: readFileSync(args.path, "utf8"), loader: args.path.endsWith(".ts") ? "ts" : "js" }
    })
    build.onLoad({ filter: /[\\/]sdk[\\/]js[\\/]src[\\/]/ }, async (args) => {
      if (!spawned) throw new Error("SDK_BEFORE_REAL_HOST_SPAWN: " + args.path)
      if (/[\\/]v2[\\/]server\.ts$/.test(args.path)) throw new Error("SDK_SERVER_HELPERS_LOADED")
      loaded.push(args.path)
      const source = await Bun.file(args.path).text()
      if (!/[\\/]v2[\\/]client\.ts$/.test(args.path)) return { contents: source, loader: "ts" }
      // The real authenticated POST already returns the complete new Session.
      // Fail a redundant SDK GET during this cold attachment; still use the
      // real network for creation, catalog, runtime and independent readback.
      const anchor = "return fetch(req)"
      if (source.split(anchor).length !== 2) throw new Error("Review the SDK HTTP boundary")
      return { contents: source.replace(anchor, `if (req.method === "GET" && /^\\/api\\/session\\/ses_[\\w-]+$/.test(new URL(req.url).pathname)) throw new Error("REDUNDANT_FRESH_SESSION_GET"); ${anchor}`), loader: "ts" }
    })
  },
})
const { TuiThreadCommand } = await import("../../../src/cli/cmd/tui")
if (typeof TuiThreadCommand.handler !== "function" || loaded.length)
  throw new Error("Command import crossed the SDK boundary")
const { createTuiStartup } = await import("../../../src/cli/tui/startup")
const startup = createTuiStartup({
  directory: process.cwd(),
  configuration: async () => {
    if (!spawned) throw new Error("CONFIGURATION_BEFORE_REAL_HOST_SPAWN")
    const { TuiConfig } = await import("../../../src/config/tui")
    return TuiConfig.get()
  },
  onSpawn() {
    if (spawned) throw new Error("Duplicate host spawn")
    spawned = true
  },
})
try {
  const connection = await startup.connect()
  await connection.runtime?.pending
  if (!spawned || !loaded.some((file) => /[\\/]v2[\\/]client\.ts$/.test(file)))
    throw new Error("SDK was not loaded after the real host spawned")
  if (!connection.runtime || connection.startupSession?.id !== connection.sessionID)
    throw new Error("Wrong session metadata or missing runtime")
  const catalog = connection.startupCatalog
  if (!catalog || catalog.sessionID !== connection.sessionID || catalog.directory !== connection.directory)
    throw new Error("Missing session-scoped initial catalog")
  const initial = await catalog.take()
  if (!initial || !Array.isArray(initial.data.providers) || catalog.take() !== undefined)
    throw new Error("The initial catalog was not a usable, single-use response from this host")
  const registration = path.join(process.cwd(), "agent-hosts", connection.sessionID + ".json")
  const record = await Bun.file(registration).json()
  if (record.pid === process.pid) throw new Error("Host was not a separate process")
  const response = await fetch(connection.url + "/api/session/" + connection.sessionID, { headers: connection.headers })
  if (!response.ok || (await response.json()).data.id !== connection.sessionID)
    throw new Error("Real host metadata unavailable")
  await startup.stop()
  if (await Bun.file(registration).exists()) throw new Error("Owned registration survived stop")
  let alive = false
  try {
    process.kill(record.pid, 0)
    alive = true
  } catch {}
  if (alive) throw new Error("Owned host survived stop")
  console.log("REAL_HOST_SDK_BOUNDARY_OK")
} finally {
  await startup.stop()
}
// TuiConfig owns a process runtime just as the real CLI does. Its successful
// command exits after host cleanup instead of waiting on that runtime's handles.
process.exit(0)
