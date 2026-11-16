import { InstallationVersion } from "@stodex-ai/core/installation/version"

const args = process.argv.slice(2)
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(InstallationVersion + "\n")
} else if (args.length === 1 && args[0] === "desktop-server") {
  const { runDesktopServer } = await import("./server")
  await runDesktopServer()
} else if (args[0] === "session-host") {
  await import("../cli/session-host-entry")
} else if (args.length === 2 && args[0] === "mcp" && args[1] === "computer-control") {
  const { serveComputerControl } = await import("../mcp/computer-control")
  await serveComputerControl()
} else {
  throw new Error("Unsupported desktop backend command")
}
