import { expect, test } from "bun:test"
import type { Path } from "@stodex-ai/sdk/v2/client"
import { projectHasDirectory, webDirectoryAllowsChat, webDirectoryStatus } from "./web-directory-status"

const path = (directory: string, directoryStatus?: Path["directoryStatus"]): Path => ({
  directory,
  directoryStatus,
  worktree: directory,
  home: "D:/home",
  data: "D:/data",
  state: "D:/state",
  config: "D:/config",
  plans: "D:/plans",
})

test("project matching recognises Windows aliases of either checkout without conflating unrelated directories", () => {
  const project = { worktree: "D:\\Project", sandboxes: ["D:\\Worktrees\\Task"] }
  expect(projectHasDirectory(project, "d:/project/")).toBe(true)
  expect(projectHasDirectory(project, "D:/worktrees/TASK")).toBe(true)
  expect(projectHasDirectory(project, "E:/project")).toBe(false)
  expect(projectHasDirectory({ worktree: "/work/Project" }, "/work/project")).toBe(false)
})

test("known unavailable directory states retain their distinct reason", () => {
  for (const status of ["missing", "not-directory", "unavailable"] as const) {
    expect(webDirectoryStatus(path("D:/work", status), "D:/work")).toBe(status)
  }
})

test("a deleted workspace keeps chat available without accepting a mismatched or inaccessible scope", () => {
  expect(webDirectoryAllowsChat(path("D:/work", "missing"), "D:/work")).toBe(true)
  expect(webDirectoryAllowsChat(path("D:/work", "available"), "D:/work")).toBe(true)
  expect(webDirectoryAllowsChat(path("D:/work", "missing"), "D:/other")).toBe(false)
  expect(webDirectoryAllowsChat(path("D:/work", "not-directory"), "D:/work")).toBe(false)
  expect(webDirectoryAllowsChat(path("D:/work", "unavailable"), "D:/work")).toBe(false)
})

test("legacy path responses remain available only for the matching directory", () => {
  expect(webDirectoryStatus(path("D:/work"), "D:/work")).toBe("available")
  expect(webDirectoryStatus(path("D:/work"), "D:/other")).toBeUndefined()
  expect(webDirectoryStatus(path(""), "D:/work")).toBeUndefined()
  expect(webDirectoryStatus(path(""), "")).toBeUndefined()
})

test("Windows spelling differences retain scope while other directories stay distinct", () => {
  expect(webDirectoryStatus(path("D:\\Work\\", "missing"), "d:/work")).toBe("missing")
  expect(webDirectoryStatus(path("\\\\HOST\\Share\\Work", "missing"), "\\\\host\\share\\work\\")).toBe("missing")
  expect(webDirectoryStatus(path("D:/work-old", "missing"), "D:/work")).toBeUndefined()
  expect(webDirectoryStatus(path("/Work", "missing"), "/work")).toBeUndefined()
})
