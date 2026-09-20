import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

test.each(["status", "stop"])(
  "%s preserves a replacement registration while the old health request finishes",
  async (method) => {
    const directory = await mkdtemp(path.join(tmpdir(), "stodex-daemon-registration-"))
    try {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `
        const { Effect } = await import("effect")
        const { NodeServices } = await import("@effect/platform-node")
        const { Daemon } = await import("./src/services/daemon")
        const { Global } = await import("@opencode-ai/core/global")
        const file = Global.Path.state + "/server.json"
        const replacement = { id: "replacement", version: "test", url: "http://127.0.0.1:1", pid: process.pid }
        let replace = true
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
          if (replace) await Bun.write(file, JSON.stringify(replacement))
          return new Response("Old server stopped", { status: 503 })
        } })
        try {
          await Bun.write(file, JSON.stringify({ id: "original", version: "test", url: server.url.href, pid: process.pid }))
          const run = () => Effect.runPromise(Daemon.Service.pipe(
            Effect.flatMap(daemon => daemon[process.env.REVIEW_DAEMON_METHOD]()),
            Effect.provide(Daemon.layer), Effect.provide(NodeServices.layer)
          ))
          await run()
          if (!(await Bun.file(file).exists())) throw new Error("Replacement registration was deleted")
          if ((await Bun.file(file).json()).id !== replacement.id) throw new Error("Replacement registration changed")
          replace = false
          await Bun.write(file, JSON.stringify({ id: "stale", url: server.url.href, pid: process.pid }))
          await run()
          if (await Bun.file(file).exists()) throw new Error("Stale registration was not removed")
          await Bun.write(file, "invalid-json")
          await run()
          if (await Bun.file(file).exists()) throw new Error("Malformed registration was not removed")
          await Effect.runPromise(Effect.gen(function* () {
            const daemon = yield* Daemon.Service
            yield* daemon.register({ _tag: "TcpAddress", hostname: "127.0.0.1", port: server.port })
            const info = yield* Effect.promise(() => Bun.file(file).json())
            if (info.pid !== process.pid || !info.id) throw new Error("Registration was not published")
          }).pipe(Effect.scoped, Effect.provide(Daemon.layer), Effect.provide(NodeServices.layer)))
          if (await Bun.file(file).exists()) throw new Error("Registration was not removed on scope exit")
          console.log("REGISTRATION_PRESERVED")
        } finally { server.stop(true) }
      `,
        ],
        cwd: path.resolve(import.meta.dir, "../.."),
        env: {
          ...process.env,
          REVIEW_DAEMON_METHOD: method,
          XDG_STATE_HOME: path.join(directory, "state"),
          XDG_CONFIG_HOME: path.join(directory, "config"),
          XDG_DATA_HOME: path.join(directory, "data"),
          XDG_CACHE_HOME: path.join(directory, "cache"),
          OPENCODE_TEST_HOME: directory,
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0) throw new Error(stderr || stdout)
      expect(stdout).toContain("REGISTRATION_PRESERVED")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  20_000,
)

test("concurrent first password reads share the committed credential", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-daemon-password-"))
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "-e",
        `
        const { Effect } = await import("effect")
        const { NodeServices } = await import("@effect/platform-node")
        const { Daemon } = await import("./src/services/daemon")
        const { Global } = await import("@opencode-ai/core/global")
        await Effect.runPromise(Effect.gen(function* () {
          const daemon = yield* Daemon.Service
          const passwords = yield* Effect.all(Array.from({ length: 20 }, () => daemon.password()), { concurrency: "unbounded" })
          const stored = yield* Effect.promise(() => Bun.file(Global.Path.state + "/password").text())
          if (new Set(passwords).size !== 1 || passwords[0] !== stored) throw new Error("Concurrent passwords disagree")
          yield* daemon.password("rotated-test-credential")
          if ((yield* daemon.password()) !== "rotated-test-credential") throw new Error("Password rotation was lost")
          console.log("PASSWORD_CONCURRENCY_OK")
        }).pipe(Effect.provide(Daemon.layer), Effect.provide(NodeServices.layer)))
      `,
      ],
      cwd: path.resolve(import.meta.dir, "../.."),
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
      signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain("PASSWORD_CONCURRENCY_OK")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 20_000)

test("separate processes agree on the first daemon password", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-daemon-processes-"))
  try {
    const results = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const child = Bun.spawn({
          cmd: [
            process.execPath,
            "-e",
            `
          const { Effect } = await import("effect")
          const { NodeServices } = await import("@effect/platform-node")
          const { createHash } = await import("node:crypto")
          const { Daemon } = await import("./src/services/daemon")
          const password = await Effect.runPromise(Daemon.Service.pipe(
            Effect.flatMap(daemon => daemon.password()),
            Effect.provide(Daemon.layer), Effect.provide(NodeServices.layer)
          ))
          console.log(createHash("sha256").update(password).digest("hex"))
        `,
          ],
          cwd: path.resolve(import.meta.dir, "../.."),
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
          signal: AbortSignal.timeout(20_000),
        })
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        if (code !== 0) throw new Error(stderr || stdout)
        return stdout.trim()
      }),
    )
    expect(new Set(results).size).toBe(1)
    expect(results[0]).toMatch(/^[a-f0-9]{64}$/)
    const files = await readdir(path.join(directory, "state"), { recursive: true })
    const file = files.find((file) => path.basename(file) === "password")!
    expect(file).toBeDefined()
    expect(
      createHash("sha256")
        .update(await Bun.file(path.join(directory, "state", file)).text())
        .digest("hex"),
    ).toBe(results[0])
    expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
