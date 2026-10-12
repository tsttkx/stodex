import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { TuiSessionHost } from "../../src/cli/tui/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"

cliIt.live(
  "CLI resumes Web progress after completion, during execution, and after the Web host retires",
  ({ home, llm }) =>
    Effect.gen(function* () {
      const stateDirectory = path.join(home, "late-resume")
      const previous = process.env.STODEX_AGENT_HOST_STATE
      process.env.STODEX_AGENT_HOST_STATE = stateDirectory
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.STODEX_AGENT_HOST_STATE
          else process.env.STODEX_AGENT_HOST_STATE = previous
        }),
      )
      const hosts = SessionHost.manager({
        stateDirectory,
        env: { ...isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))), STODEX_DISABLE_AUTO_MEMORY: "1" },
      })
      const first = SessionSchema.ID.create()
      const second = SessionSchema.ID.create()
      yield* Effect.addFinalizer(() => Effect.all([hosts.stop(first), hosts.stop(second)]).pipe(Effect.ignore))
      const a = yield* hosts.ensure({ sessionID: first, directory: home })
      const b = yield* hosts.ensure({ sessionID: second, directory: home })
      const post = async (
        host: { url: string; headers: Readonly<Record<string, string>> },
        route: string,
        body: unknown = {},
      ) => {
        const response = await fetch(host.url + route, {
          method: "POST",
          headers: { ...host.headers, Origin: host.url, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
        return response
      }
      yield* Effect.promise(async () => {
        for (const host of [a, b])
          await post(host, "/api/session", {
            id: host.sessionID,
            location: { directory: home },
            model: { providerID: "test", id: "test-model" },
          })
      })
      const cli = yield* Effect.promise(() => TuiSessionHost.prepare({ directory: home, sessionID: first }))
      yield* Effect.addFinalizer(() => Effect.promise(() => cli.stop()))
      const target = yield* Effect.promise(
        async () => (await (await post(a, `/web/session/${second}/connect`)).json()).connection,
      )
      expect(target.url).toBe(b.url)
      expect(cli.url).toBe(a.url)
      const abort = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))
      const response = yield* Effect.promise(() =>
        fetch(`${b.url}/global/event`, { headers: { ...b.headers, "x-stodex-client": "web" }, signal: abort.signal }),
      )
      const reader = response.body!.getReader()
      const consume = (async () => {
        while (!(await reader.read()).done) {}
      })().catch(() => undefined)
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          abort.abort()
          await reader.cancel().catch(() => undefined)
          await consume
        }),
      )
      const messages = (host: { url: string; headers: Readonly<Record<string, string>> }, id: string) =>
        Effect.promise(
          async () => await (await fetch(`${host.url}/api/session/${id}/message`, { headers: host.headers })).text(),
        )
      const finished = (host: typeof a, text: string) =>
        pollWithTimeout(
          messages(host, host.sessionID).pipe(Effect.map((value) => (value.includes(text) ? value : undefined))),
          `Missing ${text}`,
          "30 seconds",
        )
      const hits = llm.hits.pipe(
        Effect.map((items) => items.filter((item) => Array.isArray(item.body.tools) && item.body.tools.length > 0)),
      )
      yield* llm.pushMatch(
        (item) => JSON.stringify(item.body).includes("WEB_FIRST"),
        reply().text("WEB_FIRST_DONE").stop(),
      )
      yield* Effect.promise(async () => {
        await post(b, `/api/session/${second}/runtime/open`)
        await post(b, `/api/session/${second}/prompt`, { prompt: { text: "WEB_FIRST" } })
      })
      yield* finished(b, "WEB_FIRST_DONE")
      yield* llm.pushMatch(
        (item) => JSON.stringify(item.body).includes("CLI_SEPARATE"),
        reply().text("CLI_SEPARATE_DONE").stop(),
      )
      yield* Effect.promise(async () => {
        await post(a, `/api/session/${first}/runtime/open`)
        await post(a, `/api/session/${first}/prompt`, { prompt: { text: "CLI_SEPARATE" } })
      })
      expect(yield* finished(a, "CLI_SEPARATE_DONE")).not.toContain("WEB_FIRST")
      const settled = yield* Effect.promise(() => cli.host.connect(second, home))
      yield* Effect.promise(async () => {
        await cli.host.release(first)
        await post(settled, `/api/session/${second}/runtime/open`)
      })
      expect(yield* messages(settled, second)).toContain("WEB_FIRST_DONE")
      expect(yield* hits).toHaveLength(2)
      yield* Effect.promise(async () => {
        await cli.host.connect(first, home)
        await cli.host.release(second)
      })

      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.pushMatch(
        (item) => JSON.stringify(item.body).includes("WEB_RUNNING"),
        reply().wait(gate.promise).text("WEB_RUNNING_DONE").stop(),
      )
      yield* Effect.promise(() => post(b, `/api/session/${second}/prompt`, { prompt: { text: "WEB_RUNNING" } }))
      yield* pollWithTimeout(
        hits.pipe(Effect.map((items) => (items.length === 3 ? true : undefined))),
        "Web execution did not start",
        "30 seconds",
      )
      const running = yield* Effect.promise(() => cli.host.connect(second, home))
      yield* Effect.promise(async () => {
        await cli.host.release(first)
        await post(running, `/api/session/${second}/runtime/open`)
      })
      expect(running.url).toBe(b.url)
      expect((yield* hosts.ensure({ sessionID: second, directory: home })).pid).toBe(b.pid)
      expect(
        yield* Effect.promise(
          async () =>
            (await (await fetch(`${running.url}/api/agent-view/${second}/status`, { headers: running.headers })).json())
              .data.status,
        ),
      ).toBe("working")
      expect(yield* hits).toHaveLength(3)
      gate.resolve()
      const history = yield* finished(b, "WEB_RUNNING_DONE")
      expect(history).not.toContain("CLI_SEPARATE")
      expect(history.match(/WEB_RUNNING_DONE/g)).toHaveLength(1)

      yield* Effect.promise(async () => {
        await cli.host.connect(first, home)
        await cli.host.release(second)
        abort.abort()
        await reader.cancel().catch(() => undefined)
      })
      yield* pollWithTimeout(
        Effect.promise(async () =>
          !(await SessionHost.attachment(second, { stateDirectory })).attached ? true : undefined,
        ),
        "Browser lease was not released",
        "15 seconds",
      )
      yield* hosts.stopIfUnattached(second, b.hostID)
      // Restart via the same manager configuration, then attach exactly as CLI /resume does.
      const restarted = yield* hosts.ensure({ sessionID: second, directory: home })
      expect(restarted.hostID).not.toBe(b.hostID)
      const late = yield* Effect.promise(() => cli.host.connect(second, home))
      yield* Effect.promise(() => post(late, `/api/session/${second}/runtime/open`))
      const restored = yield* messages(late, second)
      expect(restored).toContain("WEB_FIRST_DONE")
      expect(restored).toContain("WEB_RUNNING_DONE")
      expect(restored).not.toContain("CLI_SEPARATE")
      expect(yield* hits).toHaveLength(3)
      yield* llm.pushMatch(
        (item) => JSON.stringify(item.body).includes("CLI_AFTER_WEB"),
        reply().text("CLI_AFTER_WEB_DONE").stop(),
      )
      yield* Effect.promise(() => post(late, `/api/session/${second}/prompt`, { prompt: { text: "CLI_AFTER_WEB" } }))
      yield* finished(restarted, "CLI_AFTER_WEB_DONE")
      expect(yield* hits).toHaveLength(4)
    }),
  180_000,
)
