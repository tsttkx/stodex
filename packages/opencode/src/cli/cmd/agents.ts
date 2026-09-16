import { Schema } from "effect"
import path from "node:path"
import yargs from "yargs"
import { AgentView } from "@opencode-ai/schema/agent-view"
import { cmd } from "./cmd"

export const AgentsCommand = cmd({
  command: "agents",
  describe: "manage independent background sessions",
  builder: (yargs) =>
    yargs
      .option("json", { type: "boolean", default: false, describe: "print sessions as JSON and exit" })
      .option("all", { type: "boolean", default: false, describe: "include completed sessions in JSON output" })
      .option("cwd", { type: "string", describe: "scope the view to a directory" })
      .option("model", { type: "string", describe: "model for new sessions" })
      .option("agent", { type: "string", describe: "agent for new sessions" })
      .option("permission-mode", {
        type: "string",
        choices: ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"] as const,
      }),
  async handler(args) {
    if (args.json) {
      const { Server } = await import("../../server/server")
      const { ServerAuth } = await import("../../server/auth")
      const response = await Server.Default().app.request("/api/agent-view", { headers: ServerAuth.headers() })
      if (!response.ok) throw new Error(await response.text())
      const rows = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(AgentView.Info) }))(
        await response.json(),
      ).data
      const cwd = args.cwd && path.resolve(args.cwd)
      process.stdout.write(
        JSON.stringify(
          rows.filter((row) => {
            if (!args.all && !row.connected && row.status !== "working" && row.status !== "needs_input") return false
            if (!cwd) return true
            const relative = path.relative(cwd, row.sourceDirectory)
            return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
          }),
        ) + "\n",
      )
      return
    }
    const { TuiThreadCommand } = await import("./tui")
    const forwarded = [
      "--agent-view",
      ...(args.cwd ? [path.resolve(args.cwd)] : []),
      ...(args.model ? ["--model", args.model] : []),
      ...(args.agent ? ["--agent", args.agent] : []),
      ...(args.permissionMode ? ["--permission-mode", args.permissionMode] : []),
    ]
    await yargs(forwarded).command(TuiThreadCommand).exitProcess(false).parse()
  },
})
