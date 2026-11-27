import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Project } from "@stodex-ai/schema/project"
import { AgentV2 } from "../src/agent"
import { Catalog } from "../src/catalog"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Location } from "../src/location"
import { ModelV2 } from "../src/model"
import { ProjectTable } from "../src/project/sql"
import { ProviderV2 } from "../src/provider"
import { AbsolutePath } from "../src/schema"
import { SessionSchema } from "../src/session/schema"
import { SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { CallModelTool } from "../src/tool/call-model"
import { ToolRegistry } from "../src/tool/registry"
import { ToolOutputStore } from "../src/tool-output-store"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

test("configured media models generate, edit, submit and retrieve assets in the original conversation", async () => {
  await using tmp = await tmpdir()
  const bytes = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const requests: string[] = []
  const downloads: string[] = []
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAgMBApPLJRkAAAAASUVORK5CYII=",
    "base64",
  )
  using cdn = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      downloads.push(req.method + " " + url.pathname)
      if (req.headers.has("authorization") || req.headers.has("x-project") || req.headers.has("cookie"))
        return new Response(null, { status: 403 })
      if (url.pathname === "/clip" && url.searchParams.get("token") === "signed")
        return new Response(bytes, { headers: { "content-type": "video/mp4" } })
      if (url.pathname === "/still" && url.searchParams.get("token") === "signed")
        return new Response(png, { headers: { "content-type": "image/png" } })
      return new Response(null, { status: 404 })
    },
  })
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const route = req.method + " " + new URL(req.url).pathname
      requests.push(route)
      if (req.headers.get("authorization") !== "Bearer configured-key" || req.headers.get("x-project") !== "film") {
        return new Response(null, { status: 401 })
      }
      if (route === "POST /studio/v1/images/generations") {
        const data = await req.json()
        if (!data || typeof data !== "object" || !("model" in data) || !("size" in data) || !("prompt" in data) ||
          data.model !== "still-api" || data.size !== "1024x1024") return new Response(null, { status: 422 })
        if (data.prompt === "bad image") return Response.json({ data: [{ b64_json: bytes.toBase64() }] })
        if (data.prompt === "bad URL") return Response.json({ data: [{ url: "file:///invalid.png" }] })
        if (data.prompt !== "Bus in rain") return new Response(null, { status: 422 })
        return Response.json({ data: [{ b64_json: png.toString("base64") }] })
      }
      if (route === "POST /studio/v1/images/edits") {
        const form = await req.formData()
        const ref = form.get("image")
        if (
          form.get("model") !== "still-api" ||
          form.get("prompt") !== "At night" ||
          !(ref instanceof File) ||
          ref.name !== "first.png" ||
          ref.type !== "image/png" ||
          !png.equals(Buffer.from(await ref.arrayBuffer()))
        )
          return new Response(null, { status: 422 })
        return Response.json({ data: [{ url: new URL("/still?token=signed", cdn.url).href }] })
      }
      if (route === "POST /studio/v1/videos") {
        const form = await req.formData()
        if (form.get("prompt") === "Animate opening shot") {
          const ref = form.get("input_reference")
          if (
            form.get("seconds") !== "8" ||
            form.get("model") !== "clip-api" ||
            !(ref instanceof File) ||
            ref.name !== "second.png" ||
            ref.type !== "image/png" ||
            !png.equals(Buffer.from(await ref.arrayBuffer()))
          )
            return new Response(null, { status: 422 })
          return Response.json({ id: "from_frame", status: "queued" })
        }
        if (form.get("prompt") === "redirect submission")
          return Response.redirect(new URL("/submission", cdn.url).href, 307)
        if (
          form.get("model") !== "clip-api" ||
          form.get("prompt") !== "Rain over a bus stop" ||
          form.get("seconds") !== "8" ||
          form.get("size") !== "720x1280"
        )
          return new Response(null, { status: 422 })
        return Response.json({ id: "shot_1", status: "queued" })
      }
      if (route === "GET /studio/v1/videos/shot_1" || route === "GET /studio/v1/videos/loop")
        return Response.json({ status: "completed" })
      if (route === "GET /studio/v1/videos/streamed") return Response.json({ status: "completed" })
      if (route === "GET /studio/v1/videos/streamed/content") {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(bytes)
            await Bun.sleep(5)
            controller.enqueue(bytes)
            controller.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "video/mp4" } })
      }
      if (route === "GET /studio/v1/videos/shot_1/content")
        return Response.redirect(new URL("/clip?token=signed", cdn.url).href)
      if (route === "GET /studio/v1/videos/loop/content") return Response.redirect(req.url)
      return new Response(null, { status: 404 })
    },
  })
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      CallModelTool.node,
      ToolRegistry.node,
      SessionStore.node,
      Database.node,
      Catalog.node,
      AgentV2.node,
    ]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [
        Location.node,
        Layer.succeed(Location.Service, location(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }))),
      ],
      [Global.node, Global.layerWith({ config: path.join(tmp.path, "config"), data: tmp.path })],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ],
  )
  await Effect.gen(function* () {
    const catalog = yield* Catalog.Service
    const agents = yield* AgentV2.Service
    const store = yield* SessionStore.Service
    const db = yield* Database.Service
    const registry = yield* ToolRegistry.Service
    yield* agents.transform((draft) =>
      draft.update(toolIdentity.agent, (agent) => {
        agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
      }),
    )
    const provider = ProviderV2.ID.make("studio")
    yield* catalog.transform((draft) => {
      draft.provider.update(provider, (entry) => {
        entry.api = { type: "aisdk", package: "@ai-sdk/openai-compatible", url: new URL("/studio/v1", server.url).href }
        entry.request.body.apiKey = "configured-key"
        entry.request.headers = { "x-project": "film", "content-type": "application/json" }
      })
      for (const id of ["clip", "declared", "vision", "chat-override", "disabled"]) {
        draft.model.update(provider, ModelV2.ID.make(id), (m) => {
          m.api.id = ModelV2.ID.make("clip-api")
          m.enabled = id !== "disabled"
          m.capabilities.input = id === "clip" ? ["text", "image"] : ["text", "video"]
          m.capabilities.output = id === "vision" || id === "clip" ? ["text"] : ["video"]
          if (id === "clip") m.compat = { stodexTask: "video" }
          if (id === "chat-override") m.compat = { stodexTask: "chat" }
        })
      }
      for (const id of ["still", "image-output"]) {
        draft.model.update(provider, ModelV2.ID.make(id), (m) => {
          m.api.id = ModelV2.ID.make("still-api")
          m.capabilities.input = ["text", "image"]
          m.capabilities.output = id === "still" ? ["text"] : ["image"]
          if (id === "still") m.compat = { stodexTask: "image" }
          m.enabled = true
        })
      }
    })
    const sessionID = SessionSchema.ID.create()
    const main = { providerID: "deepseek", id: "chat-main" }
    yield* db.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(tmp.path), sandboxes: [] })
      .run()
    yield* db.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        directory: tmp.path,
        title: "Film",
        slug: "film",
        version: "test",
        model: main,
        agent: toolIdentity.agent,
      })
      .run()
    yield* store.setPermissions!(sessionID, [{ action: "*", resource: "*", effect: "allow" }])
    const call = (input: Record<string, string | number>) =>
      settleTool(registry, {
        ...toolIdentity,
        sessionID,
        call: { type: "tool-call", id: "media", name: "call_model", input },
      })
    const listed = yield* call({ action: "list", query: "video" })
    expect(
      JSON.parse(String(listed.output?.structured))
        .models.map((m: { model: string }) => m.model)
        .sort(),
    ).toEqual(["studio/clip", "studio/declared"])
    const shot = { action: "video", model: "studio/clip", prompt: "Rain over a bus stop", seconds: 8, size: "720x1280" }
    const wrong = yield* call({ ...shot, model: "studio/vision" })
    expect(wrong.output).toBeUndefined()
    expect(requests).toHaveLength(0)
    const submitted = yield* call(shot)
    expect(JSON.parse(String(submitted.output?.structured))).toEqual({
      model: shot.model,
      job: "shot_1",
      status: "queued",
    })
    const collect = { action: "video_status", model: shot.model, job: "shot_1", output_file: "shot.mp4" }
    const saved = yield* call(collect)
    expect(JSON.parse(String(saved.output?.structured))).toEqual({
      file: path.join(tmp.path, "shot.mp4"),
      bytes: bytes.length,
    })
    const duplicate = yield* call(collect)
    expect(duplicate.output).toBeUndefined()
    expect(requests).toEqual([
      "POST /studio/v1/videos",
      "GET /studio/v1/videos/shot_1",
      "GET /studio/v1/videos/shot_1/content",
    ])
    expect(downloads).toEqual(["GET /clip"])
    expect((yield* call({ ...shot, prompt: "redirect submission" })).output).toBeUndefined()
    expect((yield* call({ ...collect, job: "loop", output_file: "loop.mp4" })).output).toBeUndefined()
    expect(requests.filter((r) => r === "GET /studio/v1/videos/loop/content")).toHaveLength(5)
    expect(downloads).toEqual(["GET /clip"])
    const streamed = yield* call({ ...collect, job: "streamed", output_file: "second.mp4" })
    expect(JSON.parse(String(streamed.output?.structured)).bytes).toBe(bytes.length * 2)
    expect(
      new Uint8Array(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "second.mp4")).arrayBuffer())),
    ).toEqual(new Uint8Array([...bytes, ...bytes]))
    const images = yield* call({ action: "list", query: "image" })
    expect(
      JSON.parse(String(images.output?.structured))
        .models.map((item: { model: string }) => item.model)
        .sort(),
    ).toEqual(["studio/image-output", "studio/still"])
    const generate = {
      action: "image",
      model: "studio/still",
      prompt: "Bus in rain",
      size: "1024x1024",
      output_file: "first.png",
    }
    const first = yield* call(generate)
    expect(JSON.parse(String(first.output?.structured))).toEqual({
      file: path.join(tmp.path, "first.png"),
      bytes: png.length,
    })
    const edited = yield* call({
      ...generate,
      model: "studio/image-output",
      prompt: "At night",
      input_file: "first.png",
      output_file: "second.png",
    })
    expect(JSON.parse(String(edited.output?.structured)).bytes).toBe(png.length)
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "second.png")).arrayBuffer()))).toEqual(
      png,
    )
    expect(downloads.at(-1)).toBe("GET /still")
    const animated = yield* call({ ...shot, prompt: "Animate opening shot", input_file: "second.png" })
    expect(JSON.parse(String(animated.output?.structured)).job).toBe("from_frame")
    for (const prompt of ["bad image", "bad URL"]) {
      expect((yield* call({ ...generate, prompt, output_file: "invalid.png" })).output).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "invalid.png")).exists())).toBe(false)
    }
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "mismatch.jpg"), png))
    const beforeInvalid = requests.length
    expect((yield* call({ ...shot, input_file: "mismatch.jpg" })).output).toBeUndefined()
    expect((yield* call({ ...shot, model: "studio/declared", input_file: "first.png" })).output).toBeUndefined()
    expect((yield* call(generate)).output).toBeUndefined()
    expect(requests).toHaveLength(beforeInvalid)
    const count = requests.length
    yield* store.setPermissions!(sessionID, [{ action: "call_model", resource: "*", effect: "deny" }])
    const denied = yield* call(shot)
    expect(denied.output?.structured).toMatchObject({ kind: "permission_denied" })
    expect(requests).toHaveLength(count)
    expect((yield* store.get(sessionID))?.model).toMatchObject(main)
    expect(
      new Uint8Array(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "shot.mp4")).arrayBuffer())),
    ).toEqual(bytes)
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
}, 30_000)
