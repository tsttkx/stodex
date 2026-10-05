import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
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
  for (const background of [false, true])
    cliIt.live(
      `terminal leases preserve the shared provider and last exit respects background=${background}`,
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
          if (!background) {
            expect(yield* hosts.list()).toEqual([])
            expect(() => process.kill(host.pid, 0)).toThrow()
            return
          }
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
        const env = { ...isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))), OPENCODE_PRINT_LOGS: "1" }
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
        const options = { stateDirectory, env: { ...isolatedEnv(home, config), OPENCODE_PRINT_LOGS: "1" } }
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
