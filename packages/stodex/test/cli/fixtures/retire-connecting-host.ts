import path from "node:path"
import { FlockAsync } from "@stodex-ai/core/util/flock-async"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"
import { SessionHostControl } from "../../../src/cli/session-host-control"

const [, , directory, id, hostID] = process.argv
const sessionID = SessionIDValue.make(id!)
const control = SessionHostControl.manager({ stateDirectory: directory })
await Bun.write(path.join(directory!, "contender-ready"), "")
await Bun.stdin.text()
// Prove the other process currently owns the actual Session admission lock.
const obtained = await FlockAsync.acquire(`agent-host:${sessionID.toLowerCase()}`, {
  dir: path.join(directory!, "agent-hosts", "locks"), timeoutMs: 40,
}).then(async (lock) => { await lock.release(); return true }, (error: unknown) => {
  if (!(error instanceof Error) || !error.message.toLowerCase().includes("timed out")) throw error
  return false
})
if (obtained) throw new Error("Connecting process did not hold the Session lock")
await Bun.write(path.join(directory!, "contender-blocked"), "")
await control.stopIfUnattached(sessionID, hostID!)
