import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Git } from "@opencode-ai/core/git"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { SnapshotFiles } from "@opencode-ai/core/snapshot-files"
import { Hash } from "@opencode-ai/core/util/hash"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const fixture = () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    )
    const project = path.join(tmp.path, "project")
    const directory = path.join(project, "scope")
    const runtime = [
      ".stodex/local/coordinator.sqlite",
      "scope/.stodex/local/coordinator.sqlite",
      "sibling/.stodex/local/coordinator.sqlite",
    ]
    if (process.platform === "win32") runtime.push("case/.STODEX/LOCAL/COORDINATOR.SQLITE")
    yield* Effect.promise(async () => {
      await fs.mkdir(directory, { recursive: true })
      await runGit(project, ["init", "--quiet"])
      await runGit(project, ["config", "core.autocrlf", "false"])
      await runGit(project, ["config", "core.fsmonitor", "false"])
      for (const file of [
        "scope/source.txt",
        "scope/user.sqlite",
        "scope/.stodex/executions/evidence.md",
        "scope/.stodex/local/[c]oordinator.sqlite",
        "coordinator.sqlite",
      ]) {
        await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true })
        await fs.writeFile(path.join(project, file), "before\n")
      }
    })
    const databases = yield* Effect.forEach(runtime, (file) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.mkdir(path.dirname(path.join(project, file)), { recursive: true }))
        const database = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(path.join(project, file))),
          (database) => Effect.sync(() => database.close()),
        )
        database.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE entries (value TEXT); INSERT INTO entries VALUES ('before');",
        )
        yield* Effect.promise(() => fs.writeFile(path.join(project, `${file}-journal`), "reserved rollback journal"))
        return database
      }),
    )
    const history = yield* Effect.promise(async () => {
      await runGit(project, ["add", "--all"])
      return Snapshot.ID.make(await runGit(project, ["write-tree"]))
    })
    return {
      tmp,
      project,
      directory,
      databases,
      history,
      runtime: runtime.flatMap((file) => ["", "-wal", "-shm", "-journal"].map((suffix) => file + suffix)),
    }
  })

it.live(
  "capture and preview purge historical runtime entries across scopes without dropping source databases or artifacts",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const location = yield* Location.Service
        const gitdir = path.join(input.tmp.path, "snapshot", location.project.id, Hash.fast(input.project))
        const before = yield* snapshot.capture()
        expect(before).toBeDefined()
        if (!before) throw new Error("Capture failed")
        const tree = yield* Effect.promise(() =>
          runGit(input.project, ["--git-dir", gitdir, "ls-tree", "-r", "--name-only", before]),
        )
        expect(tree.split("\n").some(SnapshotFiles.isRuntimeFile)).toBe(false)
        expect(tree).toContain("scope/user.sqlite")
        expect(tree).toContain("scope/.stodex/executions/evidence.md")
        expect(tree).toContain("scope/.stodex/local/[c]oordinator.sqlite")
        expect(tree).toContain("coordinator.sqlite")
        input.databases.forEach((database) => database.exec("INSERT INTO entries VALUES ('after')"))
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(input.directory, "source.txt"), "after\n")
          await fs.writeFile(path.join(input.directory, "user.sqlite"), "user changes\n")
          await fs.writeFile(path.join(input.directory, ".stodex/local/[c]oordinator.sqlite"), "literal user changes\n")
        })
        const bytes = yield* Effect.promise(() =>
          Promise.all(input.runtime.map((file) => fs.readFile(path.join(input.project, file)))),
        )
        const after = yield* snapshot.capture()
        if (!after) throw new Error("Capture failed")
        expect(yield* snapshot.files({ from: before, to: after })).toEqual([
          RelativePath.make("scope/.stodex/local/[c]oordinator.sqlite"),
          RelativePath.make("scope/source.txt"),
          RelativePath.make("scope/user.sqlite"),
        ])
        expect((yield* snapshot.files({ from: input.history, to: after })).some(SnapshotFiles.isRuntimeFile)).toBe(
          false,
        )
        expect(
          (yield* snapshot.diff({ from: input.history, to: after })).some((file) =>
            SnapshotFiles.isRuntimeFile(file.path),
          ),
        ).toBe(false)
        const directory = yield* snapshot.diff({ from: input.history, to: after, paths: [RelativePath.make("scope")] })
        expect(directory.map((file) => file.path)).toEqual([
          RelativePath.make("scope/.stodex/local/[c]oordinator.sqlite"),
          RelativePath.make("scope/source.txt"),
          RelativePath.make("scope/user.sqlite"),
        ])
        expect(directory[0]?.patch).toContain("+literal user changes")
        expect(directory[0]?.patch).not.toContain("Binary files")
        expect(
          (yield* snapshot.diff({
            from: input.history,
            to: after,
            paths: [RelativePath.make(":(glob)scope/*.txt")],
          })).map((file) => file.path),
        ).toEqual([RelativePath.make("scope/source.txt")])
        expect(
          yield* snapshot.diff({
            from: input.history,
            to: after,
            paths: [RelativePath.make(".stodex"), RelativePath.make("scope/../.stodex/local/coordinator.sqlite")],
          }),
        ).toEqual([])
        // Simulate an index left by the old implementation; a narrow preview must purge sibling runtime entries too.
        yield* Effect.promise(() => runGit(input.project, ["--git-dir", gitdir, "read-tree", input.history]))
        const preview = yield* snapshot.preview({ files: new Map([[RelativePath.make("scope/source.txt"), before]]) })
        expect(preview.map((file) => file.path)).toEqual([RelativePath.make("scope/source.txt")])
        expect(preview[0]?.patch).toContain("-after")
        const cached = yield* Effect.promise(() => runGit(input.project, ["--git-dir", gitdir, "ls-files"]))
        expect(cached.split("\n").some(SnapshotFiles.isRuntimeFile)).toBe(false)
        expect(
          yield* Effect.promise(() =>
            Promise.all(input.runtime.map((file) => fs.readFile(path.join(input.project, file)))),
          ),
        ).toEqual(bytes)
        input.databases.forEach((database) =>
          expect(database.query("SELECT COUNT(*) AS count FROM entries").get()).toEqual({ count: 2 }),
        )
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

it.live(
  "historical checkout and selective restore preserve open runtime databases, sidecars and normalized aliases",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const clean = yield* snapshot.capture()
        if (!clean) throw new Error("Capture failed")
        input.databases.forEach((database) => database.exec("INSERT INTO entries VALUES ('live')"))
        yield* Effect.promise(() => fs.writeFile(path.join(input.directory, "source.txt"), "after\n"))
        const bytes = yield* Effect.promise(() =>
          Promise.all(input.runtime.map((file) => fs.readFile(path.join(input.project, file)))),
        )
        yield* snapshot.checkout(input.history)
        expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "source.txt"), "utf8"))).toBe(
          "before\n",
        )
        expect(
          yield* Effect.promise(() =>
            Promise.all(input.runtime.map((file) => fs.readFile(path.join(input.project, file)))),
          ),
        ).toEqual(bytes)
        yield* Effect.promise(() => fs.writeFile(path.join(input.directory, "source.txt"), "again\n"))
        yield* Effect.promise(() =>
          fs.writeFile(path.join(input.directory, ".stodex/local/[c]oordinator.sqlite"), "literal user changes\n"),
        )
        const literal = RelativePath.make("scope/.stodex/local/[c]oordinator.sqlite")
        const preview = yield* snapshot.preview({ files: new Map([[literal, input.history]]) })
        expect(preview.map((file) => file.path)).toEqual([literal])
        expect(preview[0]?.patch).toContain("-literal user changes")
        const files = new Map(input.runtime.map((file) => [RelativePath.make(`scope/../${file}`), clean]))
        files.set(RelativePath.make("scope/source.txt"), input.history)
        files.set(literal, input.history)
        if (process.platform === "win32")
          files.set(RelativePath.make(".STODEX\\LOCAL\\COORDINATOR.SQLITE"), input.history)
        yield* snapshot.restore({ files })
        expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "source.txt"), "utf8"))).toBe(
          "before\n",
        )
        expect(
          yield* Effect.promise(() => fs.readFile(path.join(input.directory, literal.replace("scope/", "")), "utf8")),
        ).toBe("before\n")
        expect(
          yield* Effect.promise(() =>
            Promise.all(input.runtime.map((file) => fs.readFile(path.join(input.project, file)))),
          ),
        ).toEqual(bytes)
        expect(
          yield* snapshot.preview({
            files: new Map(input.runtime.map((file) => [RelativePath.make(file), input.history])),
          }),
        ).toEqual([])
        input.databases.forEach((database) =>
          expect(database.query("SELECT COUNT(*) AS count FROM entries").get()).toEqual({ count: 2 }),
        )
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

it.live(
  "Snapshot file maps reject directory ancestors without deleting or restoring runtime descendants",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const clean = yield* snapshot.capture()
        if (!clean) throw new Error("Capture failed")
        for (const file of [".", ".stodex", "scope/.stodex", "scope/.."]) {
          const files = new Map([[RelativePath.make(file), clean]])
          expect((yield* snapshot.restore({ files }).pipe(Effect.exit))._tag).toBe("Failure")
          expect((yield* snapshot.preview({ files }).pipe(Effect.exit))._tag).toBe("Failure")
        }
        // Historical directory entries are also rejected when no current directory exposes their type.
        yield* Effect.promise(() =>
          fs.rename(path.join(input.directory, ".stodex", "executions"), path.join(input.directory, "saved-evidence")),
        )
        expect(
          (yield* snapshot
            .restore({ files: new Map([[RelativePath.make("scope/.stodex/executions"), input.history]]) })
            .pipe(Effect.exit))._tag,
        ).toBe("Failure")
        expect(
          yield* Effect.promise(() => fs.readFile(path.join(input.directory, "saved-evidence", "evidence.md"), "utf8")),
        ).toBe("before\n")
        input.databases.forEach((database) =>
          expect(database.query("SELECT COUNT(*) AS count FROM entries").get()).toEqual({ count: 1 }),
        )
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

// Windows needs an elevated token or Developer Mode to create these; junction coverage below exercises its link boundary.
;(process.platform === "win32" ? it.live.skip : it.live)(
  "selective snapshot restore keeps directory symlinks as file entries",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const link = path.join(input.directory, "directory-link")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(input.directory, "original"))
          await fs.mkdir(path.join(input.directory, "other"))
          await fs.symlink("original", link, "dir")
        })
        const before = yield* snapshot.capture()
        if (!before) throw new Error("Capture failed")
        yield* Effect.promise(async () => {
          await fs.unlink(link)
          await fs.symlink("other", link, "dir")
        })
        yield* snapshot.restore({ files: new Map([[RelativePath.make("scope/directory-link"), before]]) })
        expect(yield* Effect.promise(() => fs.readlink(link))).toBe("original")
        expect((yield* Effect.promise(() => fs.lstat(link))).isSymbolicLink()).toBe(true)
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)
;(process.platform === "win32" ? it.live : it.live.skip)(
  "snapshot preview accepts a real Windows directory junction without touching its target",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const target = path.join(input.directory, "target")
        const link = path.join(input.directory, "directory-link")
        yield* Effect.promise(async () => {
          await fs.mkdir(target)
          await fs.symlink(target, link, "junction")
        })
        expect(
          (yield* snapshot
            .preview({ files: new Map([[RelativePath.make("scope/directory-link"), input.history]]) })
            .pipe(Effect.exit))._tag,
        ).toBe("Success")
        expect((yield* Effect.promise(() => fs.lstat(link))).isSymbolicLink()).toBe(true)
        expect((yield* Effect.promise(() => fs.stat(target))).isDirectory()).toBe(true)
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

it.live(
  "snapshot restore rejects files reached through an external directory link",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const outside = path.join(input.tmp.path, "outside")
      yield* Effect.promise(async () => {
        await fs.mkdir(outside)
        await fs.writeFile(path.join(outside, "victim.txt"), "keep outside\n")
        await fs.writeFile(path.join(input.directory, "source.txt"), "keep current\n")
        await fs.symlink(
          outside,
          path.join(input.directory, "external"),
          process.platform === "win32" ? "junction" : "dir",
        )
      })
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const result = yield* snapshot
          .restore({
            files: new Map([
              [RelativePath.make("scope/source.txt"), input.history],
              [RelativePath.make("scope/external/victim.txt"), input.history],
            ]),
          })
          .pipe(Effect.exit)
        expect(yield* Effect.promise(() => Bun.file(path.join(outside, "victim.txt")).exists())).toBe(true)
        expect(result._tag).toBe("Failure")
        expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "source.txt"), "utf8"))).toBe(
          "keep current\n",
        )
        expect(yield* Effect.promise(() => fs.readFile(path.join(outside, "victim.txt"), "utf8"))).toBe(
          "keep outside\n",
        )
        for (const file of ["scope/external/victim.txt", "scope/external/missing/nested.txt"]) {
          expect(
            (yield* snapshot.preview({ files: new Map([[RelativePath.make(file), input.history]]) }).pipe(Effect.exit))
              ._tag,
          ).toBe("Failure")
        }
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

it.live(
  "snapshot restore preserves runtime databases reached through an internal directory link",
  () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const link = path.join(input.directory, "runtime-link")
      yield* Effect.promise(() =>
        fs.symlink(
          path.join(input.directory, ".stodex", "local"),
          link,
          process.platform === "win32" ? "junction" : "dir",
        ),
      )
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const files = new Map([[RelativePath.make("scope/runtime-link/coordinator.sqlite"), input.history]])
        yield* snapshot.restore({ files })
        expect(yield* snapshot.preview({ files })).toEqual([])
        expect(yield* Effect.promise(() => Bun.file(path.join(link, "coordinator.sqlite")).exists())).toBe(true)
        input.databases.forEach((database) =>
          expect(database.query("SELECT COUNT(*) AS count FROM entries").get()).toEqual({ count: 1 }),
        )
      }).pipe(Effect.provide(snapshotLayer(input)))
    }),
  60_000,
)

function snapshotLayer(input: Effect.Success<ReturnType<typeof fixture>>) {
  return AppNodeBuilder.build(LayerNode.group([Snapshot.node, Git.node, Location.node]), [
    [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(input.directory) }))],
    [Global.node, Global.layerWith({ data: input.tmp.path, config: path.join(input.tmp.path, "config") })],
  ])
}

async function runGit(directory: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr)
  return stdout.trim()
}
