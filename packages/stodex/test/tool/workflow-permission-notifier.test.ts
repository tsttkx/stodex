import { expect } from "bun:test"
import path from "node:path"
import { DateTime, Deferred, Effect, Exit, Fiber } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { AbsolutePath, RelativePath } from "@stodex-ai/core/schema"
import { SessionInputTable } from "@stodex-ai/core/session/sql"
import { SessionInput } from "@stodex-ai/core/session/input"
import { PermissionV1 } from "@stodex-ai/schema/permission-v1"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { WorkflowPermissionNotifier } from "@/tool/workflow-permission-notifier"
import { testEffect, pollWithTimeout } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  WorkflowPermissionNotifier.node, Permission.node, Session.node, SessionPrompt.node,
  SessionStore.node, Database.node, EventV2.node,
])))

it.instance("multiline shell permission notifications stay concise without altering the actual approval target", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const events = yield* EventV2.Service
    const store = yield* SessionStore.Service
    const host = yield* sessions.create({ title: "Workflow host", agent: "general" })
    const child = yield* sessions.create({ parentID: host.id, title: "Python audit", agent: "general" })
    const command = "@'\n" + "print('FULL_SCRIPT_BODY')\n".repeat(100) + "'@ | python -"
    const request = { id: PermissionV2.ID.create(), sessionID: child.id, action: "bash",
      resources: [command], save: [command], metadata: {} }
    yield* events.publish(PermissionV2.Event.Asked, request)
    yield* events.publish(PermissionV2.Event.Replied, { sessionID: child.id, requestID: request.id, reply: "once" })
    const messages = yield* pollWithTimeout(store.context(host.id).pipe(Effect.map(messages =>
      messages.filter(message => message.type === "synthetic").length === 2 ? messages : undefined)), "missing permission notifications")
    const text = messages.filter(message => message.type === "synthetic").map(message => message.text).join("\n")
    expect(text).toContain("多行命令或内容")
    expect(text).toContain("权限结果：本次允许")
    expect(text).not.toContain("FULL_SCRIPT_BODY")
    expect(text.length).toBeLessThan(700)
    expect(request.resources).toEqual([command])
    expect(request.save).toEqual([command])
  }), 30000)

for (const isolated of [false, true]) for (const reply of ["once", "always", "reject"] as const) {
  it.instance(`background permission ${reply} isolated=${isolated} retains records and cancels the stale input without changing the decision`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const permission = yield* Permission.Service
      const events = yield* EventV2.Service
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      const host = yield* sessions.create({ title: "Permission host", agent: "general" })
      const child = yield* sessions.create({ parentID: host.id, title: "Background verifier", agent: "general" })
      if (isolated) {
        const directory = AbsolutePath.make(path.join(host.directory, ".claude", "worktrees", "agent"))
        yield* events.publish(SessionEvent.Moved, { sessionID: child.id, location: { directory },
          subdirectory: RelativePath.make(""), timestamp: yield* DateTime.now,
          metadata: { taskIsolation: { directory, origin: { directory: host.directory },
            phase: "active", subpath: "", baseCommit: "test-commit" } },
        })
      }
      const other = yield* sessions.create({ title: "Other host", agent: "general" })
      const asked = yield* Deferred.make<PermissionV1.Request>()
      const unsubscribe = yield* events.listen(event => event.type === PermissionV1.Event.Asked.type
        ? Deferred.succeed(asked, event.data as PermissionV1.Request).pipe(Effect.asVoid) : Effect.void)
      yield* Effect.addFinalizer(() => unsubscribe)
      const run = yield* permission.ask({ sessionID: child.id, permission: "bash", patterns: ["bun test"],
        always: ["bun test"], metadata: {}, ruleset: [{ permission: "bash", pattern: "*", action: "ask" }] })
        .pipe(Effect.exit, Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      const before = yield* pollWithTimeout(store.context(host.id).pipe(Effect.map(messages =>
        messages.some(message => message.type === "synthetic" && message.metadata?.workflowInteraction) ? messages : undefined)), "missing permission request record")
      expect(before.some(message => message.type === "synthetic" && message.text.includes("bun test"))).toBe(true)
      expect(yield* store.context(other.id)).toEqual([])
      expect(yield* permission.list()).toHaveLength(1)
      yield* permission.reply({ requestID: request.id, reply })
      const outcome = yield* Fiber.join(run)
      expect(Exit.isSuccess(outcome)).toBe(reply !== "reject")
      yield* events.publish(PermissionV1.Event.Asked, request)
      yield* events.publish(PermissionV1.Event.Replied, { sessionID: child.id, requestID: request.id, reply })
      const after = yield* pollWithTimeout(store.context(host.id).pipe(Effect.map(messages =>
        messages.filter(message => message.type === "synthetic").length === 2 ? messages : undefined)), "missing permission result record")
      expect(after.filter(message => message.type === "synthetic")).toHaveLength(2)
      expect(after.some(message => message.type === "synthetic" && message.text.includes(reply === "reject" ? "未授予权限" : "权限结果："))).toBe(true)
      const inputs = yield* pollWithTimeout(database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie,
        Effect.map((inputs) => inputs.length === 1 && inputs[0]!.cancelled_seq !== null ? inputs : undefined)), "Stale permission reminder was not cancelled")
      expect(inputs).toHaveLength(1)
      expect(inputs[0]?.delivery).toBe("queue")
      expect(inputs[0]?.prompt.system).toContain("Do not")
      expect(yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)).toBeUndefined()
      expect(yield* permission.list()).toEqual([])
      expect(yield* store.context(other.id)).toEqual([])
    }), 30_000)
}

for (const legacy of [false, true]) for (const description of ["检查 retry-lab 的源文件与测试", undefined, 123]) {
it.instance(`workflow launch legacy=${legacy} description=${typeof description} hides approval keys without changing rejection`, () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const events = yield* EventV2.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const host = yield* sessions.create({ title: "Workflow launch", agent: "general" })
    const approvalKey = `dynamic:${"a1".repeat(32)}`
    const request = { id: PermissionV2.ID.create(), sessionID: host.id, action: "workflow.start", resources: [approvalKey],
      metadata: { ...(description === undefined ? {} : { description }), sourceHash: "a1".repeat(32), workflowID: approvalKey } }
    if (legacy) {
      yield* events.publish(PermissionV1.Event.Asked, { id: PermissionV1.ID.make(request.id), sessionID: host.id,
        permission: request.action, patterns: request.resources, always: request.resources, metadata: request.metadata })
      yield* events.publish(PermissionV1.Event.Replied, { sessionID: host.id, requestID: PermissionV1.ID.make(request.id), reply: "reject" })
    }
    if (!legacy) {
      yield* events.publish(PermissionV2.Event.Asked, request)
      yield* events.publish(PermissionV2.Event.Replied, { sessionID: host.id, requestID: request.id, reply: "reject" })
    }
    const messages = yield* pollWithTimeout(store.context(host.id).pipe(Effect.map(messages =>
      messages.filter(message => message.type === "synthetic").length === 2 ? messages : undefined)), "missing workflow launch interaction")
    const visible = messages.filter(message => message.type === "synthetic").map(message => message.text).join("\n")
    expect(visible).toContain("待授权操作：启动 Dynamic Workflow")
    expect(visible.includes("检查 retry-lab 的源文件与测试")).toBe(typeof description === "string")
    expect(visible).not.toContain(approvalKey)
    expect(visible).not.toContain("a1".repeat(32))
    expect(visible).not.toContain("说明：123")
    expect(messages.some(message => message.type === "synthetic" && message.text.includes("未授予权限"))).toBe(true)
    const inputs = yield* pollWithTimeout(database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie,
      Effect.map((inputs) => inputs.length === 1 && inputs[0]!.cancelled_seq !== null ? inputs : undefined)), "Rejected workflow launch reminder was not cancelled")
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.prompt.text).toContain("待授权操作：启动 Dynamic Workflow")
    expect(inputs[0]?.prompt.text).not.toContain(approvalKey)
    expect(inputs[0]?.prompt.text).not.toContain("a1".repeat(32))
    expect(request.resources).toEqual([approvalKey])
    expect(yield* SessionInput.promoteNextQueuedInput(database.db, events, host.id)).toBeUndefined()
  }), 30_000)
}
