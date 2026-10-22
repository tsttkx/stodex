export * as WorkflowPermissionNotifier from "./workflow-permission-notifier"

import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Permission } from "@stodex-ai/schema/permission"
import { PermissionV1 } from "@stodex-ai/schema/permission-v1"
import { WorkflowInteractionNotifier } from "./workflow-interaction-notifier"

const layer = Layer.effectDiscard(Effect.gen(function* () {
  const events = yield* EventV2.Service
  const interactions = yield* WorkflowInteractionNotifier.Service
  const pending = new Map<string, Omit<WorkflowInteractionNotifier.RecordInput, "event" | "notify" | "text"> & { text: string }>()
  const queue = yield* Queue.unbounded<EventV2.Payload>()
  const unsubscribe = yield* events.listen((event) => Effect.sync(() => {
    if (/^permission(?:\.v2)?\.(asked|replied)$/.test(event.type)) Queue.offerUnsafe(queue, event)
  }))
  yield* Effect.addFinalizer(() => unsubscribe.pipe(Effect.andThen(Queue.shutdown(queue))))
  const consume = Effect.fn("WorkflowPermissionNotifier.consume")(function* (event: EventV2.Payload) {
    if (event.type.endsWith(".asked")) {
      const request = event.type === Permission.Event.Asked.type
        ? Schema.decodeUnknownSync(Permission.Request)(event.data)
        : (() => {
          const legacy = Schema.decodeUnknownSync(PermissionV1.Request)(event.data)
          return { id: legacy.id, sessionID: legacy.sessionID, action: legacy.permission,
            resources: legacy.patterns, metadata: legacy.metadata }
        })()
      const scope = yield* interactions.resolve(request.sessionID, { allowRoot: request.action === "workflow.start" })
      if (!scope) return
      const saved = {
        ...scope, sourceSessionID: request.sessionID, requestID: request.id, kind: "permission" as const,
        // Launch resources are internal approval keys, not user-facing targets.
        // Keep them on the permission request; notifications use its description.
        text: request.action === "workflow.start"
          ? ["待授权操作：启动 Dynamic Workflow", ...(typeof request.metadata?.description === "string" && request.metadata.description.trim()
            ? [`说明：${request.metadata.description}`] : [])].join("\n")
          : [`待授权操作：${request.action}`, ...request.resources.slice(0, 3).map((resource) =>
            `- ${resource.includes("\n") || resource.includes("\r")
              ? `多行命令或内容（${resource.split(/\r?\n/).length} 行；完整内容见对应工具记录）`
              : resource.length > 160 ? `${resource.slice(0, 157)}…` : resource}`),
            ...(request.resources.length > 3 ? [`另有 ${request.resources.length - 3} 项，详见权限请求。`] : [])].join("\n"),
      }
      pending.set(`${event.type.startsWith("permission.v2.") ? "v2" : "v1"}:${request.id}`, saved)
      // The native permission dialog and durable notification already present the
      // request. Static Main must not start a model turn merely to repeat it.
      yield* interactions.record({ ...saved, event: "requested", notify: !scope.execution,
        text: `${saved.text}\n等待你在权限弹窗选择允许或拒绝。` })
      return
    }
    const reply = Schema.decodeUnknownSync(event.type === Permission.Event.Replied.type
      ? Permission.Event.Replied.data : PermissionV1.Event.Replied.data)(event.data)
    const key = `${event.type.startsWith("permission.v2.") ? "v2" : "v1"}:${reply.requestID}`
    const saved = pending.get(key)
    if (!saved || saved.sourceSessionID !== reply.sessionID) return
    pending.delete(key)
    yield* interactions.record({ ...saved, event: reply.reply === "reject" ? "rejected" : "answered", notify: false,
      text: [saved.text.replace("待授权操作：", "已处理操作："), reply.reply === "once" ? "权限结果：本次允许；本次请求已解除等待。后续新请求按原权限规则处理。"
        : reply.reply === "always" ? "权限结果：按原弹窗的授权范围允许后续匹配操作。"
          : "权限结果：拒绝或取消，未授予权限。"].join("\n") })
  })
  // Publishing permission events must not wait for notification hooks or a model reply.
  yield* Stream.fromQueue(queue).pipe(Stream.runForEach((event) => consume(event).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Workflow permission record failed", { cause, event: event.type })),
  )), Effect.forkScoped)
}))

export const node = makeGlobalNode({ name: "workflow-permission-notifier", layer,
  deps: [EventV2.node, WorkflowInteractionNotifier.node] })
