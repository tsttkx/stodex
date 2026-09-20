import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"
import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import { build } from "vite"
import solid from "vite-plugin-solid"

let directory: string
let theme: typeof import("@opencode-ai/ui/theme/context")

beforeAll(async () => {
  directory = await mkdtemp(fileURLToPath(new URL("./.theme-", import.meta.url)))
  // Use the real compiler and glob transform so lazy theme imports behave as in the app.
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [solid({ hot: false, dev: false })],
    build: {
      outDir: directory,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("../../ui/src/theme/context.tsx", import.meta.url)),
        formats: ["es"],
        fileName: () => "context.js",
      },
      rollupOptions: {
        external: ["solid-js", "solid-js/store", "solid-js/web", "@solid-primitives/event-listener"],
      },
    },
  })
  theme = await import(pathToFileURL(path.join(directory, "context.js")).href)
}, 30000)

afterAll(async () => {
  if (!directory) return
  const parent = fileURLToPath(new URL(".", import.meta.url))
  if (path.dirname(directory) !== path.resolve(parent) || !path.basename(directory).startsWith(".theme-")) {
    throw new Error("Refusing to remove a directory outside the theme test fixture")
  }
  await rm(directory, { recursive: true, force: true })
})

beforeEach(() => {
  localStorage.clear()
  document.getElementById("oc-theme")?.remove()
})

function mount() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  let api: ReturnType<typeof theme.useTheme> | undefined
  const applied: string[] = []
  const dispose = render(
    () =>
      createComponent(theme.ThemeProvider, {
        onThemeApplied: (value) => applied.push(value.id),
        get children() {
          api = theme.useTheme()
          return undefined
        },
      }),
    container,
  )
  if (!api) throw new Error("Theme API was not mounted")
  return {
    api,
    applied,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

test("cancelled lazy preview restoration cannot overwrite a newer theme selection", async () => {
  localStorage.setItem("opencode-theme-id", "nightowl")
  const state = mount()
  try {
    state.api.cancelPreview()
    state.api.setTheme("oc-2")
    await state.api.loadThemes()
    expect(state.api.themeId()).toBe("oc-2")
    expect(document.documentElement.dataset.theme).toBe("oc-2")
    expect(state.applied.at(-1)).toBe("oc-2")
  } finally {
    state.dispose()
  }
})

test.each(["constructor", "__proto__", "toString"])("prototype name %s is not an available theme", async (id) => {
  const state = mount()
  try {
    expect(state.api.name(id)).toBe(id)
    state.api.setTheme(id)
    state.api.previewTheme(id)
    await Promise.resolve()
    expect(state.api.themeId()).toBe("oc-2")
    expect(state.applied.at(-1)).toBe("oc-2")
  } finally {
    state.dispose()
  }
})

test("invalid persisted color scheme falls back to system", () => {
  localStorage.setItem("opencode-color-scheme", "invalid")
  const state = mount()
  try {
    expect(state.api.colorScheme()).toBe("system")
    expect(state.api.mode()).toBe(window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    window.dispatchEvent(new StorageEvent("storage", { key: "opencode-color-scheme", newValue: "invalid" }))
    expect(state.api.colorScheme()).toBe("system")
  } finally {
    state.dispose()
  }
})

test("disposing a theme provider cancels its pending preview", async () => {
  const state = mount()
  const applied = state.applied.length
  state.api.previewColorScheme("dark")
  state.dispose()
  await Promise.resolve()
  expect(state.applied.length).toBe(applied)
})

test("registered themes and valid color schemes still preview, cancel and commit", async () => {
  const state = mount()
  try {
    state.api.registerTheme({ ...state.api.themes()["oc-2"], id: "local-theme", name: "Local Theme" })
    expect(state.api.name("local-theme")).toBe("Local Theme")
    state.api.setColorScheme("light")
    state.api.previewTheme("local-theme")
    state.api.previewColorScheme("dark")
    await Promise.resolve()
    expect(document.documentElement.dataset.theme).toBe("local-theme")
    expect(document.documentElement.dataset.colorScheme).toBe("dark")
    expect(state.api.themeId()).toBe("oc-2")
    state.api.cancelPreview()
    await Promise.resolve()
    expect(document.documentElement.dataset.theme).toBe("oc-2")
    expect(document.documentElement.dataset.colorScheme).toBe("light")
    state.api.previewTheme("local-theme")
    state.api.previewColorScheme("dark")
    state.api.commitPreview()
    await Promise.resolve()
    expect(state.api.themeId()).toBe("local-theme")
    expect(state.api.colorScheme()).toBe("dark")
    expect(localStorage.getItem("opencode-theme-id")).toBe("local-theme")
    expect(localStorage.getItem("opencode-color-scheme")).toBe("dark")
    window.dispatchEvent(new StorageEvent("storage", { key: "opencode-color-scheme", newValue: "light" }))
    expect(state.api.mode()).toBe("light")
  } finally {
    state.dispose()
  }
})
