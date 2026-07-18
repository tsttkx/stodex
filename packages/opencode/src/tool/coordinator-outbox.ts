import { BackgroundJob } from "@/background/job"
import { Effect } from "effect"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import {
  claimCoordinatorOutbox,
  completeCoordinatorOutbox,
  failCoordinatorOutbox,
  type CoordinatorExecution,
  type CoordinatorOutboxInput,
} from "./coordinator-state"
import type { CoordinatorMainNotifier } from "./coordinator-main-notifier"

const INLINE_KINDS = ["cancel_job", "publish_file", "cleanup_scratch"] as const

export function drainCoordinatorOutbox(
  execution: CoordinatorExecution,
  background: Pick<BackgroundJob.Interface, "cancel">,
  ownerID = `inline-${process.pid}`,
  notifier?: CoordinatorMainNotifier.Interface,
) {
  return Effect.gen(function* () {
    for (const record of claimCoordinatorOutbox(execution, ownerID, 30_000, notifier ? undefined : INLINE_KINDS)) {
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
  if (payload.kind === "cleanup_scratch") {
    return Effect.sync(() => {
      const expected = path.join(
        execution.directory,
        "artifacts",
        payload.task_id,
        "attempts",
        payload.artifact_revision,
        "scratch",
      )
      if (path.resolve(payload.path) !== path.resolve(expected))
        throw new Error("Scratch cleanup path identity mismatch")
      if (!contains(execution.directory, expected)) throw new Error("Scratch cleanup escaped its execution")
      if (!fs.existsSync(expected)) return
      assertPlainTree(expected)
      fs.rmSync(expected, { recursive: true, force: true })
    })
  }
  if (payload.kind === "publish_file") {
    return Effect.sync(() => (payload.copy ? projectFile(execution, payload) : publishFile(execution, payload)))
  }
  if (!notifier) return Effect.fail(new Error("Main notification requires the Reactor notifier"))
  return notifier.notify(payload)
}

function publishFile(
  execution: CoordinatorExecution,
  payload: Extract<CoordinatorOutboxInput, { kind: "publish_file" }>,
) {
  if (payload.copy) return projectFile(execution, payload)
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

/**
 * 复制型投影：把过闸产物同步到项目工作区（持续可见，多次 attempt 多次覆盖更新），沙箱源文件保留为审计。
 * 目标必须在项目内且不在 .stodex；attempt 提交后源文件不可变，哈希校验保证不投影被篡改内容。
 */
function projectFile(
  execution: CoordinatorExecution,
  payload: Extract<CoordinatorOutboxInput, { kind: "publish_file" }>,
) {
  const project = path.resolve(execution.project_directory)
  if (!contains(execution.directory, payload.source)) throw new Error("Projection source escaped its execution")
  if (!contains(project, payload.target)) throw new Error("Projection target escaped the project")
  if (contains(path.join(project, ".stodex"), payload.target)) throw new Error("Projection target may not be inside .stodex")
  const sourceHash = fileHash(payload.source)
  if (sourceHash !== payload.expected_sha256) throw new Error(`Projection source hash mismatch for ${payload.source}`)
  if (fs.existsSync(payload.target)) {
    if (fs.lstatSync(payload.target).isSymbolicLink()) throw new Error("Projection target may not be a symbolic link")
    if (fileHash(payload.target) === payload.expected_sha256) return
  }
  fs.mkdirSync(path.dirname(payload.target), { recursive: true })
  fs.copyFileSync(payload.source, payload.target)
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
