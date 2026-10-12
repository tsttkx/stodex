import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { systemError } from "effect/PlatformError"
import path from "node:path"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EffectFlock } from "../src/util/effect-flock"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { TeamStore } from "../src/team-store"
import { testEffect } from "./lib/effect"
import { tmpdir } from "./fixture/tmpdir"

const it = testEffect(Layer.empty)

describe("Claude team store", () => {
  it.live("listing keeps creation order and observes external updates and invalid files", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.gen(function* () {
        const store = yield* TeamStore.Service
        const fs = yield* FSUtil.Service
        const created = yield* store.create({
          name: "listing-seed", leadAgentId: "team-lead", leadSessionID: "ses_seed",
          leadAgentType: "general", cwd: tmp.path,
        })
        yield* Effect.forEach(Array.from({ length: 20 }, (_, index) => index), (index) =>
          fs.writeWithDirs(path.join(tmp.path, "teams", `team-${index}`, "team.json"), JSON.stringify({
            ...created.info, name: `team-${index}`, createdAt: 20 - index,
            members: [{ ...created.info.members[0], sessionID: `ses_member_${index}` }],
          })),
        )
        yield* fs.writeWithDirs(path.join(tmp.path, "teams", "incomplete", "team.json"), "{")
        yield* fs.writeWithDirs(path.join(tmp.path, "teams", "invalid", "team.json"), "{}")
        const listed = yield* store.list()
        expect(listed).toHaveLength(21)
        expect(listed.slice(0, 20).map((team) => team.name)).toEqual(
          Array.from({ length: 20 }, (_, index) => `team-${19 - index}`),
        )
        expect((yield* store.findBySession("ses_member_11"))?.name).toBe("team-11")
        const changed = { ...listed[0], createdAt: created.info.createdAt + 1 }
        yield* fs.writeWithDirs(path.join(tmp.path, "teams", changed.name, "team.json"), JSON.stringify(changed))
        expect((yield* store.list()).at(-1)).toEqual(changed)
      }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([TeamStore.node, FSUtil.node]), [
        [Database.node, Database.layerFromPath(":memory:")],
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
      ]))),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("member identities cannot share a sanitized mailbox", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.gen(function* () {
        const store = yield* TeamStore.Service
        const created = yield* store.create({
          name: "mailbox-identities", leadAgentId: "team-lead", leadSessionID: "ses_lead",
          leadAgentType: "general", cwd: tmp.path,
        })
        const member = { agentId: "first", name: "review/a", agentType: "general", cwd: tmp.path, joinedAt: Date.now(), status: "active" as const }
        yield* store.addMember({ teamName: created.info.name, member })
        expect(yield* store.allocateMemberName({ teamName: created.info.name, requested: "review?a" })).toBe("review?a-2")
        const duplicate = yield* store.addMember({
          teamName: created.info.name, member: { ...member, agentId: "second", name: "review?a" },
        }).pipe(Effect.exit)
        expect(Exit.isFailure(duplicate)).toBe(true)
        yield* store.send({ teamName: created.info.name, from: "team-lead", to: "review/a", text: "private assignment" })
        expect(yield* store.listMessages({ teamName: created.info.name, recipient: "review?a" })).toEqual([])
        expect(yield* store.listMessages({ teamName: created.info.name, recipient: "review/a" })).toHaveLength(1)
        const allocated = yield* store.addMember({
          teamName: created.info.name, requestedName: "review?a",
          member: { ...member, agentId: "second", name: "review?a", sessionID: "ses_second" },
        })
        expect(allocated?.members.find((member) => member.sessionID === "ses_second")?.name).toBe("review?a-2")
        for (const recipient of ["review/a", "review?a-2"]) {
          yield* store.send({ teamName: created.info.name, id: "same-id", from: "team-lead", to: recipient, text: recipient })
          expect((yield* store.listMessages({ teamName: created.info.name, recipient })).find((message) => message.id === "same-id")?.text).toBe(recipient)
        }
      }).pipe(Effect.provide(AppNodeBuilder.build(TeamStore.node, [
        [Database.node, Database.layerFromPath(":memory:")],
        [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
      ]))),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  for (const scenario of ["transient", "persistent", "missing"] as const) {
    it.live(`atomic Team replacement handles ${scenario} rename failure`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          const fault = { active: false, attempts: 0 }
          const filesystem = Layer.effect(FSUtil.Service, Effect.gen(function* () {
            const fs = yield* FSUtil.Service
            return FSUtil.Service.of({
              ...fs,
              rename: (source, destination) => Effect.suspend(() => {
                if (!fault.active) return fs.rename(source, destination)
                fault.attempts++
                if (scenario === "transient" && fault.attempts > 2) return fs.rename(source, destination)
                return Effect.fail(systemError({
                  _tag: scenario === "missing" ? "NotFound" : "Unknown",
                  module: "FileSystem",
                  method: "rename",
                  cause: { code: scenario === "missing" ? "ENOENT" : "EPERM" },
                }))
              }),
            })
          })).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
          return Effect.gen(function* () {
            const store = yield* TeamStore.Service
            const fs = yield* FSUtil.Service
            const created = yield* store.create({
              name: "rename-failure", leadAgentId: "team-lead", leadSessionID: "ses_lead",
              leadAgentType: "general", cwd: tmp.path,
            })
            fault.active = true
            const result = yield* store.setMemberStatus({
              teamName: created.info.name, agentId: "team-lead", status: "idle",
            }).pipe(Effect.exit)
            const succeeds = process.platform === "win32" && scenario === "transient"
            expect(Exit.isSuccess(result)).toBe(succeeds)
            expect(fault.attempts).toBe(process.platform !== "win32" || scenario === "missing" ? 1 : succeeds ? 3 : 6)
            expect((yield* store.get(created.info.name))?.members[0].status).toBe(succeeds ? "idle" : "active")
            expect((yield* fs.readDirectoryEntries(path.dirname(created.path))).map((entry) => entry.name)).toEqual(["team.json"])
          }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([TeamStore.node, FSUtil.node]), [
            [FSUtil.node, filesystem],
            [Database.node, Database.layerFromPath(":memory:")],
            [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
          ])))
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  for (const cancel of [false, true]) {
    it.live(`concurrent readers retain the complete Team during member writes (cancel=${cancel})`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          const started = Deferred.makeUnsafe<void>()
          const release = Deferred.makeUnsafe<void>()
          const pause = { active: false }
          const filesystem = Layer.effect(
            FSUtil.Service,
            Effect.gen(function* () {
              const fs = yield* FSUtil.Service
              const beforeWrite = Effect.fnUntraced(function* (file: string) {
                if (!pause.active || !path.basename(file).startsWith("team.json")) return
                yield* fs.writeWithDirs(file, "")
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
              })
              return FSUtil.Service.of({
                ...fs,
                writeJson: (file, value, mode) =>
                  beforeWrite(file).pipe(Effect.andThen(fs.writeJson(file, value, mode))),
                writeWithDirs: (file, content, mode) =>
                  beforeWrite(file).pipe(Effect.andThen(fs.writeWithDirs(file, content, mode))),
              })
            }),
          ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
          return Effect.gen(function* () {
            const store = yield* TeamStore.Service
            const fs = yield* FSUtil.Service
            const created = yield* store.create({
              name: "atomic-read",
              leadAgentId: "team-lead",
              leadSessionID: "ses_lead",
              leadAgentType: "general",
              cwd: tmp.path,
            })
            pause.active = true
            const writing = yield* store
              .setMemberStatus({ teamName: created.info.name, agentId: "team-lead", status: "idle" })
              .pipe(Effect.forkChild)
            yield* Deferred.await(started)
            yield* Effect.gen(function* () {
              expect(yield* store.get(created.info.name)).toEqual(created.info)
              expect(yield* store.findBySession("ses_lead")).toEqual(created.info)
              if (cancel) yield* Fiber.interrupt(writing)
            }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
            if (!cancel) yield* Fiber.join(writing)
            expect((yield* store.get(created.info.name))?.members[0].status).toBe(cancel ? "active" : "idle")
            expect((yield* fs.readDirectoryEntries(path.dirname(created.path))).map((entry) => entry.name)).toEqual([
              "team.json",
            ])
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(LayerNode.group([TeamStore.node, FSUtil.node]), [
                [FSUtil.node, filesystem],
                [Database.node, Database.layerFromPath(":memory:")],
                [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
              ]),
            ),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  it.live("persists team lifecycle, member status, and durable mailbox messages", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const layer = AppNodeBuilder.build(LayerNode.group([TeamStore.node, FSUtil.node, EffectFlock.node]), [
          [Database.node, Database.layerFromPath(":memory:")],
          [Global.node, Global.layerWith({ data: tmp.path, state: tmp.path })],
        ])
        return Effect.gen(function* () {
          const store = yield* TeamStore.Service
          const created = yield* store.create({
            name: "research",
            leadAgentId: "team-lead@research",
            leadSessionID: "ses_lead",
            leadAgentType: "team-lead",
            cwd: tmp.path,
          })
          expect(created.info.name).toBe("research")
          expect(yield* store.findByLeadSession("ses_lead")).toEqual(created.info)
          yield* store.addMember({
            teamName: "research",
            member: {
              agentId: "worker@research",
              name: "worker",
              agentType: "general",
              cwd: tmp.path,
              joinedAt: Date.now(),
              status: "active",
            },
          })
          expect(yield* store.allocateMemberName({ teamName: "research", requested: "worker" })).toBe("worker-2")
          expect(yield* store.allocateMemberName({ teamName: "research", requested: "reviewer" })).toBe("reviewer")
          const blocked = yield* store.delete("research")
          expect(blocked).toEqual({ deleted: false, activeMembers: ["worker"] })
          yield* store.send({
            teamName: "research",
            to: "worker",
            from: "team-lead",
            text: "inspect parser",
            summary: "inspect parser",
          })
          expect(yield* store.listMessages({ teamName: "research", recipient: "worker" })).toHaveLength(1)
          yield* store.setMemberStatus({ teamName: "research", agentId: "worker@research", status: "stopped" })
          expect((yield* store.delete("research")).deleted).toBe(true)
          expect(yield* store.get("research")).toBeUndefined()
        }).pipe(Effect.provide(layer))
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
