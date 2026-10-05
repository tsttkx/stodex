import { describe, expect, test } from "bun:test"
import { MemoryLocalCommand } from "@/memory/local-command"

describe("parseLocalMemoryArgs", () => {
  test("empty string returns list", () => {
    expect(MemoryLocalCommand.parse("")).toEqual({ action: "list" })
  })

  test("list returns list", () => {
    expect(MemoryLocalCommand.parse("list")).toEqual({ action: "list" })
  })

  test("create with store name", () => {
    expect(MemoryLocalCommand.parse("create my-store")).toEqual({ action: "create", store: "my-store" })
  })

  test("create without store name returns invalid", () => {
    expect(MemoryLocalCommand.parse("create").action).toBe("invalid")
  })

  test("store with store, key, value", () => {
    expect(MemoryLocalCommand.parse("store my-store my-key my value here")).toEqual({
      action: "store",
      store: "my-store",
      key: "my-key",
      value: "my value here",
    })
  })

  test("store without key returns invalid", () => {
    expect(MemoryLocalCommand.parse("store my-store").action).toBe("invalid")
  })

  test("store without value returns invalid", () => {
    expect(MemoryLocalCommand.parse("store my-store my-key").action).toBe("invalid")
  })

  test("fetch with store and key", () => {
    expect(MemoryLocalCommand.parse("fetch notes hello")).toEqual({ action: "fetch", store: "notes", key: "hello" })
  })

  test("fetch without key returns invalid", () => {
    expect(MemoryLocalCommand.parse("fetch notes").action).toBe("invalid")
  })

  test("entries with store name", () => {
    expect(MemoryLocalCommand.parse("entries my-store")).toEqual({ action: "entries", store: "my-store" })
  })

  test("entries without store name returns invalid", () => {
    expect(MemoryLocalCommand.parse("entries").action).toBe("invalid")
  })

  test("archive with store name", () => {
    expect(MemoryLocalCommand.parse("archive old-store")).toEqual({ action: "archive", store: "old-store" })
  })

  test("archive without store name returns invalid", () => {
    expect(MemoryLocalCommand.parse("archive").action).toBe("invalid")
  })

  test("unknown sub-command returns invalid with reason", () => {
    const result = MemoryLocalCommand.parse("frobnicate")
    expect(result.action).toBe("invalid")
    if (result.action === "invalid") expect(result.reason).toContain("frobnicate")
  })

  test("list with trailing args still returns list", () => {
    expect(MemoryLocalCommand.parse("list extra-arg")).toEqual({ action: "list" })
  })

  test("store with no args returns missing store", () => {
    const result = MemoryLocalCommand.parse("store")
    expect(result.action).toBe("invalid")
    if (result.action === "invalid") expect(result.reason).toContain("store name")
  })

  test("fetch with no args returns missing store", () => {
    const result = MemoryLocalCommand.parse("fetch")
    expect(result.action).toBe("invalid")
    if (result.action === "invalid") expect(result.reason).toContain("store name")
  })
})
