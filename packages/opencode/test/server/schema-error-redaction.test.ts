import { NodeHttpServer } from "@effect/platform-node"
import { expect } from "bun:test"
import { Context, Effect, Layer, Logger, Schema } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi"
import {
  SchemaErrorMiddleware,
  schemaErrorLayer,
} from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { errorLayer } from "../../src/server/routes/instance/httpapi/middleware/error"
import { testEffect } from "../lib/effect"

const payload = Schema.Struct({
  password: Schema.Number,
  mode: Schema.Literals(["read", "write"]),
  params: Schema.Union([Schema.Number, Schema.Boolean]),
})
const api = HttpApi.make("redaction-probe").add(
  HttpApiGroup.make("probe")
    .add(
      HttpApiEndpoint.post("legacy", "/probe", { payload, success: Schema.Boolean }),
      HttpApiEndpoint.post("current", "/api/probe", { payload, success: Schema.Boolean }),
      HttpApiEndpoint.post("crash", "/api/crash", { payload, success: Schema.Boolean }),
    )
    .middleware(SchemaErrorMiddleware),
)
const logs: string[] = []
const it = testEffect(
  HttpRouter.serve(
    HttpApiBuilder.layer(api).pipe(
      Layer.provide(
        HttpApiBuilder.group(api, "probe", (handlers) =>
          handlers
            .handle("legacy", () => Effect.succeed(true))
            .handle("current", () => Effect.succeed(true))
            .handle("crash", () => Effect.die(new SyntaxError("handler syntax regression"))),
        ),
      ),
      Layer.provide(schemaErrorLayer),
      Layer.provide(errorLayer),
      HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(
      Logger.layer([
        Logger.make((event) => {
          logs.push(JSON.stringify(event.message))
        }),
      ]),
    ),
  ),
)

for (const url of ["/probe", "/api/probe"]) {
  for (const field of ["password", "mode", "params"] as const) {
    it.live(`${url} retains the invalid ${field} path without echoing its value`, () =>
      Effect.gen(function* () {
        const response = yield* HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyJson({ password: 123, mode: "read", params: true, [field]: "review-secret-canary" }),
          Effect.flatMap(HttpClient.execute),
        )
        expect(response.status).toBe(400)
        const body = yield* response.text
        expect(body).toContain(field)
        expect(body).not.toContain("review-secret-canary")
      }),
    )
  }
}

it.live("schema rejection logs do not record rejected credentials", () =>
  Effect.gen(function* () {
    logs.length = 0
    yield* HttpClientRequest.post("/probe").pipe(
      HttpClientRequest.bodyJson({ password: "review-log-secret", mode: "read", params: 0 }),
      Effect.flatMap(HttpClient.execute),
    )
    expect(logs.join("\n")).toContain("schema rejection")
    expect(logs.join("\n")).not.toContain("review-log-secret")
  }),
)

it.live("large invalid bodies retain a bounded diagnostic without their contents", () =>
  Effect.gen(function* () {
    const response = yield* HttpClientRequest.post("/probe").pipe(
      HttpClientRequest.setBody(
        HttpBody.text(
          JSON.stringify({ password: "review-large-secret".repeat(20_000), mode: "read", params: 0 }),
          "application/json",
        ),
      ),
      HttpClient.execute,
    )
    const body = yield* response.text
    expect(response.status).toBe(400)
    expect(body.length).toBeLessThan(2048)
    expect(body).toContain("password")
    expect(body).not.toContain("review-large-secret")
  }),
)

it.live("valid payloads still reach the handler", () =>
  Effect.gen(function* () {
    const response = yield* HttpClientRequest.post("/api/probe").pipe(
      HttpClientRequest.bodyJson({ password: 123, mode: "read", params: false }),
      Effect.flatMap(HttpClient.execute),
    )
    expect(response.status).toBe(200)
    expect(yield* response.json).toBe(true)
  }),
)

it.live("malformed JSON does not echo its contents in the response or logs", () =>
  Effect.gen(function* () {
    logs.length = 0
    const response = yield* HttpClientRequest.post("/api/probe").pipe(
      HttpClientRequest.setBody(HttpBody.text('{"password":"review-json-secret",}', "application/json")),
      HttpClient.execute,
    )
    expect(response.status).toBe(400)
    expect(yield* response.text).not.toContain("review-json-secret")
    expect(logs.join("\n")).not.toContain("review-json-secret")
  }),
)

it.live("a SyntaxError from a handler with valid JSON remains a server error", () =>
  Effect.gen(function* () {
    const response = yield* HttpClientRequest.post("/api/crash").pipe(
      HttpClientRequest.bodyJson({ password: 123, mode: "read", params: false }),
      Effect.flatMap(HttpClient.execute),
    )
    expect(response.status).toBe(500)
    expect(yield* response.text).not.toContain("handler syntax regression")
  }),
)
