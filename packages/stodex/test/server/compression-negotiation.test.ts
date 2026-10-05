import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerResponse } from "effect/unstable/http"
import { compressionLayer } from "../../src/server/routes/instance/httpapi/middleware/compression"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))
const body = "compression negotiation payload ".repeat(100)

for (const item of [
  { accept: "gzip;q=0, deflate", encoding: "deflate" },
  { accept: "gzip;q=0.1, deflate;q=0.9", encoding: "deflate" },
  { accept: "gzip;q=0", encoding: undefined },
  { accept: "x-gzip-unknown", encoding: undefined },
  { accept: "*;q=0.8", encoding: "gzip" },
  { accept: "gzip;q=0, *;q=0.8", encoding: "deflate" },
  { accept: "gzip;q=0.4, identity;q=1", encoding: undefined },
  { accept: "GZIP; Q=1, deflate;q=0.5", encoding: "gzip" },
  { accept: "gzip;q=NaN", encoding: undefined },
  { accept: "gzip;q=2", encoding: undefined },
  { accept: "gzip;q=0.1234", encoding: undefined },
  { accept: "gzip, deflate", encoding: "gzip" },
]) {
  it.live(`negotiates Accept-Encoding: ${item.accept}`, () =>
    Effect.gen(function* () {
      yield* HttpRouter.add("GET", "/probe", Effect.succeed(HttpServerResponse.text(body))).pipe(
        Layer.provide(compressionLayer),
        HttpRouter.serve,
        Layer.build,
      )
      const response = yield* HttpClientRequest.get("/probe").pipe(
        HttpClientRequest.setHeader("accept-encoding", item.accept),
        HttpClient.execute,
      )
      expect(response.status).toBe(200)
      expect(Object.hasOwn(response.headers, "content-encoding")).toBe(item.encoding !== undefined)
      expect(response.headers["content-encoding"] ?? "").toBe(item.encoding ?? "")
      expect(yield* response.text).toBe(body)
    }),
  )
}

for (const accept of ["gzip", "identity"]) {
  for (const vary of [undefined, "Origin", "Accept-Encoding, Origin", "*"]) {
    it.live(`preserves Vary ${vary ?? "absent"} for ${accept}`, () =>
      Effect.gen(function* () {
        yield* HttpRouter.add(
          "GET",
          "/probe",
          Effect.succeed(
            HttpServerResponse.text(body, {
              headers: vary ? { vary } : undefined,
            }),
          ),
        ).pipe(Layer.provide(compressionLayer), HttpRouter.serve, Layer.build)
        const response = yield* HttpClientRequest.get("/probe").pipe(
          HttpClientRequest.setHeader("accept-encoding", accept),
          HttpClient.execute,
        )
        const values = response.headers.vary
          ?.toLowerCase()
          .split(",")
          .map((value) => value.trim())
        expect(values).toEqual(
          vary === "*"
            ? ["*"]
            : vary?.includes("Origin")
              ? expect.arrayContaining(["origin", "accept-encoding"])
              : ["accept-encoding"],
        )
        expect(values?.filter((value) => value === "accept-encoding").length).toBe(vary === "*" ? 0 : 1)
        expect(yield* response.text).toBe(body)
      }),
    )
  }
}
