import { expect, test } from "bun:test"
import { Share } from "../src/core/share"
import { Storage } from "../src/core/storage"

test("scrap removes snapshot, compaction and all legacy share data", async () => {
  const share = await Share.create({ sessionID: `test_scrap_${crypto.randomUUID()}` })
  await Share.sync({ share, data: [{ type: "session_diff", data: [] }] })
  await Storage.write(["share_compaction", share.id], { data: [] })
  await Storage.write(["share_event", share.id, "event"], [])
  await Storage.write(["share_data", share.id, "legacy"], {})
  const argv = process.argv
  try {
    process.argv = [process.execPath, "script/scrap.ts", share.id]
    await import("../script/scrap")
    expect(await Share.get(share.id)).toBeUndefined()
    expect(await Storage.read<{ data: Share.Data[]; state: string }>(["share_snapshot", share.id])).toEqual({
      data: [],
      state: "deleted",
    })
    for (const prefix of ["share_compaction", "share_event", "share_data"]) {
      expect(await Storage.read([prefix, share.id])).toBeUndefined()
      expect(await Storage.list({ prefix: [prefix, share.id] })).toEqual([])
    }
  } finally {
    process.argv = argv
  }
})
