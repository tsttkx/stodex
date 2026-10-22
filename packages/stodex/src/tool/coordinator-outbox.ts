import { BackgroundJob } from "@/background/job"
import { Effect } from "effect"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import {
  claimCoordinatorOutbox,
  completeCoordinatorOutbox,
  failCoordinatorOutbox,
  getCoordinatorExecution,
  type CoordinatorExecution,
  type CoordinatorOutboxInput,
} from "./coordinator-state"
import type { CoordinatorMainNotifier } from "./coordinator-main-notifier"
import { renderTaskNotification, type TaskNotificationStatus } from "@/session/task-notification"

const INLINE_KINDS = ["cancel_job", "publish_file", "cleanup_scratch", "sync_manifest"] as const
const MAIN_NOTIFICATION_KINDS = ["notify_main"] as const

export function drainCoordinatorOutbox(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "cancel">,
  ownerID = `inline-${process.pid}`,
) {
  return drainCoordinatorOutboxKinds(execution, background, ownerID, INLINE_KINDS)
}

export function drainCoordinatorMainOutbox(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "cancel">,
  notifier: CoordinatorMainNotifier.Interface,
  ownerID = `notifier-${process.pid}`,
) {
  return drainCoordinatorOutboxKinds(execution, background, ownerID, MAIN_NOTIFICATION_KINDS, notifier)
}

function drainCoordinatorOutboxKinds(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "cancel">,
  ownerID: string,
  kinds: ReadonlyArray<CoordinatorOutboxInput["kind"]>,
  notifier?: CoordinatorMainNotifier.Interface,
) {
  return Effect.gen(function* () {
    for (const record of claimCoordinatorOutbox(execution, ownerID, 30_000, kinds)) {
      yield* executeOutbox(execution, background, record.payload, notifier).pipe(
        Effect.tap(() => Effect.sync(() => completeCoordinatorOutbox(execution, record, ownerID))),
        Effect.tapCause((cause) =>
          Effect.sync(() => failCoordinatorOutbox(execution, record.id, String(cause), ownerID)),
        ),
        Effect.catchCause((cause) => Effect.logWarning("coordinator outbox action failed", { cause, id: record.id })),
      )
    }
  })
}

function executeOutbox(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "cancel">,
  payload: CoordinatorOutboxInput,
  notifier?: CoordinatorMainNotifier.Interface,
) {
  if (payload.kind === "cancel_job") return background.cancel(payload.job_id).pipe(Effect.asVoid)
  if (payload.kind === "sync_manifest") return Effect.sync(() => syncExecutionManifest(execution))
  if (payload.kind === "cleanup_scratch") {
    return Effect.sync(() => {
      const expected = path.join(execution.directory, "artifacts", payload.task_id, "scratch")
      if (path.resolve(payload.path) !== path.resolve(expected))
        throw new Error("Scratch cleanup path identity mismatch")
      if (!contains(execution.directory, expected)) throw new Error("Scratch cleanup escaped its execution")
      if (!fs.existsSync(expected)) return
      assertPlainTree(expected)
      fs.rmSync(expected, { recursive: true, force: true })
    })
  }
  if (payload.kind === "publish_file") {
    return Effect.sync(() => publishFile(execution, payload))
  }
  // Old outbox rows can arrive after a terminal commit. A phase observation
  // must not tell Main the execution is still running after it has ended.
  if (/:phase:\d+:completed$/.test(payload.notification_id) &&
    ["completed", "cancelled", "failed"].includes(getCoordinatorExecution(execution.project_directory, execution.id)?.status ?? ""))
    return Effect.void
  if (!notifier) return Effect.fail(new Error("Main notification requires the Reactor notifier"))
  const status: TaskNotificationStatus = payload.status === "cancelled" ? "killed" : payload.status
  const name = execution.label ?? "Static Workflow"
  const summary =
    payload.summary ??
    (payload.notification_id === `${execution.id}:completed`
      ? `Workflow "${name}" execution completed; see the report for verification results and unresolved findings`
      : payload.notification_id === `${execution.id}:planning:started`
        ? `Workflow "${name}" started in the background`
        : payload.status === "cancelled"
          ? `Workflow "${name}" was stopped`
          : payload.status === "paused"
            ? `Workflow "${name}" was paused`
            : payload.status === "warning"
              ? `Workflow "${name}" reported a non-blocking advisory`
              : `Workflow "${name}" reported ${payload.status}`)
  return notifier
    .notify({
      ...payload,
      text: renderTaskNotification({
        taskID: execution.id,
        taskType: "local_workflow",
        status,
        summary,
        result: payload.text,
      }),
    })
    .pipe(Effect.timeout("5 seconds"))
}

function syncExecutionManifest(execution: CoordinatorExecution) {
  const current = getCoordinatorExecution(execution.project_directory, execution.id)
  if (!current) throw new Error(`Coordinator execution ${execution.id} no longer exists`)
  const manifest = path.join(current.directory, "manifest.json")
  const snapshot = JSON.parse(fs.readFileSync(manifest, "utf-8")) as Record<string, unknown>
  const temporary = `${manifest}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(
    temporary,
    JSON.stringify(
      {
        ...snapshot,
        status: current.status,
        max_concurrency: current.max_concurrency,
        status_source: "coordinator.sqlite",
        status_updated_at: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf-8",
  )
  fs.renameSync(temporary, manifest)
}

function publishFile(
  execution: CoordinatorExecution,
  payload: Extract<CoordinatorOutboxInput, { kind: "publish_file" }>,
) {
  if (!contains(execution.directory, payload.source) || !contains(execution.directory, payload.target)) {
    throw new Error("Outbox publish path escaped its execution")
  }
  const sourceHash = fileHash(payload.source)
  const targetHash = fileHash(payload.target)
  if (targetHash === payload.expected_sha256) {
    if (sourceHash === payload.expected_sha256) fs.unlinkSync(payload.source)
    return
  }
  if (sourceHash !== payload.expected_sha256) throw new Error(`Outbox source hash mismatch for ${payload.source}`)
  if (fs.lstatSync(payload.source).isSymbolicLink()) throw new Error("Outbox source may not be a symbolic link")
  fs.mkdirSync(path.dirname(payload.target), { recursive: true })
  fs.renameSync(payload.source, payload.target)
}

function fileHash(file: string) {
  if (!fs.existsSync(file)) return undefined
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function assertPlainTree(directory: string) {
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("Scratch cleanup rejects symbolic links")
  fs.readdirSync(directory, { withFileTypes: true }).forEach((entry) => {
    const target = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error("Scratch cleanup rejects symbolic links")
    if (entry.isDirectory()) assertPlainTree(target)
  })
}

function contains(parent: string, target: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(target))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
