import { InstallationVersion } from "@opencode-ai/core/installation/version"

// Like Claude Code's bootstrap entrypoint, version queries never load the CLI,
// terminal renderer, configuration services or local server.
const args = process.argv.slice(2)
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(InstallationVersion + "\n")
} else {
  await import("./cli")
}
