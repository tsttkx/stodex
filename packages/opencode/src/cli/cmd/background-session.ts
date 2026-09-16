import { Effect, Schema } from "effect"
import { Session } from "@opencode-ai/schema/session"
import { AgentView } from "@opencode-ai/schema/agent-view"
import { PermissionModeRules } from "@opencode-ai/schema/permission-mode"
import { cmd } from "./cmd"

export const BackgroundSessionCommand = cmd({
  command: "$0 [prompt]",
  describe: "start an independent background session",
  builder: (yargs) =>
    yargs
      .positional("prompt", { type: "string" })
      .option("bg", { type: "boolean", alias: "background" })
      .option("resume", {
        type: "string",
        alias: ["r", "session"],
        describe: "resume a complete Session ID, or copy a named/latest session",
      })
      .option("continue", { type: "boolean", alias: "c", describe: "copy the most recent session in this directory" })
      .option("fork-session", { type: "boolean", describe: "explicitly copy the selected session" })
      .option("name", { type: "string" })
      .option("worktree", {
        type: "string",
        alias: "w",
        describe: "enter an isolated Git worktree before the first prompt",
      })
      .option("model", { type: "string", alias: "m" })
      .option("agent", { type: "string" })
      .option("print", { type: "boolean", alias: "p" })
      .option("permission-mode", {
        type: "string",
        choices: ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"] as const,
      }),
  async handler(args) {
    if (args.print) throw new Error("--bg cannot be combined with -p or --print")
    const continuing = args.resume !== undefined || args.continue === true || args.forkSession === true
    if (!continuing && !args.prompt?.trim()) throw new Error("--bg requires a task prompt")
    if (args.resume !== undefined && args.continue) throw new Error("Choose either --resume or --continue")
    const split = args.model?.indexOf("/")
    if (args.model && (!split || split < 0 || split === args.model.length - 1))
      throw new Error("--model must use provider/model")
    const { Server } = await import("../../server/server")
    const { ServerAuth } = await import("../../server/auth")
    const app = Server.Default().app
    const headers = { ...ServerAuth.headers(), "Content-Type": "application/json" }
    const request = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
      const response = await app.request(route, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(await response.text())
      return response
    }
    const model = args.model ? { providerID: args.model.slice(0, split), id: args.model.slice(split! + 1) } : undefined
    const session = await (async () => {
      if (!continuing && args.worktree === undefined)
        return Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(
          await (
            await request("/api/agent-view", {
              directory: process.cwd(),
              prompt: args.prompt,
              title: args.name,
              agent: args.agent,
              permissionMode: args.permissionMode,
              model,
            })
          ).json(),
        ).data
      const fullID =
        typeof args.resume === "string" && /^ses_[a-zA-Z0-9_-]+$/.test(args.resume) ? args.resume : undefined
      const original = !continuing
        ? Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
            await (
              await request("/api/session", {
                title: args.name,
                agent: args.agent,
                model,
                location: { directory: process.cwd() },
              })
            ).json(),
          ).data
        : fullID
          ? Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
              await (await request(`/api/session/${fullID}`)).json(),
            ).data
          : await (async () => {
              const rows: Session.Info[] = []
              let route = `/api/session?directory=${encodeURIComponent(process.cwd())}&order=desc&limit=100`
              while (route) {
                const page = Schema.decodeUnknownSync(
                  Schema.Struct({
                    data: Schema.Array(Session.Info),
                    cursor: Schema.Struct({ next: Schema.optional(Schema.String) }),
                  }),
                )(await (await request(route)).json())
                rows.push(
                  ...page.data.filter(
                    (row) =>
                      !row.parentID &&
                      row.metadata?.staticWorkflow === undefined &&
                      row.metadata?.dynamicWorkflow === undefined,
                  ),
                )
                if (!args.resume && rows.length) break
                route = page.cursor.next ? `/api/session?cursor=${encodeURIComponent(page.cursor.next)}` : ""
              }
              if (!args.resume) {
                if (!rows[0]) throw new Error("No previous session exists in this directory")
                return rows[0]
              }
              const matches = rows.filter((row) => row.title === args.resume)
              if (matches.length !== 1)
                throw new Error(
                  matches.length
                    ? "The session name is ambiguous; use its full Session ID"
                    : "No session matches that name",
                )
              return matches[0]!
            })()
      if (
        original.parentID ||
        original.metadata?.staticWorkflow !== undefined ||
        original.metadata?.dynamicWorkflow !== undefined
      )
        throw new Error("Background resume requires an independent conversation")
      const copied = continuing && (!fullID || args.forkSession === true)
      const selected = copied
        ? Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(
            await (
              await request(`/api/agent-view/${original.id}/fork`, {
                title: args.name,
              })
            ).json(),
          ).data
        : { sessionID: original.id, directory: original.location.directory }
      if (copied && !args.forkSession)
        process.stderr.write(`Created background copy ${selected.sessionID} from ${original.id}.\n`)
      const { SessionHost } = await import("../session-host")
      const host = await Effect.runPromise(
        SessionHost.manager().ensure({ sessionID: selected.sessionID, directory: selected.directory }),
      )
      const send = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
        const response = await fetch(`${host.url}${route}`, {
          method,
          headers: { ...host.headers, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        if (!response.ok) throw new Error(await response.text())
        return response
      }
      if (args.permissionMode || args.name) {
        const { ClaudePermissionUpdate } = await import("@opencode-ai/core/permission/claude-update")
        const saved = Schema.decodeUnknownSync(
          Schema.Struct({
            metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
            permission: Schema.optional(
              Schema.Array(
                Schema.Struct({
                  permission: Schema.String,
                  pattern: Schema.String,
                  action: Schema.Literals(["allow", "deny", "ask"]),
                  origin: Schema.optional(Schema.Literals(["explicit", "mode"])),
                }),
              ),
            ),
          }),
        )(await (await send(`/session/${selected.sessionID}`)).json())
        const mode = args.permissionMode
        const generated =
          mode === "auto" || mode === "default" || mode === "acceptEdits"
            ? PermissionModeRules.autoRules.map((rule) => ({
                permission: rule.action,
                pattern: rule.resource,
                action: mode === "default" && rule.action === "edit" ? ("ask" as const) : rule.effect,
                origin: "mode" as const,
              }))
            : ClaudePermissionUpdate.modeRules(mode).map((rule) => ({ ...rule, origin: "mode" as const }))
        const explicit = (saved.permission ?? []).filter((rule) => rule.origin !== "mode")
        await send(
          `/session/${selected.sessionID}`,
          {
            ...(args.name ? { title: args.name } : {}),
            ...(mode
              ? {
                  metadata: { ...saved.metadata, permissionMode: mode },
                  permission: mode === "plan" ? [...explicit, ...generated] : [...generated, ...explicit],
                }
              : {}),
          },
          "PATCH",
        )
      }
      if (args.agent) await send(`/api/session/${selected.sessionID}/agent`, { agent: args.agent })
      if (model) await send(`/api/session/${selected.sessionID}/model`, { model })
      if (args.worktree !== undefined)
        await send(`/api/session/${selected.sessionID}/worktree/enter`, {
          ...(args.worktree ? { name: args.worktree } : {}),
        })
      await send(`/api/session/${selected.sessionID}/runtime/open`, {})
      const retained = Schema.decodeUnknownSync(Schema.Struct({ data: AgentView.Info }))(
        await (await send(`/api/agent-view/${selected.sessionID}/background`, {})).json(),
      ).data
      if (args.prompt?.trim())
        await send(`/api/session/${selected.sessionID}/prompt`, { prompt: { text: args.prompt } })
      return retained
    })()
    process.stdout.write(
      `Backgrounded ${session.sessionID}${args.name ? ` · ${args.name}` : ""}\n  stodex agents\n  stodex --session ${session.sessionID}\n`,
    )
  },
})
