import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { Effect, Layer, Schema } from "effect"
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
import { AgentV2 } from "../src/agent"
import { PermissionV2 } from "../src/permission"
import { ToolRegistry } from "../src/tool/registry"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionProjector } from "../src/session/projector"
import { SessionStore } from "../src/session/store"
import { SessionMessage } from "../src/session/message"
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

test.each(["switch-prefix", "tool-prefix", "hook-prefix", "hook-link-prefix", "hook-link-origin"] as const)(
  "worktree path boundaries use segments and physical directories: %s",
  async (scenario) => {
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      const target = scenario === "hook-link-origin" ? path.join(temp.path, "linked") : path.join(source, "..checkout")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await Bun.write(path.join(source, "seed"), "original")
        if (scenario === "switch-prefix" || scenario === "tool-prefix") {
          await git(source, ["init"])
          await git(source, ["config", "user.name", "Path Test"])
          await git(source, ["config", "user.email", "path@example.test"])
          await git(source, ["add", "."])
          await git(source, ["commit", "-m", "initial"])
          return
        }
        if (scenario === "hook-prefix") await mkdir(target)
        if (scenario === "hook-link-prefix") {
          await mkdir(path.join(temp.path, "independent"))
          await symlink(path.join(temp.path, "independent"), target, process.platform === "win32" ? "junction" : "dir")
        }
        if (scenario === "hook-link-origin")
          await symlink(source, target, process.platform === "win32" ? "junction" : "dir")
        await Bun.write(path.join(temp.path, "create.cjs"), `console.log(${JSON.stringify(target)})`)
        await Bun.write(
          path.join(source, "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            hooks: {
              WorktreeCreate: [
                { hooks: [{ type: "command", command: `node "${path.join(temp.path, "create.cjs")}"` }] },
              ],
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
        const parent = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
          permissions: [{ action: "EnterWorktree", resource: "*", effect: "allow" }],
        })
        if (scenario === "switch-prefix" || scenario === "tool-prefix") {
          yield* sessions.enterWorktree(parent.id, { name: "first" })
          const next = path.join(source, ".claude", "worktrees", "..second")
          yield* Effect.promise(() => git(source, ["worktree", "add", "--detach", next]))
          if (scenario === "switch-prefix")
            expect((yield* sessions.enterWorktree(parent.id, { path: next })).directory).toBe(next)
          if (scenario === "tool-prefix") {
            const locations = yield* LocationServiceMap.Service
            yield* Effect.gen(function* () {
              const registry = yield* ToolRegistry.Service
              const events = yield* EventV2.Service
              const prompts: PermissionV2.Request[] = []
              const unsubscribe = yield* events.listen((event) =>
                Effect.sync(() => {
                  if (event.type === PermissionV2.Event.Asked.type)
                    prompts.push(Schema.decodeUnknownSync(PermissionV2.Event.Asked.data)(event.data))
                }),
              )
              yield* Effect.addFinalizer(() => unsubscribe)
              const material = yield* registry.materializeForSession(parent.id)
              const result = yield* material
                .settle({
                  call: { type: "tool-call", id: "inside", name: "EnterWorktree", input: { path: next } },
                  sessionID: parent.id,
                  agent: AgentV2.ID.make("build"),
                  assistantMessageID: SessionMessage.ID.create(),
                })
                .pipe(Effect.timeout("10 seconds"), Effect.result)
              expect(prompts).toEqual([])
              expect(result._tag).toBe("Success")
              if (result._tag === "Success") expect(result.success.result.type).toBe("text")
              expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(next)
            }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          }
          expect((yield* sessions.enterWorktree(parent.id, { path: source }).pipe(Effect.result))._tag).toBe("Failure")
          yield* sessions.exitWorktree(parent.id, { keep: true })
          return
        }
        const result = yield* sessions.enterWorktree(parent.id, {}).pipe(Effect.result)
        if (scenario === "hook-prefix") {
          expect(result._tag).toBe("Success")
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(target)
          yield* sessions.exitWorktree(parent.id, { keep: true })
        }
        if (scenario.startsWith("hook-link")) {
          expect(result._tag).toBe("Failure")
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
        }
        expect(yield* Effect.promise(() => Bun.file(path.join(source, "seed")).text())).toBe("original")
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  35_000,
)
