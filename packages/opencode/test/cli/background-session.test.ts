import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { pollWithTimeout } from "../lib/effect"
import { testProviderConfig } from "../lib/test-provider"
import { reply } from "../lib/llm-server"

describe("background Session CLI", () => {
  cliIt.live(
    "--worktree enters before execution and unattached completed hosts retire after five idle minutes",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const stateDirectory = path.join(home, "worktree-hosts")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          autoMemoryEnabled: false,
          autoDreamEnabled: false,
        })
        const env = {
          STODEX_AGENT_HOST_STATE: stateDirectory,
          OPENCODE_CONFIG_CONTENT: config,
          STODEX_DISABLE_AUTO_MEMORY: "1",
        }
        const hosts = SessionHost.manager({ stateDirectory, env: { ...isolatedEnv(home, config), ...env } })
        yield* Effect.addFinalizer(() =>
          hosts.list().pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, (row) => hosts.stop(row.sessionID), { discard: true })),
            Effect.orDie,
          ),
        )
        const git = (args: string[]) =>
          Effect.promise(async () => {
            const child = Bun.spawn(["git", "-C", home, ...args], { stdout: "pipe", stderr: "pipe" })
            const output = await new Response(child.stdout).text()
            const error = await new Response(child.stderr).text()
            if (await child.exited) throw new Error(error)
            return output
          })
        yield* git(["init"])
        yield* git(["config", "user.name", "CLI Worktree"])
        yield* git(["config", "user.email", "cli@example.test"])
        yield* Effect.promise(() => Bun.write(path.join(home, "seed.txt"), "seed"))
        yield* git(["add", "seed.txt"])
        yield* git(["commit", "-m", "initial"])
        const isMain = (hit: { body: Record<string, unknown> }) =>
          Array.isArray(hit.body.tools) && JSON.stringify(hit.body.tools).includes('"name":"Task"')
        yield* llm.pushMatch(isMain, reply().tool("write", { path: "cli-result.txt", content: "isolated CLI" }))
        yield* llm.pushMatch(isMain, reply().text("WORKTREE_CLI_DONE").stop())
        const result = yield* opencode.spawn(
          [
            "--bg",
            "--worktree",
            "cli-proof",
            "--model",
            "test/test-model",
            "--permission-mode",
            "bypassPermissions",
            "write the result",
          ],
          { env, timeoutMs: 60_000 },
        )
        opencode.expectExit(result, 0)
        const sessionID = SessionSchema.ID.make(result.stdout.match(/ses_[a-zA-Z0-9_-]+/)![0])
        const host = (yield* hosts.list()).find((row) => row.sessionID === sessionID)!
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (await (await fetch(`${host.url}/api/agent-view/${sessionID}/status`, { headers: host.headers })).json())
              .data.status === "completed"
              ? true
              : undefined,
          ),
          "worktree CLI did not complete",
          "30 seconds",
        )
        expect(
          yield* Effect.promise(() =>
            Bun.file(path.join(home, ".claude", "worktrees", "cli-proof", "cli-result.txt")).text(),
          ),
        ).toBe("isolated CLI")
        expect(yield* Effect.promise(() => Bun.file(path.join(home, "cli-result.txt")).exists())).toBe(false)
        expect((yield* llm.hits).filter(isMain)).toHaveLength(2)
        const lease = yield* Effect.acquireRelease(
          Effect.promise(() => SessionHost.attach(sessionID, { stateDirectory })),
          (lease) => Effect.promise(() => lease.release()),
        )
        const start = Date.now()
        for (let minute = 0; minute <= 60; minute++)
          expect(yield* hosts.collectIdle(sessionID, start + minute * 60_000)).toBe(false)
        expect((yield* hosts.ensure({ sessionID, directory: home })).pid).toBe(host.pid)
        yield* Effect.promise(() => lease.release())
        for (let minute = 61; minute < 65; minute++)
          expect(yield* hosts.collectIdle(sessionID, start + minute * 60_000)).toBe(false)
        expect(yield* hosts.collectIdle(sessionID, start + 65 * 60_000)).toBe(true)
        expect(yield* hosts.list()).toEqual([])
        expect(
          yield* Effect.promise(() =>
            Bun.file(path.join(home, ".claude", "worktrees", "cli-proof", "cli-result.txt")).exists(),
          ),
        ).toBe(true)
      }),
    240_000,
  )
  cliIt.live(
    "full-ID resume preserves its host; explicit forks copy history and apply options without replay",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const stateDirectory = path.join(home, "resume-hosts")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          autoMemoryEnabled: false,
          autoDreamEnabled: false,
        })
        const env = {
          STODEX_AGENT_HOST_STATE: stateDirectory,
          OPENCODE_CONFIG_CONTENT: config,
          STODEX_DISABLE_AUTO_MEMORY: "1",
        }
        const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, config) })
        yield* Effect.addFinalizer(() =>
          hosts.list().pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, (row) => hosts.stop(row.sessionID), { discard: true })),
            Effect.orDie,
          ),
        )
        const isMain = (hit: { body: Record<string, unknown> }) =>
          Array.isArray(hit.body.tools) && JSON.stringify(hit.body.tools).includes('"name":"Task"')
        yield* llm.pushMatch(isMain, reply().text("ORIGINAL_HISTORY").stop())
        const created = yield* opencode.spawn(["--bg", "--name", "resume-proof", "first request"], {
          timeoutMs: 60_000,
          env,
        })
        opencode.expectExit(created, 0)
        const sourceID = SessionSchema.ID.make(created.stdout.match(/ses_[a-zA-Z0-9_-]+/)![0])
        const original = (yield* hosts.list()).find((host) => host.sessionID === sourceID)!
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (
              await (
                await fetch(`${original.url}/api/session/${sourceID}/message`, { headers: original.headers })
              ).text()
            ).includes("ORIGINAL_HISTORY")
              ? true
              : undefined,
          ),
          "original background response did not settle",
          "30 seconds",
        )
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (
              await (
                await fetch(`${original.url}/api/agent-view/${sourceID}/status`, { headers: original.headers })
              ).json()
            ).data.status === "completed"
              ? true
              : undefined,
          ),
          "original background owner did not finish",
          "30 seconds",
        )
        const before = (yield* llm.hits).filter(isMain).length
        const explicit = [
          { permission: "bash", pattern: "rm *", action: "deny" },
          { permission: "read", pattern: "*", action: "allow" },
        ]
        const seeded = yield* Effect.promise(() =>
          fetch(`${original.url}/session/${sourceID}`, {
            method: "PATCH",
            headers: { ...original.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              permission: [
                ...explicit,
                { permission: "*", pattern: "*", action: "allow", origin: "mode" },
                { permission: "edit", pattern: "*", action: "deny", origin: "mode" },
              ],
            }),
          }),
        )
        if (!seeded.ok) return yield* Effect.die(yield* Effect.promise(() => seeded.text()))
        expect(seeded.ok).toBe(true)
        for (const mode of ["auto", "acceptEdits", "default"] as const) {
          const resumed = yield* opencode.spawn(
            ["--bg", "--resume", sourceID, "--model", "test/test-model", "--permission-mode", mode],
            { timeoutMs: 60_000, env },
          )
          opencode.expectExit(resumed, 0)
          expect(resumed.stdout).toContain(sourceID)
          expect((yield* hosts.ensure({ sessionID: sourceID, directory: home })).pid).toBe(original.pid)
          expect((yield* llm.hits).filter(isMain)).toHaveLength(before)
          const current = yield* Effect.promise(async () =>
            (await fetch(`${original.url}/session/${sourceID}`, { headers: original.headers })).json(),
          )
          expect(current.metadata.permissionMode).toBe(mode)
          expect(current.permission).toEqual([
            { permission: "edit", pattern: "*", action: mode === "default" ? "ask" : "allow", origin: "mode" },
            { permission: "bash", pattern: "*", action: "ask", origin: "mode" },
            { permission: "external_directory", pattern: "*", action: "ask", origin: "mode" },
            { permission: "workflow.start", pattern: "*", action: "ask", origin: "mode" },
            ...explicit,
          ])
          expect(current.permission).not.toContainEqual({
            permission: "*",
            pattern: "*",
            action: "allow",
            origin: "mode",
          })
        }
        yield* llm.pushMatch(isMain, reply().text("FORK_ONLY_RESPONSE").stop())
        const copied = yield* opencode.spawn(
          ["--bg", "--resume", sourceID, "--fork-session", "--name", "fork-proof", "only the copy continues"],
          { timeoutMs: 60_000, env },
        )
        opencode.expectExit(copied, 0)
        const childID = SessionSchema.ID.make(copied.stdout.match(/ses_[a-zA-Z0-9_-]+/)![0])
        expect(childID).not.toBe(sourceID)
        expect(copied.stderr).not.toContain("Created background copy")
        const child = (yield* hosts.list()).find((host) => host.sessionID === childID)!
        expect(child.pid).not.toBe(original.pid)
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (
              await (await fetch(`${child.url}/api/session/${childID}/message`, { headers: child.headers })).text()
            ).includes("FORK_ONLY_RESPONSE")
              ? true
              : undefined,
          ),
          "copied session did not run",
          "30 seconds",
        )
        const childHistory = yield* Effect.promise(async () =>
          (await fetch(`${child.url}/api/session/${childID}/message`, { headers: child.headers })).text(),
        )
        expect(childHistory).toContain("ORIGINAL_HISTORY")
        expect((yield* llm.hits).filter(isMain)).toHaveLength(before + 1)
        expect(
          yield* Effect.promise(async () =>
            (await fetch(`${original.url}/api/session/${sourceID}/message`, { headers: original.headers })).text(),
          ),
        ).not.toContain("FORK_ONLY_RESPONSE")
        yield* hosts.stop(sourceID)
        yield* hosts.stop(childID)
        expect(yield* hosts.list()).toEqual([])
      }),
    180_000,
  )
  test("idle time excludes sleep gaps, activity, attached, pinned and blocked observations", () => {
    const first = SessionHost.idleTime(undefined, { now: 0, updatedAt: 1, eligible: true })
    const minute = SessionHost.idleTime(first, { now: 60_000, updatedAt: 1, eligible: true })
    expect(minute.elapsed).toBe(60_000)
    expect(SessionHost.idleTime(minute, { now: 4_000_000, updatedAt: 1, eligible: true }).elapsed).toBe(0)
    expect(SessionHost.idleTime(minute, { now: 120_000, updatedAt: 2, eligible: true }).elapsed).toBe(0)
    expect(SessionHost.idleTime(minute, { now: 120_000, updatedAt: 1, eligible: false }).elapsed).toBe(0)
    expect(SessionHost.idleTime(minute, { now: 59_000, updatedAt: 1, eligible: true }).elapsed).toBe(0)
  })

  cliIt.live(
    "--bg rejects print mode before starting a host or provider",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const stateDirectory = path.join(home, "hosts")
        const result = yield* opencode.spawn(["--bg", "--print", "must not start"], {
          env: { STODEX_AGENT_HOST_STATE: stateDirectory },
        })
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain("--bg cannot be combined")
        expect(yield* SessionHost.manager({ stateDirectory }).list()).toEqual([])
        expect(yield* llm.calls).toBe(0)
      }),
    45_000,
  )

  cliIt.live(
    "--bg exits while its provider runs and agents --json discovers the same host",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const stateDirectory = path.join(home, "hosts")
        const hosts = SessionHost.manager({
          stateDirectory,
          env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))),
        })
        yield* Effect.addFinalizer(() =>
          hosts.list().pipe(
            Effect.flatMap((hostsList) =>
              Effect.forEach(hostsList, (host) => hosts.stop(host.sessionID), { discard: true }),
            ),
            Effect.orDie,
          ),
        )
        const gate = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
        yield* llm.pushMatch(
          (hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0,
          reply().wait(gate.promise).text("background CLI complete").stop(),
        )
        const result = yield* opencode.spawn(
          ["--bg", "--name", "host-proof", "--model", "test/test-model", "finish CLI proof"],
          {
            timeoutMs: 60_000,
            env: { STODEX_AGENT_HOST_STATE: stateDirectory },
          },
        )
        opencode.expectExit(result, 0)
        const sessionID = SessionSchema.ID.make(result.stdout.match(/ses_[a-zA-Z0-9_-]+/)![0])
        const host = (yield* hosts.list()).find((host) => host.sessionID === sessionID)!
        expect(host.background).toBe(true)
        yield* pollWithTimeout(
          llm.hits.pipe(
            Effect.map((hits) =>
              hits.some((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0) ? true : undefined,
            ),
          ),
          "the background CLI did not begin its provider",
          "30 seconds",
        )
        const listed = yield* opencode.spawn(["agents", "--json"], {
          timeoutMs: 45_000,
          env: { STODEX_AGENT_HOST_STATE: stateDirectory },
        })
        opencode.expectExit(listed, 0)
        expect(JSON.parse(listed.stdout)).toContainEqual(
          expect.objectContaining({ sessionID, title: "host-proof", status: "working", connected: true }),
        )
        expect((yield* hosts.ensure({ sessionID, directory: home })).pid).toBe(host.pid)
        gate.resolve()
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (
              await (await fetch(`${host.url}/api/session/${sessionID}/message`, { headers: host.headers })).text()
            ).includes("background CLI complete")
              ? true
              : undefined,
          ),
          "the CLI host did not finish",
          "30 seconds",
        )
      }),
    150_000,
  )
})
