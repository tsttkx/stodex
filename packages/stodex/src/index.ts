import { InstallationVersion } from "@stodex-ai/core/installation/version"

// Like Claude Code's bootstrap entrypoint, version queries never load the CLI,
// terminal renderer, configuration services or local server.
const args = process.argv.slice(2)
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(InstallationVersion + "\n")
} else if (args.length === 1 && args[0] === "desktop-server") {
  const { runDesktopServer } = await import("./desktop/server")
  await runDesktopServer()
} else if (args.length === 2 && args[0] === "mcp" && args[1] === "computer-control") {
  const { serveComputerControl } = await import("./mcp/computer-control")
  await serveComputerControl()
} else {
  // Bun chooses the JSX transform when the process starts. Changing NODE_ENV
  // inside the UI loader mixes jsxDEV calls with production React after a
  // development cache expires. Start source launches in one consistent mode.
  const mode = process.env.NODE_ENV ?? "production"
  // Bun uses /$bunfs on Unix and B:/~BUN on Windows for compiled entrypoints.
  if (
    !/^(?:[A-Za-z]:)?[\\/](?:\$bunfs|~BUN)[\\/]/.test(import.meta.path) &&
    (process.env.NODE_ENV === undefined || process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH === undefined)
  ) {
    const cache = Bun.fileURLToPath(new URL(`../dist/transpiler/${Bun.version}-${mode}/`, import.meta.url))
    const child = Bun.spawn([process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
      // Bun 1.3 can reuse development JSX from its shared disk cache in a
      // production process. Keep source caches separate by runtime mode.
      env: {
        ...process.env,
        NODE_ENV: mode,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? cache,
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const handlers = signals.map((signal) => {
      const forward = () => child.kill(signal)
      process.on(signal, forward)
      return { signal, forward }
    })
    const code = await child.exited
    for (const handler of handlers) process.off(handler.signal, handler.forward)
    process.exit(code)
  }
  // Native Session hosts reuse this executable. Keep their startup on the
  // dedicated host entry; explicit global CLI flags retain the CLI's parsing.
  await (args[0] === "session-host" &&
  !args.some((arg) =>
    /^(?:--(?:(?:no-)?(?:pure|print-logs|printLogs)|log-level|logLevel|help|version)(?:=|$)|-[hv]$)/.test(arg),
  )
    ? import("./cli/session-host-entry")
    : import("./cli"))
}
