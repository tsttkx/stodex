import { Share } from "../fixture/share-enterprise"
import { expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session/session"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { tmpdir } from "../fixture/fixture"
import { withTimeout } from "../../src/util/timeout"

const SessionResponse = Schema.Struct({
  id: Schema.String,
  share: Schema.optional(Schema.Struct({ url: Schema.String })),
})
const Updated = Schema.Struct({
  type: Schema.Literal("session.updated"),
  properties: Schema.Struct({ info: SessionResponse }),
})
const CreateBody = Schema.Struct({ sessionID: Schema.String })
const DeleteBody = Schema.Struct({ secret: Schema.String })

for (const boundary of ["remote-ack", "before-public-check", "after-public-check"] as const) {
  test(`independent HTTP services preserve a successor at ${boundary}`, async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const synced = Promise.withResolvers<void>()
    const freshSynced = Promise.withResolvers<void>()
    const saved = {
      db: process.env.STODEX_DB,
      legacyDB: process.env.OPENCODE_DB,
      plugins: process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS,
    }
    const syncs: { secret: string; data: ReturnType<typeof Share.Data.parse>[] }[] = []
    const created: ReturnType<typeof Share.Info.parse>[] = []
    let held = false
    const remote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const id = url.pathname.split("/")[3]
        if (request.method === "GET") return new Response(null, { status: 404 })
        if (url.pathname.endsWith("/sync")) {
          const body = Share.Info.pick({ secret: true })
            .extend({ data: Share.Data.array() })
            .parse(await request.json())
          syncs.push(body)
          await Share.sync({ share: { id, secret: body.secret }, data: body.data })
          if (body.secret === created[0]?.secret) synced.resolve()
          if (body.secret === created[1]?.secret) freshSynced.resolve()
          return Response.json({})
        }
        if (request.method === "POST") {
          const body = Schema.decodeUnknownSync(CreateBody)(await request.json())
          const share = await Share.create(body)
          created.push(share)
          return Response.json({ ...share, url: `${url.origin}/share/${share.id}` })
        }
        const body = Schema.decodeUnknownSync(DeleteBody)(await request.json())
        await Share.remove({ id, secret: body.secret })
        if (boundary === "remote-ack" && !held) {
          held = true
          entered.resolve()
          await release.promise
        }
        return Response.json({})
      },
    })
    await using directory = await tmpdir({
      config: {
        enterprise: { url: remote.url.toString() },
        formatter: false,
        lsp: false,
        plugin: [],
        provider: {
          fixture: {
            npm: "@ai-sdk/openai-compatible",
            models: { first: { name: "First" }, second: { name: "Second" } },
          },
        },
      },
    })
    process.env.STODEX_DB = path.join(directory.path, "concurrent-share.db")
    process.env.OPENCODE_DB = process.env.STODEX_DB
    process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS = "1"
    const listeners: Awaited<ReturnType<typeof Server.listen>>[] = []
    const pending: Promise<unknown>[] = []
    const spies: { mockRestore(): void }[] = []
    const make = Session.Service.of
    spies.push(
      spyOn(Session.Service, "of").mockImplementation((input) => {
        const service = make(input)
        const setShare = service.setShare
        spies.push(
          spyOn(service, "setShare").mockImplementation((input) => {
            if (boundary === "remote-ack" || input.expectedShare !== null || held) return setShare(input)
            held = true
            const gate = Effect.promise(() => {
              entered.resolve()
              return release.promise
            })
            return boundary === "before-public-check"
              ? gate.pipe(Effect.andThen(setShare(input)))
              : setShare(input).pipe(Effect.andThen(gate))
          }),
        )
        return service
      }),
    )
    const updates: (typeof SessionResponse.Type)[] = []
    const rawEvents: unknown[] = []
    const onEvent = (event: GlobalEvent) => {
      const payload: unknown = event.payload
      rawEvents.push(structuredClone(payload))
      const decoded = Schema.decodeUnknownOption(Updated)(payload)
      if (Option.isSome(decoded)) updates.push(decoded.value.properties.info)
    }
    GlobalBus.on("event", onEvent)
    const request = async (listener: (typeof listeners)[number], route: string, method: string, payload?: object) => {
      const response = await fetch(new URL(route, listener.url), {
        method,
        headers: { "x-opencode-directory": directory.path, "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      })
      const body: unknown = await response.json()
      expect(response.status).toBe(200)
      return body
    }
    const sessionRequest = async (...args: Parameters<typeof request>) =>
      Schema.decodeUnknownSync(SessionResponse)(await request(...args))
    try {
      const a = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
      listeners.push(a)
      const b = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
      listeners.push(b)
      const session = await sessionRequest(a, "/session", "POST", { title: "shared ownership race" })
      const prompt = (modelID: string) =>
        request(a, `/session/${session.id}/message`, "POST", {
          noReply: true,
          model: { providerID: "fixture", modelID },
          parts: [{ type: "text", text: "fixture history" }],
        })
      await prompt("first")
      const first = await sessionRequest(a, `/session/${session.id}/share`, "POST")
      await withTimeout(synced.promise, 10_000, "original share did not sync")
      using db = new Database(process.env.STODEX_DB, { readonly: true })
      const ownership = db.query<{ id: string; secret: string }, [string]>(
        "select id, secret from session_share where session_id = ?",
      )
      const original = ownership.get(session.id)
      if (!original) throw new Error("initial share missing")
      await prompt("second")
      const beforeRemoval = updates.length
      const removing = sessionRequest(a, `/session/${session.id}/share`, "DELETE")
      pending.push(removing)
      await withTimeout(entered.promise, 10_000, "old unshare did not reach its gate")
      expect(await Share.get(original.id)).toBeUndefined()
      expect(updates.slice(beforeRemoval)).toEqual(boundary === "after-public-check" ? [{ id: session.id }] : [])
      const fresh = await withTimeout(
        sessionRequest(b, `/session/${session.id}/share`, "POST"),
        10_000,
        "independent service did not create while old operation was held",
      )
      const next = ownership.get(session.id)
      if (!next) throw new Error("successor share missing before old ACK")
      expect(next.id).toBe(original.id)
      expect(next.secret).not.toBe(original.secret)
      expect(fresh.share).toEqual(first.share)
      await withTimeout(freshSynced.promise, 10_000, "successor did not sync independently")
      expect(updates.slice(beforeRemoval)).toEqual([
        ...(boundary === "after-public-check" ? [{ id: session.id }] : []),
        { id: session.id, share: fresh.share },
      ])
      const cursor = updates.length
      release.resolve()
      await removing
      const current = await sessionRequest(b, `/session/${session.id}`, "GET")
      expect(ownership.get(session.id)).toEqual(next)
      expect(current.share).toEqual(fresh.share)
      expect(await Share.get(next.id)).toMatchObject(next)
      expect(updates.slice(cursor)).toEqual([])
      expect(JSON.stringify(rawEvents)).not.toContain(next.secret)
      expect(JSON.stringify(rawEvents)).not.toContain(original.secret)
      // The former owner's pending message/model batch must never reach the successor.
      await Bun.sleep(1200)
      expect(syncs.filter((item) => item.secret === original.secret)).toHaveLength(1)
      const remoteModels = (await Share.data(next.id)).find((item) => item.type === "model")
      expect(remoteModels?.data.map((model) => [model.providerID, model.id]).sort()).toEqual([
        ["fixture", "first"],
        ["fixture", "second"],
      ])
      const beforeNormal = updates.length
      await sessionRequest(b, `/session/${session.id}/share`, "DELETE")
      expect(ownership.get(session.id)).toBeNull()
      expect(
        db.query<{ share_url: string | null }, [string]>("select share_url from session where id = ?").get(session.id)
          ?.share_url,
      ).toBeNull()
      expect((await sessionRequest(b, `/session/${session.id}`, "GET")).share).toBeUndefined()
      expect(updates.slice(beforeNormal)).toEqual([{ id: session.id }])
      expect(await Share.get(next.id)).toBeUndefined()
    } finally {
      release.resolve()
      await Promise.allSettled(pending)
      GlobalBus.off("event", onEvent)
      await Promise.all(
        listeners.map((listener) => withTimeout(listener.stop(true), 10_000, "listener cleanup timed out")),
      )
      await remote.stop(true)
      for (const spy of spies.toReversed()) spy.mockRestore()
      if (saved.db === undefined) delete process.env.STODEX_DB
      else process.env.STODEX_DB = saved.db
      if (saved.legacyDB === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = saved.legacyDB
      if (saved.plugins === undefined) delete process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS
      else process.env.OPENCODE_DISABLE_DEFAULT_PLUGINS = saved.plugins
    }
  }, 60_000)
}
