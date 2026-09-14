import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AppProcess } from "@opencode-ai/core/process"
import { Snapshot } from "../../src/snapshot"
import { provideInstance, testInstanceStoreLayer, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const observed: {
  gitdir?: string
  staged: string[][]
  checkouts: number
  errors: string[]
  beforeAdd?: () => void
  beforeDrop?: (gitdir: string) => Promise<void>
} = { staged: [], checkouts: 0, errors: [] }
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
          if (command.args.includes("--git-dir") && gitdir?.includes(`${path.sep}snapshot${path.sep}`)) {
            observed.gitdir = gitdir
            if (command.args.includes("add") && typeof options?.stdin === "string") {
              observed.staged.push(options.stdin.split("\0").filter(Boolean))
              observed.beforeAdd?.()
            }
            if (command.args.includes("checkout-index")) observed.checkouts++
            if (command.args.includes("rm") && observed.beforeDrop)
              yield* Effect.promise(() => observed.beforeDrop!(gitdir))
          }
          const result = yield* actual.run(command, options)
          if (result.exitCode !== 0 && result.stderr.length) observed.errors.push(result.stderr.toString())
          return result
        }),
    })
  }),
).pipe(Layer.provide(LayerNode.compile(AppProcess.node)))
const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([Snapshot.node, FSUtil.node]), [[AppProcess.node, processLayer]]),
    testInstanceStoreLayer,
  ),
)

const git = (cwd: string, args: string[]) =>
  Effect.promise(async () => {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`)
    return stdout.trim()
  })
const write = (directory: string, file: string, content: string | Uint8Array) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
    await fs.writeFile(path.join(directory, file), content)
  })
const bytes = (directory: string, files: string[]) =>
  Effect.promise(() => Promise.all(files.map((file) => fs.readFile(path.join(directory, file)))))
const reset = () => {
  observed.gitdir = undefined
  observed.staged = []
  observed.checkouts = 0
  observed.errors = []
  observed.beforeAdd = undefined
  observed.beforeDrop = undefined
}
const requireGitdir = () => {
  if (!observed.gitdir) throw new Error("Snapshot did not expose its real Git directory")
  return observed.gitdir
}

it.instance(
  "snapshot excludes live coordinator databases while keeping user databases and workflow evidence",
  () =>
    Effect.gen(function* () {
      reset()
      const tmp = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      const runtime = [".stodex/local/coordinator.sqlite", "nested/.stodex/local/coordinator.sqlite"]
      if (process.platform === "win32") runtime.push("case/.STODEX/LOCAL/COORDINATOR.SQLITE")
      const databases = yield* Effect.forEach(runtime, (file) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.dirname(path.join(tmp.directory, file)), { recursive: true }))
          const db = new Database(path.join(tmp.directory, file))
          yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
          db.exec("PRAGMA journal_mode=WAL; CREATE TABLE entries (value TEXT); INSERT INTO entries VALUES ('before');")
          yield* write(tmp.directory, `${file}-journal`, "reserved rollback journal")
          return db
        }),
      )
      const sources = [
        "source.txt",
        "coordinator.sqlite",
        "user.sqlite",
        "user.sqlite-wal",
        ".stodex/local/user.sqlite",
        ".stodex/local/coordinator.sqlite.backup",
        ".stodex/local/coordinator.sqlite-wal.bak",
        ".stodex/local/coordinator.sqlite-shm-extra",
        ".stodex/local/coordinator.sqlite-journal.old",
        ".stodex/local/prefix-coordinator.sqlite",
        ".stodex/executions/run/evidence.json",
        ".stodex/workflows/saved.js",
        "nested/.stodex/local/coordinator.sqlite.bak",
        "not.stodex/local/coordinator.sqlite",
      ]
      yield* Effect.forEach(sources, (file) => write(tmp.directory, file, "source before\n"))
      observed.beforeAdd = () => databases.forEach((db) => db.exec("UPDATE entries SET value = 'during snapshot';"))
      const hash = yield* snapshot.track()
      expect(hash).toBeTruthy()
      if (!hash) return
      const captured = (yield* git(tmp.directory, [
        "--git-dir",
        requireGitdir(),
        "ls-tree",
        "-r",
        "--name-only",
        hash,
      ])).split("\n")
      expect(captured.sort()).toEqual(sources.sort())
      expect(observed.errors).toEqual([])
      expect(observed.staged.flat().sort()).toEqual(sources.map((file) => `:(top,literal)${file}`).sort())
      expect(databases.map((db) => db.query("SELECT value FROM entries").get())).toEqual(
        databases.map(() => ({ value: "during snapshot" })),
      )
      yield* write(tmp.directory, "source.txt", "source after\n")
      const patch = yield* snapshot.patch(hash)
      expect(patch.files).toEqual([path.join(tmp.directory, "source.txt").replaceAll("\\", "/")])
    }),
  { git: true },
  30_000,
)

it.instance(
  "snapshot sanitizes seeded and historical indexes across nested projects before restoring or reverting",
  () =>
    Effect.gen(function* () {
      reset()
      const tmp = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      const runtime = [
        ".stodex/local/coordinator.sqlite",
        "frontend/.stodex/local/coordinator.sqlite",
        "backend/.stodex/local/coordinator.sqlite",
      ]
      const sources = [
        "frontend/source.txt",
        "backend/source.txt",
        ".stodex/executions/run/evidence.json",
        "frontend/.stodex/local/coordinator.sqlite.bak",
      ]
      const historicalDatabases = yield* Effect.forEach(runtime, (file) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.mkdir(path.dirname(path.join(tmp.directory, file)), { recursive: true }))
          const db = new Database(path.join(tmp.directory, file))
          yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
          db.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE entries (value TEXT); INSERT INTO entries VALUES ('historical');",
          )
          yield* write(tmp.directory, `${file}-journal`, "historical journal")
          return db
        }),
      )
      yield* Effect.forEach(sources, (file) => write(tmp.directory, file, "historical source\n"))
      yield* git(tmp.directory, ["add", "."])
      const historical = yield* git(tmp.directory, ["write-tree"])
      historicalDatabases.forEach((db) => db.close())
      yield* Effect.forEach(runtime, (file) => Effect.promise(() => fs.rm(path.join(tmp.directory, `${file}-journal`))))
      yield* Effect.gen(function* () {
        const first = yield* snapshot.track()
        expect(first).toBeTruthy()
        if (!first) return
        const gitdir = requireGitdir()
        const tree = (hash: string) => git(tmp.directory, ["--git-dir", gitdir, "ls-tree", "-r", "--name-only", hash])
        expect((yield* tree(first)).split("\n").sort()).toEqual(sources.sort())
        expect(observed.staged).toEqual([])
        // Simulate an unchanged legacy snapshot index, independently of the source-index seed.
        yield* Effect.promise(() => fs.copyFile(path.join(tmp.directory, ".git/index"), path.join(gitdir, "index")))
        expect(yield* snapshot.track()).toBe(first)
        expect(yield* git(tmp.directory, ["write-tree"])).toBe(historical)
        expect(observed.staged).toEqual([])

        const databases = runtime.map((file) => new Database(path.join(tmp.directory, file)))
        yield* Effect.addFinalizer(() => Effect.sync(() => databases.forEach((db) => db.close())))
        databases.forEach((db) => db.exec("PRAGMA journal_mode=WAL; UPDATE entries SET value = 'current';"))
        const protectedFiles = runtime.flatMap((file) => [file, `${file}-wal`, `${file}-shm`, `${file}-journal`])
        yield* Effect.forEach(runtime, (file) => write(tmp.directory, `${file}-journal`, "current journal"))
        const current = yield* bytes(tmp.directory, protectedFiles)
        yield* Effect.forEach(sources, (file) => write(tmp.directory, file, "current source\n"))
        const patch = yield* snapshot.patch(historical)
        expect(patch.files).toEqual(
          sources
            .filter((file) => file.startsWith("frontend/"))
            .sort()
            .map((file) => path.join(tmp.directory, file).replaceAll("\\", "/")),
        )
        const diff = yield* snapshot.diff(historical)
        expect(diff).toContain("b/frontend/source.txt\n")
        for (const file of protectedFiles) expect(diff).not.toContain(`b/${file}\n`)
        const after = yield* snapshot.track()
        expect(after).toBeTruthy()
        if (!after) return
        expect((yield* snapshot.diffFull(historical, after)).map((change) => change.file).sort()).toEqual(
          sources.filter((file) => file.startsWith("frontend/")).sort(),
        )
        yield* snapshot.restore(historical)
        expect(yield* bytes(tmp.directory, protectedFiles)).toEqual(current)
        expect(yield* bytes(tmp.directory, sources)).toEqual(sources.map(() => Buffer.from("historical source\n")))
        expect((yield* git(tmp.directory, ["--git-dir", gitdir, "ls-files"])).split("\n").sort()).toEqual(
          sources.sort(),
        )
        expect(databases.map((db) => db.query("SELECT value FROM entries").get())).toEqual(
          runtime.map(() => ({ value: "current" })),
        )
        // SQLite reads can update SHM read marks; compare each operation with its own current bytes.
        const beforeRevert = yield* bytes(tmp.directory, protectedFiles)

        yield* write(tmp.directory, "frontend/source.txt", "changed again\n")
        yield* write(tmp.directory, "frontend/created.txt", "created after history\n")
        const files = [...protectedFiles, "frontend/source.txt", "frontend/created.txt"].map((file) =>
          path.join(tmp.directory, file),
        )
        if (process.platform === "win32")
          files.push(path.join(tmp.directory, "FRONTEND/.STODEX/LOCAL/COORDINATOR.SQLITE"))
        yield* snapshot.revert([{ hash: historical, files }])
        expect(yield* bytes(tmp.directory, protectedFiles)).toEqual(beforeRevert)
        expect(yield* bytes(tmp.directory, ["frontend/source.txt"])).toEqual([Buffer.from("historical source\n")])
        expect(
          yield* Effect.promise(() =>
            fs.access(path.join(tmp.directory, "frontend/created.txt")).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false)
      }).pipe(provideInstance(path.join(tmp.directory, "frontend")))
    }),
  { git: true },
  45_000,
)

it.instance(
  "snapshot refuses historical checkout and capture when runtime index removal fails",
  () =>
    Effect.gen(function* () {
      reset()
      const tmp = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      yield* write(tmp.directory, ".stodex/local/coordinator.sqlite", "historical runtime")
      yield* write(tmp.directory, "source.txt", "historical source")
      yield* git(tmp.directory, ["add", "."])
      const historical = yield* git(tmp.directory, ["write-tree"])
      yield* snapshot.track()
      yield* write(tmp.directory, ".stodex/local/coordinator.sqlite", "current runtime")
      yield* write(tmp.directory, "source.txt", "current source")
      const lock = path.join(requireGitdir(), "index.lock")
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(lock, { force: true })))
      observed.beforeDrop = () => fs.writeFile(lock, "busy", { flag: "wx" })
      const outcome = yield* Effect.exit(snapshot.restore(historical))
      observed.beforeDrop = undefined
      expect(Exit.isFailure(outcome)).toBe(true)
      if (!Exit.isFailure(outcome)) return
      const error = Option.getOrThrow(Cause.findErrorOption(outcome.cause))
      expect(error).toBeInstanceOf(Snapshot.RestoreError)
      expect(error.snapshot).toBe(historical)
      expect(error.message).toContain("index.lock")
      expect(observed.checkouts).toBe(0)
      expect(observed.errors.some((error) => error.includes("index.lock"))).toBe(true)
      expect(yield* snapshot.track()).toBeUndefined()
      expect(yield* bytes(tmp.directory, [".stodex/local/coordinator.sqlite", "source.txt"])).toEqual([
        Buffer.from("current runtime"),
        Buffer.from("current source"),
      ])
    }),
  { git: true },
  30_000,
)

it.instance(
  "snapshot keeps a stable large index out of staging and preserves tracked large-file updates",
  () =>
    Effect.gen(function* () {
      reset()
      const tmp = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      yield* Effect.forEach(
        Array.from({ length: 2_000 }, (_, i) => `sources/${i}.txt`),
        (file) => write(tmp.directory, file, "stable\n"),
        { concurrency: 16 },
      )
      yield* write(tmp.directory, "large.bin", Buffer.alloc(2 * 1024 * 1024 + 1))
      yield* git(tmp.directory, ["add", "."])
      const before = yield* snapshot.track()
      expect(before).toBeTruthy()
      expect(observed.staged).toEqual([])
      expect(yield* snapshot.track()).toBe(before)
      expect(observed.staged).toEqual([])
      yield* write(tmp.directory, "sources/42.txt", "changed\n")
      yield* write(tmp.directory, "large.bin", Buffer.alloc(2 * 1024 * 1024 + 2))
      yield* write(tmp.directory, "untracked-large.bin", Buffer.alloc(2 * 1024 * 1024 + 1))
      const after = yield* snapshot.track()
      expect(after).toBeTruthy()
      expect(after).not.toBe(before)
      expect(observed.staged).toEqual([[":(top,literal)large.bin", ":(top,literal)sources/42.txt"]])
      expect(observed.errors).toEqual([])
    }),
  { git: true },
  45_000,
)
