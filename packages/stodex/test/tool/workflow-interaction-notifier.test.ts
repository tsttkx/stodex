import { expect } from "bun:test"
import path from "node:path"
import { DateTime, Effect, Fiber } from "effect"
import { and, eq } from "drizzle-orm"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { EventTable } from "@stodex-ai/core/event/sql"
import { QuestionV2 } from "@stodex-ai/core/question"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { AbsolutePath, RelativePath } from "@stodex-ai/core/schema"
import { SessionInputTable } from "@stodex-ai/core/session/sql"
import { SessionInput } from "@stodex-ai/core/session/input"
import { Question } from "../../src/question"
import { QuestionID } from "../../src/question/schema"
import { Session } from "../../src/session/session"
import { WorkflowInteractionNotifier } from "../../src/tool/workflow-interaction-notifier"
import { CoordinatorMainNotifier } from "../../src/tool/coordinator-main-notifier"
import { createCoordinatorExecution, listCoordinatorOutbox, readTaskGraph, readTaskRuntime, writeTaskGraph } from "../../src/tool/coordinator-state"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  WorkflowInteractionNotifier.node, Question.node, Session.node, SessionStore.node, Database.node,
  EventV2.node, CoordinatorMainNotifier.node,
])))
const questions = [{ header: "Blueprint", question: "Approve the two-stage website plan?", options: [
  { label: "Yes", description: "Use the proposed plan" }, { label: "Revise", description: "Keep approval pending" },
] }]

for (const ending of ["answered", "rejected", "interrupted", "v2"] as const) {
  it.instance(`background question ${ending} retains records and cancels its stale queued progress response`, () => Effect.gen(function* () {
    const sessions = yield* Session.Service
    const current = yield* SessionStore.Service
    const database = yield* Database.Service
    const question = yield* Question.Service
    const events = yield* EventV2.Service
    const notifier = yield* CoordinatorMainNotifier.Service
    const root = yield* sessions.create({ title: "Main", agent: "general" })
    const execution = createCoordinatorExecution({ project_directory: root.directory, session_id: root.id,
      mode: "ensure", label: "website-plan", start_paused: true })
    const child = yield* sessions.create({ parentID: root.id, title: "Planner", metadata: {
      staticWorkflow: { executionID: execution.id, hostSessionID: root.id, role: "coordinator" },
    } })
    if (ending === "answered") {
      writeTaskGraph(execution, { tasks: [
        { id: "t-001", type: "code", title: "Foundation ready", outputs: [], status: "completed", phase: 1 },
        { id: "t-002", type: "code", title: "Brand review", outputs: [], status: "blocked", blocked_reason: "Need brand approval", phase: 1 },
      ], phases: [{ id: 1, name: "Design" }] })
      readTaskRuntime(execution, readTaskGraph(execution)!)
    }
    const run = ending === "v2" ? undefined : yield* question.ask({ sessionID: child.id, questions }).pipe(Effect.forkScoped)
    const request = ending === "v2" ? { id: QuestionV2.ID.ascending(), sessionID: child.id, questions }
      : yield* pollWithTimeout(question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === child.id))), "Missing question")
    if (ending === "v2") {
      yield* events.publish(QuestionV2.Event.Asked, { ...request, id: QuestionV2.ID.make(request.id) })
      yield* events.publish(QuestionV2.Event.Replied, { requestID: QuestionV2.ID.make(request.id), sessionID: child.id, answers: [["Yes"]] })
    } else if (ending === "answered") {
      // Reply immediately, without waiting for the notification consumer.
      yield* question.reply({ requestID: QuestionID.make(request.id), answers: [["Yes"]] })
      expect(yield* Fiber.join(run!)).toEqual([["Yes"]])
    } else if (ending === "rejected") {
      yield* question.reject(QuestionID.make(request.id))
      yield* Fiber.await(run!)
    } else yield* Fiber.interrupt(run!)
    const messages = yield* pollWithTimeout(current.context(root.id).pipe(Effect.map((messages) =>
      messages.filter((message) => message.metadata?.workflowInteraction).length === 2 ? messages : undefined)), "Missing interaction records")
    expect(messages).toHaveLength(2)
    expect(messages.every((message) => message.type === "synthetic" && message.metadata?.modelVisible === false && message.metadata?.displayRole === "assistant")).toBe(true)
    const records = messages.filter((message) => message.type === "synthetic")
    expect(records[0]?.text).toContain("Approve the two-stage website plan?")
    expect(records[0]?.text).toContain("Yes：Use the proposed plan")
    expect(records[0]?.text).toContain("工作流状态：paused")
    expect(records[1]?.text).toContain(ending === "answered" || ending === "v2" ? "答复：Yes" : "未收到答复，也未授予确认")
    const inputs = yield* pollWithTimeout(database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, root.id)).all().pipe(Effect.orDie,
      Effect.map((inputs) => inputs.length === 1 && inputs[0]!.cancelled_seq !== null ? inputs : undefined)), "Stale question reminder was not cancelled")
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.promoted_seq).toBeNull()
    const admission = yield* database.db.select().from(EventTable).where(and(
      eq(EventTable.aggregate_id, root.id), eq(EventTable.seq, inputs[0]!.admitted_seq),
    )).get().pipe(Effect.orDie)
    expect(admission?.data.metadata).toMatchObject({ workflowInteractionNotification: true })
    expect(inputs[0]?.prompt.system).toContain("never answer on the user's behalf")
    expect(inputs[0]?.prompt.system).toContain("The user may already have answered or dismissed it")
    if (ending === "answered") {
      expect(inputs[0]?.prompt.text).toContain("已完成任务：1/2")
      expect(inputs[0]?.prompt.text).toContain("当前阶段：Design")
      expect(inputs[0]?.prompt.text).toContain("Need brand approval")
      expect(records[0]?.text).not.toContain("Foundation ready")
    } else expect(inputs[0]?.prompt.text).toContain("任务图尚未发布")
    const outbox = listCoordinatorOutbox(execution).filter((record) => record.kind === "notify_main")
    expect(outbox).toHaveLength(2)
    for (const record of outbox) if (record.payload.kind === "notify_main") yield* notifier.notify(record.payload)
    expect(yield* current.context(root.id)).toHaveLength(2)
    expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, root.id)).all().pipe(Effect.orDie)).toHaveLength(1)
    expect(yield* question.list()).toHaveLength(0)
    yield* SessionInput.promoteNextQueuedInput(database.db, events, root.id)
    const promoted = (yield* current.context(root.id)).find((message) => message.type === "user")
    expect(promoted).toBeUndefined()
    expect((yield* current.context(root.id)).filter((message) => message.type === "synthetic")).toHaveLength(2)
  }), 30_000)
}

it.instance("interaction routing ignores foreground questions, rejects foreign owners and permits explicit root workflow approval", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const current = yield* SessionStore.Service
  const interactions = yield* WorkflowInteractionNotifier.Service
  const question = yield* Question.Service
  const root = yield* sessions.create({ title: "Main", agent: "general" })
  const other = yield* sessions.create({ title: "Other", agent: "general" })
  const child = yield* sessions.create({ parentID: root.id, title: "Background" })
  expect(yield* interactions.resolve(child.id)).toEqual({ hostSessionID: root.id })
  expect(yield* interactions.resolve(root.id)).toBeUndefined()
  expect(yield* interactions.resolve(root.id, { allowRoot: true })).toEqual({ hostSessionID: root.id })
  const foreign = createCoordinatorExecution({ project_directory: root.directory, session_id: other.id, mode: "ensure" })
  const forged = yield* sessions.create({ parentID: root.id, title: "Forged", metadata: {
    staticWorkflow: { executionID: foreign.id, hostSessionID: other.id },
  } })
  expect(yield* interactions.resolve(forged.id)).toBeUndefined()
  yield* interactions.record({ hostSessionID: other.id, sourceSessionID: child.id, requestID: "foreign", kind: "permission",
    event: "requested", text: "Do not leak this question", notify: true })
  expect(yield* current.context(other.id)).toHaveLength(0)
  const foreground = yield* question.ask({ sessionID: root.id, questions }).pipe(Effect.forkScoped)
  const request = yield* pollWithTimeout(question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === root.id))), "Missing foreground question")
  yield* question.reply({ requestID: request.id, answers: [["Yes"]] })
  yield* Fiber.join(foreground)
  const approval = { hostSessionID: root.id, sourceSessionID: root.id, requestID: "workflow-launch", kind: "permission" as const,
    event: "requested" as const, text: "Approve Dynamic Workflow launch?", notify: true }
  yield* interactions.record(approval)
  yield* interactions.record(approval)
  expect(yield* current.context(root.id)).toHaveLength(1)
  expect((yield* current.context(root.id)).filter((message) => message.type === "synthetic")[0]?.text).toContain("Approve Dynamic Workflow launch?")
}), 30_000)

it.instance("nested worktree questions preserve their Main owner and reject invalid placement", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const events = yield* EventV2.Service
  const interactions = yield* WorkflowInteractionNotifier.Service
  const current = yield* SessionStore.Service
  const question = yield* Question.Service
  const database = yield* Database.Service
  const host = yield* sessions.create({ title: "Main" })
  const other = yield* sessions.create({ title: "Other" })
  const isolated = yield* sessions.create({ parentID: host.id, title: "Worktree agent" })
  const directory = AbsolutePath.make(path.join(host.directory, ".claude", "worktrees", "agent"))
  const location = { directory: AbsolutePath.make(path.join(directory, "app")) }
  const placement = { directory, origin: { directory: host.directory }, phase: "active",
    subpath: "app", baseCommit: "test-commit" }
  yield* events.publish(SessionEvent.Moved, { sessionID: isolated.id, location,
    subdirectory: RelativePath.make("app"), metadata: { taskIsolation: placement }, timestamp: yield* DateTime.now })
  const child = yield* sessions.create({ parentID: isolated.id, title: "Nested agent" })
  yield* events.publish(SessionEvent.Moved, { sessionID: child.id, location,
    subdirectory: RelativePath.make("app"), timestamp: yield* DateTime.now })
  expect(yield* interactions.resolve(isolated.id)).toEqual({ hostSessionID: host.id })
  expect(yield* interactions.resolve(child.id)).toEqual({ hostSessionID: host.id })
  const run = yield* question.ask({ sessionID: child.id, questions }).pipe(Effect.forkScoped)
  const request = yield* pollWithTimeout(question.list().pipe(Effect.map((items) => items.find((item) => item.sessionID === child.id))), "Missing worktree question")
  yield* question.reply({ requestID: request.id, answers: [["Yes"]] })
  yield* Fiber.join(run)
  const messages = yield* pollWithTimeout(current.context(host.id).pipe(Effect.map((messages) => messages.length === 2 ? messages : undefined)), "Missing worktree interaction records")
  expect(messages.every((message) => message.type === "synthetic")).toBe(true)
  expect(yield* current.context(other.id)).toHaveLength(0)
  expect(yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)).toHaveLength(1)
  for (const invalid of [
    { ...placement, origin: { directory: path.join(host.directory, "foreign") } },
    { ...placement, directory: path.join(directory, "wrong") },
    { ...placement, phase: "removed" },
    {},
  ]) {
    yield* sessions.setMetadata({ sessionID: isolated.id, metadata: { taskIsolation: invalid } })
    expect(yield* interactions.resolve(child.id)).toBeUndefined()
    yield* interactions.record({ hostSessionID: host.id, sourceSessionID: child.id, requestID: "invalid",
      kind: "question", event: "requested", text: "Must not be recorded", notify: true })
    expect(yield* current.context(host.id)).toHaveLength(2)
  }
  yield* sessions.setMetadata({ sessionID: isolated.id, metadata: { taskIsolation: placement } })
  yield* interactions.record({ hostSessionID: other.id, sourceSessionID: child.id, requestID: "foreign",
    kind: "question", event: "requested", text: "Must not leak", notify: true })
  expect(yield* current.context(other.id)).toHaveLength(0)
}), 30_000)
