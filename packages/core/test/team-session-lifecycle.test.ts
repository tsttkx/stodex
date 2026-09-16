import { expect, test } from "bun:test"
import path from "node:path"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, Schema, Semaphore, type Scope } from "effect"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { TaskStore } from "../src/task-store"
import { TeamStore } from "../src/team-store"
import { SessionV1 } from "../src/v1/session"
import { Prompt } from "../src/session/prompt"
import { SessionInput } from "../src/session/input"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

function setup(directory: string) {
  return Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const teams = yield* TeamStore.Service
    const tasks = yield* TaskStore.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const jobs = yield* BackgroundJob.Service
    const create = (input: Partial<Parameters<typeof sessions.create>[0]> = {}) =>
      sessions.create({
        location: { directory: AbsolutePath.make(directory) },
        agent: AgentV2.ID.make("general"),
        ...input,
      })
    const ensure = (sessionID: string) => teams.ensureSession({ sessionID, agent: "general", cwd: directory })
    const task = (listID: string, subject: string) =>
      tasks.create({
        listID,
        subject,
        description: subject,
        status: "pending",
        blocks: [],
        blockedBy: [],
      })
    const member = (teamName: string, sessionID: string) =>
      teams.addMember({
        teamName,
        member: {
          agentId: `worker@${teamName}`,
          name: "worker",
          agentType: "general",
          sessionID,
          cwd: directory,
          joinedAt: Date.now(),
          status: "active",
        },
      })
    return { sessions, teams, tasks, database, events, fs, jobs, create, ensure, task, member }
  })
}

function run<A>(
  directory: string,
  body: (ctx: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<A, unknown, Scope.Scope>,
) {
  return setup(directory).pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([
          SessionV2.node,
          TeamStore.node,
          TaskStore.node,
          Database.node,
          EventV2.node,
          FSUtil.node,
          BackgroundJob.node,
        ]),
        [
          [Database.node, Database.layerFromPath(path.join(directory, "sessions.sqlite"))],
          [
            Global.node,
            Global.layerWith({ data: directory, state: directory, config: path.join(directory, "config") }),
          ],
          [Location.node, Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory) }))],
          [SessionExecution.node, SessionExecution.noopLayer],
        ],
      ),
    ),
    Effect.runPromise,
  )
}

test("automatic Team identity is idempotent under concurrency and uses the whole Session ID", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const first = yield* ctx.create({ id: SessionSchema.ID.make("ses_shared_prefix_first") })
      const second = yield* ctx.create({ id: SessionSchema.ID.make("ses_shared_prefix_second") })
      const created = yield* Effect.all(
        Array.from({ length: 6 }, () => ctx.ensure(first.id)),
        { concurrency: "unbounded" },
      )
      expect(new Set(created.map((team) => team.info.name)).size).toBe(1)
      expect(created[0]!.info.name).toBe(`session-${first.id}`)
      const other = yield* ctx.ensure(second.id)
      expect(other.info.name).toBe(`session-${second.id}`)
      expect(other.info.name).not.toBe(created[0]!.info.name)
      expect(yield* ctx.teams.list()).toHaveLength(2)
      const child = yield* ctx.create({ parentID: first.id })
      yield* ctx.member(created[0]!.info.name, child.id)
      expect((yield* ctx.ensure(first.id)).info.members).toHaveLength(2)
      expect((yield* ctx.ensure(first.id)).info.members.find((member) => member.sessionID === child.id)?.status).toBe(
        "active",
      )
    }),
  )
})

test("runtime cleanup preserves Team tasks and binding across service restart without restoring old members", async () => {
  await using directory = await tmpdir()
  const saved = await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create({
        metadata: { permissionMode: "auto", interactive: true, unrelated: "preserved" },
      })
      const child = yield* ctx.create({ parentID: lead.id })
      const team = yield* ctx.ensure(lead.id)
      yield* ctx.member(team.info.name, child.id)
      const task = yield* ctx.task((yield* ctx.tasks.forSession(lead.id)).listID, "Durable work")
      yield* ctx.teams.send({ teamName: team.info.name, from: "team-lead", to: "worker", text: "Old mailbox" })
      expect(yield* ctx.teams.clearSessionRuntime(lead.id)).toBe(false)
      yield* ctx.teams.setMemberStatus({
        teamName: team.info.name,
        agentId: `worker@${team.info.name}`,
        status: "stopped",
      })
      expect(yield* ctx.teams.clearSessionRuntime(lead.id)).toBe(true)
      expect(yield* ctx.teams.get(team.info.name)).toBeUndefined()
      expect((yield* ctx.tasks.forSession(lead.id)).team).toBeUndefined()
      expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((item) => item.id)).toEqual([task.id])
      expect((yield* ctx.sessions.tasks(child.id)).listID).toBe(team.info.name)
      expect(yield* ctx.teams.clearSessionRuntime(lead.id)).toBe(false)
      return { leadID: lead.id, childID: child.id, teamName: team.info.name, taskID: task.id }
    }),
  )
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      expect((yield* ctx.sessions.tasks(saved.leadID)).listID).toBe(saved.teamName)
      const restored = yield* ctx.ensure(saved.leadID)
      expect(restored.info.name).toBe(saved.teamName)
      expect(restored.info.members.map((member) => member.name)).toEqual(["team-lead"])
      expect((yield* ctx.sessions.tasks(saved.leadID)).tasks.map((task) => task.id)).toEqual([saved.taskID])
      expect(yield* ctx.teams.listMessages({ teamName: saved.teamName, recipient: "worker" })).toEqual([])
      expect((yield* ctx.sessions.get(saved.leadID)).metadata).toMatchObject({
        permissionMode: "auto",
        interactive: true,
        unrelated: "preserved",
      })
      expect((yield* ctx.ensure(saved.childID).pipe(Effect.result))._tag).toBe("Failure")
    }),
  )
})

test("ensureSession adopts an existing manual Team and its task list without clearing members or tasks", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const child = yield* ctx.create({ parentID: lead.id })
      const legacy = yield* ctx.teams.create({
        name: "existing-team",
        leadAgentId: "team-lead@existing-team",
        leadSessionID: lead.id,
        leadAgentType: "general",
        cwd: directory.path,
      })
      yield* ctx.member(legacy.info.name, child.id)
      yield* ctx.task(legacy.info.name, "Existing task")
      const ensured = yield* ctx.ensure(lead.id)
      expect(ensured.info).toEqual((yield* ctx.teams.get(legacy.info.name))!)
      expect(ensured.info.members).toHaveLength(2)
      expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((task) => task.subject)).toEqual(["Existing task"])
      yield* ctx.teams.setMemberStatus({
        teamName: legacy.info.name,
        agentId: `worker@${legacy.info.name}`,
        status: "stopped",
      })
      yield* ctx.teams.clearSessionRuntime(lead.id)
      expect((yield* ctx.ensure(lead.id)).info.name).toBe(legacy.info.name)
      expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((task) => task.subject)).toEqual(["Existing task"])
    }),
  )
})

test("enabling an automatic Team retains an existing personal task list", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const child = yield* ctx.create({ parentID: lead.id })
      yield* ctx.task(lead.id, "Previous work")
      const team = yield* ctx.ensure(lead.id)
      yield* ctx.member(team.info.name, child.id)
      expect((yield* ctx.sessions.tasks(lead.id)).listID).toBe(lead.id)
      expect((yield* ctx.sessions.tasks(child.id)).tasks.map((task) => task.subject)).toEqual(["Previous work"])
      yield* ctx.teams.setMemberStatus({
        teamName: team.info.name,
        agentId: `worker@${team.info.name}`,
        status: "stopped",
      })
      yield* ctx.teams.clearSessionRuntime(lead.id)
      yield* ctx.ensure(lead.id)
      expect((yield* ctx.sessions.tasks(lead.id)).listID).toBe(lead.id)
    }),
  )
})

test.each(["staticWorkflow", "dynamicWorkflow"])("automatic Team lifecycle preserves %s scope", async (workflow) => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const child = yield* ctx.create({ parentID: lead.id, metadata: { [workflow]: { runID: "unchanged" } } })
      const team = yield* ctx.ensure(lead.id)
      yield* ctx.member(team.info.name, child.id)
      expect((yield* ctx.tasks.forSession(child.id)).listID).toBe(child.id)
      expect((yield* ctx.tasks.forSession(child.id)).team).toBeUndefined()
      expect((yield* ctx.ensure(child.id).pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* ctx.teams.clearSessionRuntime(child.id)).toBe(false)
      expect((yield* ctx.sessions.get(child.id)).metadata).not.toHaveProperty("teamTaskBinding")
      yield* ctx.teams.setMemberStatus({
        teamName: team.info.name,
        agentId: `worker@${team.info.name}`,
        status: "stopped",
      })
      yield* ctx.teams.clearSessionRuntime(lead.id)
      expect((yield* ctx.tasks.forSession(child.id)).listID).toBe(child.id)
    }),
  )
})

test("Team task binding survives durable event replay and preserves other Session fields", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create({ metadata: { permissionMode: "auto", unrelated: { keep: true } } })
      yield* ctx.database.db
        .update(SessionTable)
        .set({
          model: { id: "test-model", providerID: "test-provider", variant: "high" },
          cost: 2.75,
          tokens_input: 120,
          tokens_output: 42,
          tokens_reasoning: 10,
          tokens_cache_read: 90,
          tokens_cache_write: 4,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
          summary_additions: 3,
          summary_deletions: 2,
          summary_files: 1,
          share_url: "https://example.com/session",
          time_archived: 100,
          time_compacting: 200,
        })
        .where(eq(SessionTable.id, lead.id))
        .run()
      const before = yield* ctx.database.db.select().from(SessionTable).where(eq(SessionTable.id, lead.id)).get()
      const team = yield* ctx.ensure(lead.id)
      const after = yield* ctx.database.db.select().from(SessionTable).where(eq(SessionTable.id, lead.id)).get()
      expect({ ...after, metadata: before!.metadata }).toEqual(before!)
      yield* ctx.task((yield* ctx.tasks.forSession(lead.id)).listID, "Replayable task")
      yield* ctx.teams.clearSessionRuntime(lead.id)
      const records = (yield* ctx.database.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, lead.id))
        .orderBy(asc(EventTable.seq))
        .all()).map((event) => ({
        id: event.id,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      }))
      expect(
        records.some(
          (event) =>
            event.type === EventV2.versionedType(SessionV1.Event.Updated.type, 1) &&
            TeamStore.taskBinding((event.data.info as { metadata?: Record<string, unknown> }).metadata)?.teamName ===
              team.info.name,
        ),
      ).toBe(true)
      yield* ctx.events.remove(lead.id)
      yield* ctx.database.db.delete(SessionTable).where(eq(SessionTable.id, lead.id)).run()
      expect(yield* ctx.events.replayAll(records)).toBe(lead.id)
      expect((yield* ctx.sessions.get(lead.id)).metadata).toMatchObject({
        permissionMode: "auto",
        unrelated: { keep: true },
        teamTaskBinding: { teamName: team.info.name, listID: team.info.name, leadSessionID: lead.id },
      })
      expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((task) => task.subject)).toEqual(["Replayable task"])
      expect((yield* ctx.tasks.forSession(lead.id)).team).toBeUndefined()
      expect((yield* ctx.ensure(lead.id)).info.members.map((member) => member.name)).toEqual(["team-lead"])
    }),
  )
})

test("first ensure discards previous-process Team members and inbox while retaining their task list", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const first = yield* ctx.create({ parentID: lead.id })
      const second = yield* ctx.create({ parentID: lead.id })
      const name = "previous-process-team"
      // A raw persisted fixture has no ownership registered in this process.
      const stale: TeamStore.Info = {
        name,
        createdAt: 1,
        leadAgentId: `team-lead@${name}`,
        leadSessionID: lead.id,
        members: [
          {
            name: "team-lead",
            agentId: `team-lead@${name}`,
            agentType: "general",
            sessionID: lead.id,
            cwd: directory.path,
            joinedAt: 1,
            status: "active",
          },
          {
            name: "worker",
            agentId: `worker@${name}`,
            agentType: "general",
            sessionID: first.id,
            cwd: directory.path,
            joinedAt: 1,
            status: "active",
          },
          {
            name: "reviewer",
            agentId: `reviewer@${name}`,
            agentType: "general",
            sessionID: second.id,
            cwd: directory.path,
            joinedAt: 1,
            status: "idle",
          },
        ],
      }
      yield* ctx.fs.writeWithDirs(path.join(directory.path, "teams", name, "team.json"), JSON.stringify(stale))
      yield* ctx.teams.send({ teamName: name, from: "team-lead", to: "worker", text: "Stale mailbox" })
      yield* ctx.task(name, "Previous-process task")
      const ensured = yield* ctx.ensure(lead.id)
      expect(ensured.info.name).toBe(name)
      expect(ensured.info.members.map((member) => member.name)).toEqual(["team-lead"])
      expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((task) => task.subject)).toEqual(["Previous-process task"])
      expect(yield* ctx.teams.listMessages({ teamName: name, recipient: "worker" })).toEqual([])
      expect((yield* ctx.sessions.tasks(first.id)).listID).toBe(name)
      expect(yield* ctx.teams.clearSessionRuntime(first.id)).toBe(false)
    }),
  )
})

test("an explicit task list remains bound after runtime cleanup and removing the environment override", async () => {
  await using directory = await tmpdir()
  const previous = process.env.CLAUDE_CODE_TASK_LIST_ID
  try {
    process.env.CLAUDE_CODE_TASK_LIST_ID = "explicit-task-list"
    const saved = await run(directory.path, (ctx) =>
      Effect.gen(function* () {
        const lead = yield* ctx.create()
        yield* ctx.ensure(lead.id)
        expect((yield* ctx.tasks.forSession(lead.id)).listID).toBe("explicit-task-list")
        yield* ctx.task("explicit-task-list", "Explicit work")
        yield* ctx.teams.clearSessionRuntime(lead.id)
        return lead.id
      }),
    )
    delete process.env.CLAUDE_CODE_TASK_LIST_ID
    await run(directory.path, (ctx) =>
      Effect.gen(function* () {
        yield* ctx.ensure(saved)
        expect((yield* ctx.sessions.tasks(saved)).listID).toBe("explicit-task-list")
        expect((yield* ctx.sessions.tasks(saved)).tasks.map((task) => task.subject)).toEqual(["Explicit work"])
      }),
    )
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
    else process.env.CLAUDE_CODE_TASK_LIST_ID = previous
  }
})

test("explicit runtime close waits for Team settlement, rejects concurrent starts, and leaves other Sessions running", async () => {
  await using directory = await tmpdir()
  const previous = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
  process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "1"
  try {
    await run(directory.path, (ctx) =>
      Effect.gen(function* () {
        const lead = yield* ctx.create()
        const child = yield* ctx.create({ parentID: lead.id })
        const other = yield* ctx.create()
        const pending = yield* ctx.sessions.prompt({
          sessionID: lead.id,
          prompt: Prompt.make({ text: "Saved input must not execute on open" }),
          resume: false,
        })
        expect(yield* ctx.sessions.openRuntime(lead.id)).toBe(true)
        const team = (yield* ctx.teams.findByLeadSession(lead.id))!
        yield* ctx.member(team.name, child.id)
        yield* ctx.task(team.name, "Retain this task")
        const cleanupStarted = yield* Deferred.make<void>()
        const cleanupAllowed = yield* Deferred.make<void>()
        yield* ctx.jobs.start({
          id: "owned-team-job",
          type: "task",
          metadata: { teamTask: true, sessionId: child.id, parentSessionId: lead.id },
          run: Effect.never,
          settlement: {
            persist: () => Effect.void,
            cleanup: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(cleanupStarted, undefined)
                yield* Deferred.await(cleanupAllowed)
                yield* ctx.teams.setMemberStatus({
                  teamName: team.name,
                  agentId: `worker@${team.name}`,
                  status: "stopped",
                })
              }),
          },
        })
        yield* ctx.jobs.start({
          id: "other-team-job",
          type: "task",
          metadata: { teamTask: true, parentSessionId: other.id },
          run: Effect.never,
        })
        yield* ctx.jobs.start({
          id: "workflow-job",
          type: "task",
          metadata: { parentSessionId: lead.id, workflowID: "preserved" },
          run: Effect.never,
        })
        const closing = yield* ctx.sessions.closeRuntime(lead.id).pipe(Effect.forkScoped)
        yield* Deferred.await(cleanupStarted)
        const late = yield* ctx.teams
          .withRuntimeAdmission(lead.id, Effect.succeed("must not start"))
          .pipe(Effect.result, Effect.forkScoped)
        expect(closing.pollUnsafe()).toBeUndefined()
        expect(late.pollUnsafe()).toBeUndefined()
        expect(yield* ctx.sessions.openRuntime(other.id)).toBe(true)
        yield* Deferred.succeed(cleanupAllowed, undefined)
        expect(yield* Fiber.join(closing)).toBe(true)
        expect((yield* Fiber.join(late))._tag).toBe("Failure")
        expect((yield* ctx.jobs.get("owned-team-job"))?.status).toBe("cancelled")
        expect((yield* ctx.jobs.get("other-team-job"))?.status).toBe("running")
        expect((yield* ctx.jobs.get("workflow-job"))?.status).toBe("running")
        expect((yield* ctx.sessions.get(lead.id)).metadata?.interactive).toBe(false)
        expect((yield* ctx.ensure(lead.id).pipe(Effect.result))._tag).toBe("Failure")
        expect(yield* ctx.sessions.openRuntime(lead.id)).toBe(true)
        expect((yield* ctx.teams.findByLeadSession(lead.id))?.members.map((member) => member.name)).toEqual([
          "team-lead",
        ])
        expect((yield* ctx.sessions.tasks(lead.id)).tasks.map((task) => task.subject)).toEqual(["Retain this task"])
        expect((yield* SessionInput.find(ctx.database.db, pending.id))?.promotedSeq).toBeUndefined()
        expect(yield* ctx.sessions.context(lead.id)).toEqual([])
      }),
    )
  } finally {
    if (previous === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
    if (previous !== undefined) process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous
  }
})

test("runtime open is explicit, flag gated, replayable, and unavailable to members or Workflow", async () => {
  await using directory = await tmpdir()
  const previous = process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
  process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = "0"
  try {
    await run(directory.path, (ctx) =>
      Effect.gen(function* () {
        const lead = yield* ctx.create()
        const child = yield* ctx.create({ parentID: lead.id })
        const workflow = yield* ctx.create({ metadata: { dynamicWorkflow: { runID: "keep" }, interactive: false } })
        expect(yield* ctx.sessions.openRuntime(lead.id)).toBe(false)
        expect((yield* ctx.sessions.get(lead.id)).metadata?.interactive).toBe(true)
        expect(yield* ctx.teams.findBySession(lead.id)).toBeUndefined()
        expect(yield* ctx.sessions.openRuntime(child.id)).toBe(false)
        expect(yield* ctx.sessions.closeRuntime(child.id)).toBe(false)
        expect(yield* ctx.sessions.openRuntime(workflow.id)).toBe(false)
        expect(yield* ctx.sessions.closeRuntime(workflow.id)).toBe(false)
        expect((yield* ctx.sessions.get(workflow.id)).metadata).toEqual({
          dynamicWorkflow: { runID: "keep" },
          interactive: false,
        })
        const records = (yield* ctx.database.db
          .select()
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, lead.id))
          .orderBy(asc(EventTable.seq))
          .all()).map((event) => ({
          id: event.id,
          aggregateID: event.aggregate_id,
          seq: event.seq,
          type: event.type,
          data: event.data,
        }))
        yield* ctx.events.remove(lead.id)
        yield* ctx.database.db.delete(SessionTable).where(eq(SessionTable.id, lead.id)).run()
        yield* ctx.events.replayAll(records)
        expect((yield* ctx.sessions.get(lead.id)).metadata?.interactive).toBe(true)
        expect(
          (yield* ctx.sessions.openRuntime(SessionSchema.ID.make("ses_missing_runtime")).pipe(Effect.result))._tag,
        ).toBe("Failure")
        expect(
          (yield* ctx.sessions.closeRuntime(SessionSchema.ID.make("ses_missing_runtime")).pipe(Effect.result))._tag,
        ).toBe("Failure")
      }),
    )
  } finally {
    if (previous === undefined) delete process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS
    if (previous !== undefined) process.env.STODEX_EXPERIMENTAL_AGENT_TEAMS = previous
  }
})

test("runtime close reports unresolved settlement and retains configuration for a cleanup retry", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const team = yield* ctx.ensure(lead.id)
      const release = yield* Deferred.make<void>()
      yield* ctx.jobs.start({
        id: "failed-team-settlement",
        type: "task",
        metadata: { teamTask: true, parentSessionId: lead.id },
        run: Effect.never,
        settlement: {
          persist: () =>
            Deferred.isDone(release).pipe(
              Effect.flatMap((done) => (done ? Effect.void : Effect.fail(new Error("delivery unavailable")))),
            ),
        },
      })
      expect((yield* ctx.sessions.closeRuntime(lead.id).pipe(Effect.result))._tag).toBe("Failure")
      expect(yield* ctx.teams.get(team.info.name)).toBeDefined()
      expect(yield* ctx.teams.runtimeClosed(lead.id)).toBe(true)
      yield* Deferred.succeed(release, undefined)
      expect(yield* ctx.sessions.closeRuntime(lead.id)).toBe(true)
      expect(yield* ctx.teams.get(team.info.name)).toBeUndefined()
      expect((yield* ctx.jobs.get("failed-team-settlement"))?.status).toBe("cancelled")
    }),
  )
})

test("metadata event listeners release the database before awaiting the transcript writer lock", async () => {
  await using directory = await tmpdir()
  await run(directory.path, (ctx) =>
    Effect.gen(function* () {
      const lead = yield* ctx.create()
      const semaphore = Semaphore.makeUnsafe(1)
      const acquired = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const reader = yield* semaphore
        .withPermit(
          Effect.gen(function* () {
            yield* Deferred.succeed(acquired, undefined)
            yield* Deferred.await(entered)
            const visible = yield* ctx.database.db.select().from(SessionTable).where(eq(SessionTable.id, lead.id)).get()
            expect(visible?.metadata?.interactive).toBe(true)
          }),
        )
        .pipe(Effect.forkScoped)
      yield* Deferred.await(acquired)
      const unsubscribe = yield* ctx.events.listen((event) =>
        event.type === SessionV1.Event.Updated.type &&
        Schema.is(SessionV1.Event.Updated.data)(event.data) &&
        event.data.sessionID === lead.id
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(semaphore.withPermit(Effect.void)))
          : Effect.void,
      )
      const opening = yield* ctx.sessions.openRuntime(lead.id).pipe(Effect.forkScoped)
      // The writer owns the transcript lock before the synchronous event listener
      // waits for it. Its DB read must complete without waiting for notification.
      yield* Fiber.join(reader)
      yield* Fiber.join(opening)
      yield* unsubscribe
    }),
  )
})
