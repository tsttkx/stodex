import { beforeAll, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import type { Path } from "@stodex-ai/sdk/v2/client"
import { ServerScope } from "../src/utils/server-scope"

type Created = { data: { id: string; title: string } }
const creates: ReturnType<typeof Promise.withResolvers<Created>>[] = []
const updates: ReturnType<typeof Promise.withResolvers<void>>[] = []
const removed: string[] = []
const context: {
  init: () => unknown
  directory: string
  pathDirectory: string
  directoryStatus: Path["directoryStatus"]
} = {
  init: (): unknown => undefined,
  directory: "",
  pathDirectory: "",
  directoryStatus: "available",
}
let terminals: typeof import("../src/context/terminal")

beforeAll(async () => {
  mock.module("@stodex-ai/ui/context", () => ({
    createSimpleContext: (input: { name: string; init: () => unknown }) => {
      if (input.name === "Terminal") context.init = input.init
      return { use: () => undefined, provider: () => undefined }
    },
  }))
  mock.module("@/context/platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
  mock.module("@/context/sync", () => ({
    useSync: () => () => ({
      data: {
        path: {
          directory: context.pathDirectory,
          directoryStatus: context.directoryStatus,
          worktree: context.directory,
          home: "/fixture-home",
          state: "/fixture-state",
          config: "/fixture-config",
          plans: "/fixture-plans",
          data: "/fixture-data",
        } satisfies Path,
      },
    }),
  }))
  mock.module("@solidjs/router", () => ({
    useParams: () => ({}),
    useLocation: () => ({ pathname: "", query: {} }),
    useNavigate: () => () => undefined,
    useSearchParams: () => [{}, () => undefined],
  }))
  mock.module("@/context/sdk", () => ({
    useSDK: () => () => ({
      directory: context.directory,
      client: {
        pty: {
          create: () => {
            const pending = Promise.withResolvers<Created>()
            creates.push(pending)
            return pending.promise
          },
          update: () => {
            const pending = Promise.withResolvers<void>()
            updates.push(pending)
            return pending.promise
          },
          remove: async ({ ptyID }: { ptyID: string }) => {
            removed.push(ptyID)
          },
        },
      },
      event: { on: () => () => undefined },
    }),
  }))
  mock.module("@/context/server-sdk", () => ({ useServerSDK: () => () => ({ scope: ServerScope.local }) }))
  terminals = await import("../src/context/terminal")
})

async function fixture() {
  context.directory = `/terminal-state-${crypto.randomUUID()}`
  context.pathDirectory = context.directory
  context.directoryStatus = "available"
  creates.length = 0
  updates.length = 0
  removed.length = 0
  const state = createRoot((dispose) => ({
    dispose,
    terminal: context.init() as ReturnType<typeof terminals.useTerminal>,
  }))
  for (const id of ["a", "b"]) {
    state.terminal.new()
    creates.shift()!.resolve({ data: { id, title: id } })
    await Promise.resolve()
  }
  return state
}

test.each(["missing", "pending"])(
  "terminal creation and cloning wait for an available directory (%s)",
  async (status) => {
    const state = await fixture()
    try {
      context.pathDirectory = status === "pending" ? "" : context.directory
      context.directoryStatus = status === "pending" ? undefined : "missing"
      state.terminal.new()
      await state.terminal.clone("a")
      expect(creates).toHaveLength(0)
      expect(removed).toEqual([])
      expect(state.terminal.all().map((pty) => pty.id)).toEqual(["a", "b"])
      context.pathDirectory = context.directory
      context.directoryStatus = "available"
      state.terminal.new()
      expect(creates).toHaveLength(1)
      creates.shift()!.resolve({ data: { id: "available-again", title: "available" } })
      await Promise.resolve()
      expect(state.terminal.all().map((pty) => pty.id)).toEqual(["a", "b", "available-again"])
    } finally {
      state.dispose()
    }
  },
)

test("a delayed terminal clone replaces its source after reordering", async () => {
  const state = await fixture()
  try {
    const cloning = state.terminal.clone("a")
    state.terminal.move("a", 1)
    creates.shift()!.resolve({ data: { id: "clone-a", title: "a" } })
    await cloning
    expect(state.terminal.all().map((pty) => pty.id)).toEqual(["b", "clone-a"])
  } finally {
    state.dispose()
  }
})

test("concurrent terminal creation reserves distinct numbers until completion", async () => {
  const state = await fixture()
  try {
    state.terminal.new()
    state.terminal.new()
    creates[1].resolve({ data: { id: "second", title: "second" } })
    creates[0].resolve({ data: { id: "first", title: "first" } })
    await Promise.resolve()
    expect(state.terminal.all().find((pty) => pty.id === "first")?.titleNumber).toBe(3)
    expect(state.terminal.all().find((pty) => pty.id === "second")?.titleNumber).toBe(4)
  } finally {
    state.dispose()
  }
})

test("failed terminal creation releases its number", async () => {
  const state = await fixture()
  try {
    state.terminal.new()
    creates.shift()!.reject(new Error("fixture create failure"))
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    state.terminal.new()
    creates.shift()!.resolve({ data: { id: "retry", title: "retry" } })
    await Promise.resolve()
    expect(state.terminal.all().find((pty) => pty.id === "retry")?.titleNumber).toBe(3)
  } finally {
    state.dispose()
  }
})

test("a cleared generation cannot release a newer terminal number reservation", async () => {
  const state = await fixture()
  try {
    state.terminal.new()
    const old = creates.shift()!
    state.terminal.bind().clear()
    state.terminal.new()
    state.terminal.new()
    state.terminal.new()
    old.resolve({ data: { id: "old", title: "old" } })
    for (let turn = 0; turn < 8; turn++) await Promise.resolve()
    state.terminal.new()
    creates.forEach((pending, index) => pending.resolve({ data: { id: `new-${index}`, title: `new-${index}` } }))
    await Promise.resolve()
    expect(state.terminal.all().map((pty) => pty.titleNumber)).toEqual([1, 2, 3, 4])
    expect(removed).toContain("old")
  } finally {
    state.dispose()
  }
})

test("a delayed clone of a closed terminal is removed without replacing another terminal", async () => {
  const state = await fixture()
  try {
    const cloning = state.terminal.clone("a")
    await state.terminal.close("a")
    creates.shift()!.resolve({ data: { id: "clone-a", title: "a" } })
    await cloning
    expect(state.terminal.all().map((pty) => pty.id)).toEqual(["b"])
    expect(removed).toContain("clone-a")
  } finally {
    state.dispose()
  }
})

test("a terminal created after its owner is disposed is released", async () => {
  const state = await fixture()
  state.terminal.new()
  state.dispose()
  creates.shift()!.resolve({ data: { id: "late", title: "late" } })
  await Promise.resolve()
  await Promise.resolve()
  expect(state.terminal.all().map((pty) => pty.id)).toEqual(["a", "b"])
  expect(removed).toContain("late")
})

test("failed terminal updates restore the prior value", async () => {
  const state = await fixture()
  try {
    state.terminal.update({ id: "a", title: "failed" })
    updates.shift()!.reject(new Error("fixture update failure"))
    await Promise.resolve()
    await Promise.resolve()
    expect(state.terminal.all().find((pty) => pty.id === "a")?.title).toBe("a")
  } finally {
    state.dispose()
  }
})

test("an older failed terminal update preserves a newer successful update", async () => {
  const state = await fixture()
  try {
    state.terminal.update({ id: "a", title: "first" })
    state.terminal.update({ id: "a", title: "second" })
    updates[1].resolve()
    updates[0].reject(new Error("fixture older update failure"))
    await Promise.resolve()
    await Promise.resolve()
    expect(state.terminal.all().find((pty) => pty.id === "a")?.title).toBe("second")
  } finally {
    state.dispose()
  }
})

test.each([false, true])("two failed terminal updates restore the original value (reverse=%p)", async (reverse) => {
  const state = await fixture()
  try {
    state.terminal.update({ id: "a", title: "first" })
    state.terminal.update({ id: "a", title: "second" })
    for (const index of reverse ? [1, 0] : [0, 1]) {
      updates[index].reject(new Error("fixture update failure"))
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(state.terminal.all().find((pty) => pty.id === "a")?.title).toBe("a")
  } finally {
    state.dispose()
  }
})

test("failed title update preserves newer terminal dimensions", async () => {
  const state = await fixture()
  try {
    state.terminal.update({ id: "a", title: "failed" })
    state.terminal.update({ id: "a", rows: 30, cols: 90 })
    updates[1].resolve()
    updates[0].reject(new Error("fixture update failure"))
    await Promise.resolve()
    await Promise.resolve()
    expect(state.terminal.all().find((pty) => pty.id === "a")).toMatchObject({ title: "a", rows: 30, cols: 90 })
  } finally {
    state.dispose()
  }
})

test.each(["clear", "dispose"])("pending terminal clone releases its result after %s", async (action) => {
  const state = await fixture()
  const cloning = state.terminal.clone("a")
  if (action === "clear") state.terminal.bind().clear()
  if (action === "dispose") state.dispose()
  creates.shift()!.resolve({ data: { id: "late-clone", title: "late" } })
  await cloning
  expect(state.terminal.all().map((pty) => pty.id)).toEqual(action === "clear" ? [] : ["a", "b"])
  expect(removed).toContain("late-clone")
  state.dispose()
})

test("cleared workspace releases a late terminal creation", async () => {
  const state = await fixture()
  try {
    state.terminal.new()
    state.terminal.bind().clear()
    creates.shift()!.resolve({ data: { id: "late-new", title: "late" } })
    await Promise.resolve()
    expect(state.terminal.all()).toEqual([])
    expect(removed).toContain("late-new")
  } finally {
    state.dispose()
  }
})

test.each([false, true])("failed newer update restores an earlier successful update (reverse=%p)", async (reverse) => {
  const state = await fixture()
  try {
    state.terminal.update({ id: "a", title: "saved" })
    state.terminal.update({ id: "a", title: "failed" })
    for (const index of reverse ? [1, 0] : [0, 1]) {
      if (index === 0) updates[index].resolve()
      if (index === 1) updates[index].reject(new Error("fixture newer update failure"))
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(state.terminal.all().find((pty) => pty.id === "a")?.title).toBe("saved")
  } finally {
    state.dispose()
  }
})

test("failure after terminal disposal does not roll back persisted state", async () => {
  const state = await fixture()
  state.terminal.update({ id: "a", title: "pending" })
  const before = JSON.stringify(state.terminal.all())
  state.dispose()
  updates[0].reject(new Error("fixture disposed update failure"))
  await Promise.resolve()
  await Promise.resolve()
  expect(JSON.stringify(state.terminal.all())).toBe(before)
})
