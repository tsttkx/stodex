import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { Effect, Exit, Fiber, Layer, Option } from "effect"
import { Account } from "../../src/account/account"
import { AccountRepo } from "../../src/account/repo"
import { AccessToken, AccountID, OrgID, RefreshToken } from "../../src/account/schema"
import { testEffect } from "../lib/effect"

const truncate = LayerNode.make({
  name: "truncate-account-refresh-boundary",
  deps: [Database.node],
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db.run(sql`DELETE FROM account_state`)
      yield* database.db.run(sql`DELETE FROM account`)
    }),
  ),
})
const it = testEffect(LayerNode.compile(LayerNode.group([Account.node, AccountRepo.node, truncate])))

for (const operation of ["token", "config"] as const) {
  for (const change of ["relogin", "server-change", "renewed-expiry", "logout", "unchanged-null-expiry"] as const) {
    it.live(
      change === "unchanged-null-expiry"
        ? `${operation} refreshes unchanged credentials without a stored expiry`
        : `late ${operation} refresh cannot overwrite or reuse credentials after ${change}`,
      () =>
        Effect.gen(function* () {
          const started = Promise.withResolvers<void>()
          const released = Promise.withResolvers<void>()
          const requests: string[] = []
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({
                hostname: "127.0.0.1",
                port: 0,
                async fetch(request) {
                  const url = new URL(request.url)
                  requests.push(url.pathname)
                  if (url.pathname === "/auth/device/token") {
                    started.resolve()
                    await released.promise
                    return Response.json({
                      access_token: "stale-refreshed-access",
                      refresh_token: "stale-refreshed-refresh",
                      expires_in: 3600,
                    })
                  }
                  return Response.json({ config: { theme: "dark" } })
                },
              }),
            ),
            (server) =>
              Effect.sync(() => {
                released.resolve()
                server.stop(true)
              }),
          )
          const repo = yield* AccountRepo.Service
          const account = yield* Account.Service
          const original = {
            id: AccountID.make("refresh-boundary"),
            email: "fixture@example.invalid",
            url: server.url.origin,
            accessToken: AccessToken.make("original-access"),
            refreshToken: RefreshToken.make("original-refresh"),
            expiry: Date.now() - 1000,
            orgID: Option.none<OrgID>(),
          }
          yield* repo.persistAccount(original)
          if (change === "unchanged-null-expiry")
            yield* repo.persistToken({
              accountID: original.id,
              accessToken: original.accessToken,
              refreshToken: original.refreshToken,
              expiry: Option.none(),
            })
          const pending = yield* Effect.exit(
            operation === "token"
              ? account.token(original.id).pipe(Effect.asVoid)
              : account.config(original.id, OrgID.make("fixture-org")).pipe(Effect.asVoid),
          ).pipe(Effect.forkScoped)
          yield* Effect.promise(() => started.promise).pipe(Effect.timeout("5 seconds"))
          const replacement =
            change === "renewed-expiry"
              ? { ...original, expiry: Date.now() + 3_600_000 }
              : change === "server-change"
                ? { ...original, url: `${server.url.origin}/different-server` }
                : {
                    ...original,
                    accessToken: AccessToken.make("relogin-access"),
                    refreshToken: RefreshToken.make("relogin-refresh"),
                    expiry: Date.now() + 3_600_000,
                  }
          if (change === "logout") yield* repo.remove(original.id)
          if (change !== "logout" && change !== "unchanged-null-expiry") yield* repo.persistAccount(replacement)
          released.resolve()
          const result = yield* Fiber.join(pending)
          const stored = yield* repo.getRow(original.id)
          if (change === "unchanged-null-expiry") {
            expect(Exit.isSuccess(result)).toBe(true)
            expect(Option.getOrThrow(stored).access_token).toBe(AccessToken.make("stale-refreshed-access"))
            expect(Option.getOrThrow(stored).token_expiry).toBeGreaterThan(Date.now())
            expect(requests).toEqual(["/auth/device/token", ...(operation === "config" ? ["/api/config"] : [])])
            return
          }
          if (change === "logout") expect(Option.isNone(stored)).toBe(true)
          if (change !== "logout")
            expect(Option.getOrThrow(stored)).toMatchObject({
              url: replacement.url,
              access_token: replacement.accessToken,
              refresh_token: replacement.refreshToken,
              token_expiry: replacement.expiry,
            })
          expect(Exit.isFailure(result)).toBe(true)
          expect(requests).toEqual(["/auth/device/token"])
        }),
    )
  }
}
