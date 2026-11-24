import { Context, Effect, Layer, Schema } from "effect"
import { spawn } from "node:child_process"
import { isIP } from "node:net"
import path from "node:path"
import { isAllowedRequestOrigin, type CorsOptions } from "@stodex-ai/server/cors"

export type Input = { title?: string; start?: string; multiple?: boolean }

export class PickerError extends Schema.TaggedErrorClass<PickerError>()("NativeDirectoryPickerError", {
  reason: Schema.Literals(["busy", "unavailable", "failed"]),
  message: Schema.String,
}) {}

export function localPickerRequest(
  input: {
    remoteAddress?: string
    host?: string
    origin?: string
    forwardedFor?: string
  },
  cors?: CorsOptions,
) {
  if (!input.remoteAddress || !loopback(input.remoteAddress)) return false
  if (!input.host || !URL.canParse(`http://${input.host}`)) return false
  if (!loopback(new URL(`http://${input.host}`).hostname)) return false
  if (!input.origin || !URL.canParse(input.origin)) return false
  // Forwarding headers can only restrict access, never establish local identity.
  if (input.forwardedFor?.split(",").some((address) => !loopback(address.trim()))) return false
  // The bundled renderer has a trusted custom origin, while its transport is
  // still authenticated and restricted to the loopback server.
  if (input.origin === "oc://renderer") return isAllowedRequestOrigin(input.origin, input.host, cors)
  const origin = new URL(input.origin)
  if (!["http:", "https:"].includes(origin.protocol) || !loopback(origin.hostname)) return false
  if (origin.origin !== input.origin) return false
  return isAllowedRequestOrigin(input.origin, input.host, cors)
}

function loopback(input: string) {
  const address = input.replace(/^\[|\]$/g, "").toLowerCase()
  if (address === "localhost" || address === "::1") return true
  const ipv4 = address.replace(/^::ffff:/, "")
  return isIP(ipv4) === 4 && ipv4.startsWith("127.")
}

export interface Interface {
  readonly available: boolean
  readonly pick: (input: Input) => Effect.Effect<readonly string[] | null, PickerError>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/NativeDirectoryPicker") {}

export function make(available: boolean, open: Interface["pick"]): Interface {
  let active: { key: string; effect: ReturnType<Interface["pick"]> } | undefined
  return {
    available,
    pick: (input) =>
      Effect.suspend(() => {
        if (!available)
          return Effect.fail(
            new PickerError({
              reason: "unavailable",
              message: "System folder selection is unavailable on this server.",
            }),
          )
        const key = JSON.stringify([input.title ?? "", input.start ?? "", input.multiple ?? false])
        if (active)
          return active.key === key
            ? active.effect
            : Effect.fail(new PickerError({ reason: "busy", message: "A system folder picker is already open." }))
        return Effect.gen(function* () {
          const effect = yield* Effect.cached(
            open(input).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  active = undefined
                }),
              ),
            ),
          )
          active = { key, effect }
          return yield* effect
        })
      }),
  }
}

const PickerResult = Schema.Struct({ paths: Schema.NullOr(Schema.Array(Schema.String)) })

export const layer = Layer.sync(Service, () =>
  make(process.platform === "win32", (input) =>
    Effect.tryPromise({
      try: async (signal) => {
        const { directoryPickerProgram } = await import("./native-directory-picker.windows")
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = spawn(
            path.join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "WindowsPowerShell",
              "v1.0",
              "powershell.exe",
            ),
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-STA",
              "-WindowStyle",
              "Hidden",
              "-EncodedCommand",
              Buffer.from(directoryPickerProgram, "utf16le").toString("base64"),
            ],
            { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], signal },
          )
          const output: Buffer[] = []
          const errors: Buffer[] = []
          child.stdout.on("data", (chunk: Buffer) => output.push(chunk))
          child.stderr.on("data", (chunk: Buffer) => errors.push(chunk))
          child.on("error", reject)
          child.stdin.on("error", reject)
          child.on("close", (code) =>
            code === 0
              ? resolve(Buffer.concat(output).toString("utf8"))
              : reject(new Error(Buffer.concat(errors).toString("utf8") || "The system folder picker could not open.")),
          )
          child.stdin.end(JSON.stringify(input))
        })
        return Schema.decodeUnknownSync(Schema.fromJsonString(PickerResult))(stdout).paths
      },
      catch: (error) =>
        new PickerError({ reason: "failed", message: error instanceof Error ? error.message : String(error) }),
    }),
  ),
)

export * as NativeDirectoryPicker from "./native-directory-picker"
