import { expect } from "bun:test"
import path from "node:path"
import { Cause, Effect, Exit } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { WorktreeV2Tools } from "../../src/tool/worktree-v2"
import { Worktree } from "../../src/worktree"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Worktree.node, InstanceBootstrap.node, FSUtil.node, CrossSpawnSpawner.node]), [
    [InstanceStore.bootstrapNode, InstanceBootstrap.node],
  ]),
)

for (const scenario of [
  "mismatch",
  "keep",
  "remove",
  "dirty",
  "discard",
  "denied",
  "cleanup-error",
  "already-returned-keep",
  "already-returned-remove",
] as const) {
  it.instance(
    `worktree exit keeps session placement and filesystem consistent: ${scenario}`,
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const isolated = path.join(root, "isolated")
        const unrelated = yield* tmpdirScoped()
        const fs = yield* FSUtil.Service
        const worktree = yield* Worktree.Service
        const baseCommit = yield* Effect.promise(async () => {
          const child = Bun.spawn(["git", "-C", root, "worktree", "add", "--detach", isolated], {
            stdout: "pipe",
            stderr: "pipe",
          })
          const error = await new Response(child.stderr).text()
          if (await child.exited) throw new Error(error)
          const head = Bun.spawn(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" })
          const output = await new Response(head.stdout).text()
          if (await head.exited) throw new Error(await new Response(head.stderr).text())
          return output.trim()
        })
        if (scenario === "dirty" || scenario === "discard")
          yield* fs.writeFileString(path.join(isolated, "change.txt"), "local work")
        yield* fs.makeDirectory(path.join(unrelated, "config"))
        yield* Effect.gen(function* () {
          const sessions = yield* SessionV2.Service
          const store = yield* SessionStore.Service
          const registry = yield* ToolRegistry.Service
          const agents = yield* AgentV2.Service
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("build"), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }),
          )
          const session = yield* sessions.create({
            location: { directory: AbsolutePath.make(scenario.startsWith("already-returned") ? root : isolated) },
            agent: AgentV2.ID.make("build"),
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              ...(scenario === "denied" ? [{ action: "worktree", resource: "*", effect: "deny" as const }] : []),
            ],
            metadata: {
              marker: "preserved",
              worktree: {
                originalDirectory: scenario === "mismatch" ? unrelated : root,
                worktreeDirectory: isolated,
                baseCommit,
              },
            },
          })
          const tools = yield* registry.materialize()
          const result = yield* tools.settle({
            sessionID: session.id,
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.create(),
            call: {
              type: "tool-call",
              id: "leave",
              name: "ExitWorktree",
              input: {
                action: scenario === "keep" || scenario === "already-returned-keep" ? "keep" : "remove",
                ...(scenario === "discard" ? { discard_changes: true } : {}),
              },
            },
          })
          const failed = ["mismatch", "dirty", "denied"].includes(scenario)
          expect(result.result.type).toBe(failed || scenario === "cleanup-error" ? "error" : "json")
          if (scenario === "mismatch" && result.result.type === "error")
            expect(result.result.value).toContain("DestinationProjectMismatchError")
          if (scenario === "cleanup-error" && result.result.type === "error") {
            expect(result.result.value).toContain(`Session returned to ${root}`)
            expect(result.result.value).toContain("cleanup failed: Fixture cleanup failure")
          }
          const current = yield* store.get(session.id)
          expect(current?.location.directory).toBe(AbsolutePath.make(failed ? isolated : root))
          expect(current?.metadata?.marker).toBe("preserved")
          expect(current?.metadata?.worktree !== undefined).toBe(failed)
          expect(yield* fs.exists(isolated)).toBe(
            failed || scenario === "keep" || scenario === "already-returned-keep" || scenario === "cleanup-error",
          )
          if (scenario === "dirty")
            expect(yield* fs.readFileString(path.join(isolated, "change.txt"))).toBe("local work")
          if (scenario === "discard")
            expect(result.output?.structured).toMatchObject({ discardedFiles: 1, discardedCommits: 0 })
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(
              LayerNode.group([
                WorktreeV2Tools.node({
                  worktree:
                    scenario === "cleanup-error"
                      ? {
                          ...worktree,
                          remove: () =>
                            Effect.fail(new Worktree.RemoveFailedError({ message: "Fixture cleanup failure" })),
                        }
                      : worktree,
                }),
                ToolRegistry.node,
                SessionV2.node,
                SessionStore.node,
                AgentV2.node,
              ]),
              [
                [
                  Global.node,
                  Global.layerWith({
                    config: path.join(unrelated, "config"),
                    data: path.join(unrelated, "data"),
                    state: path.join(unrelated, "state"),
                  }),
                ],
                [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(root) }))],
                [SessionExecution.node, SessionExecutionLocal.node],
              ],
            ),
          ),
        )
      }),
    { git: true },
  )
}

for (const scenario of ["success", "interrupt-before-commit", "interrupt-after-commit", "cleanup-error"] as const) {
  it.instance(
    `worktree entry rollback follows durable session placement: ${scenario}`,
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const isolated = path.join(root, "entry-worktree")
        const unrelated = yield* tmpdirScoped()
        const fs = yield* FSUtil.Service
        const worktree = yield* Worktree.Service
        yield* Effect.promise(async () => {
          const child = Bun.spawn(["git", "-C", root, "worktree", "add", "--detach", isolated], {
            stdout: "pipe",
            stderr: "pipe",
          })
          const error = await new Response(child.stderr).text()
          if (await child.exited) throw new Error(error)
        })
        yield* fs.writeFileString(path.join(isolated, "local-work.txt"), "preserve adopted work")
        yield* fs.makeDirectory(path.join(unrelated, "config"))
        yield* Effect.gen(function* () {
          const sessions = yield* SessionV2.Service
          const store = yield* SessionStore.Service
          const registry = yield* ToolRegistry.Service
          const agents = yield* AgentV2.Service
          const events = yield* EventV2.Service
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("build"), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }),
          )
          const session = yield* sessions.create({
            location: { directory: AbsolutePath.make(root) },
            agent: AgentV2.ID.make("build"),
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
            metadata: { marker: "preserved" },
          })
          if (scenario === "interrupt-before-commit" || scenario === "cleanup-error")
            yield* events.project(SessionEvent.Moved, () => Effect.interrupt)
          if (scenario === "interrupt-after-commit") {
            const unsubscribe = yield* events.listen((event) =>
              event.type === SessionEvent.Moved.type ? Effect.interrupt : Effect.void,
            )
            yield* Effect.addFinalizer(() => unsubscribe)
          }
          const tools = yield* registry.materialize()
          const result = yield* tools
            .settle({
              sessionID: session.id,
              agent: AgentV2.ID.make("build"),
              assistantMessageID: SessionMessage.ID.create(),
              call: { type: "tool-call", id: "enter", name: "EnterWorktree", input: { name: "entry-worktree" } },
            })
            .pipe(Effect.exit)
          if (scenario === "success") {
            expect(Exit.isSuccess(result) && result.value.result.type === "json").toBe(true)
          }
          if (scenario !== "success") {
            expect(Exit.isFailure(result) && Cause.hasInterrupts(result.cause)).toBe(true)
          }
          const adopted = scenario === "success" || scenario === "interrupt-after-commit"
          const current = yield* store.get(session.id)
          expect(current?.location.directory).toBe(AbsolutePath.make(adopted ? isolated : root))
          expect(current?.metadata?.marker).toBe("preserved")
          expect(current?.metadata?.worktree !== undefined).toBe(adopted)
          expect(yield* fs.exists(isolated)).toBe(adopted || scenario === "cleanup-error")
          if (adopted) {
            expect(yield* fs.exists(path.join(isolated, ".git"))).toBe(true)
            expect(yield* fs.readFileString(path.join(isolated, "local-work.txt"))).toBe("preserve adopted work")
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(
              LayerNode.group([
                // Supply a real Git checkout at the creation boundary; exercise the actual move, projection and removal.
                WorktreeV2Tools.node({
                  worktree: {
                    ...worktree,
                    create: () => Effect.succeed({ name: "entry-worktree", directory: isolated }),
                    ...(scenario === "cleanup-error"
                      ? {
                          remove: () =>
                            Effect.fail(new Worktree.RemoveFailedError({ message: "Fixture cleanup failure" })),
                        }
                      : {}),
                  },
                }),
                ToolRegistry.node,
                SessionV2.node,
                SessionStore.node,
                AgentV2.node,
                EventV2.node,
              ]),
              [
                [
                  Global.node,
                  Global.layerWith({
                    config: path.join(unrelated, "config"),
                    data: path.join(unrelated, "data"),
                    state: path.join(unrelated, "state"),
                  }),
                ],
                [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(root) }))],
                [SessionExecution.node, SessionExecutionLocal.node],
              ],
            ),
          ),
        )
      }),
    { git: true },
  )
}
