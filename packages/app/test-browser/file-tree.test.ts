import { expect, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import type { FileNode } from "@opencode-ai/sdk/v2"
import { createFileTreeStore } from "../src/context/file/tree-store"

test.each(["constructor", "__proto__", "toString"])("file tree handles prototype-named directory %s", async (name) => {
  const state = createRoot((dispose) => {
    const tree = createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: (path) => path,
      list: async (dir) =>
        dir === "" ? [{ name, path: name, absolute: `/repo/${name}`, type: "directory", ignored: false }] : [],
      onError: (message) => {
        throw new Error(message)
      },
    })
    return {
      dispose,
      tree,
      expanded: createMemo(() => tree.dirState(name)?.expanded),
      node: createMemo(() => tree.node(name)?.name),
    }
  })
  try {
    for (const reset of [false, true]) {
      if (reset) state.tree.reset()
      expect(state.tree.node(name)).toBeUndefined()
      expect(state.tree.dirState(name)).toBeUndefined()
      await state.tree.listDir("")
      expect(state.tree.children("").map((node) => node.name)).toEqual([name])
      expect(state.node()).toBe(name)
      await state.tree.listDir(name)
      state.tree.expandDir(name, { list: false })
      expect(state.tree.dirState(name)).toMatchObject({ loaded: true, expanded: true, loading: false })
      expect(state.expanded()).toBe(true)
      state.tree.collapseDir(name)
      expect(state.expanded()).toBe(false)
    }
  } finally {
    state.dispose()
  }
})

test.each(["success", "failure"])("disposed file tree ignores pending %s", async (outcome) => {
  const pending = Promise.withResolvers<FileNode[]>()
  const errors: string[] = []
  const state = createRoot((dispose) => ({
    dispose,
    tree: createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: (path) => path,
      list: () => pending.promise,
      onError: (message) => errors.push(message),
    }),
  }))
  const listing = state.tree.listDir("")
  state.dispose()
  if (outcome === "success")
    pending.resolve([{ name: "old.txt", path: "old.txt", absolute: "/repo/old.txt", type: "file", ignored: false }])
  if (outcome === "failure") pending.reject(new Error("disposed error"))
  await listing
  expect(state.tree.children("")).toEqual([])
  expect(errors).toEqual([])
})

test.each(["removed", "replaced"])("a %s directory discards descendants and reloads when recreated", async (change) => {
  const directory: FileNode = { name: "src", path: "src", absolute: "/repo/src", type: "directory", ignored: false }
  const child: FileNode = {
    name: "old.ts",
    path: "src/old.ts",
    absolute: "/repo/src/old.ts",
    type: "file",
    ignored: false,
  }
  const response = { root: [directory], children: [child] }
  const requests: string[] = []
  const state = createRoot((dispose) => ({
    dispose,
    tree: createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: (path) => path,
      list: async (path) => {
        requests.push(path)
        return path === "" ? response.root : response.children
      },
      onError: (message) => {
        throw new Error(message)
      },
    }),
  }))
  try {
    await state.tree.listDir("")
    await state.tree.listDir("src")
    response.root = change === "removed" ? [] : [{ ...directory, type: "file" }]
    await state.tree.listDir("", { force: true })
    expect(state.tree.node("src/old.ts")).toBeUndefined()
    expect(state.tree.isLoaded("src")).toBe(false)
    response.root = [directory]
    response.children = [{ ...child, name: "new.ts", path: "src/new.ts", absolute: "/repo/src/new.ts" }]
    await state.tree.listDir("", { force: true })
    await state.tree.listDir("src")
    expect(state.tree.children("src").map((node) => node.name)).toEqual(["new.ts"])
    expect(requests.filter((path) => path === "src")).toHaveLength(2)
  } finally {
    state.dispose()
  }
})

test.each(["success", "failure"])("reset file tree ignores stale %s and retains the newer request", async (outcome) => {
  const requests = Array.from({ length: 3 }, () => Promise.withResolvers<FileNode[]>())
  const errors: string[] = []
  let calls = 0
  const state = createRoot((dispose) => ({
    dispose,
    tree: createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: (path) => path,
      list: () => requests[calls++].promise,
      onError: (message) => errors.push(message),
    }),
  }))
  try {
    const previous = state.tree.listDir("")
    state.tree.reset()
    const current = state.tree.listDir("")
    if (outcome === "success")
      requests[0].resolve([
        { name: "old.txt", path: "old.txt", absolute: "/repo/old.txt", type: "file", ignored: false },
      ])
    if (outcome === "failure") requests[0].reject(new Error("stale error"))
    await previous
    expect(state.tree.children("")).toEqual([])
    expect(errors).toEqual([])
    expect(state.tree.dirState("")?.loading).toBe(true)
    expect(state.tree.listDir("", { force: true })).toBe(current)
    expect(calls).toBe(2)
    requests[1].resolve([{ name: "new.txt", path: "new.txt", absolute: "/repo/new.txt", type: "file", ignored: false }])
    await current
    expect(state.tree.children("").map((node) => node.path)).toEqual(["new.txt"])
    expect(state.tree.isLoaded("")).toBe(true)
  } finally {
    requests.forEach((request) => request.resolve([]))
    state.dispose()
  }
})

test("a removed directory cannot be resurrected by its pending child listing", async () => {
  const pending = Promise.withResolvers<FileNode[]>()
  const errors: string[] = []
  const response: { root: FileNode[] } = {
    root: [{ name: "src", path: "src", absolute: "/repo/src", type: "directory", ignored: false }],
  }
  const state = createRoot((dispose) => ({
    dispose,
    tree: createFileTreeStore({
      scope: () => "/repo",
      normalizeDir: (path) => path,
      list: (path) => (path === "" ? Promise.resolve(response.root) : pending.promise),
      onError: (message) => errors.push(message),
    }),
  }))
  try {
    await state.tree.listDir("")
    const listing = state.tree.listDir("src")
    response.root = []
    await state.tree.listDir("", { force: true })
    pending.resolve([
      { name: "old.ts", path: "src/old.ts", absolute: "/repo/src/old.ts", type: "file", ignored: false },
    ])
    await listing
    expect(state.tree.node("src/old.ts")).toBeUndefined()
    expect(state.tree.dirState("src")).toBeUndefined()
    expect(errors).toEqual([])
  } finally {
    pending.resolve([])
    state.dispose()
  }
})
