import { describe, expect } from "bun:test"
import path from "node:path"
import { mkdir, rmdir, stat } from "node:fs/promises"
import { Effect, Fiber } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { SessionHostTransport } from "../../src/cli/session-host-transport"
import { TuiSessionHost } from "../../src/cli/tui/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"

function cleanup(hosts: ReturnType<typeof SessionHost.manager>, sessionID: SessionSchema.ID, stateDirectory: string) {
  return Effect.gen(function* () {
    const record = yield* Effect.promise(() =>
      Bun.file(path.join(stateDirectory, "agent-hosts", `${sessionID}.json`))
        .json()
        .catch(() => undefined),
    )
    yield* hosts.stop(sessionID).pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          // Test-owned registration only: a failing close must not leak a real child process.
          if (record?.sessionID !== sessionID || !Number.isInteger(record.pid)) return
          try {
            process.kill(record.pid, "SIGTERM")
          } catch {}
        }),
      ),
    )
  })
}

describe("independent Session hosts (real CLI processes)", () => {
  cliIt.live("Web can continue the same conversation after its project directory is deleted", ({ home, llm }) =>
    Effect.gen(function* () {
      const stateDirectory = path.join(home, "deleted-project-hosts")
      const directory = path.join(home, "deleted-project")
      const source = SessionSchema.ID.create()
      const target = SessionSchema.ID.create()
      const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))) })
      yield* Effect.addFinalizer(() => Effect.all([cleanup(hosts, source, stateDirectory), cleanup(hosts, target, stateDirectory)]))
      yield* Effect.promise(() => mkdir(directory))
      const a = yield* hosts.ensure({ sessionID: source, directory: home })
      const model = { providerID: "test", id: "test-model" }
      yield* llm.pushMatch(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0,
        reply().text("DELETED_PROJECT_CHAT_CONTINUES").stop())
      yield* Effect.promise(async () => {
        const headers = { ...a.headers, Origin: a.url, "Content-Type": "application/json" }
        const created = await fetch(`${a.url}/api/session`, {
          method: "POST", headers, body: JSON.stringify({ id: target, location: { directory }, model }),
        })
        expect(created.ok).toBe(true)
        // The test owns this empty directory; no recursive removal or user data.
        expect(path.dirname(directory)).toBe(home)
        await rmdir(directory)
        const catalog = await fetch(`${a.url}/config/providers?directory=${encodeURIComponent(directory)}`, { headers: a.headers })
        expect(catalog.ok).toBe(true)
        expect(await catalog.json()).toHaveProperty("providers")
        const admitted = await fetch(`${a.url}/web/session/${target}/submit`, {
          method: "POST", headers,
          body: JSON.stringify({ id: "msg_deleted_project_chat", prompt: { text: "Continue our conversation without using files", execution: { interactive: true } }, model, agent: "general" }),
        })
        expect(admitted.ok).toBe(true)
      })
      yield* pollWithTimeout(Effect.promise(async () => {
        const response = await fetch(`${a.url}/api/session/${target}/message?limit=10&order=desc`, { headers: a.headers })
        return JSON.stringify(await response.json()).includes("DELETED_PROJECT_CHAT_CONTINUES") ? true : undefined
      }), "Deleted project conversation did not reply", "90 seconds")
      const saved = yield* Effect.promise(async () => (await fetch(`${a.url}/api/session/${target}`, { headers: a.headers })).json())
      expect(saved.data.location.directory).toBe(directory)
      expect(yield* Effect.promise(() => stat(directory).then(() => true, () => false))).toBe(false)
      expect((yield* llm.hits).filter(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)).toHaveLength(1)
    }), 180_000)

  for (const kind of ["recycled", "exited"] as const) {
    cliIt.live(`Web reconnect replaces a ${kind} PID registration without signalling an unrelated process`, ({ home, llm }) =>
      Effect.gen(function* () {
        if (process.platform !== "win32") return
        const retired = kind === "exited" ? yield* Effect.promise(async () => {
          const { retiredWindowsProcess } = await import("./fixtures/retired-windows-process")
          return retiredWindowsProcess()
        }) : undefined
        yield* Effect.addFinalizer(() => Effect.sync(() => retired?.[Symbol.dispose]()))
        const stateDirectory = path.join(home, "recycled-web-hosts")
        const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))) })
        const source = SessionSchema.ID.create()
        const target = SessionSchema.ID.create()
        yield* Effect.addFinalizer(() => Effect.all([cleanup(hosts, source, stateDirectory), cleanup(hosts, target, stateDirectory)]))
        const a = yield* hosts.ensure({ sessionID: source, directory: home })
        yield* Effect.promise(async () => {
          const headers = { ...a.headers, Origin: a.url, "Content-Type": "application/json" }
          const created = await fetch(`${a.url}/api/session`, {
            method: "POST", headers, body: JSON.stringify({ id: target, location: { directory: home } }),
          })
          expect(created.ok).toBe(true)
          // The test runner is a real, unrelated process occupying the historical PID.
          const stale = { schemaVersion: 1, sessionID: target, hostID: "retired", pid: retired?.pid ?? process.pid,
            url: "http://127.0.0.1:1", directory: home, version: "old", background: false, startedAt: 1 }
          const file = path.join(stateDirectory, "agent-hosts", `${target}.json`)
          await SessionHost.write(file, stale)
          await SessionHost.write(path.join(stateDirectory, "agent-hosts", `${target}.secret`), { hostID: stale.hostID, password: "old" })
          const connected = await fetch(`${a.url}/web/session/${target}/connect`, {
            method: "POST", headers, signal: AbortSignal.timeout(70_000),
          })
          expect(connected.status).toBe(200)
          const body = await connected.json()
          const record = await Bun.file(file).json()
          expect(body.connection.url).toBe(record.url)
          expect(record.hostID).not.toBe(stale.hostID)
          expect(record.pid).not.toBe(stale.pid)
          expect(record.processStartedAt).toBeGreaterThan(0)
          if (kind === "recycled") expect(() => process.kill(stale.pid, 0)).not.toThrow()
          expect((await Effect.runPromise(hosts.ensure({ sessionID: target, directory: home }))).pid).toBe(record.pid)
          expect((await fetch(`${record.url}/api/health`, { headers: { Authorization: body.connection.authorization } })).ok).toBe(true)
        })
        expect(yield* llm.calls).toBe(0)
      }), 180_000)
  }

  cliIt.live("Web saves before cold host startup, cancels during handoff, and activates an exact retry once", ({ home, llm }) =>
    Effect.gen(function* () {
      const stateDirectory = path.join(home, "early-web-hosts")
      const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))) })
      const source = SessionSchema.ID.create()
      const target = SessionSchema.ID.create()
      yield* Effect.addFinalizer(() => Effect.all([cleanup(hosts, source, stateDirectory), cleanup(hosts, target, stateDirectory)]))
      const a = yield* hosts.ensure({ sessionID: source, directory: home })
      const post = (route: string, body: unknown = {}, url = a.url, headers = a.headers) => fetch(`${url}${route}`, {
        method: "POST", headers: { ...headers, Origin: url, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      })
      const model = { providerID: "test", id: "test-model" }
      const first = { id: "msg_web_cold_cancel", prompt: { text: "Cancelled before startup", execution: { interactive: true } }, model, agent: "general" }
      yield* Effect.promise(async () => {
        expect((await post("/api/session", { id: target, location: { directory: home }, model })).ok).toBe(true)
        const admitted = await post(`/web/session/${target}/submit`, first)
        expect(admitted.status).toBe(200)
        expect(await admitted.json()).toMatchObject({ data: { id: first.id, sessionID: target } })
        // A cold process cannot register before the response: admission is independent of readiness.
        expect(await SessionHost.find(target, { stateDirectory })).toBeUndefined()
        const cancelled = await post(`/web/session/${target}/interrupt`, { inputIDs: [first.id] })
        expect(cancelled.status).toBe(200)
        expect(await cancelled.json()).toEqual({ cancelled: [first.id] })
      })
      const b = yield* hosts.ensure({ sessionID: target, directory: home })
      yield* Effect.promise(async () => {
        const retry = await post(`/web/session/${target}/submit`, first)
        expect(await retry.json()).toMatchObject({ data: { cancelledSeq: expect.any(Number) } })
        const activate = await post(`/api/session/${target}/input/${first.id}/activate`, {}, b.url, b.headers)
        expect(activate.status).toBe(204)
        const messages = await fetch(`${b.url}/api/session/${target}/message`, { headers: b.headers })
        expect(await messages.text()).not.toContain(first.prompt.text)
      })
      expect(yield* llm.calls).toBe(0)
      yield* llm.pushMatch(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0, reply().text("EARLY_WEB_REPLY").stop())
      const second = { ...first, id: "msg_web_cold_success", prompt: { text: "Reply once after saved admission", execution: { interactive: true } } }
      yield* Effect.promise(async () => {
        const results = await Promise.all([post(`/web/session/${target}/submit`, second), post(`/web/session/${target}/submit`, second)])
        expect(results.map(result => result.status)).toEqual([200, 200])
      })
      yield* pollWithTimeout(Effect.promise(async () => (await (await fetch(`${b.url}/api/session/${target}/message`, { headers: b.headers })).text()).includes("EARLY_WEB_REPLY") ? true : undefined), "Saved Web prompt did not run on its owner", "30 seconds")
      yield* Effect.promise(async () => {
        // Retrying completed admission must not invoke provider history again.
        expect((await post(`/web/session/${target}/submit`, second)).status).toBe(200)
        expect((await post(`/api/session/${target}/input/${second.id}/activate`, {}, b.url, b.headers)).status).toBe(204)
        const wrongOwner = await post(`/api/session/${target}/input/msg_does_not_exist/activate`)
        expect(wrongOwner.status).toBe(409)
        const denied = await fetch(`${a.url}/web/session/${target}/submit`, { method: "POST", headers: { ...a.headers, Origin: "https://untrusted.example", "Content-Type": "application/json" }, body: JSON.stringify(second) })
        expect(denied.ok).toBe(false)
      })
      expect((yield* llm.hits).filter(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)).toHaveLength(1)
    }), 180_000)

  cliIt.live("Web reconnects a historical session to its CLI host and releases browser presence", ({ home, llm }) =>
    Effect.gen(function* () {
      const stateDirectory = path.join(home, "web-hosts")
      const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))) })
      const first = SessionSchema.ID.create()
      const second = SessionSchema.ID.create()
      yield* Effect.addFinalizer(() => Effect.all([cleanup(hosts, first, stateDirectory), cleanup(hosts, second, stateDirectory)]))
      const a = yield* hosts.ensure({ sessionID: first, directory: home })
      const b = yield* hosts.ensure({ sessionID: second, directory: home })
      const post = async (url: string, headers: Readonly<Record<string, string>>, body: unknown = {}) => {
        const response = await fetch(url, { method: "POST", headers: { ...headers, Origin: new URL(url).origin, "Content-Type": "application/json" }, body: JSON.stringify(body) })
        if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
        return response
      }
      yield* Effect.promise(async () => {
        for (const host of [a, b]) await post(`${host.url}/api/session`, host.headers, { id: host.sessionID, location: { directory: home }, model: { providerID: "test", id: "test-model" } })
      })
      // The browser is still on A when it selects B, just as after a CLI resume.
      const target = yield* Effect.promise(async () => (await (await post(`${a.url}/web/session/${second}/connect`, a.headers)).json()).connection)
      expect(target.url).toBe(b.url)
      expect(target.authorization).toBe(b.headers.Authorization)
      expect((yield* hosts.ensure({ sessionID: second, directory: home })).pid).toBe(b.pid)
      expect(yield* Effect.promise(async () => (await (await post(`${b.url}/web/session/${second}/connect`, b.headers)).json()).connection)).toBeNull()
      const abort = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))
      const stream = yield* Effect.promise(() => fetch(`${target.url}/global/event`, { headers: { Authorization: target.authorization, "x-stodex-client": "web" }, signal: abort.signal }))
      expect(stream.ok).toBe(true)
      const reader = stream.body!.getReader()
      const consuming = (async () => { while (!(await reader.read()).done) {} })().catch(() => undefined)
      yield* Effect.addFinalizer(() => Effect.promise(async () => { abort.abort(); await reader.cancel().catch(() => undefined); await consuming }))
      const status = () => Effect.promise(async () => (await (await fetch(`${b.url}/web/connection`, { headers: b.headers })).json()).clients)
      yield* pollWithTimeout(status().pipe(Effect.map(n => n === 1 ? true : undefined)), "Web presence missing", "15 seconds")
      const alias = yield* Effect.promise(async () => (await (await fetch(`${b.url.replace("127.0.0.1", "localhost")}/web/connection`, { headers: b.headers })).json()).clients)
      expect(alias).toBe(1)
      expect((yield* Effect.promise(() => SessionHost.attachment(second, { stateDirectory }))).attached).toBe(true)
      yield* llm.pushMatch(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0, reply().text("WEB_RESUMED_REPLY").stop())
      yield* Effect.promise(async () => {
        await post(`${target.url}/api/session/${second}/runtime/open`, { Authorization: target.authorization })
        await post(`${target.url}/api/session/${second}/prompt`, { Authorization: target.authorization }, { prompt: { text: "Reply to the historical session from Web" } })
      })
      yield* pollWithTimeout(Effect.promise(async () => (await (await fetch(`${b.url}/api/session/${second}/message`, { headers: b.headers })).text()).includes("WEB_RESUMED_REPLY") ? true : undefined), "Web prompt never received an assistant reply", "30 seconds")
      expect((yield* llm.hits).filter(hit => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)).toHaveLength(1)
      abort.abort()
      yield* Effect.promise(() => reader.cancel().catch(() => undefined))
      yield* pollWithTimeout(status().pipe(Effect.map(n => n === 0 ? true : undefined)), "Web presence was not released", "15 seconds")
      expect((yield* Effect.promise(() => SessionHost.attachment(second, { stateDirectory }))).attached).toBe(false)
      const denied = yield* Effect.promise(() => fetch(`${a.url}/web/session/${second}/connect`, { method: "POST" }))
      expect(denied.status).toBe(401)
      const remote = yield* Effect.promise(() => fetch(`${a.url}/web/session/${second}/connect`, { method: "POST", headers: { ...a.headers, Origin: "https://untrusted.example" } }))
      expect(remote.status).not.toBe(200)
    }), 180_000)

  for (const background of [false, true])
    cliIt.live(
      `terminal leases preserve a live provider through completion and respect background=${background}`,
      ({ home, llm }) =>
        Effect.gen(function* () {
          const sessionID = SessionSchema.ID.create()
          const stateDirectory = path.join(home, "hosts")
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const previous = process.env.STODEX_AGENT_HOST_STATE
              process.env.STODEX_AGENT_HOST_STATE = stateDirectory
              return previous
            }),
            (previous) =>
              Effect.sync(() => {
                if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
                else process.env.STODEX_AGENT_HOST_STATE = previous
              }),
          )
          const hosts = SessionHost.manager({
            stateDirectory,
            env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))),
          })
          yield* Effect.addFinalizer(() => cleanup(hosts, sessionID, stateDirectory))
          const gate = Promise.withResolvers<void>()
          yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
          yield* llm.pushMatch(
            (hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0,
            reply().wait(gate.promise).text("SHARED_PROVIDER_FINISHED").stop(),
          )
          const host = yield* hosts.ensure({ sessionID, directory: home })
          const send = (route: string, body: unknown) =>
            Effect.promise(async () => {
              const response = await fetch(host.url + route, {
                method: "POST",
                headers: { ...host.headers, "Content-Type": "application/json" },
                body: JSON.stringify(body),
              })
              if (!response.ok) throw new Error(`${route}: ${await response.text()}`)
            })
          yield* send("/api/session", {
            id: sessionID,
            location: { directory: home },
            model: { providerID: "test", id: "test-model" },
          })
          yield* send(`/api/session/${sessionID}/runtime/open`, {})
          if (background) yield* send(`/api/agent-view/${sessionID}/background`, {})
          const first = yield* Effect.promise(() => TuiSessionHost.prepare({ directory: home, sessionID }))
          const second = yield* Effect.promise(() => TuiSessionHost.prepare({ directory: home, sessionID }))
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              await first.host.release(sessionID)
              await second.host.release(sessionID)
            }),
          )
          yield* send(`/api/session/${sessionID}/prompt`, {
            prompt: { text: "Keep working while one of two terminals leaves" },
          })
          yield* pollWithTimeout(
            llm.hits.pipe(
              Effect.map((hits) =>
                hits.some((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0) ? true : undefined,
              ),
            ),
            "provider did not start",
            "30 seconds",
          )
          yield* Effect.promise(async () => {
            await first.host.close(sessionID)
            await first.stop()
          })
          expect((yield* hosts.ensure({ sessionID, directory: home })).hostID).toBe(host.hostID)
          expect((yield* Effect.promise(() => SessionHost.attachment(sessionID, { stateDirectory }))).attached).toBe(true)
          const status = yield* Effect.promise(
            async () =>
              (await (await fetch(`${host.url}/api/agent-view/${sessionID}/status`, { headers: host.headers })).json())
                .data.status,
          )
          expect(status).toBe("working")
          expect(
            (yield* llm.hits).filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0),
          ).toHaveLength(1)
          yield* Effect.promise(() => second.stop())
          expect((yield* Effect.promise(() => SessionHost.attachment(sessionID, { stateDirectory }))).attached).toBe(
            false,
          )
          // Last-client retirement is conditional on an idle runtime. A live
          // provider must settle before an unretained foreground host retires.
          expect((yield* hosts.ensure({ sessionID, directory: home })).pid).toBe(host.pid)
          gate.resolve()
          yield* pollWithTimeout(
            Effect.promise(async () =>
              (
                await (await fetch(`${host.url}/api/session/${sessionID}/message`, { headers: host.headers })).text()
              ).includes("SHARED_PROVIDER_FINISHED")
                ? true
                : undefined,
            ),
            "background provider did not finish",
            "30 seconds",
          )
          expect(
            (yield* llm.hits).filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0),
          ).toHaveLength(1)
          if (!background) {
            yield* pollWithTimeout(
              hosts.stopIfUnattached(sessionID, host.hostID).pipe(
                Effect.flatMap(() => hosts.list()),
                Effect.map((list) => list.length === 0 ? true : undefined),
              ),
              "Completed foreground host did not retire",
              "15 seconds",
            )
            expect(() => process.kill(host.pid, 0)).toThrow()
          }
        }),
      150_000,
    )

  cliIt.live(
    "concurrent ensure reuses a healthy source host and distinct complete IDs own distinct processes",
    ({ home, llm }) =>
      Effect.gen(function* () {
        const spawned: number[] = []
        const hosts = SessionHost.manager({
          stateDirectory: path.join(home, "hosts"),
          env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))),
          onSpawn: () => { spawned.push(Date.now()) },
        })
        const first = SessionSchema.ID.create()
        const second = SessionSchema.ID.create()
        yield* Effect.addFinalizer(() =>
          Effect.all([
            cleanup(hosts, first, path.join(home, "hosts")),
            cleanup(hosts, second, path.join(home, "hosts")),
          ]),
        )
        const [a, retry] = yield* Effect.all(
          [hosts.ensure({ sessionID: first, directory: home }), hosts.ensure({ sessionID: first, directory: home })],
          { concurrency: "unbounded" },
        )
        expect(retry.pid).toBe(a.pid)
        expect(retry.hostID).toBe(a.hostID)
        expect(a.pid).not.toBe(process.pid)
        expect(spawned).toHaveLength(1)
        const b = yield* hosts.ensure({ sessionID: second, directory: home })
        expect(spawned).toHaveLength(2)
        expect(b.pid).not.toBe(a.pid)
        expect(b.url).not.toBe(a.url)
        const denied = yield* Effect.promise(() => fetch(`${a.url}/api/health`))
        expect(denied.status).toBe(401)
        const create = yield* Effect.promise(() =>
          fetch(`${a.url}/api/session`, {
            method: "POST",
            headers: { ...a.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ id: first, location: { directory: home } }),
          }),
        )
        expect(create.status).toBe(200)
        expect((yield* hosts.list()).map((host) => host.sessionID).sort()).toEqual([first, second].sort())
        yield* hosts.retain(first, true)
        const retained = yield* hosts.ensure({ sessionID: first, directory: home })
        expect(retained.background).toBe(true)
        expect(retained.hostID).toBe(a.hostID)
        expect(spawned).toHaveLength(2)
        const registration = path.join(home, "hosts", "agent-hosts", `${first}.json`)
        yield* Effect.promise(async () =>
          Bun.write(
            registration,
            JSON.stringify({ ...(await Bun.file(registration).json()), version: "older-source" }),
          ),
        )
        expect((yield* hosts.ensure({ sessionID: first, directory: home })).pid).toBe(a.pid)
        expect(
          yield* Effect.promise(() => SessionHost.attachment(first, { stateDirectory: path.join(home, "hosts") })),
        ).toEqual({ attached: false, background: true })
        const lease = yield* Effect.promise(() =>
          SessionHost.attach(first, { stateDirectory: path.join(home, "hosts") }),
        )
        expect(
          yield* Effect.promise(() => SessionHost.attachment(first, { stateDirectory: path.join(home, "hosts") })),
        ).toEqual({ attached: true, background: true })
        yield* Effect.promise(() => lease.release())
        expect(
          yield* Effect.promise(() => SessionHost.attachment(first, { stateDirectory: path.join(home, "hosts") })),
        ).toEqual({ attached: false, background: true })
        yield* hosts.stop(second)
        expect((yield* hosts.list()).map((host) => host.sessionID)).toEqual([first])
        expect(yield* llm.calls).toBe(0)
        const entered = Promise.withResolvers<void>()
        const rejected = Promise.withResolvers<void>()
        const unavailable = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(request) {
            if (new URL(request.url).pathname === "/api/health") return Response.json({ healthy: true })
            entered.resolve()
            await rejected.promise
            return new Response("runtime settlement unavailable", { status: 503 })
          },
        })
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            rejected.resolve()
            await unavailable.stop(true)
          }),
        )
        yield* Effect.promise(async () =>
          Bun.write(
            registration,
            JSON.stringify({ ...(await Bun.file(registration).json()), url: unavailable.url.origin }),
          ),
        )
        const stopping = yield* hosts.stop(first).pipe(Effect.flip, Effect.forkScoped)
        yield* Effect.promise(() => entered.promise)
        expect((yield* hosts.ensure({ sessionID: first, directory: home }).pipe(Effect.flip)).message).toContain(
          "closing",
        )
        expect((yield* hosts.retain(first, true).pipe(Effect.flip)).message).toContain("closing")
        yield* Effect.promise(() =>
          SessionHost.attach(first, { stateDirectory: path.join(home, "hosts") }).then(
            () => {
              throw new Error("closing host accepted attachment")
            },
            (error: Error) => expect(error.message).toContain("closing"),
          ),
        )
        rejected.resolve()
        expect((yield* Fiber.join(stopping)).message).toContain("503")
        yield* Effect.promise(async () =>
          Bun.write(registration, JSON.stringify({ ...(await Bun.file(registration).json()), url: a.url })),
        )
        // A failed close remains fenced, and explicit retry can settle the original process.
        yield* hosts.stop(first)
        expect(yield* hosts.list()).toEqual([])
      }),
    150_000,
  )

  cliIt.live(
    "provider execution survives launcher exit and reattach does not repeat it",
    ({ home, llm }) =>
      Effect.gen(function* () {
        const sessionID = SessionSchema.ID.create()
        const stateDirectory = path.join(home, "hosts")
        const env = { ...isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))), STODEX_PRINT_LOGS: "1" }
        const hosts = SessionHost.manager({ stateDirectory, env })
        yield* Effect.addFinalizer(() => cleanup(hosts, sessionID, stateDirectory))
        const gate = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
        yield* llm.pushMatch(
          (hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0,
          reply().wait(gate.promise).text("survived terminal exit").stop(),
        )
        const source = `import { Effect } from "effect";
        import { SessionHost } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/cli/session-host.ts"))};
        const hosts = SessionHost.manager({ stateDirectory: ${JSON.stringify(stateDirectory)} });
        const host = await Effect.runPromise(hosts.ensure({sessionID:${JSON.stringify(sessionID)},directory:${JSON.stringify(home)}}));
        const send = async (route, body) => { const response = await fetch(host.url + route, {method:"POST", headers:{...host.headers,"Content-Type":"application/json"},body:JSON.stringify(body)}); if(!response.ok) throw new Error(route+": "+await response.text()+"\\n"+await Bun.file(${JSON.stringify(path.join(stateDirectory, "agent-hosts", `${sessionID}.log`))}).text()) };
        await send("/api/session",{id:host.sessionID,location:{directory:${JSON.stringify(home)}},model:{providerID:"test",id:"test-model"}});
        await send("/api/session/"+host.sessionID+"/runtime/open",{});
        await Effect.runPromise(hosts.retain(host.sessionID,true));
        await SessionHost.attach(host.sessionID,{stateDirectory:${JSON.stringify(stateDirectory)},leaseDuration:300});
        await send("/api/session/"+host.sessionID+"/prompt",{prompt:{text:"finish after I leave"}});
        while(!await Bun.file(${JSON.stringify(path.join(home, "launcher-exit"))}).exists()) await Bun.sleep(20);
        console.log(JSON.stringify({pid:host.pid,hostID:host.hostID}));`
        const launcher = Bun.spawn([process.execPath, "--conditions=browser", "-e", source], {
          cwd: path.resolve(import.meta.dir, "../.."),
          env: { ...process.env, ...env },
          stdout: "pipe",
          stderr: "pipe",
        })
        const output = new Response(launcher.stdout).text()
        const errors = new Response(launcher.stderr).text()
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            launcher.kill()
            await launcher.exited
          }),
        )
        yield* pollWithTimeout(
          Effect.gen(function* () {
            if (launcher.exitCode !== null) throw new Error(yield* Effect.promise(() => errors))
            return (yield* llm.hits).some((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)
              ? true
              : undefined
          }),
          "the host did not begin the provider request before launcher exit",
          "45 seconds",
        )
        yield* Effect.promise(() => Bun.write(path.join(home, "launcher-exit"), "exit"))
        const exitCode = yield* Effect.promise(() => launcher.exited)
        if (exitCode !== 0) throw new Error(yield* Effect.promise(() => errors))
        expect(exitCode).toBe(0)
        const original = JSON.parse((yield* Effect.promise(() => output)).trim())
        expect(yield* Effect.promise(() => errors)).not.toContain("Unexpected error")
        yield* llm.wait(1)
        const host = yield* hosts.ensure({ sessionID, directory: home })
        expect(host.pid).toBe(original.pid)
        expect(host.hostID).toBe(original.hostID)
        expect(host.background).toBe(true)
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (await SessionHost.attachment(sessionID, { stateDirectory })).attached ? undefined : true,
          ),
          "the exited launcher retained its terminal lease",
          "5 seconds",
        )
        gate.resolve()
        yield* pollWithTimeout(
          Effect.promise(async () => {
            const response = await fetch(`${host.url}/api/session/${sessionID}/message`, { headers: host.headers })
            return (await response.text()).includes("survived terminal exit") ? true : undefined
          }),
          "the surviving host did not finish the original provider request",
          "30 seconds",
        ).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const messages = yield* Effect.promise(async () =>
                (await fetch(`${host.url}/api/session/${sessionID}/message`, { headers: host.headers })).text(),
              )
              const log = yield* Effect.promise(() =>
                Bun.file(path.join(stateDirectory, "agent-hosts", `${sessionID}.log`)).text(),
              )
              return yield* Effect.fail(new Error(`${error.message}\n${messages}\n${log}`))
            }),
          ),
        )
        expect(
          (yield* llm.hits).filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0).length,
        ).toBe(1)
      }),
    150_000,
  )

  cliIt.live(
    "SendMessage reaches the receiving host without executing the recipient in the sending process",
    ({ home, llm }) =>
      Effect.gen(function* () {
        const config = JSON.stringify({ ...testProviderConfig(llm.url), permission: { "*": "allow" } })
        yield* Effect.promise(() => Bun.write(path.join(home, "stodex.json"), config))
        const stateDirectory = path.join(home, "hosts")
        const options = { stateDirectory, env: { ...isolatedEnv(home, config), STODEX_PRINT_LOGS: "1" } }
        const hosts = SessionHost.manager(options)
        const senderID = SessionSchema.ID.create()
        const targetID = SessionSchema.ID.create()
        yield* Effect.addFinalizer(() =>
          Effect.all([cleanup(hosts, senderID, stateDirectory), cleanup(hosts, targetID, stateDirectory)]),
        )
        const sender = yield* hosts.ensure({ sessionID: senderID, directory: home })
        const target = yield* hosts.ensure({ sessionID: targetID, directory: home })
        for (const host of [sender, target]) {
          yield* Effect.promise(async () => {
            for (const [route, body] of [
              [
                "/api/session",
                { id: host.sessionID, location: { directory: home }, model: { providerID: "test", id: "test-model" } },
              ],
              [`/api/session/${host.sessionID}/runtime/open`, {}],
            ] as const) {
              const response = await fetch(host.url + route, {
                method: "POST",
                headers: { ...host.headers, "Content-Type": "application/json" },
                body: JSON.stringify(body),
              })
              if (!response.ok)
                throw new Error(
                  `${route}: ${await response.text()}\n${await Bun.file(path.join(stateDirectory, "agent-hosts", `${host.sessionID}.log`)).text()}`,
                )
            }
          })
        }
        expect([...(yield* SessionHostTransport.transport(options).list())].sort()).toEqual([senderID, targetID].sort())
        const sourceKnowsTarget = yield* Effect.promise(() =>
          fetch(`${sender.url}/api/session/${targetID}`, { headers: sender.headers }),
        )
        expect(sourceKnowsTarget.ok).toBe(true)
        yield* llm.toolMatch(
          (hit) => Array.isArray(hit.body.tools) && JSON.stringify(hit.body).includes("send process proof"),
          "SendMessage",
          { to: `local:${targetID}`, message: "cross-process proof" },
        )
        const gate = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
        yield* llm.pushMatch(
          (hit) =>
            Array.isArray(hit.body.tools) &&
            hit.body.tools.length > 0 &&
            JSON.stringify(hit.body).includes("<cross-session-message>"),
          reply().wait(gate.promise).text("received in owner process").stop(),
        )
        const started = yield* Effect.promise(() =>
          fetch(`${sender.url}/api/session/${senderID}/prompt`, {
            method: "POST",
            headers: { ...sender.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ prompt: { text: "send process proof" } }),
          }),
        )
        expect(started.ok).toBe(true)
        yield* pollWithTimeout(
          Effect.promise(async () => {
            const response = await fetch(`${target.url}/api/session/active`, { headers: target.headers })
            return (await response.json()).data?.[targetID] ? true : undefined
          }),
          "the receiving process never acquired its own Session",
          "30 seconds",
        ).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const diagnostics = yield* Effect.promise(() =>
                Promise.all(
                  [sender, target].map(async (host) => ({
                    sessionID: host.sessionID,
                    messages: await (
                      await fetch(`${host.url}/api/session/${host.sessionID}/message`, { headers: host.headers })
                    ).text(),
                    log: await Bun.file(path.join(stateDirectory, "agent-hosts", `${host.sessionID}.log`)).text(),
                  })),
                ),
              )
              return yield* Effect.fail(new Error(`${error.message}\n${JSON.stringify(diagnostics)}`))
            }),
          ),
        )
        const sourceActive = yield* Effect.promise(
          async () =>
            (await (await fetch(`${sender.url}/api/session/active`, { headers: sender.headers })).json()).data,
        )
        expect(sourceActive[targetID]).toBeUndefined()
        gate.resolve()
        yield* pollWithTimeout(
          Effect.promise(async () =>
            (
              await (await fetch(`${target.url}/api/session/${targetID}/message`, { headers: target.headers })).text()
            ).includes("received in owner process")
              ? true
              : undefined,
          ),
          "the receiving process did not persist its response",
          "30 seconds",
        )
        const targetMessages = yield* Effect.promise(
          async () =>
            await (await fetch(`${target.url}/api/session/${targetID}/message`, { headers: target.headers })).text(),
        )
        expect(targetMessages).toContain("cross-process proof")
        expect(target.pid).not.toBe(sender.pid)
        yield* hosts.stop(senderID)
        yield* hosts.stop(targetID)
        expect(yield* hosts.list()).toEqual([])
      }),
    150_000,
  )
})
