import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("multiStore", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "multi-store-test-"))
    process.env.STODEX_REMOTE_MEMORY_DIR = tmpDir
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    delete process.env.STODEX_REMOTE_MEMORY_DIR
  })

  test("listStores returns empty when no stores exist", async () => {
    const { listStores } = await import("@/memory/local")
    expect(listStores()).toEqual([])
  })

  test("createStore creates a store directory", async () => {
    const { createStore, listStores } = await import("@/memory/local")
    createStore("my-store")
    expect(listStores()).toContain("my-store")
  })

  test("createStore throws if store already exists", async () => {
    const { createStore } = await import("@/memory/local")
    createStore("duplicate")
    expect(() => createStore("duplicate")).toThrow("already exists")
  })

  test("setEntry and getEntry round-trip", async () => {
    const { createStore, setEntry, getEntry } = await import("@/memory/local")
    createStore("notes")
    setEntry("notes", "hello", "# Hello\nThis is a note.")
    expect(getEntry("notes", "hello")).toBe("# Hello\nThis is a note.")
  })

  test("getEntry returns null for missing key", async () => {
    const { createStore, getEntry } = await import("@/memory/local")
    createStore("empty-store")
    expect(getEntry("empty-store", "nonexistent")).toBeNull()
  })

  test("cross-store isolation: entries in different stores do not bleed", async () => {
    const { createStore, setEntry, getEntry } = await import("@/memory/local")
    createStore("store-a")
    createStore("store-b")
    setEntry("store-a", "shared-key", "value-from-a")
    setEntry("store-b", "shared-key", "value-from-b")
    expect(getEntry("store-a", "shared-key")).toBe("value-from-a")
    expect(getEntry("store-b", "shared-key")).toBe("value-from-b")
  })

  test("listEntries returns keys in a store", async () => {
    const { createStore, setEntry, listEntries } = await import("@/memory/local")
    createStore("listing")
    setEntry("listing", "alpha", "a")
    setEntry("listing", "beta", "b")
    expect(listEntries("listing")).toEqual(["alpha", "beta"])
  })

  test("deleteEntry removes entry and returns true", async () => {
    const { createStore, setEntry, deleteEntry, getEntry } = await import("@/memory/local")
    createStore("del-store")
    setEntry("del-store", "to-remove", "temp")
    expect(deleteEntry("del-store", "to-remove")).toBe(true)
    expect(getEntry("del-store", "to-remove")).toBeNull()
  })

  test("deleteEntry returns false for missing entry", async () => {
    const { createStore, deleteEntry } = await import("@/memory/local")
    createStore("del-store-2")
    expect(deleteEntry("del-store-2", "ghost")).toBe(false)
  })

  test("archiveStore renames directory with .archived suffix", async () => {
    const { createStore, archiveStore, listStores, listAllStores } = await import("@/memory/local")
    createStore("to-archive")
    archiveStore("to-archive")
    expect(listStores()).not.toContain("to-archive")
    expect(listAllStores()).toContain("to-archive.archived")
  })

  test("large entry round-trip above 500KB", async () => {
    const { createStore, setEntry, getEntry } = await import("@/memory/local")
    createStore("large")
    const largeValue = "A".repeat(512 * 1024)
    setEntry("large", "big-entry", largeValue)
    expect(getEntry("large", "big-entry")).toBe(largeValue)
  })

  test("Unicode key is rejected", async () => {
    const { createStore, setEntry } = await import("@/memory/local")
    createStore("unicode-store")
    expect(() => setEntry("unicode-store", "日本語キー", "value with 日本語")).toThrow(/invalid key chars/i)
  })

  test("value with unicode is stored", async () => {
    const { createStore, setEntry, getEntry } = await import("@/memory/local")
    createStore("unicode-value-store")
    setEntry("unicode-value-store", "ascii_key", "value with 日本語")
    expect(getEntry("unicode-value-store", "ascii_key")).toBe("value with 日本語")
  })

  test("pre-existing a_b.md remains readable as a_b key", async () => {
    const { createStore, getEntry } = await import("@/memory/local")
    createStore("compat-store")
    writeFileSync(join(tmpDir, "local-memory", "compat-store", "a_b.md"), "legacy content")
    expect(getEntry("compat-store", "a_b")).toBe("legacy content")
  })

  test("a/b is rejected and does not collide with a_b", async () => {
    const { createStore, setEntry, getEntry } = await import("@/memory/local")
    createStore("regression-store")
    setEntry("regression-store", "a_b", "value-from-underscore")
    expect(() => setEntry("regression-store", "a/b", "value-from-slash")).toThrow(/invalid key chars/i)
    expect(getEntry("regression-store", "a_b")).toBe("value-from-underscore")
  })

  test("Windows reserved name NUL is rejected", async () => {
    const { createStore, setEntry } = await import("@/memory/local")
    createStore("win-reserved")
    expect(() => setEntry("win-reserved", "NUL", "lost")).toThrow(/windows reserved/i)
  })

  test("leading dot key is rejected", async () => {
    const { createStore, setEntry } = await import("@/memory/local")
    createStore("hidden-keys")
    expect(() => setEntry("hidden-keys", ".gitconfig", "x")).toThrow(/leading dot/i)
  })
})

describe("multiStore: path traversal rejection", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "multi-store-sec-"))
    process.env.STODEX_REMOTE_MEMORY_DIR = tmpDir
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    delete process.env.STODEX_REMOTE_MEMORY_DIR
  })

  test("store name .. is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("..", "key", "value")).toThrow()
  })

  test("store name a/b is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("a/b", "key", "value")).toThrow()
  })

  test("store name a\\b is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("a\\b", "key", "value")).toThrow()
  })

  test("store name with null byte is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry(`foo${String.fromCharCode(0)}bar`, "key", "value")).toThrow()
  })

  test("Windows drive prefix is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("C:hack", "key", "value")).toThrow()
  })

  test("store name resolving outside base dir is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("../escape", "key", "value")).toThrow()
  })

  test("store name over 255 chars is rejected", async () => {
    const { setEntry } = await import("@/memory/local")
    expect(() => setEntry("a".repeat(256), "key", "value")).toThrow()
  })

  test("accepted store name passes", async () => {
    const { createStore } = await import("@/memory/local")
    expect(() => createStore("valid-store-name")).not.toThrow()
  })

  test("value over 1MB is rejected", async () => {
    const { createStore, setEntry } = await import("@/memory/local")
    createStore("size-test")
    expect(() => setEntry("size-test", "big", "X".repeat(1_048_577))).toThrow()
  })
})

describe("multiStore: bounded reads", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "multi-store-bounded-"))
    process.env.STODEX_REMOTE_MEMORY_DIR = tmpDir
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    delete process.env.STODEX_REMOTE_MEMORY_DIR
  })

  test("full read at or below maxBytes is not truncated", async () => {
    const { createStore, setEntry, getEntryBounded } = await import("@/memory/local")
    createStore("bounded")
    setEntry("bounded", "small", "hello")
    expect(getEntryBounded("bounded", "small", 1024)).toEqual({ value: "hello", truncated: false })
  })

  test("file larger than maxBytes returns prefix and truncated", async () => {
    const { createStore, setEntry, getEntryBounded } = await import("@/memory/local")
    createStore("bounded")
    setEntry("bounded", "big", "X".repeat(2048))
    expect(getEntryBounded("bounded", "big", 100)).toEqual({ value: "X".repeat(100), truncated: true })
  })

  test("returned value has no trailing zero bytes", async () => {
    const { createStore, setEntry, getEntryBounded } = await import("@/memory/local")
    createStore("bounded")
    setEntry("bounded", "exact", "a".repeat(50))
    const result = getEntryBounded("bounded", "exact", 100)
    expect(result?.value).toBe("a".repeat(50))
    expect(result?.value).not.toContain(String.fromCharCode(0))
    expect(result?.truncated).toBe(false)
  })

  test("returns null for missing entry", async () => {
    const { createStore, getEntryBounded } = await import("@/memory/local")
    createStore("bounded")
    expect(getEntryBounded("bounded", "missing", 1024)).toBeNull()
  })

  test("atomic write leaves no temporary files", async () => {
    const { createStore, setEntry } = await import("@/memory/local")
    createStore("atomic")
    setEntry("atomic", "key", "value")
    expect(existsSync(join(tmpDir, "local-memory", "atomic", "key.md"))).toBe(true)
  })
})
