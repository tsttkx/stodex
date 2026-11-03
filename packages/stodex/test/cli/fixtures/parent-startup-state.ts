import { writeFileSync } from "node:fs"
import path from "node:path"
import type { TuiInput } from "@stodex-ai/tui"

export namespace ParentStartupState {
  export let spawned = false
  const report: { events: string[]; pid?: number; sessionID?: string; hostID?: string; code?: number } = { events: [] }

  export function spawn() {
    if (spawned) throw new Error("Duplicate startup host spawn")
    spawned = true
    report.events.push("spawn")
  }

  export function configuration() {
    if (!spawned) throw new Error("CONFIGURATION_BEFORE_REAL_CLI_HOST_SPAWN")
    report.events.push("configuration")
  }

  export function preload() {
    if (!spawned) throw new Error("RENDERER_BEFORE_REAL_CLI_HOST_SPAWN")
    report.events.push("preload")
  }

  export async function render(input: TuiInput) {
    if (!spawned || !input.startup) throw new Error("Real CLI did not use ordinary startup")
    if (input.config?.theme !== "tokyonight" || input.config.scroll_speed !== 3)
      throw new Error("CLI did not pass its real migrated configuration")
    const connection = await input.startup.connect()
    await connection.runtime?.pending
    if (!connection.runtime || connection.startupSession?.id !== connection.sessionID)
      throw new Error("Real CLI startup was not usable")
    const record = await Bun.file(path.join(process.cwd(), "agent-hosts", connection.sessionID + ".json")).json()
    if (record.pid === process.pid) throw new Error("CLI did not spawn an independent host")
    report.pid = record.pid
    report.sessionID = connection.sessionID
    report.hostID = record.hostID
    const response = await fetch(connection.url + "/api/session/" + connection.sessionID, { headers: connection.headers })
    if (!response.ok || (await response.json()).data.id !== connection.sessionID) throw new Error("Real session unavailable")
    report.events.push("render")
  }

  process.once("exit", (code) => {
    report.code = code
    writeFileSync(path.join(process.cwd(), "parent-startup-report.json"), JSON.stringify(report))
  })
}
