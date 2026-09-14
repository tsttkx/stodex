import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppProcess } from "@opencode-ai/core/process"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AppNodeBuilderV1 } from "../../src/effect/app-node-builder-v1"
import { Snapshot } from "../../src/snapshot"
import { Session } from "../../src/session/session"
import { SessionRevert } from "../../src/session/revert"
import { MessageID, PartID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const observed: {
  fault?: { command: string; inject: (gitdir: string) => Promise<void> }
  failures: { command: string; code: number; stderr: string }[]
  checkouts: number
} = { failures: [], checkouts: 0 }
const processLayer = Layer.effect(
  AppProcess.Service,
  Effect.gen(function* () {
    const actual = yield* AppProcess.Service
    return AppProcess.Service.of({
      ...actual,
      run: (command, options) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || command.command !== "git")
            return yield* actual.run(command, options)
          const gitdir = command.args[command.args.indexOf("--git-dir") + 1]
          const fault = observed.fault
          if (command.args.includes("--git-dir") && gitdir?.includes(`${path.sep}snapshot${path.sep}`)) {
            if (command.args.includes("checkout-index")) observed.checkouts++
            if (fault && command.args.includes(fault.command)) {
              observed.fault = undefined
              yield* Effect.promise(() => fault.inject(gitdir))
            }
          }
          const result = yield* actual.run(command, options)
          if (fault && command.args.includes(fault.command) && result.exitCode !== 0) {
            observed.failures.push({ command: fault.command, code: result.exitCode, stderr: result.stderr.toString() })
          }
          return result
        }),
    })
  }),
).pipe(Layer.provide(LayerNode.compile(AppProcess.node)))
const it = testEffect(
  AppNodeBuilderV1.build(
    LayerNode.group([Session.node, SessionRevert.node, Snapshot.node, SessionProjector.node, CrossSpawnSpawner.node]),
    [[AppProcess.node, processLayer]],
  ),
)

const git = (directory: string, args: string[]) =>
  Effect.promise(async () => {
    const proc = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`)
    return stdout.trim()
  })

const setup = Effect.fn("SnapshotRestoreFailureTest.setup")(function* () {
  const tmp = yield* TestInstance
  const sessions = yield* Session.Service
  const snapshot = yield* Snapshot.Service
  const source = path.join(tmp.directory, "source.txt")
  const runtime = path.join(tmp.directory, ".stodex/local/coordinator.sqlite")
  const original = "source contents before undo\n"
  const current = "source contents after undo\n"
  yield* Effect.promise(async () => {
    await fs.mkdir(path.dirname(runtime), { recursive: true })
    await fs.writeFile(runtime, "historical runtime data")
    await fs.writeFile(source, original)
  })
  yield* git(tmp.directory, ["add", "."])
  const historical = yield* git(tmp.directory, ["write-tree"])
  expect(yield* snapshot.track()).toBeTruthy()
  const session = yield* sessions.create({ title: "snapshot-restore-failure" })
  const user = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    sessionID: session.id,
    role: "user",
    agent: "default",
    model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("unused") },
    time: { created: Date.now() },
  })
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: user.id,
    sessionID: session.id,
    type: "text",
    text: "first source edit",
  })
  const later = yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: user.id,
    sessionID: session.id,
    type: "text",
    text: "later source edit",
  })
  yield* sessions.setRevert({
    sessionID: session.id,
    revert: {
      messageID: user.id,
      partID: later.id,
      snapshot: historical,
      diff: "complete original recovery diff",
    },
    summary: { additions: 7, deletions: 3, files: 1 },
  })
  yield* Effect.promise(async () => {
    await fs.writeFile(source, current)
    await fs.writeFile(runtime, "current runtime data")
  })
  return { source, runtime, original, current, historical, sessionID: session.id, messageID: user.id }
})

for (const scenario of [
  { operation: "unrevert", command: "read-tree", message: "read snapshot tree" },
  { operation: "unrevert", command: "ls-files", message: "inspect snapshot runtime files" },
  { operation: "unrevert", command: "rm", message: "exclude runtime database" },
  { operation: "unrevert", command: "checkout-index", message: "restore snapshot files" },
  { operation: "revert", command: "rm", message: "exclude runtime database" },
] as const) {
  it.instance(
    `${scenario.operation} retains recovery state after a real Git ${scenario.command} failure and permits retry`,
    () =>
      Effect.gen(function* () {
        observed.fault = undefined
        observed.failures = []
        observed.checkouts = 0
        const input = yield* setup()
        const sessions = yield* Session.Service
        const revert = yield* SessionRevert.Service
        const before = yield* sessions.get(input.sessionID)
        const messages = yield* sessions.messages({ sessionID: input.sessionID })
        const cleanup: { repair?: () => Promise<void> } = {}
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            observed.fault = undefined
            await cleanup.repair?.()
          }),
        )
        observed.fault = {
          command: scenario.command,
          inject: async (gitdir) => {
            if (scenario.command === "ls-files" || scenario.command === "checkout-index") {
              const index = path.join(gitdir, "index")
              const contents = await fs.readFile(index)
              cleanup.repair = () => fs.writeFile(index, contents)
              await fs.writeFile(index, "invalid Git index")
              return
            }
            const lock = path.join(gitdir, "index.lock")
            cleanup.repair = () => fs.rm(lock, { force: true })
            await fs.writeFile(lock, "held by restore failure test", { flag: "wx" })
          },
        }
        const run = () =>
          scenario.operation === "unrevert"
            ? revert.unrevert({ sessionID: input.sessionID })
            : revert.revert({ sessionID: input.sessionID, messageID: input.messageID })
        const outcome = yield* Effect.exit(run())
        expect(Exit.isFailure(outcome)).toBe(true)
        if (!Exit.isFailure(outcome)) return
        const error = Option.getOrThrow(Cause.findErrorOption(outcome.cause))
        expect(error).toBeInstanceOf(Snapshot.RestoreError)
        if (!(error instanceof Snapshot.RestoreError)) return
        expect(error.snapshot).toBe(input.historical)
        expect(error.message).toContain(scenario.message)
        expect(observed.failures).toHaveLength(1)
        expect(observed.failures[0]?.command).toBe(scenario.command)
        expect(observed.failures[0]?.stderr.length).toBeGreaterThan(0)
        expect(observed.checkouts).toBe(scenario.command === "checkout-index" ? 1 : 0)
        expect(yield* sessions.get(input.sessionID)).toEqual(before)
        expect(yield* sessions.messages({ sessionID: input.sessionID })).toEqual(messages)
        expect(yield* Effect.promise(() => fs.readFile(input.source, "utf8"))).toBe(input.current)
        expect(yield* Effect.promise(() => fs.readFile(input.runtime, "utf8"))).toBe("current runtime data")

        yield* Effect.promise(async () => {
          await cleanup.repair?.()
          cleanup.repair = undefined
        })
        const restored = yield* run()
        expect(yield* Effect.promise(() => fs.readFile(input.source, "utf8"))).toBe(input.original)
        expect(yield* Effect.promise(() => fs.readFile(input.runtime, "utf8"))).toBe("current runtime data")
        expect(observed.checkouts).toBe(scenario.command === "checkout-index" ? 2 : 1)
        if (scenario.operation === "unrevert") {
          expect(restored.revert).toBeUndefined()
          expect((yield* sessions.get(input.sessionID)).revert).toBeUndefined()
          return
        }
        expect(restored.revert).toEqual({ messageID: input.messageID, snapshot: input.historical, diff: "" })
        expect(restored.revert).not.toEqual(before.revert)
        expect((yield* sessions.get(input.sessionID)).revert).toEqual(restored.revert)
      }),
    { git: true },
    30_000,
  )
}
