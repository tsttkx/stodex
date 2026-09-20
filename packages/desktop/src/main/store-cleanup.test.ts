import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupStoreFiles, deleteStoreFileIfEmpty } from "./store-cleanup"
import { isStoreName } from "./store-keys"

const roots: string[] = []

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "opencode-store-cleanup-"))
  roots.push(root)
  return root
}

async function writeStore(root: string, name: string, value: string, modified: Date) {
  await writeFile(join(root, name), value)
  await utimes(join(root, name), modified, modified)
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("store cleanup", () => {
  test("store names stay within one filesystem entry", () => {
    expect(["opencode.settings", "opencode.draft.hash.dat", "opencode.workspace.hash.dat"].every(isStoreName)).toBe(true)
    expect(["", ".", "..", "../outside", "..\\outside", "C:outside", "name\0"].some(isStoreName)).toBe(false)
  })
  test.each(["opencode.draft.scope/../../outside.dat", "opencode.workspace.scope\\..\\..\\outside.dat"])(
    "rejects scoped names containing directory traversal: %s",
    async (name) => {
      const root = await tempRoot()
      const data = join(root, "data")
      await mkdir(data)
      await writeFile(join(root, "outside.dat"), "{}")
      expect(await deleteStoreFileIfEmpty(data, name)).toBe(false)
      expect(await readFile(join(root, "outside.dat"), "utf8")).toBe("{}")
    },
  )

  test("removes empty scoped stores and leaves global stores alone", async () => {
    const root = await tempRoot()
    const now = new Date("2026-07-01T00:00:00.000Z")
    await writeStore(root, "opencode.draft.empty.dat", "{}", now)
    await writeStore(root, "opencode.workspace.empty.dat", "{\n}", now)
    await writeStore(root, "opencode.global.dat", "{}", now)
    await writeStore(root, "opencode.workspace.empty.dat.json", "{}", now)

    const result = await cleanupStoreFiles(root, now.getTime())

    expect(result.deleted.sort()).toEqual(["opencode.draft.empty.dat", "opencode.workspace.empty.dat"])
    expect((await readdir(root)).sort()).toEqual(["opencode.global.dat", "opencode.workspace.empty.dat.json"])
  })

  test("removes stale drafts by age without removing non-empty workspace stores", async () => {
    const root = await tempRoot()
    const now = new Date("2026-07-01T00:00:00.000Z")
    await writeStore(root, "opencode.draft.old.dat", '{"draft:prompt":"hello"}', new Date("2026-05-01T00:00:00.000Z"))
    await writeStore(root, "opencode.draft.recent.dat", '{"draft:prompt":"hello"}', now)
    await writeStore(
      root,
      "opencode.workspace.old.dat",
      '{"workspace:layout":"wide"}',
      new Date("2025-01-01T00:00:00.000Z"),
    )
    await writeStore(root, "opencode.workspace.recent.dat", '{"workspace:layout":"wide"}', now)

    const result = await cleanupStoreFiles(root, now.getTime())

    expect(result.deleted).toEqual(["opencode.draft.old.dat"])
    expect((await readdir(root)).sort()).toEqual([
      "opencode.draft.recent.dat",
      "opencode.workspace.old.dat",
      "opencode.workspace.recent.dat",
    ])
  })

  test("caps scoped stores by recency", async () => {
    const root = await tempRoot()
    const now = new Date("2026-07-01T00:00:00.000Z")
    await Promise.all(
      Array.from({ length: 102 }, (_, index) =>
        writeStore(
          root,
          `opencode.draft.${index}.dat`,
          '{"draft:prompt":"hello"}',
          new Date(now.getTime() - index * 1000),
        ),
      ),
    )

    const result = await cleanupStoreFiles(root, now.getTime())

    const remaining = await readdir(root)

    expect(result.deleted.sort()).toEqual(["opencode.draft.100.dat", "opencode.draft.101.dat"])
    expect(remaining).toHaveLength(100)
  })

  test("removes a scoped store immediately when it becomes empty", async () => {
    const root = await tempRoot()
    await writeStore(root, "opencode.draft.empty.dat", "{}", new Date("2026-07-01T00:00:00.000Z"))
    await writeStore(root, "opencode.global.dat", "{}", new Date("2026-07-01T00:00:00.000Z"))

    expect(await deleteStoreFileIfEmpty(root, "opencode.draft.empty.dat")).toBe(true)
    expect(await deleteStoreFileIfEmpty(root, "opencode.global.dat")).toBe(false)
    expect(await readdir(root)).toEqual(["opencode.global.dat"])
  })

  test("finishes empty cleanup before a following store write", async () => {
    const root = await tempRoot()
    const name = "opencode.draft.reused.dat"
    await writeFile(join(root, name), "{}")

    const cleanup = deleteStoreFileIfEmpty(root, name)
    writeFileSync(join(root, name), '{"draft:prompt":"new input"}')
    await cleanup

    expect(await readFile(join(root, name), "utf8")).toBe('{"draft:prompt":"new input"}')
  })
})
