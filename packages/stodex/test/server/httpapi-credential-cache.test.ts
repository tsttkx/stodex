import { afterEach, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { Project } from "@/project/project"
import { testEffect } from "../lib/effect"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.mergeAll(
  httpApiLayer,
  AppNodeBuilder.build(LayerNode.group([InstanceStore.node, Project.node]), [
    [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
  ]),
))
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live("configuration preserves editable credentials without caching them, and public catalogs omit credentials", () =>
  Effect.gen(function* () {
    const provider = "cache-qa"
    const model = "cache-writer"
    const marker = "fictional-credential-list-and-cache-test"
    const directory = yield* tmpdirScoped({ config: {
      enabled_providers: [provider],
      model: `${provider}/${model}`,
      models: [{
        providerName: provider, catalogProvider: "openai", model, apiFormat: "openai_chat",
        apiKey: marker, baseUrl: "http://127.0.0.1:9/v1",
      }],
    } })

    const config = yield* requestInDirectory("/config", directory)
    expect(config.status).toBe(200)
    expect(config.headers["cache-control"]).toBe("no-store")
    expect(yield* config.text).toContain(marker)
    const settings = yield* requestInDirectory("/global/config", directory)
    expect(settings.status).toBe(200)
    expect(settings.headers["cache-control"]).toBe("no-store")
    yield* settings.text

    const http = yield* requestInDirectory("/provider", directory)
    expect(http.status).toBe(200)
    expect(http.headers["cache-control"]).toBe("no-store")
    const legacy = yield* http.text
    expect(legacy).toContain(model)
    expect(legacy).not.toContain(marker)
    const models = yield* requestInDirectory("/api/model", directory)
    expect(models.status).toBe(200)
    expect(models.headers["cache-control"]).toBe("no-store")
    const catalog = yield* models.text
    expect(catalog).toContain(model)
    expect(catalog).not.toContain(marker)
  }),
  30_000,
)
