import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { Flock } from "@opencode-ai/core/util/flock"
import { SessionHost } from "../../src/cli/session-host"
import { tmpdir } from "../fixture/fixture"

async function start(directory: string) {
  const requests: string[] = []
  const spawns: number[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const route = new URL(request.url).pathname
      requests.push(route)
      if (request.headers.get("Authorization") !== `Basic ${Buffer.from("opencode:owned-fixture").toString("base64")}`)
        return new Response("unauthorized", { status: 401 })
      if (route === "/api/health") return Response.json({ healthy: true })
      // A failing pre-fix close must never signal even this fixture's own process.
      return new Response("fixture refuses runtime close", { status: 503 })
    },
  })
  const root = path.join(directory, "agent-hosts")
  await mkdir(root, { recursive: true })
  const options = { stateDirectory: directory, onSpawn: () => spawns.push(1) }
  return {
    options,
    root,
    requests,
    spawns,
    manager: SessionHost.manager(options),
    async register(sessionID: SessionSchema.ID) {
      const record = {
        schemaVersion: 1,
        hostID: randomUUID(),
        sessionID,
        pid: process.pid,
        url: server.url.origin,
        directory,
        version: "owned-fixture",
        background: false,
        startedAt: Date.now(),
      }
      await SessionHost.write(path.join(root, `${sessionID}.json`), record)
      await SessionHost.write(path.join(root, `${sessionID}.secret`), { hostID: record.hostID, password: "owned-fixture" })
      return record
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true)
    },
  }
}

const operations = ["ensure", "attach", "attachment", "retain", "stop", "stopIfUnattached", "collectIdle"] as const

for (const kind of ["case-alias", "foreign-record"] as const) {
  test.skipIf(kind === "case-alias" && process.platform !== "win32").each([...operations])(
    `${kind}: %s rejects a foreign Session before health, mutation or lease creation`,
    async (operation) => {
      await using temp = await tmpdir()
      await using host = await start(temp.path)
      const original = SessionSchema.ID.make("ses_IdentityCase")
      const requested = SessionSchema.ID.make(kind === "case-alias" ? "ses_identitycase" : "ses_unrelated")
      const record = await host.register(original)
      // Case aliases need no corrupt file: the original filename and record agree.
      if (kind === "foreign-record") await SessionHost.write(path.join(host.root, `${requested}.json`), record)
      const clients = path.join(host.root, `${original}.clients`)
      await mkdir(clients)
      const clientID = randomUUID()
      await SessionHost.write(path.join(clients, `${clientID}.json`), {
        hostID: record.hostID,
        clientID,
        expiresAt: Date.now() + 60_000,
      })
      const snapshot = async () => ({
        registration: await Bun.file(path.join(host.root, `${original}.json`)).text(),
        requested: await Bun.file(path.join(host.root, `${requested}.json`)).text(),
        secret: await Bun.file(path.join(host.root, `${original}.secret`)).text(),
        clients: await Promise.all((await readdir(clients)).sort().map(async (name) => [name, await Bun.file(path.join(clients, name)).text()])),
      })
      const before = await snapshot()
      const actions = {
        ensure: () => Effect.runPromise(host.manager.ensure({ sessionID: requested, directory: temp.path })),
        attach: async () => {
          const lease = await SessionHost.attach(requested, host.options, record.hostID)
          await lease.release()
        },
        attachment: () => SessionHost.attachment(requested, host.options),
        retain: () => Effect.runPromise(host.manager.retain(requested, true)),
        stop: () => Effect.runPromise(host.manager.stop(requested)),
        stopIfUnattached: () => Effect.runPromise(host.manager.stopIfUnattached(requested, record.hostID)),
        collectIdle: () => Effect.runPromise(host.manager.collectIdle(requested)),
      }
      const outcome = await actions[operation]().then(() => undefined, (error: unknown) => error)
      expect(await snapshot()).toEqual(before)
      expect(host.spawns).toEqual([])
      expect(host.requests).toEqual([])
      expect(outcome).toMatchObject({
        message: `Session host identity conflict: requested ${requested}, but the registration belongs to ${original}`,
      })
    },
  )
}

test("case aliases share admission and attachment locks while independent Sessions remain usable", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  const original = await host.register(SessionSchema.ID.make("ses_IdentityCase"))
  const independent = await host.register(SessionSchema.ID.make("ses_independent"))
  const lock = await Flock.acquire(`agent-host:${original.sessionID.toLowerCase()}`, {
    dir: path.join(host.root, "locks"),
    timeoutMs: 1000,
  })
  const attachment = { settled: false }
  const pending = SessionHost.attach(original.sessionID, host.options, original.hostID).finally(() => {
    attachment.settled = true
  })
  const blocked = Effect.runPromise(
    host.manager.ensure({ sessionID: original.sessionID, directory: temp.path }).pipe(Effect.timeout("500 millis")),
  ).then(() => "connected", (error: unknown) => error)
  try {
    expect((await Effect.runPromise(host.manager.ensure({ sessionID: independent.sessionID, directory: temp.path }))).sessionID)
      .toBe(independent.sessionID)
    // Keep the real alias lock held across the admission deadline; no scheduler sleep is used.
    expect(await blocked).toMatchObject({ _tag: "TimeoutError" })
    expect(attachment.settled).toBe(false)
    expect(host.requests).toEqual(["/api/health"])
  } finally {
    await lock.release()
    await (await pending).release()
    await blocked
  }
  expect((await Effect.runPromise(host.manager.ensure({ sessionID: original.sessionID, directory: temp.path }))).sessionID)
    .toBe(original.sessionID)
  expect(host.spawns).toEqual([])
})
