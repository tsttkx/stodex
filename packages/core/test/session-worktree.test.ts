import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { AgentV2 } from "../src/agent"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Git } from "../src/git"
import { AppProcess } from "../src/process"
import { FSUtil } from "../src/fs-util"
import { ProjectDirectories } from "../src/project/directories"
import { Location } from "../src/location"
import { LocationServiceMap } from "../src/location-service-map"
import { PermissionV2 } from "../src/permission"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionProjector } from "../src/session/projector"
import { SessionStore } from "../src/session/store"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { ToolRegistry } from "../src/tool/registry"
import { AgentViewWorktree } from "../src/session/agent-view-worktree"
import { BackgroundJob } from "../src/background-job"
import { SessionMessage } from "../src/session/message"
import { SessionEvent } from "../src/session/event"
import { updateMetadata } from "../src/session/info"
import { Shell } from "../src/shell"
import { tmpdir } from "./fixture/tmpdir"

async function git(directory: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", directory, ...args], { stdout: "pipe", stderr: "pipe" })
  const output = await new Response(child.stdout).text()
  const error = await new Response(child.stderr).text()
  if (await child.exited) throw new Error(error)
  return output.trim()
}

test.each([
  "clean",
  "dirty",
  "resume",
  "switch",
  "workflow",
  "auto",
  "default",
  "deny",
  "bypass",
  "guards",
  "children",
  "close-children",
  "close-dirty-children",
  "cancel-commit",
  "cancel-hook",
  "cancel-lazy-hook",
  "cancel-lazy-waiter",
  "cancel-lazy-commit",
  "monitor-guard",
  "plain-concurrent",
  ...(process.platform === "win32" ? ["powershell-read" as const] : []),
] as const)(
  "session worktree actual Git and permission boundary: %s",
  async (scenario) => {
    await Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(Effect.promise(tmpdir), (temp) =>
        Effect.promise(() => temp[Symbol.asyncDispose]()),
      )
      const source = path.join(temp.path, "source")
      const external = path.join(temp.path, "external")
      yield* Effect.promise(async () => {
        await mkdir(source)
        await Bun.write(path.join(source, "seed"), "initial")
        if (scenario !== "plain-concurrent") {
          await git(source, ["init"])
          await git(source, ["config", "user.name", "Worktree Test"])
          await git(source, ["config", "user.email", "worktree@example.test"])
          await git(source, ["add", "."])
          await git(source, ["commit", "-m", "initial"])
          await git(source, ["worktree", "add", "--detach", external])
        }
        await Bun.write(
          path.join(source, "stodex.json"),
          JSON.stringify({
            autoMemoryEnabled: false,
            ...(scenario === "powershell-read" ? { shell: Shell.acceptable("pwsh") } : {}),
            agents: {
              build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
            },
            ...(["cancel-hook", "cancel-lazy-hook", "cancel-lazy-waiter"].includes(scenario)
              ? {
                  hooks: {
                    WorktreeCreate: [
                      { hooks: [{ type: "command", command: `node "${path.join(temp.path, "create.cjs")}"` }] },
                    ],
                  },
                }
              : {}),
          }),
        )
        if (["cancel-hook", "cancel-lazy-hook", "cancel-lazy-waiter"].includes(scenario))
          await Bun.write(
            path.join(temp.path, "create.cjs"),
            `require('node:fs').writeFileSync(${JSON.stringify(path.join(temp.path, "hook-ready"))}, String(process.pid)); setTimeout(() => process.exit(3), 15000)`,
          )
      })
      const layer = AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          SessionProjector.node,
          SessionStore.node,
          BackgroundJob.node,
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
        const events = yield* EventV2.Service
        const parent = yield* sessions.create({
          title: "Session Worktree",
          agent: AgentV2.ID.make("build"),
          location: Location.Ref.make({ directory: AbsolutePath.make(source) }),
          metadata:
            scenario === "workflow"
              ? { staticWorkflow: {} }
              : {
                  ...(scenario.startsWith("cancel-lazy") || scenario === "monitor-guard" || scenario === "plain-concurrent"
                    ? { agentView: { background: true } }
                    : {}),
                  permissionMode:
                    scenario === "bypass" ? "bypassPermissions" : scenario === "auto" ? "auto" : "default",
                },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            ...(scenario === "deny" ? [{ action: "EnterWorktree", resource: "*", effect: "deny" as const }] : []),
          ],
        })
        if (scenario === "plain-concurrent") {
          const gate = yield* AgentViewWorktree.make.pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          const hooks = yield* Hook.Service.pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          const started = yield* Deferred.make<void>()
          const released = yield* Deferred.make<void>()
          const writing = yield* gate.run(
            { sessionID: parent.id, callID: "long-write", name: "write", args: { path: "first" } },
            () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released))),
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          const child = yield* sessions.create({ parentID: parent.id, location: parent.location })
          for (const sessionID of [parent.id, child.id]) {
            yield* gate.run({ sessionID, callID: "parallel-write", name: "write", args: { path: sessionID } },
              (session) => Effect.promise(() => Bun.write(path.join(session.location.directory, sessionID), "written")))
            expect(yield* Effect.promise(() => Bun.file(path.join(source, sessionID)).text())).toBe("written")
            expect(String((yield* sessions.get(sessionID)).location.directory)).toBe(source)
          }
          // Hook-backed plain directories still require a safe migration boundary.
          const registered = yield* hooks.register({ event: "WorktreeCreate", hooks: [{ type: "command", command: "must-not-run" }] })
          expect(hooks.hasWorktreeCreate?.(parent.id)).toBe(true)
          const blocked = yield* gate.run(
            { sessionID: parent.id, callID: "hook-write", name: "write", args: { path: "blocked" } },
            () => Effect.die("Hook migration must not overlap an active writer"),
          ).pipe(Effect.exit)
          expect(Exit.isFailure(blocked)).toBe(true)
          if (Exit.isFailure(blocked)) expect(Cause.pretty(blocked.cause)).toContain("write already running")
          yield* hooks.unregister(registered)
          expect(hooks.hasWorktreeCreate?.(parent.id)).toBe(false)
          yield* Deferred.succeed(released, undefined)
          yield* Fiber.join(writing)
          // Do not cache unsupported status: git init must enable isolation later.
          yield* Effect.promise(async () => {
            await git(source, ["init"])
            await git(source, ["config", "user.name", "Worktree Test"])
            await git(source, ["config", "user.email", "worktree@example.test"])
            await git(source, ["add", "."])
            await git(source, ["commit", "-m", "initial"])
          })
          yield* gate.run({ sessionID: parent.id, callID: "git-write", name: "write", args: { path: "isolated" } },
            (session) => Effect.promise(() => Bun.write(path.join(session.location.directory, "isolated"), "isolated")))
          expect(String((yield* sessions.get(parent.id)).location.directory)).not.toBe(source)
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "isolated")).exists())).toBe(false)
          yield* gate.finish(parent.id, true)
          return
        }
        if (scenario === "powershell-read") {
          const database = yield* Database.Service
          const gate = yield* AgentViewWorktree.make.pipe(
            Effect.provide(locations.get(parent.location).pipe(Layer.orDie)),
          )
          const started = yield* Deferred.make<void>()
          const released = yield* Deferred.make<void>()
          const writing = yield* gate
            .run({ sessionID: parent.id, callID: "foreground-write", name: "write", args: { path: "seed" } }, () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released))),
            )
            .pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          yield* updateMetadata(database, events, parent.id, (metadata) => ({
            ...metadata,
            agentView: { background: true },
          }))
          const read = `Get-Content -Raw -LiteralPath '${path.join(source, "seed").replaceAll("'", "''")}'`
          const run = (command: string, directory: string) =>
            Effect.promise(async () => {
              const child = Bun.spawn(
                [Shell.acceptable("pwsh"), "-NoProfile", "-NonInteractive", "-Command", command],
                {
                  cwd: directory,
                  stdout: "pipe",
                  stderr: "pipe",
                },
              )
              const output = await new Response(child.stdout).text()
              const error = await new Response(child.stderr).text()
              if (await child.exited) throw new Error(error)
              return output.trim()
            })
          expect(
            yield* Effect.all(
              ["bash", "PowerShell"].map((name) =>
                gate.run({ sessionID: parent.id, callID: name, name, args: { command: read } }, (session) =>
                  run(read, session.location.directory),
                ),
              ),
              { concurrency: "unbounded" },
            ),
          ).toEqual(["initial", "initial"])
          const listing = `Get-ChildItem -Recurse '${source.replaceAll("'", "''")}' -ErrorAction SilentlyContinue | Select-Object FullName,Length | Format-Table -AutoSize`
          expect(yield* gate.run({ sessionID: parent.id, callID: "listing", name: "bash", args: { command: listing } },
            (session) => run(listing, session.location.directory))).toContain("seed")
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
          const denied = yield* gate
            .run({ sessionID: parent.id, callID: "concurrent-write", name: "write", args: { path: "result" } }, () =>
              Effect.die("A concurrent write must not execute"),
            )
            .pipe(Effect.exit)
          expect(Exit.isFailure(denied)).toBe(true)
          if (Exit.isFailure(denied)) expect(Cause.pretty(denied.cause)).toContain("write already running")
          yield* Deferred.succeed(released, undefined)
          yield* Fiber.join(writing)
          yield* gate.run(
            { sessionID: parent.id, callID: "isolated-write", name: "write", args: { path: "result" } },
            (session) => Effect.promise(() => Bun.write(path.join(session.location.directory, "result"), "isolated")),
          )
          const moved = yield* sessions.get(parent.id)
          expect(String(moved.location.directory)).not.toBe(source)
          expect(
            yield* gate.run(
              { sessionID: parent.id, callID: "original-read", name: "bash", args: { command: read } },
              (session) => run(read, session.location.directory),
            ),
          ).toBe("initial")
          // The settled-input guard must agree with admission, including commands
          // whose source path becomes explicit after a permission hook.
          yield* gate.check({ sessionID: parent.id, name: "bash", args: { command: read } })
          for (const command of [
            `Set-Content -LiteralPath '${path.join(source, "seed")}' -Value changed`,
            `${read} | Set-Content -LiteralPath '${path.join(source, "seed")}'`,
          ]) {
            expect(
              (yield* gate
                .run({ sessionID: parent.id, callID: command, name: "bash", args: { command } }, () =>
                  Effect.die("A write to the original checkout must not execute"),
                )
                .pipe(Effect.result))._tag,
            ).toBe("Failure")
          }
          const write = "Set-Content -LiteralPath local.txt -Value isolated"
          yield* gate.run(
            { sessionID: parent.id, callID: "local-write", name: "bash", args: { command: write } },
            (session) => run(write, session.location.directory),
          )
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "seed")).text())).toBe("initial")
          expect(
            (yield* Effect.promise(() => Bun.file(path.join(moved.location.directory, "local.txt")).text())).trim(),
          ).toBe("isolated")
          expect(yield* gate.finish(parent.id, true)).toMatchObject({ retained: true })
          return
        }
        if (["auto", "default", "deny", "bypass"].includes(scenario)) {
          yield* Effect.gen(function* () {
            const permissions = yield* PermissionV2.Service
            const registry = yield* ToolRegistry.Service
            const asked = yield* Deferred.make<PermissionV2.Request>()
            yield* events.listen((event) =>
              event.type === PermissionV2.Event.Asked.type
                ? Deferred.succeed(asked, event.data as PermissionV2.Request).pipe(Effect.asVoid)
                : Effect.void,
            )
            const material = yield* registry.materializeForSession(parent.id)
            const hookCalls = { count: 0 }
            yield* permissions.setToolPermissionRequestHook?.({
              sessionID: parent.id,
              callID: "enter",
              run: () =>
                Effect.sync(() => {
                  hookCalls.count++
                  return { behavior: "allow" as const }
                }),
            }) ?? Effect.void
            const call = {
              call: { type: "tool-call" as const, id: "enter", name: "EnterWorktree", input: { path: external } },
              sessionID: parent.id,
              agent: AgentV2.ID.make("build"),
              assistantMessageID: SessionMessage.ID.create(),
            }
            const fiber = yield* material.settle(call).pipe(Effect.forkScoped)
            if (scenario === "auto" || scenario === "default") {
              const request = yield* Deferred.await(asked).pipe(Effect.timeout("10 seconds"))
              expect(request.action).toBe("EnterWorktree")
              expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
              yield* permissions.reply({ requestID: request.id, reply: "once" })
            }
            const result = yield* Fiber.join(fiber)
            expect(result.result.type).toBe(scenario === "deny" ? "error" : "text")
            expect(hookCalls.count).toBe(0)
            expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(
              scenario === "deny" ? source : external,
            )
            if (scenario === "deny" || scenario === "bypass")
              expect(yield* permissions.forSession(parent.id)).toHaveLength(0)
            if (scenario !== "deny") yield* sessions.exitWorktree(parent.id, { keep: true })
          }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          return
        }
        if (scenario === "monitor-guard") {
          const jobs = yield* BackgroundJob.Service
          const gate = yield* Effect.gen(function* () {
            return yield* AgentViewWorktree.make
          }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          const firstRelease = yield* Deferred.make<void>()
          const first = yield* jobs.start({
            type: "monitor",
            metadata: { sessionID: parent.id },
            run: Deferred.await(firstRelease).pipe(Effect.as("finished")),
          })
          expect(
            (yield* gate
              .run(
                { sessionID: parent.id, callID: "blocked-write", name: "write", args: { path: "result" } },
                () => Effect.void,
              )
              .pipe(Effect.result))._tag,
          ).toBe("Failure")
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
          yield* Deferred.succeed(firstRelease, undefined)
          yield* jobs.wait({ id: first.id })
          yield* gate.run(
            { sessionID: parent.id, callID: "move", name: "write", args: { path: "result" } },
            () => Effect.void,
          )
          const moved = yield* sessions.get(parent.id)
          expect(String(moved.location.directory)).not.toBe(source)
          const secondRelease = yield* Deferred.make<void>()
          const second = yield* jobs.start({
            type: "monitor",
            metadata: { sessionID: parent.id },
            run: Deferred.await(secondRelease).pipe(Effect.as("finished")),
          })
          expect((yield* gate.withMovement(parent.id, Effect.void).pipe(Effect.result))._tag).toBe("Failure")
          expect(yield* gate.finish(parent.id)).toBeUndefined()
          expect(yield* Effect.promise(() => Bun.file(path.join(moved.location.directory, ".git")).exists())).toBe(true)
          yield* Deferred.succeed(secondRelease, undefined)
          yield* jobs.wait({ id: second.id })
          expect(yield* gate.finish(parent.id)).toMatchObject({ retained: false })
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
          return
        }
        if (scenario === "workflow") {
          expect((yield* sessions.enterWorktree(parent.id, { name: "blocked" }).pipe(Effect.result))._tag).toBe(
            "Failure",
          )
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
          return
        }
        const lazyWrite = Effect.gen(function* () {
          const gate = yield* AgentViewWorktree.make
          return yield* gate.run(
            { sessionID: parent.id, callID: "first-write", name: "write", args: { path: "proof", content: "proof" } },
            () => Effect.die("A cancelled write must not execute"),
          )
        }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
        if (scenario === "cancel-commit" || scenario === "cancel-lazy-commit") {
          const child = yield* sessions.create({ parentID: parent.id, location: parent.location })
          const moved = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          yield* events.listen((event) =>
            event.type === SessionEvent.Moved.type &&
            (event.data as { sessionID: string; location: Location.Ref }).sessionID === parent.id &&
            (event.data as { sessionID: string; location: Location.Ref }).location.directory !== source
              ? Deferred.succeed(moved, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          )
          const entering = yield* (
            scenario === "cancel-lazy-commit" ? lazyWrite : sessions.enterWorktree(parent.id, { name: "cancel-commit" })
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(moved).pipe(Effect.timeout("15 seconds"))
          yield* Effect.sync(() => entering.interruptUnsafe())
          yield* Deferred.succeed(release, undefined)
          const cancelled = yield* Fiber.await(entering)
          if (scenario === "cancel-lazy-commit")
            expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true)
          const current = yield* sessions.get(parent.id)
          expect(yield* Effect.promise(() => Bun.file(path.join(current.location.directory, "seed")).exists())).toBe(
            true,
          )
          expect((yield* sessions.get(child.id)).location).toEqual(current.location)
          if (current.location.directory !== source) {
            if (scenario === "cancel-lazy-commit") {
              expect(current.metadata?.taskIsolation).toBeDefined()
              yield* Effect.gen(function* () {
                const gate = yield* AgentViewWorktree.make
                yield* gate.withMovement(parent.id, Effect.void)
                expect((yield* gate.finish(parent.id))?.retained).toBe(false)
              }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
            }
            if (scenario === "cancel-commit") {
              expect(current.metadata?.sessionWorktree).toBeDefined()
              expect((yield* sessions.exitWorktree(parent.id, {})).retained).toBe(false)
            }
          }
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
          expect(String((yield* sessions.get(child.id)).location.directory)).toBe(source)
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain("locked")
          return
        }
        if (["cancel-hook", "cancel-lazy-hook", "cancel-lazy-waiter"].includes(scenario)) {
          const entering = yield* (
            scenario === "cancel-hook" ? sessions.enterWorktree(parent.id, { name: "cancel-hook" }) : lazyWrite
          ).pipe(Effect.forkScoped)
          yield* Effect.promise(() => Bun.file(path.join(temp.path, "hook-ready")).exists()).pipe(
            Effect.delay("20 millis"),
            Effect.repeat({ until: (ready) => ready }),
            Effect.timeout("15 seconds"),
          )
          if (scenario === "cancel-lazy-waiter") {
            const waiting = yield* Deferred.make<void>()
            const store = yield* SessionStore.Service
            const reader = yield* Effect.gen(function* () {
              const gate = yield* AgentViewWorktree.make
              return yield* gate.run(
                { sessionID: parent.id, callID: "waiting-read", name: "read", args: { path: "seed" } },
                () => Effect.die("A cancelled reader must not execute"),
              )
            }).pipe(
              Effect.provideService(SessionStore.Service, {
                ...store,
                get: (id) => store.get(id).pipe(Effect.tap(() => Deferred.succeed(waiting, undefined))),
              }),
              Effect.provide(locations.get(parent.location).pipe(Layer.orDie)),
              Effect.forkScoped,
            )
            yield* Deferred.await(waiting)
            yield* Fiber.interrupt(reader).pipe(Effect.timeout("2 seconds"))
            const cancelled = yield* Fiber.await(reader)
            expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true)
            expect(entering.pollUnsafe()).toBeUndefined()
          }
          const started = performance.now()
          yield* Fiber.interrupt(entering).pipe(Effect.timeout("5 seconds"))
          const cancelled = yield* Fiber.await(entering)
          expect(Exit.isFailure(cancelled) && Cause.hasInterruptsOnly(cancelled.cause)).toBe(true)
          expect(performance.now() - started).toBeLessThan(5000)
          const pid = Number(yield* Effect.promise(() => Bun.file(path.join(temp.path, "hook-ready")).text()))
          expect(
            (yield* Effect.try({ try: () => process.kill(pid, 0), catch: (error) => error }).pipe(Effect.result))._tag,
          ).toBe("Failure")
          const current = yield* sessions.get(parent.id)
          expect(String(current.location.directory)).toBe(source)
          expect(current.metadata?.sessionWorktree).toBeUndefined()
          expect(current.metadata?.taskIsolation).toBeUndefined()
          yield* Effect.gen(function* () {
            const gate = yield* AgentViewWorktree.make
            yield* gate.run(
              { sessionID: parent.id, callID: "after-cancel", name: "read", args: { path: "seed" } },
              (session) => Effect.sync(() => expect(String(session.location.directory)).toBe(source)),
            )
          }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain(
            "cancel-hook",
          )
          return
        }
        if (scenario === "close-children" || scenario === "close-dirty-children") {
          const tree = yield* sessions.enterWorktree(parent.id, {})
          const shared = yield* sessions.create({
            parentID: parent.id,
            location: Location.Ref.make({ directory: AbsolutePath.make(tree.directory) }),
          })
          const grandchild = yield* sessions.create({ parentID: shared.id, location: shared.location })
          const original = yield* sessions.create({ parentID: parent.id, location: parent.location })
          const independent = yield* sessions.create({
            parentID: parent.id,
            location: Location.Ref.make({ directory: AbsolutePath.make(external) }),
          })
          if (scenario === "close-dirty-children")
            yield* Effect.promise(() => Bun.write(path.join(tree.directory, "result"), "preserve"))
          yield* sessions.closeRuntime(parent.id, { force: true })
          const destination = scenario === "close-children" ? source : tree.directory
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(destination)
          expect(String((yield* sessions.get(shared.id)).location.directory)).toBe(destination)
          expect(String((yield* sessions.get(grandchild.id)).location.directory)).toBe(destination)
          expect(String((yield* sessions.get(original.id)).location.directory)).toBe(source)
          expect(String((yield* sessions.get(independent.id)).location.directory)).toBe(external)
          expect(yield* Effect.promise(() => Bun.file(path.join(destination, "seed")).text())).toBe("initial")
          expect(yield* Effect.promise(() => Bun.file(path.join(tree.directory, "seed")).exists())).toBe(
            scenario === "close-dirty-children",
          )
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain("locked")
          return
        }
        const tree = yield* sessions.enterWorktree(parent.id, { name: "feature-auth" })
        expect(tree.directory).toBe(path.join(source, ".claude", "worktrees", "feature-auth"))
        expect(yield* Effect.promise(() => git(tree.directory, ["branch", "--show-current"]))).toBe(
          "worktree-feature-auth",
        )
        expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).toContain(
          `locked stodex:${parent.id}:${process.pid}`,
        )
        if (scenario === "children") {
          const shared = yield* sessions.create({
            parentID: parent.id,
            location: Location.Ref.make({ directory: AbsolutePath.make(tree.directory) }),
          })
          const independent = yield* sessions.create({
            parentID: parent.id,
            location: Location.Ref.make({ directory: AbsolutePath.make(external) }),
          })
          expect((yield* sessions.exitWorktree(parent.id, {})).retained).toBe(false)
          expect(String((yield* sessions.get(shared.id)).location.directory)).toBe(source)
          expect(String((yield* sessions.get(independent.id)).location.directory)).toBe(external)
          const continued = yield* sessions.get(shared.id)
          expect(yield* Effect.promise(() => Bun.file(path.join(continued.location.directory, "seed")).text())).toBe(
            "initial",
          )
          return
        }
        if (scenario === "guards") {
          yield* Effect.promise(() =>
            symlink(
              source,
              path.join(tree.directory, "source-link"),
              process.platform === "win32" ? "junction" : "dir",
            ),
          )
          yield* Effect.gen(function* () {
            const gate = yield* AgentViewWorktree.make
            const attempts = [
              { name: "write", args: { path: path.join(source, "seed") } },
              { name: "write", args: { path: "../../../seed" } },
              { name: "write", args: { path: "source-link/seed" } },
              { name: "Monitor", args: { command: `git -C "${source}" status` } },
              { name: "Monitor", args: { command: 'git -C "../../../" status' } },
              { name: "Monitor", args: { command: '"$EXECUTABLE" status' } },
              { name: "Monitor", args: { command: "git status | (" } },
              { name: "Monitor", args: { command: "git status", workdir: source } },
            ]
            const executed = { count: 0 }
            for (const [index, attempt] of attempts.entries()) {
              const result = yield* gate
                .run({ sessionID: parent.id, callID: String(index), ...attempt }, () =>
                  Effect.sync(() => executed.count++),
                )
                .pipe(Effect.result)
              expect(result._tag).toBe("Failure")
            }
            expect(executed.count).toBe(0)
            const copied = yield* sessions.create({
              location: parent.location,
              metadata: { copiedWorktree: { sourceDirectory: tree.directory } },
            })
            for (const name of ["write", "EnterWorktree", "Monitor"])
              expect(
                (yield* gate
                  .run(
                    {
                      sessionID: copied.id,
                      callID: name,
                      name,
                      args:
                        name === "Monitor"
                          ? { command: `git -C "${tree.directory}" status` }
                          : { path: tree.directory },
                    },
                    () => Effect.void,
                  )
                  .pipe(Effect.result))._tag,
              ).toBe("Failure")
            yield* gate.run(
              { sessionID: copied.id, callID: "legal", name: "write", args: { path: "legal.txt" } },
              () => Effect.void,
            )
          }).pipe(Effect.provide(locations.get(parent.location).pipe(Layer.orDie)))
          expect(yield* Effect.promise(() => Bun.file(path.join(source, "seed")).text())).toBe("initial")
          yield* sessions.exitWorktree(parent.id, { keep: true })
          return
        }
        if (scenario === "dirty")
          yield* Effect.promise(() => Bun.write(path.join(tree.directory, "result"), "keep my work"))
        if (scenario === "resume") {
          yield* sessions.closeRuntime(parent.id, { force: true })
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).not.toContain("locked")
          yield* sessions.openRuntime(parent.id)
          expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(tree.directory)
          expect(yield* Effect.promise(() => git(source, ["worktree", "list", "--porcelain"]))).toContain(
            `locked stodex:${parent.id}:${process.pid}`,
          )
        }
        if (scenario === "switch") {
          const next = path.join(source, ".claude", "worktrees", "existing")
          yield* Effect.promise(() => git(source, ["worktree", "add", "--detach", next]))
          expect((yield* sessions.enterWorktree(parent.id, { path: next })).directory).toBe(next)
          expect(yield* Effect.promise(() => Bun.file(path.join(tree.directory, "seed")).exists())).toBe(true)
          expect((yield* sessions.enterWorktree(parent.id, { path: external }).pipe(Effect.result))._tag).toBe(
            "Failure",
          )
        }
        const result = yield* sessions.exitWorktree(parent.id, {})
        expect(result.retained).toBe(scenario === "dirty")
        expect(String((yield* sessions.get(parent.id)).location.directory)).toBe(source)
        expect((yield* sessions.get(parent.id)).metadata?.sessionWorktree).toBeUndefined()
        if (scenario === "dirty")
          expect(yield* Effect.promise(() => Bun.file(path.join(tree.directory, "result")).text())).toBe("keep my work")
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.runPromise)
  },
  60_000,
)
