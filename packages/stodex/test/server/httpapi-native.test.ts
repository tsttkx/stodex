import { NodeHttpServer } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi"
import { NativeDirectoryPicker } from "../../src/server/native-directory-picker"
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
