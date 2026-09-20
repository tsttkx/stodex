import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

test.each(["denied", "occupied", "explicit occupied"])("handles %s listener failure", async (scenario) => {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-listen-"))
  try {
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", `
        const { mock } = await import("bun:test")
        const http = await import("node:http")
        const createServer = http.createServer
        let attempts = 0
        // Bun on Windows maps invalid-address failures to EADDRINUSE. Inject the
        // native EACCES boundary while retaining Effect's real server layer.
        mock.module("node:http", () => ({ ...http, createServer: () => {
          const server = createServer()
          const bind = server.listen.bind(server)
          server.listen = (options, callback) => {
            if (++attempts > 1) {
              if (${scenario !== "occupied"}) throw new Error("Unexpected retry")
              return bind({ ...options, port: 0 }, callback)
            }
            queueMicrotask(() => server.emit("error", Object.assign(new Error("bind refused"), {
              code: ${JSON.stringify(scenario === "denied" ? "EACCES" : "EADDRINUSE")}
            })))
            return server
          }
          return server
        } }))
        const { Cause, Effect, Exit, Option } = await import("effect")
        const { listen } = await import("./src/commands/handlers/serve")
        const result = await Effect.runPromise(Effect.scoped(
          listen("127.0.0.1", ${scenario === "explicit occupied" ? "Option.some(4096)" : "Option.none()"}, "test-password").pipe(Effect.timeout("10 seconds"), Effect.exit)
        ))
        if (${scenario === "occupied"}) {
          if (!Exit.isSuccess(result) || attempts !== 2 || result.value._tag !== "TcpAddress")
            throw new Error("Occupied port was not retried successfully")
        } else if (!Exit.isFailure(result) || !Cause.pretty(result.cause).includes("bind refused") || attempts !== 1)
          throw new Error("Expected bind error, received " + (Exit.isFailure(result) ? Cause.pretty(result.cause) : "success"))
        console.log("BIND_ERROR_OK")
      `],
      cwd: path.resolve(import.meta.dir, "../../.."),
      env: {
        ...process.env,
        XDG_STATE_HOME: path.join(directory, "state"),
        XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"),
        XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_TEST_HOME: directory,
      },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain("BIND_ERROR_OK")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 35_000)
