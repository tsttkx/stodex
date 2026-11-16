import { expect } from "bun:test"
import path from "node:path"
import { Effect, Scope } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"
import { pollWithTimeout } from "../lib/effect"
import { reply } from "../lib/llm-server"

cliIt.live("Web roots share a host, isolate Stop and history, and reconnect after retirement", ({ home, llm }) =>
  Effect.gen(function* () {
    const stateDirectory = path.join(home, "shared-host")
    const config = testProviderConfig(llm.url)
    // Both fake replies wait behind the same gate, so the test provider must admit two concurrent requests.
    Object.assign(config.provider.test.options, { concurrency: { max: 2 } })
    const hosts = SessionHost.manager({ stateDirectory,
      env: { ...isolatedEnv(home, JSON.stringify(config)), STODEX_DISABLE_AUTO_MEMORY: "1" } })
    const owner = SessionSchema.ID.create()
    yield* Effect.addFinalizer(() => hosts.stop(owner).pipe(Effect.ignore))
    const host = yield* hosts.ensure({ sessionID: owner, directory: home })
    const post = async (route: string, body: unknown = {}, target = host) => {
      const response = await fetch(target.url + route, { method: "POST",
        headers: { ...target.headers, Origin: target.url, "Content-Type": "application/json" },
        body: JSON.stringify(body) })
      if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
      return response.json()
    }
    yield* Effect.promise(() => post("/session", { id: owner, location: { directory: home } }))
    const ids = [SessionSchema.ID.create(), SessionSchema.ID.create()]
    for (const id of ids) {
      const created = yield* Effect.promise(() => post("/session", {
        id, location: { directory: home }, metadata: { webSession: true, interactive: true } }))
      expect(created.metadata.webHostSessionID).toBe(owner)
      expect((yield* Effect.promise(() => post(`/web/session/${id}/connect`))).connection).toBeNull()
    }
    const child = SessionSchema.ID.create()
    yield* Effect.promise(() => post("/session", { id: child, parentID: ids[0], location: { directory: home } }))
    expect((yield* Effect.promise(() => post(`/web/session/${child}/connect`))).connection).toBeNull()
    expect(yield* hosts.list()).toHaveLength(1)
    const gate = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("SHARED_ONE"), reply().wait(gate.promise).text("ONE_DONE").stop())
    yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("SHARED_TWO"), reply().wait(gate.promise).text("TWO_DONE").stop())
    for (const [index, id] of ids.entries()) {
      const messageID = `msg_shared_${index}`
      const payload = { id: messageID, agent: "general", model: { providerID: "test", id: "test-model" },
        prompt: { text: index === 0 ? "SHARED_ONE" : "SHARED_TWO", execution: { interactive: true } } }
      yield* Effect.promise(() => post(`/web/session/${id}/submit`, payload))
      // Lost-response retries cannot admit or execute another prompt.
      yield* Effect.promise(() => post(`/web/session/${id}/submit`, payload))
    }
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) =>
      hits.filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0).length === 2 ? true : undefined)),
      "Both shared sessions must run concurrently", "30 seconds")
    yield* hosts.stopIfUnattached(owner, host.hostID)
    expect((yield* hosts.ensure({ sessionID: owner, directory: home })).hostID).toBe(host.hostID)
    expect(yield* hosts.collectIdle(owner, Date.now() + 600_000)).toBe(false)
    yield* Effect.promise(() => post(`/web/session/${ids[0]}/interrupt`, { inputIDs: [] }))
    const status = yield* Effect.promise(async () =>
      (await (await fetch(host.url + "/api/session/active", { headers: host.headers })).json()).data as Record<string, { type: string }>)
    expect(status[ids[1]]?.type).toBe("running")
    gate.resolve()
    const history = (id: string, target = host) => Effect.promise(async () =>
      await (await fetch(`${target.url}/api/session/${id}/message`, { headers: target.headers })).text())
    yield* pollWithTimeout(history(ids[1]).pipe(Effect.map((text) => text.includes("TWO_DONE") ? true : undefined)),
      "Stopping one conversation must not stop the other", "30 seconds")
    expect(yield* history(ids[0])).not.toContain("SHARED_TWO")
    expect(yield* history(ids[1])).not.toContain("SHARED_ONE")
    expect(yield* hosts.list()).toHaveLength(1)
    yield* hosts.stop(owner)
    const restarted = yield* hosts.ensure({ sessionID: owner, directory: home })
    expect(restarted.hostID).not.toBe(host.hostID)
    expect((yield* Effect.promise(() => post(`/web/session/${ids[1]}/connect`, {}, restarted))).connection).toBeNull()
    expect(yield* history(ids[1], restarted)).toContain("TWO_DONE")
  }), 180_000)

cliIt.live("Web roots recover a deleted host without losing history or duplicating admitted input", ({ home, llm }) =>
  Effect.gen(function* (): Effect.fn.Return<void, unknown, Scope.Scope> {
    const hosts = SessionHost.manager({
      stateDirectory: path.join(home, "orphan-host"),
      env: { ...isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))), STODEX_DISABLE_AUTO_MEMORY: "1" },
    })
    const owner = SessionSchema.ID.create()
    const ids = [SessionSchema.ID.create(), SessionSchema.ID.create()]
    for (const id of [owner, ...ids]) yield* Effect.addFinalizer(() => hosts.stop(id).pipe(Effect.ignore))
    const host = yield* hosts.ensure({ sessionID: owner, directory: home })
    const request = async (route: string, method = "GET", body?: unknown) => {
      const response = await fetch(host.url + route, {
        method, headers: { ...host.headers, Origin: host.url, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
      return response.json()
    }
    yield* Effect.promise(() => request("/session", "POST", { id: owner, location: { directory: home } }))
    for (const id of ids) {
      const created = yield* Effect.promise(() => request("/session", "POST", {
        id, title: "Orphan host recovery", location: { directory: home },
        metadata: { webSession: true, interactive: true, permissionMode: "auto" },
      }))
      expect(created.metadata.webHostSessionID).toBe(owner)
    }
    const prompt = (marker: string) => ({
      id: `msg_${marker}`, agent: "general", model: { providerID: "test", id: "test-model" },
      prompt: { text: marker, execution: { interactive: true } },
    })
    yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes("ORPHAN_BEFORE"), reply().text("HISTORY_RETAINED").stop())
    yield* Effect.promise(() => request(`/web/session/${ids[0]}/submit`, "POST", prompt("ORPHAN_BEFORE")))
    const history = (id: string) => Effect.promise(async () =>
      JSON.stringify(await request(`/api/session/${id}/message`)))
    yield* pollWithTimeout(history(ids[0]).pipe(Effect.map((text) => text.includes("HISTORY_RETAINED") ? true : undefined)),
      "Original reply must be durable before deleting its host", "30 seconds")
    const before = yield* Effect.promise(() => request(`/session/${ids[0]}`))
    yield* Effect.promise(() => request(`/session/${owner}`, "DELETE"))
    const connected = yield* Effect.promise(() => request(`/web/session/${ids[0]}/connect`, "POST", {}))
    expect(connected.connection?.url).toStartWith("http://127.0.0.1:")
    for (const [index, marker, answer] of [[0, "ORPHAN_CONNECT", "CONNECT_RECOVERED"], [1, "ORPHAN_DIRECT", "DIRECT_RECOVERED"]] as const) {
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes(marker), reply().text(answer).stop())
      const input = prompt(marker)
      yield* Effect.promise(() => request(`/web/session/${ids[index]}/submit`, "POST", input))
      yield* Effect.promise(() => request(`/web/session/${ids[index]}/submit`, "POST", input))
      yield* pollWithTimeout(history(ids[index]).pipe(Effect.map((text) => text.includes(answer) ? true : undefined)),
        "Recovered root must run its exact admitted input", "30 seconds")
      const saved = yield* Effect.promise(() => request(`/session/${ids[index]}`))
      expect(saved.metadata.webHostSessionID).toBe(ids[index])
      expect(saved.metadata.permissionMode).toBe("auto")
      expect(saved.directory).toBe(home)
    }
    const after = yield* Effect.promise(() => request(`/session/${ids[0]}`))
    expect(after.permission).toEqual(before.permission)
    expect(after.model).toEqual(before.model)
    expect(yield* history(ids[0])).toContain("HISTORY_RETAINED")
    expect((yield* llm.hits).filter((hit) => Array.isArray(hit.body.tools) && hit.body.tools.length > 0)).toHaveLength(3)
  }), 180_000)
