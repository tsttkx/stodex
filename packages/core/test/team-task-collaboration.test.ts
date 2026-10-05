import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema, type Scope } from "effect"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Hook } from "../src/hook"
import { Location } from "../src/location"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionExecution } from "../src/session/execution"
import { SessionSchema } from "../src/session/schema"
import { TaskStore } from "../src/task-store"
import { TeamStore } from "../src/team-store"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolRegistry } from "../src/tool/registry"
import { TaskCreateTool } from "../src/tool/task-create"
import { TaskGetTool } from "../src/tool/task-get"
import { TaskListTool } from "../src/tool/task-list"
import { TaskUpdateTool } from "../src/tool/task-update"
import { TeamCreateTool } from "../src/tool/team"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

function setup(directory: string) {
  return Effect.gen(function* () {
    const session = yield* SessionV2.Service
    const registry = yield* ToolRegistry.Service
    const teams = yield* TeamStore.Service
    const tasks = yield* TaskStore.Service
    const hooks = yield* Hook.Service
    const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    const lead = yield* session.create({ location: ref, agent: toolIdentity.agent, title: "Team lead" })
    const first = yield* session.create({ location: ref, parentID: lead.id, agent: toolIdentity.agent, title: "First teammate" })
    const second = yield* session.create({ location: ref, parentID: lead.id, agent: toolIdentity.agent, title: "Second teammate" })
    const otherLead = yield* session.create({ location: ref, agent: toolIdentity.agent, title: "Other team lead" })
    const ordinary = yield* session.create({ location: ref, agent: toolIdentity.agent, title: "Ordinary conversation" })
    const invoke = (sessionID: SessionSchema.ID, name: string, input: Record<string, unknown>) => settleTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: `call_${SessionSchema.ID.create()}`, name, input },
    })
    const team = Schema.decodeUnknownSync(TeamCreateTool.Output)((yield* invoke(lead.id, "TeamCreate", { team_name: "collaboration" })).output?.structured)
    const otherTeam = Schema.decodeUnknownSync(TeamCreateTool.Output)((yield* invoke(otherLead.id, "TeamCreate", { team_name: "isolated" })).output?.structured)
    const members = [{ session: first, name: "first-worker" }, { session: second, name: "second-worker" }]
    yield* Effect.forEach(members, (member) => teams.addMember({
      teamName: team.team_name,
      member: {
        agentId: `${member.name}@${team.team_name}`,
        name: member.name,
        agentType: toolIdentity.agent,
        sessionID: member.session.id,
        cwd: directory,
        joinedAt: Date.now(),
        status: "active",
      },
    }))
    const create = (sessionID: SessionSchema.ID, subject: string) => invoke(sessionID, "TaskCreate", { subject, description: `${subject} details` })
      .pipe(Effect.map((result) => Schema.decodeUnknownSync(TaskCreateTool.Output)(result.output?.structured).task))
    const get = (sessionID: SessionSchema.ID, taskId: string) => invoke(sessionID, "TaskGet", { taskId })
      .pipe(Effect.map((result) => Schema.decodeUnknownSync(TaskGetTool.Output)(result.output?.structured).task))
    const list = (sessionID: SessionSchema.ID) => invoke(sessionID, "TaskList", {})
      .pipe(Effect.map((result) => Schema.decodeUnknownSync(TaskListTool.Output)(result.output?.structured).tasks))
    const update = (sessionID: SessionSchema.ID, input: typeof TaskUpdateTool.Input.Type) => invoke(sessionID, "TaskUpdate", input)
      .pipe(Effect.map((result) => Schema.decodeUnknownSync(TaskUpdateTool.Output)(result.output?.structured)))
    return { session, teams, tasks, hooks, lead, members, otherLead, ordinary, team, otherTeam, invoke, create, get, list, update }
  })
}

async function fixture<A>(body: (ctx: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<A, unknown, Scope.Scope>) {
  await using directory = await tmpdir()
  const previous = process.env.CLAUDE_CODE_TASK_LIST_ID
  delete process.env.CLAUDE_CODE_TASK_LIST_ID
  try {
    return await setup(directory.path).pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(AppNodeBuilder.build(LayerNode.group([
        SessionV2.node, ToolRegistry.node, ToolRegistry.toolsNode, TeamStore.node, TaskStore.node, Hook.node,
        TeamCreateTool.node, TaskCreateTool.node, TaskGetTool.node, TaskListTool.node, TaskUpdateTool.node,
      ]), [
        [Database.node, Database.layerFromPath(":memory:")],
        [Global.node, Global.layerWith({ data: directory.path, state: directory.path, config: path.join(directory.path, "config") })],
        [Location.node, Layer.succeed(Location.Service, location(Location.Ref.make({ directory: AbsolutePath.make(directory.path) })))],
        [SessionExecution.node, SessionExecution.noopLayer],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      ])),
      Effect.runPromise,
    )
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
    else process.env.CLAUDE_CODE_TASK_LIST_ID = previous
  }
}

describe("Team task collaboration", () => {
  test("ordinary dependency validation rejects missing or self links before changing task fields", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.ordinary.id, "Keep original")
    for (const dependency of ["missing", task.id]) {
      const result = yield* ctx.update(ctx.ordinary.id, { taskId: task.id, subject: "Must not persist", metadata: { invalid: true }, addBlockedBy: [dependency] })
      expect(result.success).toBe(false)
      expect(yield* ctx.tasks.get({ listID: ctx.ordinary.id, taskID: task.id })).toMatchObject({ subject: "Keep original", blocks: [], blockedBy: [] })
      expect((yield* ctx.tasks.get({ listID: ctx.ordinary.id, taskID: task.id }))?.metadata).toBeUndefined()
    }
    const dependencies = yield* Effect.forEach(["first", "second", "third"], (name) => ctx.create(ctx.ordinary.id, name))
    const results = yield* Effect.forEach(dependencies, (dependency) =>
      ctx.update(ctx.ordinary.id, { taskId: task.id, addBlockedBy: [dependency.id], metadata: { [dependency.id]: true } }), { concurrency: "unbounded" })
    expect(results.every((result) => result.success)).toBe(true)
    const updated = yield* ctx.tasks.get({ listID: ctx.ordinary.id, taskID: task.id })
    expect(updated?.blockedBy.toSorted()).toEqual(dependencies.map((dependency) => dependency.id).toSorted())
    expect(updated?.metadata).toEqual(Object.fromEntries(dependencies.map((dependency) => [dependency.id, true])))
    for (const dependency of dependencies)
      expect((yield* ctx.get(ctx.ordinary.id, dependency.id))?.blocks).toEqual([task.id])
  })), 30_000)

  test("ordinary task completion cannot approve work changed while its hook is pending", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.ordinary.id, "Verified ordinary task")
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const hook: Hook.Callback = { type: "callback", callback: () => Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      return {}
    }).pipe(Effect.runPromise) }
    yield* ctx.hooks.addSession({ sessionID: ctx.ordinary.id, event: "TaskCompleted", hook })
    yield* Effect.gen(function* () {
      const completing = yield* ctx.update(ctx.ordinary.id, { taskId: task.id, status: "completed" }).pipe(Effect.forkChild)
      yield* Deferred.await(entered).pipe(Effect.timeout(5_000))
      expect((yield* ctx.update(ctx.ordinary.id, { taskId: task.id, description: "Additional unverified work" })).success).toBe(true)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(completing)).toMatchObject({ success: false, error: expect.stringContaining("changed") })
      expect(yield* ctx.get(ctx.ordinary.id, task.id)).toMatchObject({ description: "Additional unverified work", status: "pending" })
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  })), 30_000)

  test("ordinary concurrent task metadata updates preserve independent keys and remove null keys", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.ordinary.id, "Concurrent metadata")
    expect((yield* ctx.update(ctx.ordinary.id, { taskId: task.id, metadata: { original: true, remove: true } })).success).toBe(true)
    const changes = [{ alpha: 1 }, { beta: 2 }, { gamma: 3 }, { remove: null }]
    const results = yield* Effect.forEach(changes, (metadata) =>
      ctx.update(ctx.ordinary.id, { taskId: task.id, metadata }), { concurrency: "unbounded" })
    expect(results.every((result) => result.success)).toBe(true)
    expect((yield* ctx.tasks.get({ listID: ctx.ordinary.id, taskID: task.id }))?.metadata).toEqual({ original: true, alpha: 1, beta: 2, gamma: 3 })
  })), 30_000)

  test("ordinary task completion validates the subject and description being committed", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.ordinary.id, "Original scope")
    const checked: unknown[] = []
    const hook: Hook.Callback = { type: "callback", callback: async (input) => {
      checked.push(input)
      return "task_subject" in input && input.task_subject === "Changed scope"
        ? { decision: "block", reason: "Changed scope needs verification" }
        : {}
    } }
    yield* ctx.hooks.addSession({ sessionID: ctx.ordinary.id, event: "TaskCompleted", hook })
    expect(yield* ctx.update(ctx.ordinary.id, {
      taskId: task.id, subject: "Changed scope", description: "Additional work", status: "completed",
    })).toMatchObject({ success: false, error: expect.stringContaining("Changed scope needs verification") })
    expect(checked).toEqual([expect.objectContaining({ task_subject: "Changed scope", task_description: "Additional work" })])
    expect(yield* ctx.get(ctx.ordinary.id, task.id)).toMatchObject({ subject: "Original scope", description: "Original scope details", status: "pending" })
  })), 30_000)

  test("a pending TaskCreated hook neither publishes claimable work nor blocks unrelated Team tasks", () => fixture((ctx) => Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const member = ctx.members[0]!
    const hook: Hook.Callback = { type: "callback", callback: (input) => Effect.gen(function* () {
      expect(input).toMatchObject({ teammate_name: member.name, team_name: ctx.team.team_name })
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      return { decision: "block" as const, reason: "Creation rejected" }
    }).pipe(Effect.runPromise) }
    yield* ctx.hooks.addSession({ sessionID: member.session.id, event: "TaskCreated", hook })
    const creating = yield* ctx.invoke(member.session.id, "TaskCreate", { subject: "Gated work", description: "Not yet approved" }).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    expect(yield* ctx.list(ctx.lead.id)).toEqual([])
    expect((yield* ctx.update(ctx.members[1]!.session.id, { taskId: "1", status: "in_progress" })).success).toBe(false)
    const independent = yield* ctx.create(ctx.lead.id, "Independent work")
    expect(independent.id).toBe("2")
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(creating)).result.type).toBe("error")
    expect((yield* ctx.list(ctx.lead.id)).map((task) => task.subject)).toEqual(["Independent work"])
  })), 30_000)

  test("completion rejects changes made while its hook validates and supplies the actual Team identity", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Verified scope")
    const member = ctx.members[0]!
    yield* ctx.update(member.session.id, { taskId: task.id, status: "in_progress" })
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const hook: Hook.Callback = { type: "callback", callback: (input) => Effect.gen(function* () {
      expect(input).toMatchObject({ teammate_name: member.name, team_name: ctx.team.team_name, task_description: "Verified scope details" })
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      return {}
    }).pipe(Effect.runPromise) }
    yield* ctx.hooks.addSession({ sessionID: member.session.id, event: "TaskCompleted", hook })
    const completing = yield* ctx.update(member.session.id, { taskId: task.id, status: "completed" }).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    expect((yield* ctx.update(ctx.lead.id, { taskId: task.id, description: "Additional unverified work" })).success).toBe(true)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(completing)).toMatchObject({ success: false, error: expect.stringContaining("changed during completion") })
    expect((yield* ctx.session.tasks(ctx.lead.id)).tasks[0]).toMatchObject({ description: "Additional unverified work", status: "in_progress", owner: member.name })
  })), 30_000)

  test.each(["staticWorkflow", "dynamicWorkflow"])("%s retains its existing task scope even with legacy Team membership", (workflow) => fixture((ctx) => Effect.gen(function* () {
    const child = yield* ctx.session.create({
      location: ctx.lead.location,
      parentID: ctx.lead.id,
      agent: toolIdentity.agent,
      metadata: { [workflow]: { runID: "preserved-workflow" } },
    })
    yield* ctx.teams.addMember({
      teamName: ctx.team.team_name,
      member: { agentId: `workflow@${ctx.team.team_name}`, name: "workflow", agentType: toolIdentity.agent, sessionID: child.id, cwd: child.location.directory, joinedAt: Date.now(), status: "active" },
    })
    yield* ctx.create(ctx.lead.id, "Team work")
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    const task = yield* ctx.create(child.id, "Existing workflow work")
    expect(yield* ctx.tasks.forSession(child.id)).toEqual({ listID: child.id })
    expect((yield* ctx.session.tasks(child.id)).listID).toBe(child.id)
    expect((yield* ctx.list(child.id)).map((item) => item.subject)).toEqual([task.subject])
    expect((yield* ctx.get(child.id, task.id))?.subject).toBe(task.subject)
    expect((yield* ctx.update(child.id, { taskId: task.id, owner: "worker", status: "completed" })).success).toBe(true)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
    expect(yield* ctx.session.clearCompletedTasks(child.id, child.id)).toBe(true)
    expect(yield* ctx.list(child.id)).toEqual([])
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
  })), 30_000)

  test("lead and two teammates share all four Task tools and the SessionV2 task snapshot", () => fixture((ctx) => Effect.gen(function* () {
    const actors = [ctx.lead, ...ctx.members.map((member) => member.session)]
    const created = yield* Effect.forEach(actors, (actor, index) => ctx.create(actor.id, `Shared task ${index + 1}`))
    expect(new Set(created.map((task) => task.id)).size).toBe(3)
    const updated = yield* ctx.update(ctx.lead.id, { taskId: created[1]!.id, description: "Shared revision" })
    expect(updated.success).toBe(true)
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    expect(snapshot.listID).toBe(ctx.team.team_name)
    expect(snapshot.tasks.map((task) => task.id)).toEqual(created.map((task) => task.id))
    expect(snapshot.tasks).toEqual(yield* ctx.tasks.list(snapshot.listID))
    yield* Effect.forEach(actors, (actor) => Effect.gen(function* () {
      expect(yield* ctx.session.tasks(actor.id)).toEqual(snapshot)
      expect(yield* ctx.list(actor.id)).toEqual(snapshot.tasks.map((task) => ({
        id: task.id, subject: task.subject, status: task.status, owner: task.owner, blockedBy: task.blockedBy,
      })))
      yield* Effect.forEach(created, (task) => Effect.gen(function* () {
        expect(yield* ctx.get(actor.id, task.id)).toMatchObject({ id: task.id, subject: task.subject, status: "pending" })
      }))
      expect((yield* ctx.get(actor.id, created[1]!.id))?.description).toBe("Shared revision")
    }))
  })), 30_000)

  test("different teams and ordinary conversations cannot read or modify one another's task list", () => fixture((ctx) => Effect.gen(function* () {
    const shared = yield* ctx.create(ctx.lead.id, "Shared team work")
    const exclusive = yield* ctx.create(ctx.lead.id, "Team-only work")
    const other = yield* ctx.create(ctx.otherLead.id, "Other team work")
    const privateTask = yield* ctx.create(ctx.ordinary.id, "Private work")
    expect(new Set((yield* Effect.forEach([ctx.lead, ctx.otherLead, ctx.ordinary], (actor) => ctx.session.tasks(actor.id))).map((snapshot) => snapshot.listID)).size).toBe(3)
    yield* Effect.forEach([
      { actor: ctx.otherLead, task: other }, { actor: ctx.ordinary, task: privateTask },
    ], (entry) => Effect.gen(function* () {
      expect((yield* ctx.list(entry.actor.id)).map((task) => task.subject)).toEqual([entry.task.subject])
      expect((yield* ctx.get(entry.actor.id, shared.id))?.subject).toBe(entry.task.subject)
      expect(yield* ctx.get(entry.actor.id, exclusive.id)).toBeNull()
      expect(yield* ctx.update(entry.actor.id, { taskId: exclusive.id, subject: "Foreign overwrite" }))
        .toMatchObject({ success: false, error: "Task not found" })
    }))
    expect((yield* ctx.list(ctx.members[0]!.session.id)).map((task) => task.subject)).toEqual([shared.subject, exclusive.subject])
    expect((yield* ctx.get(ctx.lead.id, exclusive.id))?.subject).toBe(exclusive.subject)
  })), 30_000)

  test("concurrent self-claims have one winner and the losing teammate cannot overwrite its ownership or status", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Competing claim")
    const claims = yield* Effect.forEach(ctx.members, (member) => ctx.update(member.session.id, {
      taskId: task.id, owner: member.name, status: "in_progress",
    }).pipe(Effect.map((result) => ({ member, result }))), { concurrency: "unbounded" })
    expect(claims.filter((claim) => claim.result.success)).toHaveLength(1)
    const winner = claims.find((claim) => claim.result.success)!
    const loser = claims.find((claim) => !claim.result.success)!
    expect(loser.result.error).toMatch(/owner|claim|assign/i)
    expect(loser.result.error).not.toContain("not found")
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    expect(snapshot.tasks).toMatchObject([{ id: task.id, owner: winner.member.name, status: "in_progress" }])
    yield* Effect.forEach([
      { taskId: task.id, owner: loser.member.name, status: "in_progress" as const },
      { taskId: task.id, status: "completed" as const },
    ], (input) => Effect.gen(function* () {
      const attempt = yield* ctx.update(loser.member.session.id, input)
      expect(attempt.success).toBe(false)
      expect(attempt.error).toMatch(/owner|claim|assign/i)
      expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
    }))
    expect(yield* ctx.list(winner.member.session.id)).toEqual(yield* ctx.list(loser.member.session.id))
  })), 30_000)

  test("a blocked task cannot be claimed until its dependency completes", () => fixture((ctx) => Effect.gen(function* () {
    const dependency = yield* ctx.create(ctx.lead.id, "Prepare evidence")
    const dependent = yield* ctx.create(ctx.lead.id, "Review evidence")
    expect((yield* ctx.update(ctx.lead.id, { taskId: dependent.id, addBlockedBy: [dependency.id] })).success).toBe(true)
    expect((yield* ctx.get(ctx.lead.id, dependent.id))?.blockedBy).toEqual([dependency.id])
    const member = ctx.members[0]!
    const blocked = yield* ctx.update(member.session.id, { taskId: dependent.id, owner: member.name, status: "in_progress" })
    expect(blocked.success).toBe(false)
    expect(blocked.error).toMatch(/block|depend/i)
    expect(blocked.error).not.toContain("not found")
    const pending = (yield* ctx.session.tasks(ctx.lead.id)).tasks.find((task) => task.id === dependent.id)
    expect(pending?.status).toBe("pending")
    expect(pending?.owner).toBeUndefined()
    expect((yield* ctx.update(ctx.lead.id, { taskId: dependency.id, status: "completed" })).success).toBe(true)
    expect((yield* ctx.update(member.session.id, { taskId: dependent.id, owner: member.name, status: "in_progress" })).success).toBe(true)
    expect((yield* ctx.list(member.session.id)).find((task) => task.id === dependent.id))
      .toMatchObject({ owner: member.name, status: "in_progress", blockedBy: [] })
    expect(yield* ctx.session.tasks(member.session.id)).toEqual(yield* ctx.session.tasks(ctx.lead.id))
  })), 30_000)

  test("the team lead can explicitly reassign a claimed task and only the new owner can continue updating it", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Reassigned work")
    const first = ctx.members[0]!
    const second = ctx.members[1]!
    expect((yield* ctx.update(first.session.id, { taskId: task.id, owner: first.name, status: "in_progress" })).success).toBe(true)
    expect((yield* ctx.update(ctx.lead.id, { taskId: task.id, owner: second.name })).success).toBe(true)
    expect((yield* ctx.list(ctx.lead.id)).find((item) => item.id === task.id)).toMatchObject({ owner: second.name, status: "in_progress" })
    const stale = yield* ctx.update(first.session.id, { taskId: task.id, status: "completed" })
    expect(stale.success).toBe(false)
    expect(stale.error).toMatch(/owner|claim|assign/i)
    expect((yield* ctx.update(second.session.id, { taskId: task.id, status: "completed" })).success).toBe(true)
    expect((yield* ctx.get(ctx.lead.id, task.id))?.status).toBe("completed")
    expect(yield* ctx.session.tasks(first.session.id)).toEqual(yield* ctx.session.tasks(second.session.id))
    expect((yield* ctx.session.tasks(ctx.lead.id)).tasks).toMatchObject([{ id: task.id, owner: second.name, status: "completed" }])
  })), 30_000)

  test("concurrent metadata patches preserve each other's keys and null removes only the requested key", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Shared evidence")
    expect((yield* ctx.update(ctx.lead.id, { taskId: task.id, metadata: { baseline: "retained", obsolete: "remove later" } })).success).toBe(true)
    const results = yield* Effect.forEach(ctx.members, (member) => ctx.update(member.session.id, {
      taskId: task.id, metadata: { [member.name]: "verified" },
    }), { concurrency: "unbounded" })
    expect(results.map((result) => result.success)).toEqual([true, true])
    expect((yield* ctx.session.tasks(ctx.lead.id)).tasks[0]?.metadata)
      .toEqual({ baseline: "retained", obsolete: "remove later", "first-worker": "verified", "second-worker": "verified" })
    expect((yield* ctx.update(ctx.lead.id, { taskId: task.id, metadata: { obsolete: null } })).success).toBe(true)
    expect((yield* ctx.session.tasks(ctx.lead.id)).tasks[0]?.metadata)
      .toEqual({ baseline: "retained", "first-worker": "verified", "second-worker": "verified" })
  })), 30_000)

  test("concurrent dependency additions remain reciprocal, duplicate edges are no-ops, and invalid edges write nothing", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Shared review")
    const dependencies = yield* Effect.forEach(["Source evidence", "Runtime evidence"], (subject) => ctx.create(ctx.lead.id, subject))
    const results = yield* Effect.forEach(ctx.members, (member, index) => ctx.update(member.session.id, {
      taskId: task.id, addBlockedBy: [dependencies[index]!.id],
    }), { concurrency: "unbounded" })
    expect(results.map((result) => result.success)).toEqual([true, true])
    expect((yield* ctx.get(ctx.lead.id, task.id))?.blockedBy.toSorted()).toEqual(dependencies.map((dependency) => dependency.id).toSorted())
    yield* Effect.forEach(dependencies, (dependency) => Effect.gen(function* () {
      expect((yield* ctx.get(ctx.lead.id, dependency.id))?.blocks).toEqual([task.id])
    }))
    const duplicate = yield* ctx.update(ctx.members[0]!.session.id, { taskId: task.id, addBlockedBy: dependencies.map((dependency) => dependency.id) })
    expect(duplicate).toMatchObject({ success: true, updatedFields: [] })
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    const missing = yield* ctx.update(ctx.lead.id, { taskId: task.id, description: "Must not persist", addBlockedBy: ["99999"] })
    expect(missing).toMatchObject({ success: false })
    expect(missing.error).toMatch(/dependency.*not found/i)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
    const self = yield* ctx.update(ctx.lead.id, { taskId: task.id, addBlockedBy: [task.id] })
    expect(self).toMatchObject({ success: false })
    expect(self.error).toMatch(/itself/i)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
  })), 30_000)

  test("a non-owner cannot delete claimed work and the lead cannot assign an unknown owner", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Protected work")
    const member = ctx.members[0]!
    expect((yield* ctx.update(member.session.id, { taskId: task.id, owner: member.name, status: "in_progress" })).success).toBe(true)
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    const deleted = yield* ctx.update(ctx.members[1]!.session.id, { taskId: task.id, status: "deleted" })
    expect(deleted.success).toBe(false)
    expect(deleted.error).toMatch(/owner|claim/i)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
    const unknown = yield* ctx.update(ctx.lead.id, { taskId: task.id, owner: "outside-team", status: "pending" })
    expect(unknown.success).toBe(false)
    expect(unknown.error).toMatch(/unknown.*owner/i)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
  })), 30_000)

  test("the real completion hook blocks a teammate's update without changing ownership or metadata", () => fixture((ctx) => Effect.gen(function* () {
    const task = yield* ctx.create(ctx.lead.id, "Hook-gated verification")
    const member = ctx.members[0]!
    expect((yield* ctx.update(member.session.id, { taskId: task.id, owner: member.name, status: "in_progress" })).success).toBe(true)
    const calls: string[] = []
    const hook: Hook.Callback = {
      type: "callback",
      callback: () => {
        calls.push("TaskCompleted")
        return { decision: "block", reason: "Team completion evidence is required" }
      },
    }
    yield* ctx.hooks.addSession({ sessionID: member.session.id, event: "TaskCompleted", hook })
    const snapshot = yield* ctx.session.tasks(ctx.lead.id)
    const blocked = yield* ctx.update(member.session.id, { taskId: task.id, status: "completed", metadata: { verification: "premature" } })
    expect(blocked).toMatchObject({ success: false, updatedFields: [] })
    expect(blocked.error).toContain("TaskCompleted hook feedback:\nTeam completion evidence is required")
    expect(calls).toEqual(["TaskCompleted"])
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshot)
    yield* ctx.hooks.removeSession({ sessionID: member.session.id, event: "TaskCompleted", hook })
    expect((yield* ctx.update(member.session.id, { taskId: task.id, status: "completed" })).success).toBe(true)
    expect((yield* ctx.get(ctx.lead.id, task.id))?.status).toBe("completed")
  })), 30_000)

  test("SessionV2 clears only the caller's completed list and teammates observe the reset with monotonic IDs", () => fixture((ctx) => Effect.gen(function* () {
    const actors = [ctx.lead, ctx.otherLead, ctx.ordinary]
    const created = yield* Effect.forEach(actors, (actor, index) => ctx.create(actor.id, `Completed scope ${index}`))
    yield* Effect.forEach(actors, (actor, index) => Effect.gen(function* () {
      expect((yield* ctx.update(actor.id, { taskId: created[index]!.id, status: "completed" })).success).toBe(true)
    }))
    const snapshots = yield* Effect.forEach(actors, (actor) => ctx.session.tasks(actor.id))
    expect(yield* ctx.session.clearCompletedTasks(ctx.otherLead.id, snapshots[0]!.listID)).toBe(false)
    expect(yield* ctx.session.clearCompletedTasks(ctx.ordinary.id, snapshots[0]!.listID)).toBe(false)
    expect(yield* ctx.session.tasks(ctx.lead.id)).toEqual(snapshots[0])
    expect(yield* ctx.session.clearCompletedTasks(ctx.members[0]!.session.id, snapshots[0]!.listID)).toBe(true)
    yield* Effect.forEach([ctx.lead, ...ctx.members.map((member) => member.session)], (actor) => Effect.gen(function* () {
      expect((yield* ctx.session.tasks(actor.id)).tasks).toEqual([])
      expect(yield* ctx.list(actor.id)).toEqual([])
    }))
    expect(yield* ctx.session.tasks(ctx.otherLead.id)).toEqual(snapshots[1])
    expect(yield* ctx.session.tasks(ctx.ordinary.id)).toEqual(snapshots[2])
    const next = yield* ctx.create(ctx.members[1]!.session.id, "Work after reset")
    expect(Number(next.id)).toBeGreaterThan(Number(created[0]!.id))
    expect((yield* ctx.get(ctx.lead.id, next.id))?.subject).toBe("Work after reset")
  })), 30_000)
})
