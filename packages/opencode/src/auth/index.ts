import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { createHash } from "node:crypto"
import { Effect, Layer, Schema, Context, Option } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { Global } from "@opencode-ai/core/global"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"

export const OAUTH_DUMMY_KEY = "opencode-oauth-dummy-key"

const file = path.join(Global.Path.data, "auth.json")

const fail = (message: string) => (cause: unknown) => new AuthError({ message, cause })

export class Oauth extends Schema.Class<Oauth>("OAuth")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
  accountId: Schema.optional(Schema.String),
  enterpriseUrl: Schema.optional(Schema.String),
}) {}

export class Api extends Schema.Class<Api>("ApiAuth")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export class WellKnown extends Schema.Class<WellKnown>("WellKnownAuth")({
  type: Schema.Literal("wellknown"),
  key: Schema.String,
  token: Schema.String,
}) {}

export const Info = Schema.Union([Oauth, Api, WellKnown]).annotate({ discriminator: "type", identifier: "Auth" })
export type Info = Schema.Schema.Type<typeof Info>

export function oauthFingerprint(info: Oauth): string {
  return `"${createHash("sha256")
    .update(
      JSON.stringify([info.refresh, info.access, info.expires, info.accountId ?? null, info.enterpriseUrl ?? null]),
    )
    .digest("hex")}"`
}

export class AuthError extends Schema.TaggedErrorClass<AuthError>()("AuthError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Interface {
  readonly get: (providerID: string) => Effect.Effect<Info | undefined, AuthError>
  readonly all: () => Effect.Effect<Record<string, Info>, AuthError>
  readonly set: (key: string, info: Info) => Effect.Effect<void, AuthError>
  readonly replace: (key: string, expected: string, info: Info) => Effect.Effect<boolean, AuthError>
  readonly remove: (key: string) => Effect.Effect<void, AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Auth") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fsys = yield* FSUtil.Service
    const flock = yield* EffectFlock.Service
    const decode = Schema.decodeUnknownOption(Info)
    const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
    const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
    const lockKey = `provider-auth:${file}`

    const read = Effect.fn("Auth.read")(function* (strict = false) {
      const env = Option.flatMap(decodeJson(process.env.OPENCODE_AUTH_CONTENT ?? ""), decodeRecord)
      const raw = Option.isSome(env)
        ? env.value
        : yield* fsys
            .readJson(file)
            .pipe(
              Effect.catch((error) =>
                strict && !(error._tag === "PlatformError" && error.reason._tag === "NotFound")
                  ? Effect.fail(error)
                  : Effect.succeed({}),
              ),
            )
      const decoded = decodeRecord(raw)
      if (strict && Option.isNone(decoded)) return yield* new AuthError({ message: "Invalid auth data" })
      return Object.fromEntries(
        Object.entries(Option.getOrElse(decoded, () => ({}))).flatMap(([provider, value]) => {
          const entry = decode(value)
          return Option.isSome(entry) ? [[provider, entry.value]] : []
        }),
      )
    })

    const all = Effect.fn("Auth.all")(() =>
      read().pipe(flock.withLock(lockKey), Effect.mapError(fail("Failed to read auth data"))),
    )

    const get = Effect.fn("Auth.get")(function* (providerID: string) {
      const data = yield* all()
      return Object.hasOwn(data, providerID) ? data[providerID] : undefined
    })

    const set = Effect.fn("Auth.set")(
      function* (key: string, info: Info) {
        const norm = key.replace(/\/+$/, "")
        const data = yield* read(true)
        if (norm !== key) delete data[key]
        delete data[norm + "/"]
        yield* fsys.writeJson(file, { ...data, [norm]: info }, 0o600)
      },
      flock.withLock(lockKey),
      Effect.mapError(fail("Failed to write auth data")),
    )

    const remove = Effect.fn("Auth.remove")(
      function* (key: string) {
        const norm = key.replace(/\/+$/, "")
        const data = yield* read(true)
        delete data[key]
        delete data[norm]
        yield* fsys.writeJson(file, data, 0o600)
      },
      flock.withLock(lockKey),
      Effect.mapError(fail("Failed to write auth data")),
    )

    const replace = Effect.fn("Auth.replace")(
      function* (key: string, expected: string, info: Info) {
        // Environment credentials remain authoritative after a disk write.
        if (Option.isSome(Option.flatMap(decodeJson(process.env.OPENCODE_AUTH_CONTENT ?? ""), decodeRecord)))
          return false
        const norm = key.replace(/\/+$/, "")
        const data = yield* read(true)
        const current = Object.hasOwn(data, norm) ? data[norm] : undefined
        if (current?.type !== "oauth" || oauthFingerprint(current) !== expected) return false
        if (norm !== key) delete data[key]
        delete data[norm + "/"]
        yield* fsys.writeJson(file, { ...data, [norm]: info }, 0o600)
        return true
      },
      flock.withLock(lockKey),
      Effect.mapError(fail("Failed to replace auth data")),
    )

    return Service.of({ get, all, set, replace, remove })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [FSUtil.node, EffectFlock.node] })

export * as Auth from "."
