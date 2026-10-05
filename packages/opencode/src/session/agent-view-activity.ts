export * as AgentViewActivity from "./agent-view-activity"

import path from "node:path"
import { statSync } from "node:fs"
import { Context, Effect, Layer, Schedule } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { BackgroundJob } from "@/background/job"
import { openCoordinatorDatabase } from "#coordinator-database"

export const node = (jobs: Context.Service.Shape<typeof BackgroundJob.ExistingJobs>) =>
  makeGlobalNode({
    service: AgentView.Activity,
    deps: [],
    layer: Layer.succeed(AgentView.Activity, {
      read: Effect.fn("AgentViewActivity.read")(function* (input) {
        if (input.connected && input.descendants) {
          const descendants = input.descendants
          const running = (yield* jobs.list()).find(
            (job) =>
              job.status === "running" &&
              [job.metadata?.sessionID, job.metadata?.sessionId, job.metadata?.parentSessionId].some(
                (id) => typeof id === "string" && descendants.has(id),
              ),
          )
          if (running)
            return {
              status: "working" as const,
              preview: running.metadata?.coordinator_execution
                ? "Static Workflow is running"
                : "Background task is running",
            }
        }
        const statuses = yield* Effect.try({
          try: () => readStaticStatuses(input.directory, input.sessionID),
          catch: (cause) => cause,
        }).pipe(
          // Opening a WAL reader can briefly race with another process closing/checkpointing it.
          // Yield between attempts instead of blocking the host's event loop with busy_timeout.
          Effect.retry({
            times: 4,
            schedule: Schedule.exponential("25 millis"),
            while: (cause) =>
              typeof cause === "object" && cause !== null && "code" in cause &&
              typeof cause.code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(cause.code),
          }),
          Effect.mapError((cause) => new AgentView.Error({
            message: `Could not read Static Workflow status for ${input.sessionID}: ${cause instanceof Error ? cause.message : String(cause)}`,
          })),
        )
        if (statuses.some((status) => ["active", "pausing", "cancelling"].includes(status)))
          return {
            status: input.connected ? ("working" as const) : ("idle" as const),
            preview: input.connected
              ? "Static Workflow is running"
              : "Static Workflow is unfinished; its host is unavailable",
          }
        if (statuses.includes("paused"))
          return {
            status: "idle" as const,
            preview: input.connected
              ? "Static Workflow is paused"
              : "Static Workflow is paused; its host is unavailable",
          }
      }),
    }),
  })

function readStaticStatuses(directory: string, sessionID: string) {
  const filename = path.join(directory, ".stodex", "local", "coordinator.sqlite")
  if (!statSync(filename, { throwIfNoEntry: false })) return []
  // Agent View polls frequently: never migrate, create, or write the coordinator database.
  const database = openCoordinatorDatabase(filename, { readonly: true })
  try {
    const tables = new Set(
      database
        .statement("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all<{ name: string }>()
        .map((row) => row.name),
    )
    const bindings = ["coordinator_session_binding", "coordinator_session_execution_history"].filter((table) =>
      tables.has(table),
    )
    const ownership = bindings.map(
      (table) => `EXISTS (SELECT 1 FROM ${table} b WHERE b.execution_id = e.id AND b.session_id = ?)`,
    )
    return database
      .statement(
        `SELECT e.status FROM coordinator_execution e WHERE e.root_session_id = ?${ownership.length ? ` OR ${ownership.join(" OR ")}` : ""}`,
      )
      .all<{ status: string }>(sessionID, ...bindings.map(() => sessionID))
      .map((row) => row.status)
  } finally {
    database.close()
  }
}
