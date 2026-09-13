import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { AppProcess } from "@opencode-ai/core/process"
import { Snapshot } from "../../src/snapshot"
import { testInstanceStoreLayer, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

for (const transient of ["sqlite", "source", "locked", "repeated"] as const) {
  const race: {
    beforeAdd?: (gitDirectory: string) => Promise<void>
    attempts: number
    errors: string[]
    lockPath?: string
  } = { attempts: 0, errors: [] }
  const processLayer = Layer.effect(
    AppProcess.Service,
    Effect.gen(function* () {
      const actual = yield* AppProcess.Service
      return AppProcess.Service.of({
        ...actual,
        run: (command, options) =>
          Effect.gen(function* () {
            const adding =
              command._tag === "StandardCommand" &&
              command.command === "git" &&
              command.args.includes("add") &&
              typeof options?.stdin === "string" &&
              options.stdin.includes(":(top,literal)")
            const beforeAdd = race.beforeAdd
            if (adding && beforeAdd) {
              race.attempts++
              const gitDirectory = command.args[command.args.indexOf("--git-dir") + 1]
              if (!gitDirectory) throw new Error("Missing snapshot Git directory")
              yield* Effect.promise(() => beforeAdd(gitDirectory))
            }
            const result = yield* actual.run(command, options)
            if (adding && race.beforeAdd && result.exitCode !== 0) race.errors.push(result.stderr.toString())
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

  const name =
    transient === "locked"
      ? "snapshot does not retry an unrelated Git index lock failure"
      : transient === "repeated"
        ? "snapshot retries missing paths only once under continued file churn"
        : `snapshot retries a disappearing untracked ${transient} file without losing source edits or tracked deletions`
  it.instance(
    name,
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const snapshot = yield* Snapshot.Service
        const source = path.join(tmp.directory, "source.txt")
        const deleted = path.join(tmp.directory, "deleted.txt")
        const ordinarySqlite = path.join(tmp.directory, "user-data.sqlite")
        const ignored = path.join(tmp.directory, "ignored.txt")
        const large = path.join(tmp.directory, "large.bin")
        const transientPath = path.join(
          tmp.directory,
          transient === "sqlite" ? ".stodex/local/coordinator.sqlite" : "temporary source.txt",
        )
        const laterTransient = path.join(tmp.directory, "second temporary source.txt")
        const late = path.join(tmp.directory, "arrived-after-enumeration.txt")
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            if (race.lockPath) await fs.rm(race.lockPath, { force: true })
          }),
        )
        yield* Effect.promise(async () => {
          await fs.writeFile(source, "before\n")
          await fs.writeFile(deleted, "tracked before\n")
          await fs.writeFile(path.join(tmp.directory, ".gitignore"), "ignored.txt\n")
        })
        const before = yield* snapshot.track()
        expect(before).toBeTruthy()
        if (!before) return
        yield* Effect.promise(async () => {
          await fs.writeFile(source, "after\n")
          await fs.rm(deleted)
          await fs.writeFile(ordinarySqlite, "user source data\n")
          await fs.writeFile(ignored, "ignored content\n")
          await fs.writeFile(large, Buffer.alloc(2 * 1024 * 1024 + 1))
          await fs.mkdir(path.dirname(transientPath), { recursive: true })
        })
        const database = transient === "sqlite" ? new Database(transientPath) : undefined
        if (database) {
          database.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE entries (value TEXT); INSERT INTO entries VALUES ('entry');",
          )
          expect(yield* Effect.promise(() => fs.access(`${transientPath}-shm`).then(() => true))).toBe(true)
          expect(yield* Effect.promise(() => fs.access(`${transientPath}-wal`).then(() => true))).toBe(true)
          yield* Effect.addFinalizer(() => Effect.sync(() => database.close()))
        }
        if (!database) yield* Effect.promise(() => fs.writeFile(transientPath, "temporary\n"))
        if (transient === "repeated") yield* Effect.promise(() => fs.writeFile(laterTransient, "temporary again\n"))
        race.beforeAdd = async (gitDirectory) => {
          await fs.writeFile(late, "created after the allowed candidate set\n")
          if (transient === "locked") {
            race.lockPath = path.join(gitDirectory, "index.lock")
            await fs.writeFile(race.lockPath, "busy", { flag: "wx" })
            return
          }
          if (database) {
            database.close()
            return
          }
          await fs.rm(transient === "repeated" && race.attempts === 2 ? laterTransient : transientPath, { force: true })
        }
        const after = yield* snapshot.track()
        if (transient === "locked" || transient === "repeated") {
          expect(race.attempts).toBe(transient === "locked" ? 1 : 2)
          expect(race.errors).toHaveLength(race.attempts)
          expect(
            race.errors.every((error) =>
              transient === "locked" ? error.includes("index.lock") : error.includes("did not match any files"),
            ),
          ).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(source, "utf8"))).toBe("after\n")
          return
        }
        expect(after).toBeTruthy()
        expect(after).not.toBe(before)
        expect(race.errors).toHaveLength(1)
        expect(race.attempts).toBe(2)
        race.beforeAdd = undefined
        if (!after) return
        const changes = yield* snapshot.diffFull(before, after)
        expect(changes).toContainEqual(expect.objectContaining({ file: "source.txt", status: "modified" }))
        expect(changes.find((change) => change.file === "source.txt")?.patch).toContain("-before\n+after\n")
        expect(changes).toContainEqual(expect.objectContaining({ file: "deleted.txt", status: "deleted" }))
        expect(changes).toContainEqual(expect.objectContaining({ file: "user-data.sqlite", status: "added" }))
        expect(
          changes.some(
            (change) =>
              change.file === "ignored.txt" ||
              change.file === "large.bin" ||
              change.file === "arrived-after-enumeration.txt",
          ),
        ).toBe(false)
        expect(
          changes.some(
            (change) =>
              change.file?.endsWith("-shm") || change.file?.endsWith("-wal") || change.file === "temporary source.txt",
          ),
        ).toBe(false)
        if (database)
          expect(changes).toContainEqual(
            expect.objectContaining({ file: ".stodex/local/coordinator.sqlite", status: "added" }),
          )
      }),
    { git: true },
    30_000,
  )
}
