import { expect } from "bun:test"
import path from "node:path"
import { DateTime, Deferred, Effect, Exit, Fiber } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { SessionInputTable } from "@opencode-ai/core/session/sql"
import { PermissionV1 } from "@opencode-ai/schema/permission-v1"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { Permission } from "@/permission"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { WorkflowPermissionNotifier } from "@/tool/workflow-permission-notifier"
import { testEffect, pollWithTimeout } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([
  WorkflowPermissionNotifier.node, Permission.node, Session.node, SessionPrompt.node,
  SessionStore.node, Database.node, EventV2.node,
])))

for (const isolated of [false, true]) for (const reply of ["once", "always", "reject"] as const) {
  it.instance(`background permission ${reply} isolated=${isolated} leaves durable records and one progress input without changing the decision`, () =>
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
      const inputs = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)
      expect(inputs).toHaveLength(1)
      expect(inputs[0]?.delivery).toBe("queue")
      expect(inputs[0]?.prompt.system).toContain("Do not")
      expect(yield* permission.list()).toEqual([])
      expect(yield* store.context(other.id)).toEqual([])
    }), 30_000)
}

it.instance("V2 workflow launch permission on Main records the request and rejection without approving it", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const events = yield* EventV2.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const host = yield* sessions.create({ title: "Workflow launch", agent: "general" })
    const request = { id: PermissionV2.ID.create(), sessionID: host.id, action: "workflow.start", resources: ["inventory-build"] }
    yield* events.publish(PermissionV2.Event.Asked, request)
    yield* events.publish(PermissionV2.Event.Replied, { sessionID: host.id, requestID: request.id, reply: "reject" })
    const messages = yield* pollWithTimeout(store.context(host.id).pipe(Effect.map(messages =>
      messages.filter(message => message.type === "synthetic").length === 2 ? messages : undefined)), "missing workflow launch interaction")
    expect(messages.some(message => message.type === "synthetic" && message.text.includes("inventory-build"))).toBe(true)
    expect(messages.some(message => message.type === "synthetic" && message.text.includes("未授予权限"))).toBe(true)
    const inputs = yield* database.db.select().from(SessionInputTable).where(eq(SessionInputTable.session_id, host.id)).all().pipe(Effect.orDie)
    expect(inputs).toHaveLength(1)
  }), 30_000)
