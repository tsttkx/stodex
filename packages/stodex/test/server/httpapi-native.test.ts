import { NodeHttpServer } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { NativeDirectoryPicker } from "../../src/server/native-directory-picker"
import { NativeFileActions } from "../../src/server/native-file-actions"
import { tmpdir } from "../fixture/fixture"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { ServerAuth } from "../../src/server/auth"
import { NativeApi } from "../../src/server/routes/instance/httpapi/groups/native"
import { nativeHandlers } from "../../src/server/routes/instance/httpapi/handlers/native"
import { Authorization, authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import {
  schemaErrorLayer,
  SchemaErrorMiddleware,
} from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { testEffect } from "../lib/effect"

const testApi = HttpApi.make("stodex-root")
  .addHttpApi(NativeApi)
  .middleware(SchemaErrorMiddleware)
  .middleware(Authorization)
const opened: string[] = []
const openedActions: ("open" | "reveal")[] = []
const it = testEffect(
  HttpRouter.serve(
    HttpApiBuilder.layer(testApi).pipe(
      Layer.provide(nativeHandlers),
      Layer.provide([authorizationLayer, schemaErrorLayer]),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(
      Layer.succeed(
        NativeFileActions.Service,
        NativeFileActions.make(async (target, action) => {
          opened.push(target)
          openedActions.push(action)
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        NativeDirectoryPicker.Service,
        NativeDirectoryPicker.make(true, (input) => {
          if (input.title === "busy" || input.title === "failed")
            return Effect.fail(
              new NativeDirectoryPicker.PickerError({ reason: input.title, message: "picker test failure" }),
            )
          return input.title === "cancel" ? Effect.succeed(null) : Effect.succeed([input.start ?? "C:\\"])
        }),
      ),
    ),
    Layer.provide(ServerAuth.Config.configLayer({ password: Option.some("picker-test"), username: "stodex" })),
  ),
)

const headers = { origin: "http://localhost:43568", authorization: `Basic ${btoa("stodex:picker-test")}` }

it.live("file actions use existing native paths and preserve local browser authorization", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.promise(() => tmpdir({ git: false }))
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const file = path.join(tmp.path, "中文 空格 $(literal) 文件.html")
        yield* Effect.promise(() => Bun.write(file, "<!doctype html><h1>Native actions</h1>"))
        for (const action of ["open", "reveal"] as const) {
          const response = yield* HttpClientRequest.post("/native/file/open").pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyJson({ path: file, action }),
            Effect.flatMap(HttpClient.execute),
          )
          expect(response.status).toBe(200)
          const target = yield* Effect.promise(() => realpath(file))
          expect(opened.at(-1)).toBe(action === "open" ? target : path.dirname(target))
          expect(openedActions.at(-1)).toBe(action)
        }
        const count = opened.length
        for (const [extra, payload, status] of [
          [{ authorization: undefined }, { path: file, action: "open" }, 401],
          [{ origin: "https://example.com" }, { path: file, action: "open" }, 403],
          [{ origin: undefined }, { path: file, action: "open" }, 403],
          [{ "x-forwarded-for": "203.0.113.4" }, { path: file, action: "open" }, 403],
          [{}, { path: "relative.html", action: "open" }, 400],
          [{}, { path: `${file}\0`, action: "open" }, 400],
          [{}, { path: `${file}.missing`, action: "open" }, 404],
          [{}, { path: file, action: "unknown" }, 400],
        ] as const) {
          const response = yield* HttpClientRequest.post("/native/file/open").pipe(
            HttpClientRequest.setHeaders({ ...headers, ...extra }),
            HttpClientRequest.bodyJson(payload),
            Effect.flatMap(HttpClient.execute),
          )
          expect(response.status).toBe(status)
        }
        expect(opened.length).toBe(count)
      }),
      Effect.promise(() => tmp[Symbol.asyncDispose]()),
    )
  }),
)

it.live("native endpoint preserves auth and rejects requests without local browser origin", () =>
  Effect.gen(function* () {
    const unauthorized = yield* HttpClientRequest.get("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders({ origin: headers.origin }),
      HttpClient.execute,
    )
    expect(unauthorized.status).toBe(401)
    for (const origin of [undefined, "null", "http://192.168.1.20", "https://app.opencode.ai"]) {
      const response = yield* HttpClientRequest.post("/native/directory-picker").pipe(
        HttpClientRequest.setHeaders({ ...headers, origin }),
        HttpClientRequest.bodyJson({}),
        Effect.flatMap(HttpClient.execute),
      )
      expect(response.status).toBe(403)
    }
  }),
)

it.live("native endpoint accepts JSON path/title data and returns selected paths or cancel", () =>
  Effect.gen(function* () {
    const capability = yield* HttpClientRequest.get("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClient.execute,
    )
    expect(capability.status).toBe(200)
    expect(yield* capability.json).toEqual({ available: true })
    const sameOrigin = yield* HttpClientRequest.get("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders({
        authorization: headers.authorization,
        referer: "http://localhost:43568/new-session",
      }),
      HttpClient.execute,
    )
    expect(sameOrigin.status).toBe(200)
    const noPostOrigin = yield* HttpClientRequest.post("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders({
        authorization: headers.authorization,
        referer: "http://localhost:43568/new-session",
      }),
      HttpClientRequest.bodyJson({}),
      Effect.flatMap(HttpClient.execute),
    )
    expect(noPostOrigin.status).toBe(403)
    for (const payload of [{ title: '选目录 $(literal) "name"', start: "D:\\中文 空目录" }, { title: "cancel" }]) {
      const response = yield* HttpClientRequest.post("/native/directory-picker").pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyJson(payload),
        Effect.flatMap(HttpClient.execute),
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ paths: payload.start ? [payload.start] : null })
    }
  }),
)

it.live("native endpoint rejects malformed input and proxy headers reporting a remote caller", () =>
  Effect.gen(function* () {
    const invalid = yield* HttpClientRequest.post("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.bodyJson({ title: 42 }),
      Effect.flatMap(HttpClient.execute),
    )
    expect(invalid.status).toBe(400)
    const remote = yield* HttpClientRequest.post("/native/directory-picker").pipe(
      HttpClientRequest.setHeaders({ ...headers, "x-forwarded-for": "203.0.113.4" }),
      HttpClientRequest.bodyJson({}),
      Effect.flatMap(HttpClient.execute),
    )
    expect(remote.status).toBe(403)
  }),
)

it.live("native endpoint preserves typed busy and unavailable failures", () =>
  Effect.gen(function* () {
    for (const title of ["busy", "failed"]) {
      const response = yield* HttpClientRequest.post("/native/directory-picker").pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyJson({ title }),
        Effect.flatMap(HttpClient.execute),
      )
      expect(response.status).toBe(title === "busy" ? 409 : 503)
      expect(yield* response.json).toEqual({ message: "picker test failure" })
    }
  }),
)
