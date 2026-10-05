import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"

cliIt.live("Background restores unhosted and stopped-then-removed history without admitting prompts", ({ home, llm }) =>
  Effect.gen(function* () {
    const stateDirectory = path.join(home, "background-resume-hosts")
    const hosts = SessionHost.manager({ stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))) })
    yield* Effect.addFinalizer(() => hosts.list().pipe(
      Effect.flatMap(rows => Effect.forEach(rows, row => hosts.stop(row.sessionID), { discard: true })),
      Effect.orDie,
    ))
    const sourceID = SessionSchema.ID.create()
    const targetID = SessionSchema.ID.create()
    const missingID = SessionSchema.ID.create()
    const source = yield* hosts.ensure({ sessionID: sourceID, directory: home })
    const request = (route: string, body?: unknown) => Effect.promise(async () => {
      const response = await fetch(source.url + route, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...source.headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
    })
    for (const id of [sourceID, targetID]) {
      expect((yield* request("/api/session", {
        id, location: { directory: home }, model: { providerID: "test", id: "test-model" },
      })).status).toBe(200)
    }
    expect((yield* hosts.list()).map(host => host.sessionID)).toEqual([sourceID])
    const restored = yield* request(`/api/agent-view/${targetID}/background`, {})
    expect(restored.status).toBe(200)
    expect(restored.body.data).toMatchObject({ sessionID: targetID, status: "idle", connected: true })
    const owner = (yield* hosts.list()).find(host => host.sessionID === targetID)!
    expect(owner).toBeDefined()
    expect(owner.pid).not.toBe(source.pid)
    expect(owner.background).toBe(true)
    expect((yield* request(`/api/agent-view/${targetID}/background`, {})).status).toBe(200)
    expect((yield* hosts.list()).find(host => host.sessionID === targetID)?.hostID).toBe(owner.hostID)
    expect((yield* request(`/api/agent-view/${missingID}/background`, {})).status).not.toBe(200)
    expect((yield* hosts.list()).some(host => host.sessionID === missingID)).toBe(false)
    expect((yield* request(`/api/session/${targetID}/message`)).body).toMatchObject({ data: [] })
    expect((yield* llm.hits)).toHaveLength(0)
    // Ctrl+X first stops the row, then confirms its removal on the second press.
    expect((yield* request(`/api/agent-view/${targetID}/stop`, {})).status).toBe(204)
    expect((yield* request("/api/agent-view")).body.data.find((row: { sessionID: string }) => row.sessionID === targetID)).toMatchObject({ status: "stopped" })
    const removed = yield* Effect.promise(async () => {
      const response = await fetch(`${source.url}/api/agent-view/${targetID}`, {
        method: "PATCH", headers: { ...source.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ removed: true }),
      })
      return response.status
    })
    expect(removed).toBe(204)
    expect((yield* hosts.list()).some(host => host.sessionID === targetID)).toBe(false)
    const reopened = yield* request(`/api/agent-view/${targetID}/background`, {})
    expect(reopened.status).toBe(200)
    expect(reopened.body.data).toMatchObject({ sessionID: targetID, status: "idle", connected: true })
    expect((yield* request("/api/agent-view")).body.data.find((row: { sessionID: string }) => row.sessionID === targetID)).toMatchObject({ status: "idle" })
    expect((yield* request(`/api/session/${targetID}/message`)).body).toMatchObject({ data: [] })
    expect((yield* llm.hits)).toHaveLength(0)
  }), 120_000)
