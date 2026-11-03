import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { SessionID } from "@stodex-ai/schema/session-id"
import { SessionHost } from "../../src/cli/session-host"
import { SessionHostControl } from "../../src/cli/session-host-control"
import { cliIt, isolatedEnv } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"

cliIt.live("Promise CLI and Effect service contenders share one real process and respect both terminal leases", ({ home, llm }) =>
  Effect.gen(function* () {
    const stateDirectory = path.join(home, "shared-admission")
    const spawned: string[] = []
    const options = { stateDirectory, env: isolatedEnv(home, JSON.stringify(testProviderConfig(llm.url))),
      onSpawn: (input: { hostID: string }) => { spawned.push(input.hostID) } }
    const service = SessionHost.manager(options)
    const control = SessionHostControl.manager(options)
    const sessionID = SessionID.create()
    const registration = path.join(stateDirectory, "agent-hosts", `${sessionID}.json`)
    yield* Effect.addFinalizer(() => Effect.promise(async () => {
      const record = await Bun.file(registration).json().catch(() => undefined)
      await control.stop(sessionID).catch(() => {
        if (record?.sessionID !== sessionID || !Number.isInteger(record.pid)) return
        try { process.kill(record.pid, "SIGTERM") } catch {}
      })
    }))
    const hosts = yield* Effect.all([
      service.ensure({ sessionID, directory: home }),
      Effect.promise((signal) => control.ensure({ sessionID, directory: home }, signal)),
    ], { concurrency: "unbounded" })
    expect(hosts[0].pid).toBe(hosts[1].pid)
    expect(hosts[0].hostID).toBe(hosts[1].hostID)
    expect(spawned).toEqual([hosts[0].hostID])
    const first = yield* Effect.promise(() => SessionHost.attach(sessionID, options, hosts[0].hostID))
    const second = yield* Effect.promise(() => SessionHostControl.attach(sessionID, options, hosts[1].hostID))
    yield* Effect.addFinalizer(() => Effect.promise(async () => { await first.release(); await second.release() }))
    yield* service.retain(sessionID, true)
    yield* Effect.promise(() => control.stopIfUnattached(sessionID, hosts[0].hostID))
    expect((yield* Effect.promise(() => SessionHost.attachment(sessionID, options))).background).toBe(true)
    yield* Effect.promise(() => control.retain(sessionID, false))
    yield* Effect.promise(() => first.release())
    yield* service.stopIfUnattached(sessionID, hosts[0].hostID)
    expect((yield* Effect.promise(() => SessionHostControl.attachment(sessionID, options))).attached).toBe(true)
    expect((yield* Effect.promise(() => fetch(`${hosts[0].url}/api/health`, { headers: hosts[0].headers }))).ok).toBe(true)
    yield* Effect.promise(() => second.release())
    yield* Effect.promise(() => control.stopIfUnattached(sessionID, hosts[0].hostID))
    expect(yield* Effect.promise(() => Bun.file(registration).exists())).toBe(false)
    expect(() => process.kill(hosts[0].pid, 0)).toThrow()
    expect(yield* llm.calls).toBe(0)
  }), 90_000)
