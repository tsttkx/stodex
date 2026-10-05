import { describe, expect, test, afterAll } from "bun:test"
import { Storage } from "../../src/core/storage"
import { cloud } from "../storage-fixture"

describe("core.storage", () => {
  test.each(["hash#name", "query?name", "percent%name", "literal%2Fname", "你好 space"])(
    "object operations preserve the exact key: %s",
    async (name) => {
      const key = ["test", "special", name]
      try {
        await Storage.write(key, { count: 1 })
        expect(cloud.objects.get(`test/special/${name}.json`)).toBe(JSON.stringify({ count: 1 }))
        expect(await Storage.read<{ count: number }>(key)).toEqual({ count: 1 })
        await Storage.mutate<{ count: number }>(key, (value) => ({ count: (value?.count ?? 0) + 1 }))
        expect(await Storage.read<{ count: number }>(key)).toEqual({ count: 2 })
        await Storage.remove(key)
        expect(cloud.objects.has(`test/special/${name}.json`)).toBe(false)
      } finally {
        for (const key of cloud.objects.keys()) if (key.startsWith("test/special/")) cloud.objects.delete(key)
      }
    },
  )

  test("object operations cannot traverse a key prefix", async () => {
    await expect(Storage.write(["test", "..", "outside"], { escaped: true })).rejects.toThrow()
    expect(cloud.objects.has("outside.json")).toBe(false)
  })

  test("should list files with after and before range", async () => {
    await Storage.write(["test", "users", "user1"], { name: "user1" })
    await Storage.write(["test", "users", "user2"], { name: "user2" })
    await Storage.write(["test", "users", "user3"], { name: "user3" })
    await Storage.write(["test", "users", "user4"], { name: "user4" })
    await Storage.write(["test", "users", "user5"], { name: "user5" })

    const result = await Storage.list({ prefix: ["test", "users"], after: "user2", before: "user4" })

    expect(result).toEqual([["test", "users", "user3"]])
  })

  test("should list files with after only", async () => {
    const result = await Storage.list({ prefix: ["test", "users"], after: "user3" })

    expect(result).toEqual([
      ["test", "users", "user4"],
      ["test", "users", "user5"],
    ])
  })

  test("should list files with limit", async () => {
    const result = await Storage.list({ prefix: ["test", "users"], limit: 3 })

    expect(result).toEqual([
      ["test", "users", "user1"],
      ["test", "users", "user2"],
      ["test", "users", "user3"],
    ])
  })

  test("should list all files without prefix", async () => {
    const result = await Storage.list()

    expect(result.length).toBeGreaterThan(0)
  })

  test("should list all files with prefix", async () => {
    const result = await Storage.list({ prefix: ["test", "users"] })

    expect(result).toEqual([
      ["test", "users", "user1"],
      ["test", "users", "user2"],
      ["test", "users", "user3"],
      ["test", "users", "user4"],
      ["test", "users", "user5"],
    ])
  })

  test("lists every storage page and decodes XML key entities", async () => {
    cloud.listPageSize = 2
    try {
      for (const name of ["amp&name", "less<name", "plain", "z-last"])
        await Storage.write(["test", "pages", name], { name })
      expect(await Storage.list({ prefix: ["test", "pages"] })).toEqual(
        ["amp&name", "less<name", "plain", "z-last"].sort().map((name) => ["test", "pages", name]),
      )
    } finally {
      cloud.listPageSize = undefined
    }
  })

  afterAll(async () => {
    const testFiles = await Storage.list({ prefix: ["test"] })

    for (const file of testFiles) {
      await Storage.remove(file)
    }

    const remainingFiles = await Storage.list({ prefix: ["test"] })
    expect(remainingFiles).toEqual([])
  })
})
