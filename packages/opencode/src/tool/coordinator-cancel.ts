import { Effect, Option } from "effect"
import type { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { cancelCoordinatorExecution, withCoordinatorProcessLock, type CoordinatorExecution } from "./coordinator-state"

export function stopCoordinatorExecution(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "list" | "cancel">,
  reason?: string,
) {
  // Launch registers its jobs under this same lock. Release before awaiting finalizers,
  // which may need the execution lock themselves.
  return Effect.try({
    try: () => cancelCoordinatorExecution(execution, reason),
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  }).pipe(
    withCoordinatorProcessLock(execution),
    Effect.tap((result) => result.ok ? cancelCoordinatorBackgroundJobs(execution, background) : Effect.void),
  )
}

/** Planning agents are registered before a task graph or coordinator_job row exists. */
export function cancelCoordinatorBackgroundJobs(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "list" | "cancel">,
) {
  if (execution.status !== "cancelling" && execution.status !== "cancelled") return Effect.void
  return background.list().pipe(
    Effect.flatMap((jobs) => Effect.forEach(
      jobs.filter((job) => job.status === "running" && job.metadata?.coordinator_execution === execution.id),
      (job) => Effect.gen(function* () {
        const cancelled = yield* background.cancel(job.id, "user")
        if (cancelled?.status !== "cancelled" || typeof job.metadata?.sessionId !== "string") return
        const sessions = yield* Session.Service
        const session = yield* sessions.get(SessionID.make(job.metadata.sessionId)).pipe(Effect.option)
        if (Option.isNone(session)) return
        const workflow = session.value.metadata?.staticWorkflow
        if (!workflow || typeof workflow !== "object" || Array.isArray(workflow) ||
          !("executionID" in workflow) || workflow.executionID !== execution.id) return
        yield* sessions.setMetadata({
          sessionID: session.value.id,
          metadata: { ...session.value.metadata, staticWorkflow: {
            ...workflow, status: "cancelled", finishedAt: cancelled.completed_at,
          } },
        })
      }),
      { concurrency: "unbounded", discard: true },
    )),
  )
}
