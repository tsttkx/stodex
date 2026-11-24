import { afterEach, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Global } from "@stodex-ai/core/global"
import { Workbench } from "@stodex-ai/schema/workbench"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { Project } from "@/project/project"
import { testEffect } from "../lib/effect"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(
  Layer.mergeAll(
    httpApiLayer,
    AppNodeBuilder.build(LayerNode.group([InstanceStore.node, Project.node]), [
      [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
    ]),
  ),
)
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})
const save = (directory: string, body: Workbench.Save) =>
  requestInDirectory("/web/workbench/item", directory, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

it.live(
  "workbench HTTP saves and reads real files in one directory, omits undefined keys and rejects stale revisions",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const other = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const response = yield* save(directory, {
        title: "真实页面",
        description: "",
        data: { kind: "page", content: "Hello, workspace" },
      })
      expect(response.status).toBe(200)
      const page = Schema.decodeUnknownSync(Workbench.Item)(yield* response.json)
      expect(page).not.toHaveProperty("sourceSessionID")
      const read = yield* requestInDirectory(`/web/workbench/item?id=${page.id}`, directory)
      expect(Schema.decodeUnknownSync(Workbench.Item)(yield* read.json)).toEqual(page)
      const listing = yield* requestInDirectory("/web/workbench", directory)
      expect(Schema.decodeUnknownSync(Workbench.Listing)(yield* listing.json).items).toHaveLength(1)
      const isolated = yield* requestInDirectory("/web/workbench", other)
      expect(Schema.decodeUnknownSync(Workbench.Listing)(yield* isolated.json).items).toEqual([])
      const update = yield* save(directory, {
        id: page.id,
        expectedRevision: page.revision,
        title: page.title,
        description: "Updated",
        data: page.data,
      })
      expect(update.status).toBe(200)
      yield* update.text
      const conflict = yield* save(directory, {
        id: page.id,
        expectedRevision: page.revision,
        title: page.title,
        description: "Lost update",
        data: page.data,
      })
      expect(conflict.status).toBe(409)
      yield* conflict.text
      const invalid = yield* requestInDirectory("/web/workbench/item?id=../../outside", directory)
      expect(invalid.status).toBe(400)
      yield* invalid.text
    }),
  30_000,
)

it.live(
  "image uploads carry proven provenance and reference photos survive new revisions",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKxQAAAAASUVORK5CYII="
      const upload = (metadata: Workbench.LibraryUpload) => requestInDirectory("/web/workbench/library/files", directory, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(metadata),
      })
      const decodeItem = Schema.decodeUnknownSync(Workbench.Item)
      const file = { filename: "照片.PNG", base64 }
      const local = yield* upload(file)
      expect(local.status).toBe(200)
      const ordinary = decodeItem(yield* local.json)
      expect(ordinary.image).toEqual({ source: "uploaded" })
      const reference = yield* upload({ ...file, referencePhoto: true, sourceSessionID: "session-fixture" })
      expect(reference.status).toBe(200)
      const photo = decodeItem(yield* reference.json)
      expect(photo.image).toEqual({ source: "uploaded", reference: true })
      expect(photo.sourceSessionID).toBe("session-fixture")

      yield* Effect.promise(() => Bun.write(path.join(directory, "未标注.png"), Buffer.from(base64, "base64")))
      const originUnknown = yield* save(directory, {
        title: "未标注.png", description: "", sourceSessionID: "session-fixture",
        data: { kind: "file", path: "未标注.png" },
      })
      expect(originUnknown.status).toBe(200)
      const old = decodeItem(yield* originUnknown.json)
      expect(old.image).toBeUndefined()
      const update = yield* upload({ ...file, id: photo.id, expectedRevision: photo.revision })
      expect(update.status).toBe(200)
      const updated = decodeItem(yield* update.json)
      expect(updated.image).toEqual(photo.image)
      expect(updated.revision).not.toBe(photo.revision)
      const editedLegacy = yield* upload({ ...file, filename: "未标注.png", id: old.id, expectedRevision: old.revision })
      expect(editedLegacy.status).toBe(200)
      expect(decodeItem(yield* editedLegacy.json).image).toBeUndefined()

      const invalid = yield* upload({ ...file, filename: "说明.md", referencePhoto: true })
      expect(invalid.status).toBe(400)
      yield* invalid.text
      const listing = yield* requestInDirectory("/web/workbench", directory)
      const items = Schema.decodeUnknownSync(Workbench.Listing)(yield* listing.json).items
      expect(items).toHaveLength(3)
      expect(items.find((item) => item.id === updated.id)?.image).toEqual(photo.image)
      expect(items.find((item) => item.id === old.id)?.image).toBeUndefined()
      const loaded = yield* requestInDirectory(`/web/workbench/item?id=${photo.id}`, directory)
      expect(decodeItem(yield* loaded.json)).toEqual(updated)
    }),
  30_000,
)

it.live(
  "personal library initialization imports the routed project and uses one directory across projects",
  () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const other = yield* tmpdirScoped({ config: { enabled_providers: [] } })
      const initialize = (directory: string, importProject: boolean) =>
        requestInDirectory("/web/workbench/library/initialize", directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ importProject }),
        })
      const directoryOf = Schema.decodeUnknownSync(Schema.Struct({ directory: Schema.String }))
      const source = yield* save(project, {
        title: "原项目页面",
        description: "",
        data: { kind: "page", content: "说明" },
      })
      expect(source.status).toBe(200)
      const page = Schema.decodeUnknownSync(Workbench.Item)(yield* source.json)
      const empty = yield* initialize(other, false)
      expect(empty.status).toBe(200)
      const directory = directoryOf(yield* empty.json).directory
      expect(path.relative(path.join(Global.Path.data, "library"), directory)).toBe("")
      const before = yield* requestInDirectory("/web/workbench", directory)
      expect(Schema.decodeUnknownSync(Workbench.Listing)(yield* before.json).items).toEqual([])
      const migrated = yield* initialize(project, true)
      expect(migrated.status).toBe(200)
      expect(directoryOf(yield* migrated.json).directory).toBe(directory)
      const personal = yield* requestInDirectory(`/web/workbench/item?id=${page.id}`, directory)
      expect(Schema.decodeUnknownSync(Workbench.Item)(yield* personal.json)).toEqual(page)
      const original = yield* requestInDirectory(`/web/workbench/item?id=${page.id}`, project)
      expect(Schema.decodeUnknownSync(Workbench.Item)(yield* original.json)).toEqual(page)
      const fromOther = yield* initialize(other, true)
      expect(fromOther.status).toBe(200)
      expect(directoryOf(yield* fromOther.json).directory).toBe(directory)
    }),
  30_000,
)

it.live(
  "page proposals use the selected or configured model and never save the proposed text",
  () =>
    Effect.gen(function* () {
      const calls: { path: string; authorization: string | null; body: unknown }[] = []
      const provider = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (request.method === "GET") return Response.json({ data: [{ id: "custom-writer" }] })
            calls.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization"), body: await request.json() })
            const event = (delta: object, finish_reason: "stop" | null = null) => `data: ${JSON.stringify({
              id: "page-proposal", object: "chat.completion.chunk", created: 1, model: "page-writer",
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`
            return new Response(
              event({ role: "assistant", content: "使用统一评分规则。" }) + event({}, "stop") + "data: [DONE]\n\n",
              { headers: { "content-type": "text/event-stream" } },
            )
          },
        })),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const directory = yield* tmpdirScoped({ config: {
        enabled_providers: ["page-test", "selected-page-test", "relay"],
        model: "page-test/page-writer",
        models: [{
          providerName: "Relay", catalogProvider: "openai", model: "custom-writer", apiFormat: "openai_chat",
          baseUrl: new URL("/relay/v1", provider.url).href, apiKey: "relay-writing-test-key",
        }],
        provider: {
          "page-test": {
            name: "Page QA",
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "local-only", baseURL: new URL("/v1", provider.url).href },
            models: { "page-writer": { name: "Page writer", limit: { context: 32000, output: 2048 } } },
          },
          "selected-page-test": {
            name: "Selected Page QA",
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "selected-local-only", baseURL: new URL("/selected/v1", provider.url).href },
            models: { "selected-writer": { name: "Selected writer", limit: { context: 32000, output: 2048 } } },
          },
        },
      } })
      const saved = yield* save(directory, { title: "评分工作", description: "", data: { kind: "page", content: "按规则评分。" } })
      const page = Schema.decodeUnknownSync(Workbench.Item)(yield* saved.json)
      const propose = (selection?: string, model?: { providerID: string; modelID: string }) =>
        requestInDirectory("/web/workbench/library/proposal", directory, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "revise", title: page.title, text: "措辞更明确", selection, model }),
        })
      const invalid = yield* propose()
      expect(invalid.status).toBe(400)
      expect(calls).toHaveLength(0)
      const proposal = yield* propose("按规则评分。")
      expect(proposal.status).toBe(200)
      expect(yield* proposal.json).toEqual({ text: "使用统一评分规则。" })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ path: "/v1/chat/completions", body: { model: "page-writer" } })
      expect(JSON.stringify(calls[0].body)).toContain("按规则评分。")
      expect(calls[0].body).not.toHaveProperty("tools")
      const selected = yield* propose("按规则评分。", { providerID: "selected-page-test", modelID: "selected-writer" })
      expect(selected.status).toBe(200)
      expect(calls[1]).toMatchObject({ path: "/selected/v1/chat/completions", body: { model: "selected-writer" } })
      const relay = yield* propose("按规则评分。", { providerID: "relay", modelID: "custom-writer" })
      expect(relay.status).toBe(200)
      expect(calls[2]).toMatchObject({
        path: "/relay/v1/chat/completions", authorization: "Bearer relay-writing-test-key", body: { model: "custom-writer" },
      })
      expect(JSON.stringify(calls[2].body)).not.toContain("relay-writing-test-key")
      expect(calls[2].body).not.toHaveProperty("baseURL")
      const missing = yield* propose("按规则评分。", { providerID: "selected-page-test", modelID: "unavailable" })
      expect(missing.status).toBe(400)
      expect(yield* missing.json).toMatchObject({ message: expect.stringContaining("selected-page-test/unavailable") })
      expect(calls).toHaveLength(3)
      const read = yield* requestInDirectory(`/web/workbench/item?id=${page.id}`, directory)
      expect(Schema.decodeUnknownSync(Workbench.Item)(yield* read.json)).toEqual(page)
    }),
  45_000,
)
