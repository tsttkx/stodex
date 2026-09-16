import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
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
