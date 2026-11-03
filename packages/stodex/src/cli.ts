import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { UI } from "./cli/ui-output"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { TuiThreadCommand } from "./cli/cmd/tui"
import { EOL } from "os"
import { errorMessage } from "./util/error"
import { Heap } from "./cli/heap"

const args = hideBin(process.argv)

function show(out: string) {
  const text = out.trimStart()
  if (!text.startsWith("stodex ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text + EOL)
    return
  }
  process.stderr.write(out)
}

const cli = yargs(args)
  .parserConfiguration({ "populate--": true })
  .scriptName("stodex")
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
  })
  .middleware(async (opts) => {
    if (opts.printLogs) process.env.STODEX_PRINT_LOGS = "1"
    if (opts.logLevel) process.env.STODEX_LOG_LEVEL = opts.logLevel
    if (opts.pure) {
      process.env.STODEX_PURE = "1"
    }

    Heap.start()

    process.env.AGENT = "1"
    process.env.STODEX = "1"
    process.env.STODEX_PID = String(process.pid)
    process.env.STODEX = "1"
    process.env.STODEX_PID = String(process.pid)
  })
  .usage("")
  .completion("completion", "generate shell completion script")
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp(show)
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

// Interactive flags and project paths do not need the management commands.
// Keep their complete registration for help, completion and subcommand calls.
const full = args.some((arg) =>
  [
    "-h",
    "--help",
    "completion",
    "--get-yargs-completions",
    "acp",
    "mcp",
    "attach",
    "run",
    "generate",
    "debug",
    "console",
    "agent",
    "agents",
    "upgrade",
    "uninstall",
    "serve",
    "web",
    "models",
    "stats",
    "export",
    "import",
    "github",
    "pr",
    "session",
    "plugin",
    "plug",
    "db",
  ].includes(arg),
)
if (args[0] === "session-host") {
  const { SessionHostCommand } = await import("./cli/cmd/session-host")
  cli.command(SessionHostCommand)
}
const background = args.includes("--bg") || args.includes("--background")
if (background) {
  const { BackgroundSessionCommand } = await import("./cli/cmd/background-session")
  cli.command(BackgroundSessionCommand)
}
if (!full && !background && args[0] !== "session-host") cli.command(TuiThreadCommand)
if (full && !background) {
  const { RunCommand } = await import("./cli/cmd/run")
  const { GenerateCommand } = await import("./cli/cmd/generate")
  const { ConsoleCommand } = await import("./cli/cmd/account")
  const { AgentCommand } = await import("./cli/cmd/agent")
  const { AgentsCommand } = await import("./cli/cmd/agents")
  const { UpgradeCommand } = await import("./cli/cmd/upgrade")
  const { UninstallCommand } = await import("./cli/cmd/uninstall")
  const { ModelsCommand } = await import("./cli/cmd/models")
  const { ServeCommand } = await import("./cli/cmd/serve")
  const { DebugCommand } = await import("./cli/cmd/debug")
  const { StatsCommand } = await import("./cli/cmd/stats")
  const { McpCommand } = await import("./cli/cmd/mcp")
  const { GithubCommand } = await import("./cli/cmd/github")
  const { ExportCommand } = await import("./cli/cmd/export")
  const { ImportCommand } = await import("./cli/cmd/import")
  const { AttachCommand } = await import("./cli/cmd/attach")
  const { AcpCommand } = await import("./cli/cmd/acp")
  const { WebCommand } = await import("./cli/cmd/web")
  const { PrCommand } = await import("./cli/cmd/pr")
  const { SessionCommand } = await import("./cli/cmd/session")
  const { DbCommand } = await import("./cli/cmd/db")
  const { PluginCommand } = await import("./cli/cmd/plug")
  cli
    .command(AcpCommand)
    .command(McpCommand)
    .command(TuiThreadCommand)
    .command(AttachCommand)
    .command(RunCommand)
    .command(GenerateCommand)
    .command(DebugCommand)
    .command(ConsoleCommand)
    .command(AgentCommand)
    .command(AgentsCommand)
    .command(UpgradeCommand)
    .command(UninstallCommand)
    .command(ServeCommand)
    .command(WebCommand)
    .command(ModelsCommand)
    .command(StatsCommand)
    .command(ExportCommand)
    .command(ImportCommand)
    .command(GithubCommand)
    .command(PrCommand)
    .command(SessionCommand)
    .command(PluginCommand)
    .command(DbCommand)
}

try {
  if (args.includes("-h") || args.includes("--help")) {
    await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
      if (err) throw err
      if (!out) return
      show(out)
    })
  } else {
    await cli.parse()
  }
} catch (e) {
  const { FormatError } = await import("./cli/error")
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode ||= 1
} finally {
  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Explicitly exit to avoid any hanging subprocesses.
  process.exit()
}
