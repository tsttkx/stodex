import { Config } from "@/config/config"
import { MediaModels } from "@/config/media-models"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Catalog } from "@stodex-ai/core/catalog"
import { Integration } from "@stodex-ai/core/integration"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Global } from "@stodex-ai/core/global"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { ServerEvent } from "@stodex-ai/schema/server-event"
import path from "node:path"
import { createHash } from "node:crypto"
import { GlobalBus, type GlobalEvent as GlobalBusEvent } from "@/bus/global"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@stodex-ai/core/event"
import { Installation } from "@/installation"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { noStoreCredentialResponse } from "@stodex-ai/server/credential-response"
import { Effect, Queue, RcMap, Schema, Semaphore } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as Sse from "effect/unstable/encoding/Sse"
import { RootHttpApi } from "../runtime-api"
import { GlobalUpgradeInput } from "../groups/global"
import { WebConnection } from "@/server/web-connection"

const modelSettings = ["models", "provider", "enabled_providers", "disabled_providers", "model", "small_model"] as const
const hotSettings = new Set<string>(["agent", ...modelSettings])

function signatures(settings: Config.Info) {
  return {
    agents: JSON.stringify(settings.agent ?? {}),
    // Provider entries can contain credentials. Keep only a digest between writes.
    models: createHash("sha256").update(JSON.stringify(modelSettings.map(key => settings[key]))).digest("hex"),
  }
}

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

function parseBody(body: string) {
  try {
    return JSON.parse(body || "{}") as unknown
  } catch {
    return undefined
  }
}

function eventResponse() {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    yield* Effect.logInfo("global event connected")
    const events = Stream.callback<GlobalBusEvent>((queue) => {
      const handler = (event: GlobalBusEvent) => Queue.offerUnsafe(queue, event)
      return Effect.acquireRelease(
        Effect.gen(function* () {
          const release = request.headers["x-stodex-client"] === "web"
            ? yield* Effect.promise(() => WebConnection.attach(request.headers.host ?? "", request.source))
            : undefined
          GlobalBus.on("event", handler)
          return release
        }),
        (release) => Effect.promise(async () => {
          GlobalBus.off("event", handler)
          await release?.()
        }),
      )
    })
    const heartbeat = Stream.tick("10 seconds").pipe(
      Stream.drop(1),
      Stream.map(() => ({ payload: { id: EventV2.ID.create(), type: "server.heartbeat", properties: {} } })),
    )

    return HttpServerResponse.stream(
      Stream.make({ payload: { id: EventV2.ID.create(), type: "server.connected", properties: {} } }).pipe(
        Stream.concat(events.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }))),
        Stream.map(eventData),
        Stream.pipeThroughChannel(Sse.encode()),
        Stream.encodeText,
        Stream.ensuring(Effect.logInfo("global event disconnected")),
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  })
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const config = yield* Config.Service
    const installation = yield* Installation.Service
    const bridge = yield* EffectBridge.make()
    const agents = yield* Agent.Service
    const providers = yield* Provider.Service
    const locations = yield* LocationServiceMap.Service
    const files = yield* FSUtil.Service
    const lock = yield* Semaphore.make(1)
    const applied = signatures(yield* config.getGlobal())
    const pending = new Map<string, { models: boolean; agents: boolean }>()
    const refresh = lock.withPermits(1)(Effect.gen(function* () {
      const latest = signatures(yield* config.getGlobal(true))
      const rolesChanged = latest.agents !== applied.agents
      const modelsChanged = latest.models !== applied.models
      if (!rolesChanged && !modelsChanged && !pending.size) return
      if (rolesChanged || modelsChanged) yield* config.invalidate("global")
      if (rolesChanged) yield* agents.reload("global")
      if (modelsChanged) yield* providers.reload()
      const { Config } = yield* Effect.promise(() => import("@stodex-ai/core/config"))
      const active = new Map(Array.from(yield* RcMap.keys(locations.rcMap), ref => [JSON.stringify([ref.directory, ref.workspaceID]), ref] as const))
      for (const key of pending.keys()) if (!active.has(key)) pending.delete(key)
      yield* Effect.forEach(active, ([key, ref]) => {
        const models = modelsChanged || pending.get(key)?.models === true
        const agents = rolesChanged || pending.get(key)?.agents === true
        if (!models && !agents) return Effect.void
        return Effect.gen(function* () {
          const settings = yield* Config.Service
          if (settings.reload) yield* settings.reload()
          if (models) {
            const integrations = yield* Integration.Service
            yield* integrations.reload()
            const catalog = yield* Catalog.Service
            yield* catalog.reload()
          }
          if (agents) {
            const roles = yield* AgentV2.Service
            yield* roles.reload()
          }
          pending.delete(key)
        }).pipe(Effect.provide(locations.get(ref)), Effect.catchCause(() => {
          // The shared profile was saved. One broken project must not prevent its peers from refreshing.
          pending.set(key, { models, agents })
          return Effect.logWarning("Cannot refresh saved settings in project", { directory: ref.directory, workspaceID: ref.workspaceID, models, agents })
        }))
      }, { concurrency: 4, discard: true })
      Object.assign(applied, latest)
      if (rolesChanged) {
        GlobalBus.emit("event", { directory: "global", payload: { type: ServerEvent.AgentsUpdated.type, properties: {} } })
      }
    }))
    // Each chat worker owns its own warm catalogs for this profile.
    const directory = Global.make().config
    yield* files.ensureDir(directory).pipe(Effect.orDie)
    yield* files.watch(directory).pipe(
      Stream.filter(event => ["stodex.json", "stodex.jsonc"].includes(path.basename(event.path))),
      Stream.debounce("100 millis"),
      Stream.runForEach(() => refresh.pipe(Effect.catchCause(cause => Effect.logWarning("Cannot reload user settings", cause)))),
      Effect.catchCause(cause => Effect.logWarning("Cannot watch user settings", cause)),
      Effect.forkScoped,
    )

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      return yield* eventResponse()
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* (ctx: { request: HttpServerRequest.HttpServerRequest }) {
      yield* noStoreCredentialResponse
      const info = yield* config.getGlobal(ctx.request.headers["cache-control"] === "no-cache")
      // Keep unset preferences empty without writing defaults to disk.
      return { ...info, fonts: info.fonts ?? {} }
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      yield* noStoreCredentialResponse
      const result = yield* config.updateGlobal(ctx.payload)
      const keys = Object.keys(ctx.payload).filter(key => key !== "fonts")
      if (!keys.length) return result.info
      if (keys.every(key => hotSettings.has(key))) {
        // An identical retry also repairs any interrupted refresh after the file was written.
        yield* refresh
        return result.info
      }
      if (!result.changed) return result.info
      bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return {
          status: 400,
          body: { success: false as const, error: "Unknown installation method" },
        }
      }
      const target = ctx.payload.target || (yield* installation.latest(method))
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ status: 200, body: { success: true as const, version: target } }),
        Effect.catch((err) =>
          Effect.succeed({
            status: 500,
            body: {
              success: false as const,
              error: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
      )
      if (!result.body.success) return result
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return result
    })

    const upgradeRaw = Effect.fn("GlobalHttpApi.upgradeRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const json = parseBody(body)
      if (json === undefined) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const payload = yield* Schema.decodeUnknownEffect(GlobalUpgradeInput)(json).pipe(
        Effect.map((payload) => ({ valid: true as const, payload })),
        Effect.catch(() => Effect.succeed({ valid: false as const })),
      )
      if (!payload.valid) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const result = yield* upgrade({ payload: payload.payload })
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
    })

    return handlers
      .handle("health", health)
      .handleRaw("event", event)
      .handle("mediaModelsGet", () => Effect.gen(function* () {
        yield* noStoreCredentialResponse
        return yield* Effect.tryPromise({ try: () => MediaModels.get(global.data), catch: () => new MediaModels.Error({ message: "Cannot read media settings" }) })
      }))
      .handle("mediaModelsUpdate", ({ payload }) => Effect.gen(function* () {
        yield* noStoreCredentialResponse
        return yield* Effect.tryPromise({ try: () => MediaModels.update(global.data, payload), catch: e => e instanceof MediaModels.Error ? e : new MediaModels.Error({ message: "Cannot save media settings" }) })
      }))
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("dispose", dispose)
      .handleRaw("upgrade", upgradeRaw)
  }),
)
