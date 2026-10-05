import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { SessionHostCommand } from "./cmd/session-host"
import { Heap } from "./heap"
import { InstallationVersion } from "@opencode-ai/core/installation/version"

// This executable is only a cached transport for the existing Session host.
// Keep its command and runtime ownership identical to the source CLI.
process.env.AGENT = "1"
process.env.STODEX = "1"
process.env.STODEX_PID = String(process.pid)
process.env.OPENCODE = "1"
process.env.OPENCODE_PID = String(process.pid)
Heap.start()

try {
  await yargs(hideBin(process.argv)).scriptName("stodex").version(InstallationVersion).command(SessionHostCommand).demandCommand(1).strict().parse()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  process.exit()
}
