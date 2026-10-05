import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Git } from "../src/git"
import { AppProcess } from "../src/process"
import { FSUtil } from "../src/fs-util"
import { ProjectDirectories } from "../src/project/directories"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionProjector } from "../src/session/projector"
import { SessionStore } from "../src/session/store"
import { TaskIsolation } from "../src/session/task-isolation"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  const output = await new Response(child.stdout).text()
  const error = await new Response(child.stderr).text()
  if (await child.exited) throw new Error(error)
  return output
}

test.each(["user", "stale", "literal", "foreign", "live"] as const)(
  "worktree resume preserves user locks and recovers only dead owners: %s",
  async (scenario) => {
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await git(source, ["init"])
        await git(source, ["config", "user.name", "Lock Test"])
        await git(source, ["config", "user.email", "lock@example.test"])
        await Bun.write(path.join(source, "seed"), "initial")
        await git(source, ["add", "."])
        await git(source, ["commit", "-m", "initial"])
      })
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          Git.node,
          AppProcess.node,
          FSUtil.node,
          ProjectDirectories.node,
          Global.node,
          SessionV2.node,
          LocationServiceMap.node,
        ]),
        [
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [
            Global.node,
            Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") }),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const locations = yield* LocationServiceMap.Service
        const parent = yield* sessions.create({
          ...(scenario === "literal" ? { id: SessionV2.ID.make("ses_lock(1)") } : {}),
          ...(scenario === "foreign" ? { id: SessionV2.ID.make("ses_lock.1") } : {}),
          title: "Lock",
          location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
        })
        yield* Effect.gen(function* () {
          const isolation = yield* TaskIsolation.make
          const tree = yield* isolation.prepare({ parent, childID: parent.id })
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).toContain(
            `locked stodex:${parent.id}:${process.pid}`,
          )
          yield* Effect.promise(() => Bun.write(path.join(tree.location.directory, "result"), "retained"))
          expect((yield* tree.finish).retained).toBe(true)
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain("locked")
          const exited = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "pipe" })
          expect(yield* Effect.promise(() => exited.exited)).toBe(0)
          const reason =
            scenario === "user"
              ? "manual-user-lock"
              : `stodex:${scenario === "foreign" ? "ses_lockx1" : parent.id}:${scenario === "live" ? process.ppid : exited.pid}`
          yield* Effect.promise(() => git(source, ["worktree", "lock", "--reason", reason, tree.state.directory]))
          const resumed = yield* isolation.prepare({ parent, childID: parent.id }).pipe(Effect.result)
          if (scenario === "user" || scenario === "foreign" || scenario === "live") {
            expect(resumed._tag).toBe("Failure")
            expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).toContain(
              `locked ${reason}`,
            )
            return
          }
          if (resumed._tag !== "Success") return yield* Effect.die(resumed.failure)
          expect(resumed.success.location).toEqual(tree.location)
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).toContain(
            `locked stodex:${parent.id}:${process.pid}`,
          )
          yield* resumed.success.finish
          expect(yield* Effect.promise(() => Bun.file(path.join(tree.location.directory, "result")).text())).toBe(
            "retained",
          )
        }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  35_000,
)

test.each(["clean", "changed", "no-remove", "missing-path", "failure"] as const)(
  "real Worktree command hooks own non-Git checkout lifecycle: %s",
  async (scenario) => {
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      const target = path.join(temp.path, "isolated")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await Bun.write(
          path.join(temp.path, "create.cjs"),
          `const fs = require('node:fs'); let text = ''; process.stdin.on('data', data => text += data); process.stdin.on('end', () => {
        const input = JSON.parse(text); fs.writeFileSync(${JSON.stringify(path.join(temp.path, "create-input.json"))}, text);
        ${scenario === "failure" ? "process.exit(3)" : scenario === "missing-path" ? "process.exit(0)" : `fs.mkdirSync(${JSON.stringify(target)}, {recursive:true}); console.log('preparing checkout'); console.log('\\x1b[32m' + ${JSON.stringify(target)} + '\\x1b[0m')`}
      })`,
        )
        await Bun.write(
          path.join(temp.path, "remove.cjs"),
          `const fs = require('node:fs'); let text = ''; process.stdin.on('data', data => text += data); process.stdin.on('end', () => {
        const input = JSON.parse(text); if (input.worktree_path !== ${JSON.stringify(target)}) throw new Error('unexpected cleanup path');
        fs.writeFileSync(${JSON.stringify(path.join(temp.path, "remove-input.json"))}, text); fs.rmSync(input.worktree_path, {recursive:true});
      })`,
        )
        await Bun.write(
          path.join(source, "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            hooks: {
              WorktreeCreate: [
                { hooks: [{ type: "command", command: `node "${path.join(temp.path, "create.cjs")}"` }] },
              ],
              ...(scenario === "no-remove"
                ? {}
                : {
                    WorktreeRemove: [
                      { hooks: [{ type: "command", command: `node "${path.join(temp.path, "remove.cjs")}"` }] },
                    ],
                  }),
            },
          }),
        )
      })
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          Git.node,
          AppProcess.node,
          FSUtil.node,
          ProjectDirectories.node,
          Global.node,
          SessionV2.node,
          LocationServiceMap.node,
        ]),
        [
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
          [
            Global.node,
            Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") }),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
        ],
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const store = yield* SessionStore.Service
        const locations = yield* LocationServiceMap.Service
        const parent = yield* sessions.create({
          title: "Hook isolation",
          location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
        })
        yield* Effect.gen(function* () {
          const isolation = yield* TaskIsolation.make
          const result = yield* isolation.prepare({ parent, childID: parent.id }).pipe(Effect.result)
          const input = yield* Effect.promise(() => Bun.file(path.join(temp.path, "create-input.json")).json())
          expect(input.hook_event_name).toBe("WorktreeCreate")
          expect(input.session_id).toBe(parent.id)
          if (scenario === "missing-path" || scenario === "failure") {
            expect(result._tag).toBe("Failure")
            expect((yield* store.get(parent.id))?.location).toEqual(parent.location)
            return
          }
          if (result._tag !== "Success") return yield* Effect.die(result.failure)
          expect(String(result.success.location.directory)).toBe(target)
          expect(result.success.state.kind).toBe("hook")
          if (scenario === "changed") yield* Effect.promise(() => Bun.write(path.join(target, "result.txt"), "keep me"))
          const finished = yield* result.success.finish
          expect(finished.retained).toBe(scenario !== "clean")
          expect(String((yield* store.get(parent.id))?.location.directory)).toBe(scenario === "clean" ? source : target)
          if (scenario === "clean") {
            const removed = yield* Effect.promise(() => Bun.file(path.join(temp.path, "remove-input.json")).json())
            expect(removed.hook_event_name).toBe("WorktreeRemove")
            expect(removed.worktree_path).toBe(target)
          }
          if (scenario === "changed")
            expect(yield* Effect.promise(() => Bun.file(path.join(target, "result.txt")).text())).toBe("keep me")
        }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  35_000,
)
