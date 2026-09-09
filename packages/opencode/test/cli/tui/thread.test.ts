import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import yargs from "yargs"
import { tmpdir } from "../../fixture/fixture"
import { createWorkerClient, TuiThreadCommand, resolveThreadDirectory, resolveTuiRequestTimeout } from "../../../src/cli/cmd/tui"
import { cliIt } from "../../lib/cli-process"

describe("tui thread", () => {
  test("does not time out long-running session execution requests", () => {
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/session/ses_123/message", { method: "POST" }))).toBeUndefined()
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/session/ses_123/command", { method: "POST" }))).toBeUndefined()
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/api/session/ses_123/compact", { method: "POST" }))).toBeUndefined()
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/api/session/ses_123/compact"))).toBe(60_000)
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/api/session/ses_123/message"))).toBe(60_000)
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/api/v2/session/ses_123/message"))).toBe(60_000)
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/session/ses_123/message"))).toBe(60_000)
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/api/v2/session/ses_123/command", { method: "POST" }))).toBeUndefined()
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/session/ses_123/abort", { method: "POST" }))).toBe(60_000)
    expect(resolveTuiRequestTimeout(new Request("http://opencode.internal/session", { method: "GET" }))).toBe(60_000)
  })

  test("loads the TUI integration lazily", async () => {
    const source = await Bun.file(new URL("../../../src/cli/cmd/tui.ts", import.meta.url)).text()

    expect(source).toContain('await import("../tui/layer")')
    expect(source).toMatch(/await import\(["']@\/plugin\/tui\/runtime["']\)/)
    expect(source).not.toContain('import("./app")')
  })

  test("keeps event subscriptions across a local worker restart", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        const worker = path.join(dir, "restart-worker.ts")
        await Bun.write(worker, `
          setTimeout(() => {
            postMessage(JSON.stringify({ type: "rpc.event", event: "global.event", data: "ready" }))
            setTimeout(() => { throw new Error("fixture worker stopped") }, 25)
          }, 25)
        `)
        return worker
      },
    })
    const client = createWorkerClient(tmp.extra)
    let ready = 0
    let reconnected = 0
    let resolve: (() => void) | undefined
    const complete = new Promise<void>((done) => {
      resolve = done
    })
    client.on<string>("global.event", (event) => {
      if (event !== "ready") return
      ready++
      if (ready >= 2 && reconnected >= 1) resolve?.()
    })
    client.onReconnect(() => {
      reconnected++
      if (ready >= 2) resolve?.()
    })

    try {
      await Promise.race([
        complete,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("worker did not reconnect")), 5_000)),
      ])
      expect(ready).toBeGreaterThanOrEqual(2)
      expect(reconnected).toBeGreaterThanOrEqual(1)
    } finally {
      client.stop()
    }
  }, 10_000)

  async function check(project?: string) {
    await using tmp = await tmpdir({ git: true })
    const link = path.join(path.dirname(tmp.path), path.basename(tmp.path) + "-link")
    const type = process.platform === "win32" ? "junction" : "dir"

    try {
      await fs.symlink(tmp.path, link, type)
      expect(resolveThreadDirectory(project, link, tmp.path)).toBe(tmp.path)
    } finally {
      await fs.rm(link, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  test("uses the real cwd when PWD points at a symlink", async () => {
    await check()
  })

  test("uses the real cwd after resolving a relative project from PWD", async () => {
    await check(".")
  })

  test("resolves a relative mini project from PWD when cwd differs", async () => {
    await using pwd = await tmpdir({ git: true })
    await using cwd = await tmpdir({ git: true })

    expect(resolveThreadDirectory(".", pwd.path, cwd.path)).toBe(pwd.path)
    expect(resolveThreadDirectory(undefined, pwd.path, cwd.path)).toBe(cwd.path)
  })

  test("parses supported --no-replay forms", async () => {
    for (const option of ["--no-replay", "--no-replay=true", "--noReplay"]) {
      const args = await yargs([])
        .command({ ...TuiThreadCommand, handler: () => {} })
        .exitProcess(false)
        .parse(["--mini", option, "--replay-limit", "10"])

      expect(args.replay === false || args.noReplay === true).toBe(true)
      expect(args.replayLimit).toBe(10)
    }
  })

  test("preserves boolean negation for existing options", async () => {
    const args = await yargs([])
      .command({ ...TuiThreadCommand, handler: () => {} })
      .exitProcess(false)
      .parse(["--mdns", "--no-mdns"])

    expect(args.mdns).toBe(false)
  })

  cliIt.live("rejects mini-only options without --mini", ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["--replay-limit", "10"])

      opencode.expectExit(result, 1)
      expect(result.stderr).toContain("--replay-limit requires --mini")
    }),
  )

  cliIt.live("routes attached sessions to mini mode", ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["attach", "http://127.0.0.1:1", "--mini"])

      opencode.expectExit(result, 1)
      expect(result.stderr).toContain("--mini requires a TTY stdout")
    }),
  )

  cliIt.live("rejects network options in mini mode", ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["--mini", "--port", "4096"])

      opencode.expectExit(result, 1)
      expect(result.stderr).toContain("--port cannot be used with --mini")
    }),
  )
})
