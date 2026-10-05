import { afterAll, beforeAll, expect, test } from "bun:test"
import { unlink } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createComponent, onCleanup } from "solid-js"
import { render } from "solid-js/web"
import solid from "vite-plugin-solid"

const compiled = new URL(`./.dialog-${crypto.randomUUID()}.ts`, import.meta.url)
let dialog: typeof import("@stodex-ai/ui/context/dialog")

beforeAll(async () => {
  // Compile the real Solid component with the app's compiler; Bun's JSX transform cannot render it.
  const source = new URL("../../ui/src/context/dialog.tsx", import.meta.url)
  const transform = solid({ hot: false, dev: false }).transform
  if (typeof transform !== "function") throw new Error("Solid transform is unavailable")
  const result: { code: string } | null = await Reflect.apply(transform, {}, [
    await Bun.file(source).text(),
    fileURLToPath(source),
  ])
  if (!result) throw new Error("Solid transform did not compile the dialog")
  await Bun.write(compiled, result.code)
  dialog = await import(compiled.href)
})

afterAll(async () => {
  await unlink(compiled).catch(() => undefined)
})

function mount() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  let api: ReturnType<typeof dialog.useDialog> | undefined
  const dispose = render(
    () =>
      createComponent(dialog.DialogProvider, {
        get children() {
          api = dialog.useDialog()
          return undefined
        },
      }),
    container,
  )
  if (!api) throw new Error("Dialog API was not mounted")
  return {
    api,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

test("disposing the provider releases every open dialog root", async () => {
  const state = mount()
  const disposed: string[] = []
  try {
    await state.api.show(() => {
      onCleanup(() => disposed.push("base"))
      return document.createElement("div")
    })
    await state.api.push(() => {
      onCleanup(() => disposed.push("child"))
      return document.createElement("div")
    })
  } finally {
    state.dispose()
  }
  expect(disposed.toSorted()).toEqual(["base", "child"])
})

test("pushing during close animation finishes the old close without hiding the new dialog", async () => {
  const state = mount()
  const disposed: string[] = []
  try {
    await state.api.show(() => {
      onCleanup(() => disposed.push("first"))
      return document.createElement("div")
    })
    state.api.close()
    await state.api.push(() => {
      onCleanup(() => disposed.push("second"))
      return document.createElement("div")
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(disposed).toEqual(["first"])
    expect(state.api.active).toBeDefined()
    state.api.close()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(disposed).toEqual(["first", "second"])
    expect(state.api.active === undefined).toBe(true)
  } finally {
    state.dispose()
  }
})

test("closing a nested dialog restores its parent, and show disposes the previous stack", async () => {
  const state = mount()
  const disposed: string[] = []
  const closed: string[] = []
  try {
    await state.api.show(() => {
      onCleanup(() => disposed.push("base"))
      return document.createElement("div")
    })
    const parent = state.api.active?.id
    await state.api.push(
      () => {
        onCleanup(() => disposed.push("child"))
        return document.createElement("div")
      },
      () => closed.push("child"),
    )
    state.api.close()
    state.api.close()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(state.api.active?.id).toBe(parent)
    expect(disposed).toEqual(["child"])
    expect(closed).toEqual(["child"])
    await state.api.show(() => {
      onCleanup(() => disposed.push("replacement"))
      return document.createElement("div")
    })
    expect(disposed).toEqual(["child", "base"])
  } finally {
    state.dispose()
  }
  expect(disposed).toEqual(["child", "base", "replacement"])
})

test("disposing during the close animation cleans up once and cancels the delayed close", async () => {
  const state = mount()
  const disposed: string[] = []
  try {
    await state.api.show(() => {
      onCleanup(() => disposed.push("dialog"))
      return document.createElement("div")
    })
    state.api.close()
  } finally {
    state.dispose()
  }
  expect(disposed).toEqual(["dialog"])
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(disposed).toEqual(["dialog"])
})

test("successive Escape presses close nested layers while duplicate callbacks and IME Escape remain isolated", async () => {
  const state = mount()
  const disposed: string[] = []
  const closed: string[] = []
  try {
    await state.api.show(
      () => {
        onCleanup(() => disposed.push("base"))
        return document.createElement("div")
      },
      () => closed.push("base"),
    )
    await state.api.push(
      () => {
        onCleanup(() => disposed.push("child"))
        return document.createElement("div")
      },
      () => closed.push("child"),
    )
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }))
    expect(closed).toEqual(["child"])
    state.api.close()
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true }))
    expect(closed).toEqual(["child"])
    // A distinct keypress must reach the visible parent before the child's 100 ms timer ends.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }))
    expect(closed).toEqual(["child", "base"])
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(disposed).toEqual(["child", "base"])
    expect(state.api.active).toBeUndefined()
  } finally {
    state.dispose()
  }
})
