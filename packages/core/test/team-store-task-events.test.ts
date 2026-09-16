import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { TaskList } from "@opencode-ai/schema/task-list"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionSchema } from "../src/session/schema"
import { TaskStore } from "../src/task-store"
import { TeamStore } from "../src/team-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { toolIdentity } from "./lib/tool"

test.each(["ordinary", "staticWorkflow", "dynamicWorkflow"])(
  "Team membership invalidates cached task identities and preserves %s scope",
  async (mode) => {
    const workflow = mode === "ordinary" ? undefined : mode
    await using directory = await tmpdir()
    const previous = process.env.CLAUDE_CODE_TASK_LIST_ID
    delete process.env.CLAUDE_CODE_TASK_LIST_ID
    try {
      await Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const teams = yield* TeamStore.Service
        const tasks = yield* TaskStore.Service
        const events = yield* EventV2.Service
        const ref = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
        const lead = yield* sessions.create({ location: ref, agent: toolIdentity.agent })
        const child = yield* sessions.create({
          location: ref,
          agent: toolIdentity.agent,
          parentID: lead.id,
          ...(workflow ? { metadata: { [workflow]: { runID: "preserved-workflow" } } } : {}),
        })
        yield* Effect.forEach([lead, child], (session) =>
          tasks.create({
            listID: session.id,
            subject: session.id,
            description: "Personal work",
            status: "pending",
            blocks: [],
            blockedBy: [],
          }),
        )
        const cached = new Map<SessionSchema.ID, TaskList.Snapshot>([
          [lead.id, yield* sessions.tasks(lead.id)],
          [child.id, yield* sessions.tasks(child.id)],
        ])
        const invalidated: string[] = []
        const unsubscribe = yield* events.listen((event) => {
          if (event.type !== TaskList.Updated.type) return Effect.void
          const listID = (event.data as typeof TaskList.Updated.data.Type).listID
          invalidated.push(listID)
          // The TUI reloads only snapshots whose cached list identity matches the event.
          return Effect.forEach(
            [...cached],
            ([sessionID, snapshot]) =>
              snapshot.listID === listID
                ? sessions.tasks(sessionID).pipe(
                    Effect.map((next) => {
                      cached.set(sessionID, next)
                    }),
                    Effect.orDie,
                  )
                : Effect.void,
            { discard: true },
          )
        })
        yield* Effect.addFinalizer(() => unsubscribe)
        const team = yield* teams.create({
          name: "collaboration",
          leadAgentId: "team-lead@collaboration",
          leadSessionID: lead.id,
          leadAgentType: toolIdentity.agent,
          cwd: directory.path,
        })
        expect(invalidated).toContain(lead.id)
        expect(cached.get(lead.id)).toEqual({ listID: team.info.name, tasks: [] })
        expect(cached.get(child.id)?.listID).toBe(child.id)
        yield* teams.addMember({
          teamName: team.info.name,
          member: {
            agentId: "worker@collaboration",
            name: "worker",
            agentType: toolIdentity.agent,
            sessionID: child.id,
            cwd: directory.path,
            joinedAt: Date.now(),
            status: "active",
          },
        })
        expect(invalidated).toContain(child.id)
        expect(cached.get(child.id)?.listID).toBe(workflow ? child.id : team.info.name)
        const shared = yield* tasks.create({
          listID: team.info.name,
          subject: "Shared work",
          description: "Team assignment",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
        expect(cached.get(lead.id)?.tasks.map((task) => task.subject)).toEqual([shared.subject])
        expect(cached.get(child.id)?.tasks.map((task) => task.subject)).toEqual([workflow ? child.id : shared.subject])
        const beforeBlockedDelete = invalidated.length
        expect((yield* teams.delete(team.info.name)).deleted).toBe(false)
        expect(invalidated).toHaveLength(beforeBlockedDelete)
        yield* teams.setMemberStatus({ teamName: team.info.name, agentId: "worker@collaboration", status: "stopped" })
        expect(invalidated).toHaveLength(beforeBlockedDelete)
        expect((yield* teams.delete(team.info.name)).deleted).toBe(true)
        expect(invalidated.slice(beforeBlockedDelete)).toContain(team.info.name)
        for (const session of [lead, child]) {
          expect(cached.get(session.id)?.listID).toBe(session.id)
          expect(cached.get(session.id)?.tasks.map((task) => task.subject)).toEqual([session.id])
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([SessionV2.node, TeamStore.node, TaskStore.node, EventV2.node]), [
            [Database.node, Database.layerFromPath(":memory:")],
            [
              Global.node,
              Global.layerWith({
                data: directory.path,
                state: directory.path,
                config: path.join(directory.path, "config"),
              }),
            ],
            [
              Location.node,
              Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory.path) })),
            ],
            [SessionExecution.node, SessionExecution.noopLayer],
          ]),
        ),
        Effect.runPromise,
      )
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
      else process.env.CLAUDE_CODE_TASK_LIST_ID = previous
    }
  },
)
