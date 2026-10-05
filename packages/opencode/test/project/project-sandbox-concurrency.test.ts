import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Cause, Effect, Exit, Schema } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProjectV2 } from "@opencode-ai/core/project"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Project } from "@/project/project"
import { tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { isolatedEnv } from "../lib/cli-process"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node, CrossSpawnSpawner.node, Database.node])))

it.live("sandbox mutations match paths already encoded by the database column", () =>
  Effect.gen(function* () {
    const project = yield* Project.Service
    const database = yield* Database.Service
    const directory = yield* tmpdirScoped({ git: true })
    const resolved = yield* project.fromDirectory(directory)
    const paths = ["existing-first", "existing-second"].map((name) => AbsolutePath.make(path.join(directory, name)))
    yield* database.db
      .update(ProjectTable)
      .set({ sandboxes: paths })
      .where(eq(ProjectTable.id, resolved.project.id))
      .run()
    yield* project.addSandbox(resolved.project.id, paths[1])
    expect((yield* project.get(resolved.project.id))?.sandboxes).toEqual(paths)
    yield* project.removeSandbox(resolved.project.id, paths[0])
    expect((yield* project.get(resolved.project.id))?.sandboxes).toEqual([paths[1]])
  }),
)

it.live("sandbox updates preserve exact path values, order and duplicate semantics", () =>
  Effect.gen(function* () {
    const project = yield* Project.Service
    const directory = yield* tmpdirScoped({ git: true })
    const resolved = yield* project.fromDirectory(directory)
    const paths = ["quote's-folder", "中文目录", "last-folder"].map((name) => path.join(directory, name))
    yield* Effect.forEach(paths, (sandbox) => project.addSandbox(resolved.project.id, sandbox))
    yield* project.addSandbox(resolved.project.id, paths[0])
    expect((yield* project.get(resolved.project.id))?.sandboxes).toEqual(paths)
    yield* project.removeSandbox(resolved.project.id, paths[1])
    yield* project.removeSandbox(resolved.project.id, paths[1])
    expect((yield* project.get(resolved.project.id))?.sandboxes).toEqual([paths[0], paths[2]])
    yield* project.removeSandbox(resolved.project.id, paths[0])
    yield* project.removeSandbox(resolved.project.id, paths[2])
    expect((yield* project.get(resolved.project.id))?.sandboxes).toEqual([])
  }),
)

for (const operation of ["addSandbox", "removeSandbox"] as const) {
  it.live(`${operation} still rejects a missing project`, () =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      const directory = yield* tmpdirScoped()
      const id = ProjectV2.ID.make(`missing-${crypto.randomUUID()}`)
      const result = yield* project[operation](id, directory).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain(`Project not found: ${id}`)
      expect(yield* project.get(id)).toBeUndefined()
    }),
  )
}

for (const operation of ["add", "remove", "mixed"] as const) {
  it.live(`concurrent sandbox ${operation} operations preserve every independent update`, () =>
    Effect.gen(function* () {
      const project = yield* Project.Service
      const directory = yield* tmpdirScoped({ git: true })
      const resolved = yield* project.fromDirectory(directory)
      const existing = Array.from({ length: 20 }, (_, index) => path.join(directory, `existing-${index}`))
      const added = Array.from({ length: 20 }, (_, index) => path.join(directory, `added-${index}`))
      if (operation !== "add")
        yield* Effect.forEach(existing, (sandbox) => project.addSandbox(resolved.project.id, sandbox))
      yield* Effect.all(
        [
          ...(operation !== "remove" ? added.map((sandbox) => project.addSandbox(resolved.project.id, sandbox)) : []),
          ...(operation !== "add"
            ? existing.map((sandbox) => project.removeSandbox(resolved.project.id, sandbox))
            : []),
        ],
        { concurrency: "unbounded" },
      )
      const stored = yield* project.get(resolved.project.id)
      expect(stored?.sandboxes.slice().sort()).toEqual(operation === "remove" ? [] : added.slice().sort())
      expect(stored?.id).toBe(resolved.project.id)
      expect(stored?.worktree).toBe(resolved.project.worktree)
    }),
  )
}

for (const operation of ["add", "remove", "mixed"] as const) {
  test(`separate processes preserve concurrent sandbox ${operation} operations`, async () => {
    await using directory = await tmpdir({ git: true })
    const home = path.join(directory.path, "home")
    await mkdir(home)
    const start = (mode: string, worker = "0") => {
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "../fixture/project-sandbox-worker.ts"),
          mode,
          directory.path,
          operation,
          worker,
        ],
        {
          cwd: path.join(import.meta.dir, "../.."),
          env: { ...process.env, ...isolatedEnv(home, "{}"), USERPROFILE: home },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 120_000,
        },
      )
      return {
        child,
        result: Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(
          (output) => {
            expect(output[0], output[1] + output[2]).toBe(0)
          },
        ),
      }
    }
    await start("seed").result
    const workers = [start("work", "a"), start("work", "b")]
    try {
      const deadline = Date.now() + 60_000
      while (
        !(await Bun.file(path.join(directory.path, "ready-a")).exists()) ||
        !(await Bun.file(path.join(directory.path, "ready-b")).exists())
      ) {
        if (workers.some((worker) => worker.child.exitCode !== null)) {
          await Promise.all(workers.map((worker) => worker.result))
          throw new Error("Sandbox worker exited before readiness")
        }
        if (Date.now() >= deadline) throw new Error("Sandbox workers never became ready")
        await Bun.sleep(10)
      }
      await Bun.write(path.join(directory.path, "go"), "go")
      await Promise.all(workers.map((worker) => worker.result))
      await start("inspect").result
      const stored = Schema.decodeUnknownSync(Project.Info)(
        await Bun.file(path.join(directory.path, "result.json")).json(),
      )
      const initial = Schema.decodeUnknownSync(Project.Info)(
        await Bun.file(path.join(directory.path, "project.json")).json(),
      )
      const added = (operation === "remove" ? [] : operation === "add" ? ["a", "b"] : ["a"]).flatMap((worker) =>
        Array.from({ length: 200 }, (_, index) => path.join(directory.path, `added-${worker}-${index}`)),
      )
      expect(stored.sandboxes.slice().sort()).toEqual(added.sort())
      expect(stored.id).toBe(initial.id)
      expect(stored.worktree).toBe(initial.worktree)
    } finally {
      workers.filter((worker) => worker.child.exitCode === null).forEach((worker) => worker.child.kill())
      await Promise.allSettled(workers.map((worker) => worker.result))
    }
  }, 180_000)
}
