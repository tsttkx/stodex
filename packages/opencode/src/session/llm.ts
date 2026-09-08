import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { llmClient } from "@opencode-ai/core/effect/app-node-platform"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Provider } from "@/provider/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Context, Effect, Exit, Fiber, Layer } from "effect"
import * as Stream from "effect/Stream"
import { streamText, wrapLanguageModel, type LanguageModelMiddleware, type ModelMessage, type Tool } from "ai"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { LLMEvent } from "@opencode-ai/llm"
import { LLMClient } from "@opencode-ai/llm/route"
import type { LLMClientService } from "@opencode-ai/llm/route"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { ProviderTransform } from "@/provider/transform"
import { Config } from "@/config/config"
import type { Agent } from "@/agent/agent"
import { MessageV2 } from "./message-v2"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { EventV2Bridge } from "@/event-v2-bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { Wildcard } from "@/util/wildcard"
import { SessionID } from "@/session/schema"
import { Auth } from "@/auth"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import * as Option from "effect/Option"
import * as OtelTracer from "@effect/opentelemetry/Tracer"
import { LLMAISDK } from "./llm/ai-sdk"
import { LLMNativeRuntime } from "./llm/native-runtime"
import { LLMRequestPrep } from "./llm/request"
import { ModelCapacity } from "@/tool/model-capacity"
import { SessionRetry } from "./retry"
import { InstanceRef } from "@/effect/instance-ref"
import { ulid } from "ulid"

export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX

export type StreamInput = {
  user: SessionV1.User
  sessionID: string
  parentSessionID?: string
  model: Provider.Model
  agent: Agent.Info
  permission?: PermissionV1.Ruleset
  system: string[]
  messages: ModelMessage[]
  small?: boolean
  tools: Record<string, Tool>
  retries?: number
  maxOutputTokens?: number
  toolChoice?: "auto" | "required" | "none"
  abort?: AbortSignal
}

export type StreamRequest = Omit<StreamInput, "abort"> & {
  abort: AbortSignal
}

export interface Interface {
  readonly stream: (input: StreamInput) => Stream.Stream<LLMEvent, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LLM") {}

export const use = serviceUse(Service)

const live: Layer.Layer<
  Service,
  never,
  | Auth.Service
  | Config.Service
  | Provider.Service
  | Plugin.Service
  | Permission.Service
  | EventV2Bridge.Service
  | LLMClientService
  | RuntimeFlags.Service
  | ModelCapacity.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const plugin = yield* Plugin.Service
    const perm = yield* Permission.Service
    const events = yield* EventV2Bridge.Service
    const llmClient = yield* LLMClient.Service
    const flags = yield* RuntimeFlags.Service
    const capacity = yield* ModelCapacity.Service

    const run = Effect.fn("LLM.run")(function* (input: StreamRequest) {
      yield* Effect.logInfo("stream", {
        providerID: input.model.providerID,
        modelID: input.model.id,
        "session.id": input.sessionID,
        small: (input.small ?? false).toString(),
        agent: input.agent.name,
        mode: input.agent.mode,
      })

      const [language, cfg, item, info] = yield* Effect.all(
        [
          provider.getLanguage(input.model),
          config.get(),
          provider.getProvider(input.model.providerID),
          auth.get(input.model.providerID),
        ],
        { concurrency: "unbounded" },
      )

      const isWorkflow = language instanceof GitLabWorkflowLanguageModel
      const prepared = yield* LLMRequestPrep.prepare({
        ...input,
        provider: item,
        auth: info,
        plugin,
        flags,
        isWorkflow,
      })

      const bridge = yield* EffectBridge.make()
      const configured =
        input.model.options["coordinatorConcurrency"] ??
        item.options?.["coordinatorConcurrency"] ??
        process.env.OPENCODE_COORDINATOR_MODEL_CONCURRENCY
      const parsed = typeof configured === "number" ? configured : Number.parseInt(String(configured ?? "4"), 10)
      const instance = yield* InstanceRef
      const acquireCapacity = Effect.fn("LLM.acquireCapacity")(function* () {
        const request = {
          provider_id: input.model.providerID,
          model_id: input.model.id,
          capacity_key: String(
            input.model.options["coordinatorCapacityKey"] ?? item.options?.["coordinatorCapacityKey"] ?? "default",
          ),
          configured_limit: Number.isFinite(parsed) ? Math.max(1, Math.min(64, parsed)) : 4,
          project_directory: instance?.directory ?? "",
          execution_id: input.parentSessionID ?? input.sessionID,
          dispatch_key: `turn_${ulid().toLowerCase()}`,
        }
        let waiting = false
        while (true) {
          if (input.abort.aborted) {
            return yield* Effect.fail(input.abort.reason ?? new DOMException("The operation was aborted", "AbortError"))
          }
          const result = yield* capacity.acquire(request)
          if (result.acquired) {
            if (waiting) {
              yield* Effect.logInfo("llm acquired model capacity", {
                providerID: input.model.providerID,
                modelID: input.model.id,
                "session.id": input.sessionID,
              })
            }
            return result
          }
          if (!waiting) {
            waiting = true
            yield* Effect.logInfo("llm waiting for model capacity", {
              providerID: input.model.providerID,
              modelID: input.model.id,
              "session.id": input.sessionID,
              effectiveLimit: result.effective_limit,
            })
          }
          yield* Effect.sleep(Math.max(25, Math.min(250, result.retry_at - Date.now())))
        }
      })
      const capacityPressure = (lease: ModelCapacity.Lease, error: unknown) => {
        const retry = SessionRetry.retryable(
          MessageV2.fromError(error, { providerID: input.model.providerID, aborted: input.abort.aborted }),
          input.model.providerID,
        )
        if (!retry) return Effect.void
        const message = retry.message.toLowerCase()
        if (
          !message.includes("rate limit") &&
          !message.includes("too many requests") &&
          !message.includes("overloaded") &&
          !message.includes("concurrency")
        )
          return Effect.void
        return capacity.pressure(lease)
      }
      const heartbeatCapacity = (lease: ModelCapacity.Lease) =>
        Effect.gen(function* () {
          yield* Effect.sleep(2_000)
          while (yield* capacity.heartbeat(lease)) yield* Effect.sleep(2_000)
          yield* Effect.logWarning("llm model capacity lease expired during a live provider turn", {
            providerID: input.model.providerID,
            modelID: input.model.id,
            "session.id": input.sessionID,
          })
        })
      const gateNativeProviderStream = (source: Stream.Stream<LLMEvent, unknown>) =>
        Stream.scoped(
          Stream.unwrap(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const acquired = yield* restore(acquireCapacity())
                yield* Effect.addFinalizer((exit) =>
                  capacity.release(acquired.lease, Exit.isSuccess(exit) ? "success" : "failure"),
                )
                yield* heartbeatCapacity(acquired.lease).pipe(Effect.forkScoped)
                return source.pipe(Stream.tapError((error) => capacityPressure(acquired.lease, error)))
              }),
            ),
          ),
        )
      const capacityMiddleware = {
        specificationVersion: "v3",
        async wrapStream({ doStream }) {
          const acquired = await bridge.promise(acquireCapacity())
          const heartbeat = bridge.fork(heartbeatCapacity(acquired.lease))
          let providerFailure: { readonly error: unknown } | undefined
          let finalization: Promise<void> | undefined
          const finalize = (outcome: "success" | "failure", failure?: { readonly error: unknown }) => {
            if (finalization) return finalization
            finalization = bridge.promise(
              Effect.gen(function* () {
                yield* Fiber.interrupt(heartbeat)
                yield* (failure ? capacityPressure(acquired.lease, failure.error) : Effect.void).pipe(
                  Effect.ensuring(capacity.release(acquired.lease, outcome)),
                )
              }).pipe(Effect.uninterruptible),
            )
            return finalization
          }
          const result = await Promise.resolve()
            .then(() => doStream())
            .catch(async (error) => {
              await finalize("failure", { error })
              throw error
            })
          const reader = result.stream.getReader()
          return {
            ...result,
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              async pull(controller) {
                await reader.read().then(
                  async (part) => {
                    if (part.done) {
                      await finalize(providerFailure ? "failure" : "success", providerFailure)
                      controller.close()
                      return
                    }
                    if (part.value.type === "error" && !providerFailure) {
                      providerFailure = { error: part.value.error }
                    }
                    controller.enqueue(part.value)
                  },
                  async (error) => {
                    await finalize("failure", { error })
                    controller.error(error)
                  },
                )
              },
              async cancel(reason) {
                const canceled = reader.cancel(reason)
                await finalize("failure", providerFailure)
                await canceled
              },
            }),
          }
        },
      } satisfies LanguageModelMiddleware

      // Wire up toolExecutor for DWS workflow models so that tool calls
      // from the workflow service are executed via opencode's tool system
      // and results sent back over the WebSocket.
      if (language instanceof GitLabWorkflowLanguageModel) {
        const workflowModel = language as GitLabWorkflowLanguageModel & {
          sessionID?: string
          sessionPreapprovedTools?: string[]
          approvalHandler?: (approvalTools: { name: string; args: string }[]) => Promise<{ approved: boolean }>
        }
        workflowModel.sessionID = input.sessionID
        workflowModel.systemPrompt = prepared.system.join("\n")
        workflowModel.toolExecutor = async (toolName, argsJson, _requestID) => {
          const t = prepared.tools[toolName]
          if (!t || !t.execute) {
            return { result: "", error: `Unknown tool: ${toolName}` }
          }
          try {
            const result = await t.execute!(JSON.parse(argsJson), {
              toolCallId: _requestID,
              messages: input.messages,
              abortSignal: input.abort,
            })
            const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
            return {
              result: output,
              metadata: typeof result === "object" ? result?.metadata : undefined,
              title: typeof result === "object" ? result?.title : undefined,
            }
          } catch (e: any) {
            return { result: "", error: e.message ?? String(e) }
          }
        }

        const ruleset = Permission.merge(input.agent.permission ?? [], input.permission ?? [])
        workflowModel.sessionPreapprovedTools = Object.keys(prepared.tools).filter((name) => {
          const match = ruleset.findLast((rule) => Wildcard.match(name, rule.permission))
          return !match || match.action !== "ask"
        })

        const approvedToolsForSession = new Set<string>()
        workflowModel.approvalHandler = bridge.bind(async (approvalTools) => {
          const uniqueNames = [...new Set(approvalTools.map((t: { name: string }) => t.name))] as string[]
          // Auto-approve tools that were already approved in this session
          // (prevents infinite approval loops for server-side MCP tools)
          if (uniqueNames.every((name) => approvedToolsForSession.has(name))) {
            return { approved: true }
          }

          const id = PermissionV1.ID.ascending()
          let unsub: EventV2.Unsubscribe | undefined
          try {
            unsub = await bridge.promise(
              events.listen((event) => {
                if (event.type !== Permission.Event.Replied.type) return Effect.void
                const data = event.data as EventV2.Data<typeof Permission.Event.Replied>
                if (data.requestID !== id) return Effect.void
                void data.reply
                return Effect.void
              }),
            )
            const toolPatterns = approvalTools.map((t: { name: string; args: string }) => {
              try {
                const parsed = JSON.parse(t.args) as Record<string, unknown>
                const title = (parsed?.title ?? parsed?.name ?? "") as string
                return title ? `${t.name}: ${title}` : t.name
              } catch {
                return t.name
              }
            })
            const uniquePatterns = [...new Set(toolPatterns)] as string[]
            await bridge.promise(
              perm.ask({
                id,
                sessionID: SessionID.make(input.sessionID),
                permission: "workflow_tool_approval",
                patterns: uniquePatterns,
                metadata: { tools: approvalTools },
                always: uniquePatterns,
                ruleset: [],
              }),
            )
            for (const name of uniqueNames) approvedToolsForSession.add(name)
            workflowModel.sessionPreapprovedTools = [...(workflowModel.sessionPreapprovedTools ?? []), ...uniqueNames]
            return { approved: true }
          } catch {
            return { approved: false }
          } finally {
            if (unsub) await bridge.promise(unsub)
          }
        })
      }

      const tracer = cfg.experimental?.openTelemetry
        ? Option.getOrUndefined(yield* Effect.serviceOption(OtelTracer.OtelTracer))
        : undefined
      const telemetryTracer = tracer
        ? new Proxy(tracer, {
            get(target, prop, receiver) {
              if (prop !== "startSpan") return Reflect.get(target, prop, receiver)
              return (...args: Parameters<typeof target.startSpan>) => {
                const span = target.startSpan(...args)
                span.setAttribute("session.id", input.sessionID)
                return span
              }
            },
          })
        : undefined

      // Runtime seam: native is an opt-in adapter over @opencode-ai/llm. It
      // either returns a ready LLMEvent stream or a concrete fallback reason.
      if (flags.experimentalNativeLlm) {
        const native = LLMNativeRuntime.stream({
          model: input.model,
          provider: item,
          auth: info,
          llmClient,
          messages: prepared.messages,
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          maxOutputTokens: prepared.params.maxOutputTokens,
          providerOptions: prepared.params.options,
          headers: prepared.headers,
          abort: input.abort,
          wrapProviderStream: gateNativeProviderStream,
        })
        if (native.type === "supported") {
          yield* Effect.logInfo("llm runtime selected", {
            "llm.runtime": "native",
            "llm.provider": input.model.providerID,
            "llm.model": input.model.id,
          })
          return {
            type: "native" as const,
            stream: native.stream,
          }
        }
        yield* Effect.logInfo("llm runtime selected", {
          "llm.runtime": "ai-sdk",
          "llm.provider": input.model.providerID,
          "llm.model": input.model.id,
          "llm.native_unsupported_reason": native.reason,
        })
        yield* Effect.logInfo("native runtime unavailable; falling back to ai-sdk", {
          providerID: input.model.providerID,
          modelID: input.model.id,
          "session.id": input.sessionID,
          small: (input.small ?? false).toString(),
          agent: input.agent.name,
          mode: input.agent.mode,
          reason: native.reason,
        })
      }

      yield* Effect.logInfo("llm runtime selected", {
        "llm.runtime": "ai-sdk",
        "llm.provider": input.model.providerID,
        "llm.model": input.model.id,
      })
      // Default runtime path: AI SDK owns provider execution and tool dispatch;
      // LLMAISDK.toLLMEvents below normalizes fullStream parts for the processor.
      return {
        type: "ai-sdk" as const,
        result: streamText({
          onError(error) {
            bridge.fork(
              Effect.logError("stream error", {
                providerID: input.model.providerID,
                modelID: input.model.id,
                "session.id": input.sessionID,
                small: (input.small ?? false).toString(),
                agent: input.agent.name,
                mode: input.agent.mode,
                error,
              }),
            )
          },
          // Copilot returns the authoritative billed amount only in provider-specific response fields.
          includeRawChunks: input.model.providerID.includes("github-copilot"),
          async experimental_repairToolCall(failed) {
            const lower = failed.toolCall.toolName.toLowerCase()
            if (lower !== failed.toolCall.toolName && prepared.tools[lower]) {
              return {
                ...failed.toolCall,
                toolName: lower,
              }
            }
            return {
              ...failed.toolCall,
              input: JSON.stringify({
                tool: failed.toolCall.toolName,
                error: failed.error.message,
              }),
              toolName: "invalid",
            }
          },
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          providerOptions: ProviderTransform.providerOptions(input.model, prepared.params.options),
          activeTools: Object.keys(prepared.tools).filter((x) => x !== "invalid"),
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          maxOutputTokens: prepared.params.maxOutputTokens,
          abortSignal: input.abort,
          headers: prepared.headers,
          maxRetries: input.retries ?? 0,
          messages: prepared.messages,
          model: wrapLanguageModel({
            model: language,
            middleware: [
              {
                specificationVersion: "v3" as const,
                async transformParams(args) {
                  if (args.type === "stream") {
                    // @ts-expect-error
                    args.params.prompt = ProviderTransform.message(
                      args.params.prompt,
                      input.model,
                      prepared.messageTransformOptions,
                    )
                  }
                  return args.params
                },
              },
              capacityMiddleware,
            ],
          }),
          experimental_telemetry: {
            isEnabled: cfg.experimental?.openTelemetry,
            functionId: "session.llm",
            tracer: telemetryTracer,
            metadata: {
              userId: cfg.username ?? "unknown",
              sessionId: input.sessionID,
            },
          },
        }),
      }
    })

    const stream: Interface["stream"] = (input) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.gen(function* () {
            const ctrl = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const ctrl = new AbortController()
                const abort = () => ctrl.abort(input.abort?.reason)
                if (input.abort?.aborted) ctrl.abort(input.abort.reason)
                else input.abort?.addEventListener("abort", abort, { once: true })
                return { ctrl, abort }
              }),
              (request) =>
                Effect.sync(() => {
                  input.abort?.removeEventListener("abort", request.abort)
                  request.ctrl.abort()
                }),
            )

            const result = yield* run({ ...input, abort: ctrl.ctrl.signal })

            if (result.type === "native") return result.stream

            // Adapter seam: both runtimes expose the same LLMEvent stream. Native
            // already returns one; AI SDK streams are converted here.
            const state = LLMAISDK.adapterState()
            return Stream.fromAsyncIterable(result.result.fullStream, (e) =>
              e instanceof Error ? e : new Error(String(e)),
            ).pipe(
              Stream.mapEffect((event) => LLMAISDK.toLLMEvents(state, event)),
              Stream.flatMap((events) => Stream.fromIterable(events)),
            )
          }),
        ),
      )

    return Service.of({ stream })
  }),
)

export const hasToolCalls = LLMRequestPrep.hasToolCalls

export const node = LayerNode.make({
  service: Service,
  layer: live,
  deps: [
    Auth.node,
    Config.node,
    Provider.node,
    Plugin.node,
    Permission.node,
    EventV2Bridge.node,
    llmClient,
    RuntimeFlags.node,
    ModelCapacity.node,
  ],
})

export * as LLM from "./llm"
