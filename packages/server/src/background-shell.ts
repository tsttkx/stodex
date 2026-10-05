import { BackgroundJob } from "@opencode-ai/core/background-job"
import { BackgroundShellRegistry } from "@opencode-ai/core/background-shell-registry"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { decodeProcessOutput } from "@opencode-ai/core/util/process-output"
import { InvalidRequestError, UnknownError } from "@opencode-ai/protocol/errors"
import { SessionV2 } from "@opencode-ai/core/session"
import { Effect, Option } from "effect"

// Claude Code LocalShellTask and ShellDetailDialog, adapted to the V2 registry.
// Resolve the registry from SessionLocationMiddleware, never the legacy registry.
export const list = Effect.fn("BackgroundShell.list")(function* (sessionID: SessionV2.ID) {
  const jobs = yield* BackgroundShellRegistry.Service
  return (yield* jobs.list()).filter((job) => owns(job, sessionID)).map((job) => project(job, sessionID))
})

export const backgroundTasks = Effect.fn("BackgroundShell.backgroundTasks")(function* (sessionID: SessionV2.ID) {
  const jobs = yield* BackgroundShellRegistry.Service
  const foreground = (yield* jobs.list()).filter((job) =>
    job.status === "running" && job.metadata?.background !== true && job.metadata?.foregroundOnly !== true &&
    ((job.type === "task" && job.metadata?.parentSessionId === sessionID) ||
      (job.type === "bash" && job.metadata?.sessionID === sessionID)),
  )
  const promoted = yield* Effect.forEach(foreground, (job) => jobs.promote(job.id))
  return promoted.filter((job) => job !== undefined).map((job) => job.id)
})

export const stop = Effect.fn("BackgroundShell.stop")(function* (sessionID: SessionV2.ID, taskID: string) {
  const jobs = yield* BackgroundShellRegistry.Service
  const job = yield* requireShell(sessionID, taskID)
  return project(job.status === "running" ? (yield* jobs.cancel(job.id)) ?? job : job, sessionID)
})

export const output = Effect.fn("BackgroundShell.output")(function* (sessionID: SessionV2.ID, taskID: string) {
  const job = yield* requireShell(sessionID, taskID)
  const filepath = job.metadata?.outputFile
  if (typeof filepath !== "string") return outputTail(job.output ?? job.error ?? "")
  // The HTTP platform can provide a no-op FileSystem. Read through Core's
  // captured host filesystem, the same one used by the tool output store.
  const fs = yield* FSUtil.Service
  return yield* Effect.scoped(Effect.gen(function* () {
    const file = yield* fs.open(filepath, { flag: "r" })
    const bytesTotal = Number((yield* file.stat).size)
    const prefix = Option.getOrElse(yield* file.readAlloc(2), () => new Uint8Array())
    const utf16 = (prefix[0] === 0xff && prefix[1] === 0xfe) || (prefix[0] === 0xfe && prefix[1] === 0xff)
    const start = Math.max(0, bytesTotal - 8192)
    yield* file.seek(utf16 ? start - start % 2 : start, "start")
    const bytes = Option.getOrElse(yield* file.readAlloc(8192), () => new Uint8Array())
    // A byte tail may begin inside a UTF-8 character. Do not mistake that
    // partial character for a GB18030-encoded Windows process stream.
    const boundary = start > 0 ? bytes.findIndex((byte) => byte < 0x80 || byte >= 0xc0) : 0
    return {
      content: utf16
        ? new TextDecoder(prefix[0] === 0xff ? "utf-16le" : "utf-16be").decode(bytes)
        : decodeProcessOutput(bytes.subarray(Math.max(0, boundary))),
      bytesTotal,
    }
  })).pipe(Effect.catch((error) => {
    if (error.reason._tag === "NotFound") return Effect.succeed(outputTail(job.output ?? job.error ?? ""))
    return Effect.fail(new UnknownError({ message: `Unable to read shell output: ${error.message}` }))
  }))
})

function outputTail(text: string) {
  const bytes = Buffer.from(text)
  const tail = bytes.subarray(Math.max(0, bytes.length - 8192))
  const boundary = tail.findIndex((byte) => byte < 0x80 || byte >= 0xc0)
  return { content: tail.subarray(Math.max(0, boundary)).toString("utf8"), bytesTotal: bytes.length }
}

function owns(job: BackgroundJob.Info, sessionID: SessionV2.ID) {
  return (job.type === "bash" || job.type === "monitor") && job.metadata?.sessionID === sessionID && job.metadata?.background === true
}

const requireShell = Effect.fn("BackgroundShell.require")(function* (sessionID: SessionV2.ID, taskID: string) {
  const jobs = yield* BackgroundShellRegistry.Service
  const job = yield* jobs.get(taskID)
  if (job && owns(job, sessionID)) return job
  return yield* new InvalidRequestError({ field: "taskID", message: `Background shell not found: ${taskID}` })
})

function project(job: BackgroundJob.Info, sessionID: SessionV2.ID) {
  return {
    id: job.id,
    sessionID,
    command: typeof job.metadata?.command === "string" ? job.metadata.command : "",
    description: job.title ?? "",
    kind: job.type === "monitor" ? "monitor" as const : "bash" as const,
    status: job.status === "error" ? "failed" as const : job.status === "cancelled" ? "killed" as const : job.status,
    startTime: job.started_at,
    ...(job.completed_at === undefined ? {} : { endTime: job.completed_at }),
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
  }
}

export * as BackgroundShell from "./background-shell"
