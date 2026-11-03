import { expect, test } from "bun:test"
import path from "node:path"
import { sqliteTable } from "drizzle-orm/sqlite-core"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { absoluteColumn, absoluteArrayColumn, directoryColumn, pathColumn } from "@stodex-ai/core/database/path"
import { directoryFromStorage, directoryToStorage } from "@stodex-ai/core/database/path-values"

const table = sqliteTable("path_values_probe", {
  absolute: absoluteColumn(),
  directories: absoluteArrayColumn(),
  directory: directoryColumn(),
  path: pathColumn(),
})

test("pure directory conversion and existing database columns share identical native path semantics", async () => {
  const legacy = await import("@stodex-ai/core/database/path")
  expect(legacy.directoryToStorage).toBe(directoryToStorage)
  expect(legacy.directoryFromStorage).toBe(directoryFromStorage)
  const paths = [path.resolve("space name", "中文"), "/posix/path", ...(process.platform === "win32" ? ["C:\\space name\\中文", "\\\\server\\share\\folder"] : [])]
  for (const value of paths) {
    const stored = directoryToStorage(value)
    const restored = directoryFromStorage(stored)
    expect(table.directory.mapToDriverValue(value)).toBe(stored)
    expect(table.directory.mapFromDriverValue(stored)).toBe(restored)
    expect(table.absolute.mapToDriverValue(AbsolutePath.make(value))).toBe(stored)
    expect(table.absolute.mapFromDriverValue(stored)).toBe(restored)
    expect(table.directories.mapFromDriverValue(table.directories.mapToDriverValue([AbsolutePath.make(value)]))).toEqual([restored])
  }
  expect(table.directory.mapToDriverValue("")).toBe("")
  expect(table.directory.mapFromDriverValue("")).toBe("")
  expect(directoryToStorage("")).toBe("")
  expect(directoryFromStorage("")).toBe("")
  for (const value of ["relative/path", "../parent"]) {
    expect(() => directoryToStorage(value)).toThrow(`Path is not absolute: ${value}`)
    expect(() => directoryFromStorage(value)).toThrow(`Path is not absolute: ${value}`)
    expect(() => table.directory.mapToDriverValue(value)).toThrow(`Path is not absolute: ${value}`)
  }
  expect(table.path.mapToDriverValue("relative\\path")).toBe(process.platform === "win32" ? "relative/path" : "relative\\path")
})
