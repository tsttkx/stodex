import { expect, test } from "bun:test"
import { Share } from "../../src/core/share"
import { Storage } from "../../src/core/storage"
import { cloud } from "../storage-fixture"

test("failed share cleanup preserves ownership so deletion can be retried", async () => {
  const share = await Share.create({ sessionID: `test_delete_${crypto.randomUUID()}` })
  await Share.sync({ share, data: [{ type: "session_diff", data: [] }] })
  cloud.failDelete = `share_compaction/${share.id}.json`
  try {
    await expect(Share.remove(share)).rejects.toThrow("503")
    expect(await Share.get(share.id)).toEqual(share)
    await expect(Share.data(share.id)).rejects.toBeInstanceOf(Share.Errors.NotFound)
    await expect(Share.sync({ share, data: [] })).rejects.toBeInstanceOf(Share.Errors.NotFound)
    await expect(Share.create({ sessionID: share.sessionID })).rejects.toBeInstanceOf(Share.Errors.AlreadyExists)
    cloud.failDelete = undefined
    await Share.remove(share)
    expect(await Share.get(share.id)).toBeUndefined()
    expect(await Storage.read<{ data: Share.Data[]; state: string }>(["share_snapshot", share.id])).toEqual({
      data: [],
      state: "deleted",
    })
  } finally {
    cloud.failDelete = undefined
  }
})

test("a delayed cleanup cannot remove a new owner's share after another deletion finishes", async () => {
  const sessionID = `test_delete_twice_${crypto.randomUUID()}`
  const share = await Share.create({ sessionID })
  const barrier = cloud.holdNextDelete(`share_compaction/${share.id}.json`)
  const pending = Share.remove(share).then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await barrier.reached
    await Share.remove(share)
    const fresh = await Share.create({ sessionID })
    await Share.sync({ share: fresh, data: [{ type: "session_diff", data: [] }] })
    barrier.release()
    expect(await pending).toBeInstanceOf(Share.Errors.InvalidSecret)
    expect(await Share.get(fresh.id)).toEqual(fresh)
    expect(await Share.data(fresh.id)).toEqual([{ type: "session_diff", data: [] }])
    await Share.remove(fresh)
  } finally {
    barrier.release()
    await pending
  }
})

test("failure to finalize deletion keeps ownership available for retry", async () => {
  const share = await Share.create({ sessionID: `test_delete_finalize_${crypto.randomUUID()}` })
  const barrier = cloud.holdNextDelete(`share_compaction/${share.id}.json`)
  const pending = Share.remove(share).then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await barrier.reached
    cloud.fail = 503
    barrier.release()
    expect(await pending).toBeInstanceOf(Error)
    expect(await Share.get(share.id)).toEqual(share)
    await expect(Share.data(share.id)).rejects.toBeInstanceOf(Share.Errors.NotFound)
  } finally {
    cloud.fail = 0
    barrier.release()
    await pending
  }
  await Share.remove(share)
  expect(await Storage.read<{ data: Share.Data[]; state: string }>(["share_snapshot", share.id])).toEqual({
    data: [],
    state: "deleted",
  })
})

test("reading an unknown share cannot create an empty snapshot", async () => {
  const id = `test_missing_${crypto.randomUUID()}`
  await expect(Share.data(id)).rejects.toBeInstanceOf(Share.Errors.NotFound)
  expect(await Storage.read(["share_snapshot", id])).toBeUndefined()
})

test("an orphan snapshot cannot be read or inherited by a new owner", async () => {
  const sessionID = `test_orphan_${crypto.randomUUID()}`
  const id = `test_${sessionID.slice(-8)}`
  await Storage.write(["share_snapshot", id], { data: [{ type: "session_diff", data: [] }] })
  await expect(Share.data(id)).rejects.toBeInstanceOf(Share.Errors.NotFound)
  const share = await Share.create({ sessionID })
  expect(await Share.data(share.id)).toEqual([])
  await Share.remove(share)
})

test("legacy ownership and snapshot data migrate together without exposing the secret", async () => {
  const share = { id: `test_legacy_${crypto.randomUUID()}`, sessionID: "legacy-session", secret: crypto.randomUUID() }
  const data = [{ type: "session_diff" as const, data: [] }]
  await Storage.write(["share", share.id], share)
  await Storage.write(["share_snapshot", share.id], { data })
  expect(await Share.get(share.id)).toEqual(share)
  expect(await Share.data(share.id)).toEqual(data)
  expect(await Storage.read<{ info: Share.Info; data: Share.Data[] }>(["share_snapshot", share.id])).toEqual({
    info: share,
    data,
  })
  await Share.remove(share)
  expect(await Storage.read(["share", share.id])).toBeUndefined()
})

test("the legacy sync entrypoint respects removal and the next owner's secret", async () => {
  const sessionID = `test_sync_old_${crypto.randomUUID()}`
  const share = await Share.create({ sessionID })
  await Share.syncOld({ share, data: [{ type: "session_diff", data: [] }] })
  expect(await Share.data(share.id)).toEqual([{ type: "session_diff", data: [] }])
  await Share.remove(share)
  await expect(Share.syncOld({ share, data: [] })).rejects.toBeInstanceOf(Share.Errors.NotFound)
  const fresh = await Share.create({ sessionID })
  await expect(Share.syncOld({ share, data: [] })).rejects.toBeInstanceOf(Share.Errors.InvalidSecret)
  expect(await Share.data(fresh.id)).toEqual([])
  await Share.remove(fresh)
})

test("loading a share reads its owner and data from one storage version", async () => {
  const share = await Share.create({ sessionID: `test_load_${crypto.randomUUID()}` })
  const data = [{ type: "session_diff" as const, data: [] }]
  await Share.sync({ share, data })
  const start = cloud.reads.length
  expect(await Share.load(share.id)).toEqual({ info: share, data })
  expect(cloud.reads.slice(start)).toEqual([`share_snapshot/${share.id}.json`])
  await Share.remove(share)
})

test("a delayed sync cannot recreate data after share deletion", async () => {
  const share = await Share.create({ sessionID: `test_delete_pending_${crypto.randomUUID()}` })
  const barrier = cloud.holdNextRead(`share_snapshot/${share.id}.json`)
  const pending = Share.sync({ share, data: [{ type: "session_diff", data: [] }] }).then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await barrier.reached
    await Share.remove(share)
  } finally {
    barrier.release()
    await pending
  }
  expect(await pending).toBeInstanceOf(Share.Errors.NotFound)
  expect(await Share.get(share.id)).toBeUndefined()
  expect(await Storage.read<{ data: Share.Data[]; state: string }>(["share_snapshot", share.id])).toEqual({
    data: [],
    state: "deleted",
  })
  await expect(Share.data(share.id)).rejects.toBeInstanceOf(Share.Errors.NotFound)
})

test("a delayed sync from the former owner cannot populate a recreated share", async () => {
  const sessionID = `test_recreate_pending_${crypto.randomUUID()}`
  const share = await Share.create({ sessionID })
  const barrier = cloud.holdNextRead(`share_snapshot/${share.id}.json`)
  const pending = Share.sync({ share, data: [{ type: "session_diff", data: [] }] }).then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await barrier.reached
    await Share.remove(share)
    const fresh = await Share.create({ sessionID })
    barrier.release()
    expect(await pending).toBeInstanceOf(Share.Errors.InvalidSecret)
    expect(await Share.data(fresh.id)).toEqual([])
    expect(await Share.get(fresh.id)).toEqual(fresh)
    await Share.remove(fresh)
  } finally {
    barrier.release()
    await pending
  }
})

test("retrying a terminal deletion acknowledges it without repeating legacy cleanup", async () => {
  const share = await Share.create({ sessionID: `test_delete_ack_${crypto.randomUUID()}` })
  await Share.remove(share)
  cloud.failDelete = `share_compaction/${share.id}.json`
  try {
    await Share.remove(share)
    expect(await Storage.read<{ data: Share.Data[]; state: "deleted" }>(["share_snapshot", share.id])).toEqual({
      data: [],
      state: "deleted",
    })
    expect(await Share.get(share.id)).toBeUndefined()
  } finally {
    cloud.failDelete = undefined
  }
})

test("missing ownership and an active owner's wrong secret are not deletion acknowledgements", async () => {
  await expect(
    Share.remove({ id: `test_missing_delete_${crypto.randomUUID()}`, secret: "fixture-secret" }),
  ).rejects.toBeInstanceOf(Share.Errors.NotFound)
  const share = await Share.create({ sessionID: `test_wrong_delete_${crypto.randomUUID()}` })
  await expect(Share.remove({ id: share.id, secret: "fixture-wrong-secret" })).rejects.toBeInstanceOf(
    Share.Errors.InvalidSecret,
  )
  expect(await Share.get(share.id)).toEqual(share)
  await Share.remove(share)
})

test("a terminal deletion CAS conflicted by recreation rechecks the new owner's secret", async () => {
  const sessionID = `test_delete_ack_race_${crypto.randomUUID()}`
  const share = await Share.create({ sessionID })
  await Share.remove(share)
  const barrier = cloud.holdNextRead(`share_snapshot/${share.id}.json`)
  const pending = Share.remove(share).then(
    () => undefined,
    (error: unknown) => error,
  )
  try {
    await barrier.reached
    const fresh = await Share.create({ sessionID })
    const data = [{ type: "session_diff" as const, data: [] }]
    await Share.sync({ share: fresh, data })
    barrier.release()
    expect(await pending).toBeInstanceOf(Share.Errors.InvalidSecret)
    expect(await Share.get(fresh.id)).toEqual(fresh)
    expect(await Share.data(fresh.id)).toEqual(data)
    await Share.remove(fresh)
  } finally {
    barrier.release()
    await pending
  }
})
