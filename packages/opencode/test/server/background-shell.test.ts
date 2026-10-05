import { expect } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { BackgroundShellRegistry } from "@opencode-ai/core/background-shell-registry"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundShell } from "@opencode-ai/server/background-shell"
import { Session } from "@opencode-ai/schema/session"
import { Deferred, Effect, FileSystem, Layer } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(NodeFileSystem.layer, LayerNode.compile(FSUtil.node), BackgroundShellRegistry.layer.pipe(Layer.provideMerge(Layer.effect(BackgroundJob.Service, BackgroundJob.make)))))
const sessionID = Session.ID.make("ses_shell_owner")
const otherID = Session.ID.make("ses_other_owner")

it.live("Ctrl+B promotes only this session's foreground tasks once without restarting or cancelling them", () => Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const gate = yield* Deferred.make<void>()
  const notified = yield* Deferred.make<void>()
  const finished: string[] = []
  const promoted: string[] = []
  const candidates = [
    { id: "shell", type: "bash" as const, metadata: { sessionID, background: false } },
    { id: "agent", type: "task" as const, metadata: { parentSessionId: sessionID, background: false } },
    { id: "foreign-shell", type: "bash" as const, metadata: { sessionID: otherID, background: false } },
    { id: "foreign-agent", type: "task" as const, metadata: { parentSessionId: otherID, background: false } },
    { id: "protected-agent", type: "task" as const, metadata: { parentSessionId: sessionID, foregroundOnly: true, background: false } },
    { id: "existing-background", type: "task" as const, metadata: { parentSessionId: sessionID, background: true } },
  ]
  for (const item of candidates) yield* jobs.start({ ...item,
    onPromote: Effect.sync(() => { promoted.push(item.id) }),
    onComplete: () => Effect.sync(() => { finished.push(item.id) }).pipe(
      Effect.andThen(Effect.suspend(() => finished.length === candidates.length ? Deferred.succeed(notified, undefined) : Effect.void)),
    ),
    run: Deferred.await(gate).pipe(Effect.as({ output: item.id })),
  })
  expect(yield* BackgroundShell.backgroundTasks(sessionID)).toEqual(["shell", "agent"])
  expect(yield* BackgroundShell.backgroundTasks(sessionID)).toEqual([])
  expect(promoted).toEqual(["shell", "agent"])
  expect(finished).toEqual([])
  expect((yield* jobs.list()).every(job => job.status === "running")).toBe(true)
  for (const item of candidates.slice(2, 5)) expect((yield* jobs.get(item.id))?.metadata?.background).toBe(false)
  yield* Deferred.succeed(gate, undefined)
  for (const item of candidates) yield* jobs.wait({ id: item.id })
  yield* Deferred.await(notified).pipe(Effect.timeout("5 seconds"))
  expect(finished.sort()).toEqual(candidates.map(item => item.id).sort())
  expect(yield* BackgroundShell.backgroundTasks(sessionID)).toEqual([])
}))

it.live("shell list uses the real registry and excludes foreground jobs and other sessions", () => Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const background = yield* jobs.start({ type: "bash", metadata: { sessionID, background: true, command: "watch logs" }, run: Effect.never })
  const foreground = yield* jobs.start({ type: "bash", metadata: { sessionID, background: false }, run: Effect.never })
  yield* jobs.start({ type: "bash", metadata: { sessionID: otherID, background: true }, run: Effect.never })
  yield* jobs.start({ type: "task", metadata: { sessionID, background: true }, run: Effect.never })
  expect((yield* BackgroundShell.list(sessionID)).map((task) => task.id)).toEqual([background.id])
  expect(yield* BackgroundShell.stop(otherID, background.id).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidRequestError" })
  expect(yield* BackgroundShell.output(otherID, background.id).pipe(Effect.flip)).toMatchObject({ _tag: "InvalidRequestError" })
  expect((yield* jobs.get(background.id))?.status).toBe("running")
  yield* jobs.promote(foreground.id)
  expect((yield* BackgroundShell.list(sessionID)).map((task) => task.id)).toEqual([background.id, foreground.id])
}))

it.live("stopping one shell cancels only that job, reports killed, and notifies once", () => Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const notifications: BackgroundJob.Info[] = []
  const done = yield* Deferred.make<void>()
  const job = yield* jobs.start({
    type: "bash", metadata: { sessionID, background: true }, run: Effect.never,
    onComplete: (info) => Effect.sync(() => { notifications.push(info) }).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid),
  })
  const foreground = yield* jobs.start({ type: "bash", metadata: { sessionID, background: false }, run: Effect.never })
  expect(yield* BackgroundShell.stop(sessionID, job.id)).toMatchObject({ id: job.id, status: "killed" })
  yield* Deferred.await(done)
  yield* BackgroundShell.stop(sessionID, job.id)
  expect(notifications).toHaveLength(1)
  expect((yield* jobs.get(foreground.id))?.status).toBe("running")
}))

it.live("shell details retain real exit codes and bounded UTF-8 and PowerShell output tails", () => Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  for (const encoding of ["utf8", "utf16le"] as const) {
    const text = "旧日志\n".repeat(10_000) + "最终输出：成功\n"
    const data = encoding === "utf16le" ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, encoding)]) : Buffer.from(text)
    const filepath = `${directory}/${encoding}.output`
    yield* fs.writeFile(filepath, data)
    const job = yield* jobs.start({
      type: "bash", metadata: { sessionID, background: true, outputFile: filepath },
      run: Effect.succeed({ output: "preview", exitCode: 7, failed: true }),
    })
    yield* jobs.wait({ id: job.id, timeout: 1000 })
    const output = yield* BackgroundShell.output(sessionID, job.id)
    expect(output.content).toContain("最终输出：成功")
    expect(output.content.length).toBeLessThanOrEqual(8192)
    expect(output.bytesTotal).toBe(data.length)
    expect((yield* BackgroundShell.list(sessionID)).find((item) => item.id === job.id)).toMatchObject({ status: "failed", exitCode: 7 })
  }
}))

it.live("missing shell output before the first write uses the official empty state", () => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const jobs = yield* BackgroundJob.Service
  const directory = yield* fs.makeTempDirectoryScoped()
  const job = yield* jobs.start({ type: "bash", metadata: { sessionID, background: true, outputFile: `${directory}/not-written` }, run: Effect.never })
  expect(yield* BackgroundShell.output(sessionID, job.id)).toEqual({ content: "", bytesTotal: 0 })
}))

it.live("HTTP platform's no-op filesystem cannot hide a short real shell output file", () => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const jobs = yield* BackgroundJob.Service
  const directory = yield* fs.makeTempDirectoryScoped()
  const filepath = `${directory}/running-output`
  yield* fs.writeFileString(filepath, "shell-ready\r\n")
  const job = yield* jobs.start({ type: "bash", metadata: { sessionID, background: true, outputFile: filepath }, run: Effect.never })
  expect(yield* BackgroundShell.output(sessionID, job.id).pipe(Effect.provide(FileSystem.layerNoop({})))).toEqual({
    content: "shell-ready\r\n", bytesTotal: 13,
  })
}))

it.live("an unavailable output file keeps the fallback bounded at a UTF-8 character boundary", () => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const jobs = yield* BackgroundJob.Service
  const directory = yield* fs.makeTempDirectoryScoped()
  const text = "日志内容".repeat(10_000) + "最终输出"
  for (const outputFile of [undefined, `${directory}/not-written`]) {
    const job = yield* jobs.start({
      type: "bash", metadata: { sessionID, background: true, ...(outputFile ? { outputFile } : {}) },
      run: Effect.succeed({ output: text, exitCode: 0 }),
    })
    yield* jobs.wait({ id: job.id, timeout: 1000 })
    const output = yield* BackgroundShell.output(sessionID, job.id)
    expect(output.content).toEndWith("最终输出")
    expect(output.content).not.toContain("\ufffd")
    expect(Buffer.byteLength(output.content)).toBeLessThanOrEqual(8192)
    expect(output.bytesTotal).toBe(Buffer.byteLength(text))
  }
}))
