import { Effect, Schema } from "effect"
import { ToolCall } from "@stodex-ai/llm"
import { Catalog } from "@stodex-ai/core/catalog"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import type { Tool } from "@stodex-ai/core/tool/tool"

/** A visual generation node invokes one configured media tool in a restricted workflow child. */
export const makeWorkflowMediaTool = (context: Tool.Context) =>
  Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const store = yield* SessionStore.Service
    const registry = yield* ToolRegistry.Service
    const catalog = yield* Catalog.Service
    const permission = yield* PermissionV2.Service
    const runtime = yield* Effect.context<never>()
    const children = new Map<string, SessionSchema.ID>()
    const override = context.permissionSource
    const policy =
      !override || override === permission
        ? permission
        : {
            ...permission,
            assert: (input: PermissionV2.AssertInput) =>
              permission.assert(input).pipe(Effect.andThen(override.assert(input))),
          }
    const call = (request: { runId: string; address: string; input: Record<string, unknown> }, signal: AbortSignal) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const action = request.input.action
          if (action !== "image" && action !== "video" && action !== "video_status")
            return yield* Effect.fail(new Error("This workflow node requires image or video generation."))
          const parent = yield* store.get(context.sessionID)
          if (!parent) return yield* Effect.fail(new Error("Workflow host conversation was not found."))
          const inherited = yield* store.permissions(parent.id)
          const key = JSON.stringify([request.runId, request.address, inherited])
          const id = children.get(key) ?? SessionSchema.ID.create()
          children.set(key, id)
          const child = yield* sessions.create({
            id,
            parentID: parent.id,
            location: parent.location,
            agent: context.agent,
            model: parent.model,
            title: action === "image" ? "Image generation" : "Video generation",
            permissions: inherited,
            metadata: {
              dynamicWorkflow: {
                workflowID: request.runId,
                agentID: request.address,
                hostSessionID: parent.id,
                interactive: context.subagentPolicy?.interactive === true,
                allowedTools: ["call_model"],
              },
            },
          })
          const tools = yield* registry.materializeForSession(child.id, inherited)
          const message = SessionMessage.ID.create()
          const call = ToolCall.make({ name: "call_model", id: "media_" + message, input: request.input })
          const track =
            permission.registerToolCall?.({
              sessionID: child.id,
              callID: call.id,
              name: call.name,
              input: request.input,
            }) ?? Effect.void
          const result = yield* Effect.acquireUseRelease(
            track,
            () =>
              tools.settle({
                sessionID: child.id,
                agent: context.agent,
                assistantMessageID: message,
                call,
                permissionSource: policy,
              }),
            () => permission.clearToolCall?.(child.id, call.id) ?? Effect.void,
          )
          if (result.result.type === "error") return yield* Effect.fail(new Error(String(result.result.value)))
          if (typeof result.output?.structured !== "string")
            return yield* Effect.fail(new Error("No media result was returned."))
          return yield* Schema.decodeUnknownEffect(Schema.UnknownFromJsonString)(result.output.structured)
        }).pipe(Effect.provide(runtime)),
        { signal },
      )
    return Object.assign(call, {
      model: async (reference: string, signal: AbortSignal) => {
        const all = await Effect.runPromise(catalog.model.available().pipe(Effect.provide(runtime)), { signal })
        const selected = all.find(model => model.providerID + "/" + model.id === reference)
        if (!selected) throw new Error("请选择已启用的媒体模型：" + reference)
        const id = selected.requestModelId ?? selected.api.id
        return { id, native: MediaGeneration.nativeMiniMax(id, selected.compat?.stodexMediaProtocol, selected.api.url) }
      },
    })
  })
