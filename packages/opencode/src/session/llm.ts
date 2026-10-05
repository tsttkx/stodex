import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { llmClient } from "@opencode-ai/core/effect/app-node-platform"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Provider } from "@/provider/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import * as Stream from "effect/Stream"
import { streamText, wrapLanguageModel, type LanguageModelMiddleware, type ModelMessage, type Tool } from "ai"
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { LLMEvent } from "@opencode-ai/llm"
import { LLMClient } from "@opencode-ai/llm/route"
import type { LLMClientService } from "@opencode-ai/llm/route"
import { GitLabWorkflowLanguageModel, type GitLabWorkflowContext } from "gitlab-ai-provider"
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
import { ContextProfile } from "./context-profile"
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
      const scope = yield* Effect.scope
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
          const reservation = await bridge.promise(Scope.fork(scope))
          const aborted = Promise.withResolvers<never>()
          const abort = () =>
            aborted.reject(input.abort.reason ?? new DOMException("The operation was aborted", "AbortError"))
          let outcome: "success" | "failure" = "failure"
          let providerFailure: { readonly error: unknown } | undefined
          // Provider setup may never settle after cancellation. The owning stream must
          // still release its reservation and stop renewing it when its scope closes.
          await bridge.promise(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const result = yield* restore(acquireCapacity())
                // An error frame can close the host scope before provider EOF.
                // Record pressure while its lease still exists on every cleanup path.
                yield* Scope.addFinalizer(
                  reservation,
                  Effect.suspend(() =>
                    providerFailure ? capacityPressure(result.lease, providerFailure.error) : Effect.void,
                  ).pipe(Effect.ensuring(Effect.suspend(() => capacity.release(result.lease, outcome)))),
                )
                yield* heartbeatCapacity(result.lease).pipe(Effect.forkIn(reservation))
                yield* Scope.addFinalizer(reservation, Effect.sync(() => input.abort.removeEventListener("abort", abort)))
                return result
              }),
            ),
          )
          let finalization: Promise<void> | undefined
          const finalize = (result: "success" | "failure", failure?: { readonly error: unknown }) => {
            if (finalization) return finalization
            outcome = result
            providerFailure ??= failure
            finalization = bridge.promise(Scope.close(reservation, Exit.void).pipe(Effect.uninterruptible))
            return finalization
          }
          input.abort.addEventListener("abort", abort, { once: true })
          if (input.abort.aborted) abort()
          const pending = Promise.resolve()
            .then(() => {
              input.abort.throwIfAborted()
              return doStream()
            })
            .then((result) => {
              if (input.abort.aborted) {
                // A provider may ignore cancellation and return later. Dispose its
                // late response without waiting for an uncooperative cancel hook.
                void result.stream.cancel(input.abort.reason).catch(() => undefined)
                input.abort.throwIfAborted()
              }
              return result
            })
          return Promise.race([pending, aborted.promise])
            .then((result) => {
              const reader = result.stream.getReader()
              return {
                ...result,
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                  async pull(controller) {
                    await Promise.race([reader.read(), aborted.promise]).then(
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
                        if (input.abort.aborted) void reader.cancel(error).catch(() => undefined)
                        await finalize("failure", { error })
                        controller.error(error)
                      },
                    )
                  },
                  async cancel(reason) {
                    await Promise.all([reader.cancel(reason), finalize("failure", providerFailure)])
                  },
                }),
              }
            })
            .catch(async (error) => {
              await finalize("failure", { error })
              throw error
            })
        },
      } satisfies LanguageModelMiddleware

      // Keep request callbacks off the cached SDK model; its workflow/token state
      // remains shared while each provider call receives its own host context.
      const runtimeLanguage = (() => {
        if (!(language instanceof GitLabWorkflowLanguageModel)) return language
        const ruleset = Permission.merge(input.agent.permission ?? [], input.permission ?? [])
        const context: GitLabWorkflowContext = {
          sessionID: input.sessionID,
          systemPrompt: prepared.system.join("\n"),
          toolExecutor: bridge.bind(async (toolName: string, argsJson: string, requestID: string) => {
            const t = prepared.tools[toolName]
            if (!t || !t.execute) {
              return { result: "", error: `Unknown tool: ${toolName}` }
            }
            try {
              const result = await t.execute(JSON.parse(argsJson), {
                toolCallId: requestID,
                messages: input.messages,
                abortSignal: input.abort,
              })
              const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
              return {
                result: output,
                metadata: typeof result === "object" ? result?.metadata : undefined,
                title: typeof result === "object" ? result?.title : undefined,
              }
            } catch (error) {
              return { result: "", error: error instanceof Error ? error.message : String(error) }
            }
          }),
          sessionPreapprovedTools: Object.keys(prepared.tools).filter((name) => {
            const match = ruleset.findLast((rule) => Wildcard.match(name, rule.permission))
            return !match || match.action === "allow"
          }),
        }
        const approvedToolsForSession = new Set<string>()
        context.approvalHandler = bridge.bind(async (approvalTools) => {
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
            context.sessionPreapprovedTools = [...context.sessionPreapprovedTools, ...uniqueNames]
            return { approved: true }
          } catch {
            return { approved: false }
          } finally {
            if (unsub) await bridge.promise(unsub)
          }
        })
        return {
          specificationVersion: language.specificationVersion,
          provider: language.provider,
          modelId: language.modelId,
          supportedUrls: language.supportedUrls,
          doStream: (options) => language.doStream(options, context),
          doGenerate: (options) => language.doGenerate(options, context),
        } satisfies LanguageModelV3
      })()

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
          ContextProfile.prepared(input.sessionID, prepared.tools)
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
      const activeTools = Object.keys(prepared.tools).filter((name) => name !== "invalid")
      if (ContextProfile.active(input.sessionID)) {
        ContextProfile.prepared(
          input.sessionID,
          Object.fromEntries(activeTools.map((name) => [name, prepared.tools[name]!])),
        )
      }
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
          activeTools,
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          maxOutputTokens: prepared.params.maxOutputTokens,
          abortSignal: input.abort,
          headers: prepared.headers,
          maxRetries: input.retries ?? 0,
          messages: prepared.messages,
          model: wrapLanguageModel({
            model: runtimeLanguage,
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
