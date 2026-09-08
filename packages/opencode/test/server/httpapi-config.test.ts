import { afterEach, describe, expect } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "path"
import { Server } from "../../src/server/server"
import { Effect, Fiber } from "effect"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"
import { waitGlobalBusEvent } from "./global-bus"

function app() {
  return Server.Default().app
}

function waitDisposed(directory: string) {
  return waitGlobalBusEvent({
    message: "timed out waiting for instance disposal",
    predicate: (event) => event.payload.type === "server.instance.disposed" && event.directory === directory,
  })
}

const tmpdirEffect = (options: Parameters<typeof tmpdir>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("config HttpApi", () => {
  it.live(
    "serves local-only doctor diagnostics and preserves agent loader errors",
    Effect.gen(function* () {
      const previousOutputTokenMax = process.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX
      process.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = "invalid-doctor-value"
      const tmp = yield* tmpdirEffect({
        init: async (directory) => {
          await Bun.write(
            path.join(directory, "stodex.json"),
            JSON.stringify({
              formatter: false,
              lsp: false,
            }),
          )
          await mkdir(path.join(directory, ".stodex", "agents"), { recursive: true })
          await Bun.write(
            path.join(directory, ".stodex", "agents", "broken.md"),
            "---\ndescription: Broken agent\nmode: not-a-mode\n---\nBroken agent",
          )
        },
      })

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config/doctor", {
            headers: { "x-opencode-directory": tmp.path },
          }),
        ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previousOutputTokenMax === undefined) delete process.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX
            else process.env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = previousOutputTokenMax
          }),
        ),
      )

      const body = yield* Effect.promise(() => response.json())
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(body).toMatchObject({
        installationType: expect.any(String),
        version: expect.any(String),
        installationPath: expect.any(String),
        invokedBinary: expect.any(String),
        configInstallMethod: expect.any(String),
        ripgrepStatus: {
          working: expect.any(Boolean),
          mode: expect.stringMatching(/^(system|builtin)$/),
        },
        multipleInstallations: expect.any(Array),
        warnings: expect.any(Array),
        environmentVariables: [
          {
            name: "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX",
            status: "error",
            message: expect.stringContaining("positive integer"),
          },
        ],
        pluginErrors: expect.any(Array),
        agentParseErrors: [
          {
            path: expect.stringContaining("broken.md"),
            error: expect.stringMatching(/unrecognized|invalid/i),
          },
        ],
      })
      expect(body).not.toHaveProperty("autoUpdates")
      expect(body).not.toHaveProperty("latestVersion")
      expect(body).not.toHaveProperty("stableVersion")
    }),
    30_000,
  )

  it.live(
    "serves config update through the default server app",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ config: { formatter: false, lsp: false } })
      const disposed = yield* waitDisposed(tmp.path).pipe(Effect.forkScoped({ startImmediately: true }))

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config", {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "x-opencode-directory": tmp.path,
            },
            body: JSON.stringify({ username: "patched-user", formatter: false, lsp: false }),
          }),
        ),
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        username: "patched-user",
        formatter: false,
        lsp: false,
      })
      yield* Fiber.join(disposed)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".stodex", "stodex.json")).json())).toMatchObject({
        username: "patched-user",
        formatter: false,
        lsp: false,
      })
    }),
  )

  it.live(
    "serves config with active provider model status",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({
        config: {
          formatter: false,
          lsp: false,
          provider: {
            omniroute: {
              models: {
                "gpt-4o": {
                  status: "active",
                },
              },
            },
          },
        },
      })

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config", {
            headers: {
              "x-opencode-directory": tmp.path,
            },
          }),
        ),
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        provider: {
          omniroute: {
            models: {
              "gpt-4o": {
                status: "active",
              },
            },
          },
        },
      })
    }),
  )

  it.live(
    "reads and replaces one exact Claude-compatible permission source",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({ config: { formatter: false, lsp: false } })
      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config/permission-source/localSettings", {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              "x-opencode-directory": tmp.path,
            },
            body: JSON.stringify({
              permission: { bash: { "bun test": "allow" } },
              permissionMode: "acceptEdits",
            }),
          }),
        ),
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        permission: { bash: { "bun test": "allow" } },
        permissionMode: "acceptEdits",
      })
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".stodex", "stodex.jsonc")).json())).toEqual({
        permission: { bash: { "bun test": "allow" } },
        permission_mode: "acceptEdits",
      })

      const read = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config/permission-source/localSettings", {
            headers: { "x-opencode-directory": tmp.path },
          }),
        ),
      )
      expect(read.status).toBe(200)
      expect(yield* Effect.promise(() => read.json())).toEqual({
        permission: { bash: { "bun test": "allow" } },
        permissionMode: "acceptEdits",
      })
    }),
  )

  it.live(
    "executes the configured Claude status line through the shared daemon boundary",
    Effect.gen(function* () {
      const tmp = yield* tmpdirEffect({
        config: {
          formatter: false,
          lsp: false,
          statusLine: {
            type: "command",
            command: "printf '\\033[31mhttp status\\033[0m\\n\\n'",
            padding: 2,
          },
        },
      })

      const response = yield* Effect.promise(() =>
        Promise.resolve(
          app().request("/config/statusline", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-opencode-directory": tmp.path,
            },
            body: JSON.stringify({ input: { session_id: "api-status" } }),
          }),
        ),
      )

      const body = yield* Effect.promise(() => response.json())
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(body).toEqual({
        configured: true,
        text: "\u001b[31mhttp status\u001b[0m",
        padding: 2,
      })
    }),
    15_000,
  )
})
