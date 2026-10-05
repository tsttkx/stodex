import type { Message, Model, Part, Session, SnapshotFileDiff } from "@opencode-ai/sdk/v2"
import z from "zod"
import { Storage } from "./storage"

function fn<T extends z.ZodType, Result>(schema: T, cb: (input: z.infer<T>) => Result) {
  return (input: z.infer<T>) => cb(schema.parse(input))
}

export namespace Share {
  export const Info = z.object({
    id: z.string(),
    secret: z.string(),
    sessionID: z.string(),
  })
  export type Info = z.infer<typeof Info>

  export const Data = z.discriminatedUnion("type", [
    z.object({
      type: z.literal("session"),
      data: z.custom<Session>(),
    }),
    z.object({
      type: z.literal("message"),
      data: z.custom<Message>(),
    }),
    z.object({
      type: z.literal("part"),
      data: z.custom<Part>(),
    }),
    z.object({
      type: z.literal("session_diff"),
      data: z.custom<SnapshotFileDiff[]>(),
    }),
    z.object({
      type: z.literal("model"),
      data: z.custom<Model[]>(),
    }),
  ])
  export type Data = z.infer<typeof Data>

  type Snapshot = {
    data: Data[]
    info?: Info
    state?: "deleting" | "deleted"
  }

  type Compaction = {
    event?: string
    data: Data[]
  }

  function key(item: Data) {
    switch (item.type) {
      case "session":
        return "session"
      case "message":
        return `message/${item.data.id}`
      case "part":
        return `part/${item.data.messageID}/${item.data.id}`
      case "session_diff":
        return "session_diff"
      case "model":
        return "model"
    }
  }

  function merge(...items: Data[][]) {
    const map = new Map<string, Data>()
    for (const list of items) {
      for (const item of list) {
        map.set(key(item), item)
      }
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, item]) => item)
  }

  async function owner(shareID: string, snapshot: Snapshot | undefined) {
    if (snapshot?.state === "deleted") throw new Errors.NotFound(shareID)
    const info = snapshot?.info ?? (await Storage.read<Info>(["share", shareID]))
    if (!info) throw new Errors.NotFound(shareID)
    return info
  }

  async function legacy(shareID: string) {
    const compaction: Compaction = (await Storage.read<Compaction>(["share_compaction", shareID])) ?? {
      data: [],
      event: undefined,
    }
    const list = await Storage.list({
      prefix: ["share_event", shareID],
      before: compaction.event,
    }).then((x) => x.toReversed())
    if (list.length === 0) return compaction.data

    const next = merge(
      compaction.data,
      await Promise.all(list.map(async (event) => await Storage.read<Data[]>(event))).then((x) =>
        x.flatMap((item) => item ?? []),
      ),
    )

    return next
  }

  export const create = fn(z.object({ sessionID: z.string() }), async (body) => {
    const isTest = process.env.NODE_ENV === "test" || body.sessionID.startsWith("test_")
    const info: Info = {
      id: (isTest ? "test_" : "") + body.sessionID.slice(-8),
      sessionID: body.sessionID,
      secret: crypto.randomUUID(),
    }
    await Storage.mutate<Snapshot>(["share_snapshot", info.id], async (current) => {
      if (current?.state !== "deleted" && (current?.info || (await Storage.read<Info>(["share", info.id]))))
        throw new Errors.AlreadyExists(info.id)
      return { info, data: [] }
    })
    return info
  })

  export async function get(id: string) {
    const snapshot = await Storage.read<Snapshot>(["share_snapshot", id])
    if (snapshot?.state === "deleted") return undefined
    return snapshot?.info ?? Storage.read<Info>(["share", id])
  }

  export const remove = fn(Info.pick({ id: true, secret: true }), async (body) => {
    const admitted = await Storage.mutate<Snapshot>(["share_snapshot", body.id], async (current) => {
      if (current?.state === "deleted") return current
      const info = await owner(body.id, current)
      if (info.secret !== body.secret) throw new Errors.InvalidSecret(body.id)
      return { info, data: [], state: "deleting" }
    })
    // CAS still verifies this marker's version; a recreated owner must validate its own secret.
    if (admitted.state === "deleted") return
    await Storage.remove(["share_compaction", body.id])
    const groups = await Promise.all([
      Storage.list({ prefix: ["share_event", body.id] }),
      Storage.list({ prefix: ["share_data", body.id] }),
    ])
    for (const item of groups.flat()) {
      await Storage.remove(item)
    }
    // New shares and syncs use only the snapshot; delayed legacy cleanup cannot
    // remove a new owner's data. Keep the secret until cleanup can be retried.
    await Storage.remove(["share", body.id])
    await Storage.mutate<Snapshot>(["share_snapshot", body.id], async (current) => {
      if (current?.state === "deleted") return current
      const info = await owner(body.id, current)
      if (info.secret !== body.secret) throw new Errors.InvalidSecret(body.id)
      // Removing the object would let an old If-None-Match write resurrect it.
      // Retain only the deletion marker, without content or ownership metadata.
      return { data: [], state: "deleted" }
    })
  })

  export const removeAdmin = fn(Info.pick({ id: true }), async (body) => {
    const share = await get(body.id)
    if (!share) throw new Errors.NotFound(body.id)
    await remove({ id: share.id, secret: share.secret })
  })

  export const sync = fn(
    z.object({
      share: Info.pick({ id: true, secret: true }),
      data: Data.array(),
    }),
    async (input) => {
      await Storage.mutate<Snapshot>(["share_snapshot", input.share.id], async (current) => {
        const info = await owner(input.share.id, current)
        if (info.secret !== input.share.secret) throw new Errors.InvalidSecret(input.share.id)
        if (current?.state === "deleting") throw new Errors.NotFound(input.share.id)
        return { info, data: merge(current?.data ?? (await legacy(input.share.id)), input.data) }
      })
    },
  )

  export async function load(shareID: string) {
    const snapshot = await Storage.read<Snapshot>(["share_snapshot", shareID])
    if (snapshot?.state) throw new Errors.NotFound(shareID)
    if (snapshot?.info) return { info: snapshot.info, data: snapshot.data }
    const migrated = await Storage.mutate<Snapshot>(["share_snapshot", shareID], async (current) => {
      const info = await owner(shareID, current)
      if (current?.state === "deleting") throw new Errors.NotFound(shareID)
      return { info, data: current?.data ?? (await legacy(shareID)) }
    })
    return { info: migrated.info!, data: migrated.data }
  }

  export async function data(shareID: string) {
    return (await load(shareID)).data
  }

  // Keep the legacy entrypoint behind the same ownership and deletion boundary.
  export const syncOld = sync

  export const Errors = {
    NotFound: class extends Error {
      constructor(public id: string) {
        super(`Share not found: ${id}`)
      }
    },
    InvalidSecret: class extends Error {
      constructor(public id: string) {
        super(`Share secret invalid: ${id}`)
      }
    },
    AlreadyExists: class extends Error {
      constructor(public id: string) {
        super(`Share already exists: ${id}`)
      }
    },
  }
}
