import { expect, test } from "bun:test"
import { cloud } from "../storage-fixture"
import { Share } from "../../src/core/share"
import { Storage } from "../../src/core/storage"

function message(id: string): Share.Data {
  return { type: "part", data: { id, sessionID: "fixture", messageID: id, type: "text", text: id } }
}

test("concurrent share batches retry the ETag conflict and retain both messages", async () => {
  const share = await Share.create({ sessionID: "test_concurrent_00000001" })
  cloud.holdReads(2)
  await Promise.all([Share.sync({ share, data: [message("one")] }), Share.sync({ share, data: [message("two")] })])
  expect((await Share.data(share.id)).map((item) => item.type === "part" && item.data.id)).toEqual(["one", "two"])
  const writes = cloud.writes.filter((item) => item.path === `share_snapshot/${share.id}.json`)
  expect(writes.some((item) => item.headers.get("if-none-match") === "*")).toBeTrue()
  expect(writes.some((item) => item.status === 412 && item.headers.has("if-match"))).toBeTrue()
  expect(writes.filter((item) => item.status === 200 && item.headers.has("if-match"))).toHaveLength(2)
  await Share.remove(share)
})

test("legacy migration cannot overwrite a concurrent new batch", async () => {
  const share = await Share.create({ sessionID: "test_migration_00000002" })
  await Storage.write(["share", share.id], share)
  await Storage.remove(["share_snapshot", share.id])
  await Storage.write(["share_event", share.id, "event"], [message("legacy")])
  cloud.holdReads(2)
  await Promise.all([Share.data(share.id), Share.sync({ share, data: [message("new")] })])
  expect((await Share.data(share.id)).map((item) => item.type === "part" && item.data.id)).toEqual(["legacy", "new"])
  await Share.remove(share)
})

test("conditional writes retry 409 conflicts and reject other cloud failures without losing history", async () => {
  const share = await Share.create({ sessionID: "test_conflicts_00000003" })
  await Share.sync({ share, data: [message("existing")] })
  cloud.conflict = 1
  await Share.sync({ share, data: [message("new")] })
  cloud.fail = 503
  await expect(Share.sync({ share, data: [message("failed")] })).rejects.toThrow("503")
  cloud.fail = 0
  expect((await Share.data(share.id)).map((item) => item.type === "part" && item.data.id)).toEqual(["existing", "new"])
  cloud.omitETag = true
  await expect(Share.sync({ share, data: [message("unsafe")] })).rejects.toThrow("Missing ETag")
  cloud.omitETag = false
  await Share.remove(share)
})

test("concurrent share creation has one owner and removal clears exact snapshot keys before recreation", async () => {
  const sessionID = "test_create_00000004"
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => Share.create({ sessionID })))
  const successes = results.filter((item) => item.status === "fulfilled")
  expect(successes).toHaveLength(1)
  expect(results.filter((item) => item.status === "rejected")).toHaveLength(7)
  const share = successes[0]!.value
  await Share.sync({ share, data: [message("old")] })
  await Storage.write(["share_compaction", share.id], { data: [message("old")] })
  await Share.remove(share)
  expect(await Storage.read<{ data: Share.Data[]; state: string }>(["share_snapshot", share.id])).toEqual({
    data: [],
    state: "deleted",
  })
  expect(await Storage.read(["share_compaction", share.id])).toBeUndefined()
  const fresh = await Share.create({ sessionID })
  expect(fresh.secret).not.toBe(share.secret)
  expect(await Share.data(fresh.id)).toEqual([])
  await Share.remove(fresh)
})

test("persistent write conflicts fail explicitly without overwriting the committed snapshot", async () => {
  const share = await Share.create({ sessionID: "test_contended_00000005" })
  await Share.sync({ share, data: [message("committed")] })
  const before = cloud.writes.length
  cloud.conflict = 40
  try {
    await expect(Share.sync({ share, data: [message("uncommitted")] })).rejects.toThrow("Concurrent updates")
    expect(cloud.writes.length - before).toBe(32)
    expect((await Share.data(share.id)).map((item) => item.type === "part" && item.data.id)).toEqual(["committed"])
  } finally {
    cloud.conflict = 0
    await Share.remove(share)
  }
})
