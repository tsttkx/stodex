import { expect, test } from "@playwright/test"
import { build } from "vite"
import solid from "vite-plugin-solid"
import { fileURLToPath } from "node:url"
import type {
  fileFind,
  markdown,
  toolError,
  review,
  fileIcon,
  list,
  resize,
  avatar,
  typewriter,
  controls,
  icon,
  choices,
  textField,
  sound,
  settings,
  errorPage,
  counts,
  dialogChoices,
} from "./fixture"

declare global {
  interface Window {
    fixture: {
      fileFind: typeof fileFind
      markdown: typeof markdown
      toolError: typeof toolError
      review: typeof review
      fileIcon: typeof fileIcon
      list: typeof list
      resize: typeof resize
      avatar: typeof avatar
      typewriter: typeof typewriter
      controls: typeof controls
      icon: typeof icon
      choices: typeof choices
      textField: typeof textField
      sound: typeof sound
      settings: typeof settings
      errorPage: typeof errorPage
      counts: typeof counts
      dialogChoices: typeof dialogChoices
    }
    markdown: ReturnType<typeof markdown>
    review: ReturnType<typeof review>
    list: ReturnType<typeof list>
    resize: ReturnType<typeof resize>
    avatar: Awaited<ReturnType<typeof avatar>>
    typewriter: ReturnType<typeof typewriter>
    controls: ReturnType<typeof controls>
    icon: Awaited<ReturnType<typeof icon>>
    choices: ReturnType<typeof choices>
    dialogChoices: ReturnType<typeof dialogChoices>
    textField: ReturnType<typeof textField>
    clipboardWrites: string[]
    settings: Awaited<ReturnType<typeof settings>>
    counts: Awaited<ReturnType<typeof counts>>
    observed: Map<MutationObserver, Node>
  }
}

const assets = new Map<string, string | Uint8Array>()

for (const kind of ["select", "select-v2"] as const) {
  test(`${kind} options remain accessible inside a modal dialog`, async ({ page }) => {
    await page.evaluate((kind) => {
      window.dialogChoices = window.fixture.dialogChoices(kind)
    }, kind)
    await page.getByRole("button", { name: "Open settings", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Language settings" })
    const trigger = dialog.locator('[aria-haspopup="listbox"]')
    await trigger.click()
    await expect(page.getByRole("option", { name: "Русский", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Open settings", exact: true })).toHaveCount(0)
    await page.getByRole("option", { name: "Русский", exact: true }).click()
    await expect(trigger).toContainText("Русский")
    await expect(trigger).toBeFocused()
    await trigger.click()
    await expect(page.getByRole("option", { name: "English", exact: true })).toBeVisible()
    await page.getByRole("option", { name: "English", exact: true }).click()
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Open settings", exact: true })).toBeFocused()
    await page.evaluate(() => window.dialogChoices.dispose())
  })

  test(`${kind} Escape closes the dropdown before its dialog`, async ({ page }) => {
    await page.evaluate((kind) => {
      window.dialogChoices = window.fixture.dialogChoices(kind)
    }, kind)
    await page.getByRole("button", { name: "Open settings", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Language settings" })
    const trigger = dialog.locator('[aria-haspopup="listbox"]')
    await trigger.click()
    await expect(page.locator('[role="option"]').first()).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.locator('[role="option"]')).toHaveCount(0)
    await expect(dialog).toBeVisible()
    await expect(trigger).toBeFocused()
    await trigger.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })
    await expect(dialog).toBeVisible()
    await dialog.getByRole("button", { name: "Open nested" }).click()
    await expect(page.getByRole("dialog", { name: "Nested settings" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog", { name: "Nested settings" })).toHaveCount(0)
    await expect(dialog).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await page.evaluate(() => window.dialogChoices.dispose())
  })
}

test("count labels update locale and numeric plural categories without remounting the counter", async ({ page }) => {
  await page.evaluate(async () => {
    window.counts = await window.fixture.counts()
  })
  const label = page.locator('[data-component="tool-count-label"]').first()
  const word = label.locator('[data-slot="tool-count-label-word"]')
  const suffix = label.locator('[data-slot="tool-count-label-suffix"]')
  const number = label.locator('[data-component="animated-number"]')
  await expect(word).toHaveText(" read")
  await expect(suffix).toHaveAttribute("data-active", "false")
  const original = await number.elementHandle()
  await page.evaluate(() => window.counts.setState("count", 2))
  await expect(word).toHaveText(" reads")
  await expect(suffix).toHaveAttribute("data-active", "true")
  await page.evaluate(() => window.counts.language.setLocale("ru"))
  await expect(word).toHaveText(" чтения")
  await expect(page.locator("[data-count-files]")).toHaveText("файла")
  await expect(page.locator("[data-count-changed]")).toHaveText("2 изменённых файла")
  await page.evaluate(() => window.counts.setState("count", 21))
  await expect(word).toHaveText(" чтение")
  await expect(number).toHaveAttribute("aria-label", "21")
  await page.evaluate(() => window.counts.language.setLocale("pl"))
  await expect(word).toHaveText(" odczytów")
  await expect(page.locator("[data-count-files]")).toHaveText("plików")
  await page.evaluate(() => window.counts.language.setLocale("ar"))
  await expect(word).toHaveText(" قراءة")
  await page.evaluate(() => window.counts.setState("count", 2))
  await expect(word).toHaveText(" قراءتان")
  await expect(page.locator("[data-count-changed]")).toHaveText("2 ملفان معدلان")
  await page.evaluate(() => window.counts.setState("count", 0))
  await expect(page.locator('[data-slot="tool-count-summary-item"]').first()).toHaveAttribute("data-active", "false")
  await expect(page.locator("[data-count-files]")).toHaveText("ملفات")
  await page.evaluate(() => {
    window.counts.language.setLocale("zh")
    window.counts.setState("count", 1)
  })
  await expect(word).toHaveText(" 次读取")
  expect(
    await original!.evaluate((node) => node === document.querySelector('[data-component="animated-number"]')),
  ).toBe(true)
  await page.evaluate(() => window.counts.dispose())
  await expect(page.locator('[data-component="tool-count-label"]')).toHaveCount(0)
})

test.beforeAll(async () => {
  const result = await build({
    configFile: false,
    logLevel: "error",
    plugins: [solid()],
    resolve: { alias: { "@": fileURLToPath(new URL("../../../src", import.meta.url)) } },
    worker: { format: "es" },
    build: {
      write: false,
      target: "esnext",
      lib: {
        entry: fileURLToPath(new URL("./fixture.tsx", import.meta.url)),
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  })
  if (!("output" in result) && !Array.isArray(result)) throw new Error("Unexpected watch build")
  for (const output of Array.isArray(result) ? result : [result]) {
    for (const asset of output.output) {
      assets.set(`/${asset.fileName}`, asset.type === "chunk" ? asset.code : asset.source)
    }
  }
})

test.beforeEach(async ({ page }) => {
  await page.route("https://session-ui.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/") {
      await route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html><body><script type="module">import * as fixture from "/fixture.js"; window.fixture = fixture</script></body></html>',
      })
      return
    }
    const body = assets.get(path)
    if (body === undefined) throw new Error(`Missing fixture asset: ${path}`)
    await route.fulfill({
      contentType: path.endsWith(".css") ? "text/css" : "text/javascript",
      body: typeof body === "string" ? body : Buffer.from(body),
    })
  })
  await page.goto("https://session-ui.test/")
  await page.waitForFunction(() => !!window.fixture)
})

test("resetting one shortcut removes its override and preserves other shortcuts", async ({ page }) => {
  await page.evaluate(async () => {
    window.settings = await window.fixture.settings()
  })
  await expect(page.locator("[data-settings-ready]")).toHaveText("true")
  await page.evaluate(() => {
    const api = window.settings.api
    api.keybinds.set("terminal.toggle", "ctrl+shift+y")
    api.keybinds.set("file.open", "ctrl+shift+o")
  })
  await expect(page.locator("[data-shortcut]")).toHaveText("ctrl+shift+y")
  const result = await page.evaluate(() => {
    const api = window.settings.api
    api.keybinds.reset("terminal.toggle")
    api.keybinds.reset("missing")
    return { removed: api.keybinds.get("terminal.toggle"), retained: api.keybinds.get("file.open") }
  })
  expect(result).toEqual({ removed: undefined, retained: "ctrl+shift+o" })
  await expect(page.locator("[data-shortcut]")).toHaveText("default")
  await page.evaluate(async () => {
    window.settings.dispose()
    window.settings = await window.fixture.settings()
  })
  await expect(page.locator("[data-settings-ready]")).toHaveText("true")
  await expect(page.locator("[data-shortcut]")).toHaveText("default")
  expect(await page.evaluate(() => window.settings.api.keybinds.get("file.open"))).toBe("ctrl+shift+o")
  await page.evaluate(() => window.settings.api.keybinds.resetAll())
  expect(await page.evaluate(() => Object.keys(window.settings.api.current.keybinds))).toEqual([])
  await page.evaluate(() => window.settings.dispose())
})

test("error page renders malformed data and cyclic causes without crashing", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const results: { kind: string; failure?: string; details?: string }[] = []
    for (const kind of ["null-data", "self-cycle", "parent-cycle", "ordinary"] as const) {
      try {
        const dispose = await window.fixture.errorPage(kind)
        results.push({ kind, details: document.querySelector("textarea")?.value })
        dispose()
      } catch (error) {
        results.push({ kind, failure: String(error) })
        document.body.querySelectorAll("div").forEach((node) => node.remove())
      }
    }
    return results
  })
  expect(results.filter((item) => item.failure)).toEqual([])
  expect(results.every((item) => !!item.details)).toBe(true)
  expect(results.find((item) => item.kind === "ordinary")?.details).toContain("visible error")
})

for (const bound of [true, false])
  test(`control callbacks preserve ${bound ? "bound" : "plain"} handlers`, async ({ page }) => {
    await page.evaluate((bound) => {
      window.controls = window.fixture.controls(bound)
    }, bound)
    const viewport = page.locator(".scroll-view__viewport")
    await viewport.evaluate((node) => node.dispatchEvent(new Event("scroll")))
    await viewport.press("a")
    const segment = page.getByRole("button", { name: "Segment" })
    await segment.press("a")
    await segment.click()
    await page.getByRole("button", { name: "Close tab" }).click()
    expect(await page.evaluate(() => window.controls.calls)).toEqual([
      "scroll",
      "scroll-key",
      "segment-key",
      "segment",
      "close",
    ])
    await page.evaluate(() => window.controls.dispose())
  })

for (const bound of [true, false])
  test(`tab close works with Enter and Space (${bound ? "bound" : "plain"})`, async ({ page }) => {
    await page.evaluate((bound) => {
      window.controls = window.fixture.controls(bound)
    }, bound)
    const close = page.getByRole("button", { name: "Close tab" })
    await close.press("Enter")
    await close.press("Space")
    expect(await page.evaluate(() => window.controls.calls)).toEqual(["close", "close"])
    await page.evaluate(() => window.controls.dispose())
  })

test("control callbacks can cancel keyboard closing and segment selection", async ({ page }) => {
  await page.evaluate(() => {
    window.controls = window.fixture.controls(true, true)
  })
  const close = page.getByRole("button", { name: "Close tab" })
  await close.press("Enter")
  await close.press("Space")
  expect(await page.evaluate(() => window.controls.calls)).toEqual(["parent-key", "parent-key"])
  const segment = page.getByRole("button", { name: "Segment" })
  await segment.click()
  await expect(segment).toHaveAttribute("aria-pressed", "false")
  await page.evaluate(() => window.controls.setState("cancel", false))
  await segment.click()
  await expect(segment).toHaveAttribute("aria-pressed", "true")
  await page.evaluate(() => window.controls.dispose())
})

test("v2 icon falls back for prototype names and follows size updates", async ({ page }) => {
  await page.evaluate(async () => {
    window.icon = await window.fixture.icon()
  })
  const icon = page.locator('[data-fixture="icon"] svg')
  for (const name of ["constructor", "__proto__", "toString", "unknown-icon"]) {
    await page.evaluate((name) => window.icon.setState("name", name), name)
    await expect.soft(icon.locator("use")).toHaveAttribute("href", "#opencode-v2-icon-plus")
    await expect.soft(icon).toHaveAttribute("viewBox", "0 0 16 16")
  }
  await page.evaluate(() => window.icon.setState({ name: "close", size: "large" }))
  await expect(icon).toHaveAttribute("viewBox", "0 0 20 20")
  await expect(icon).toHaveAttribute("width", "20")
  await expect(icon).toHaveAttribute("height", "20")
  await page.evaluate(() => window.icon.setState("size", "normal"))
  await expect(icon).toHaveAttribute("width", "16")
  await page.evaluate(() => window.icon.dispose())
})

test("sound lookup ignores prototype names and loads a known asset", async ({ page }) => {
  for (const name of ["constructor", "__proto__", "toString", "unknown-sound", ""]) {
    expect(await page.evaluate((name) => window.fixture.sound(name), name)).toBeUndefined()
  }
  expect(await page.evaluate(() => window.fixture.sound("alert-01"))).toMatch(/^data:audio\//)
})

for (const initial of [0, false, ""]) {
  for (const kind of ["radio", "radio-default"] as const)
    test(`${kind} preserves falsy choice ${JSON.stringify(initial)}`, async ({ page }) => {
      await page.evaluate(
        ({ kind, initial }) => {
          window.choices = window.fixture.choices(kind, initial)
        },
        { kind, initial },
      )
      await expect(page.getByRole("radio", { name: `Choice ${JSON.stringify(initial)}`, exact: true })).toBeChecked()
      if (kind === "radio") {
        await page.evaluate(() => window.choices.setState("current", 1))
        await expect(page.getByRole("radio", { name: "Choice 1", exact: true })).toBeChecked()
        await page.evaluate((initial) => window.choices.setState("current", initial), initial)
        await expect(page.getByRole("radio", { name: `Choice ${JSON.stringify(initial)}`, exact: true })).toBeChecked()
      }
      await page.evaluate(() => window.choices.dispose())
    })
}

for (const kind of ["select", "select-v2"] as const)
  test(`${kind} displays and highlights falsy choices`, async ({ page }) => {
    await page.evaluate((kind) => {
      window.choices = window.fixture.choices(kind, 0)
    }, kind)
    const trigger = page.locator(
      kind === "select" ? '[data-slot="select-select-trigger"]' : '[data-component="select-v2"]',
    )
    await expect.soft(trigger).toContainText("Choice 0")
    await trigger.click()
    for (const value of [0, false, ""]) {
      await page.getByRole("option", { name: `Choice ${JSON.stringify(value)}`, exact: true }).hover()
      expect.soft(await page.evaluate(() => window.choices.highlighted.at(-1))).toBe(value)
    }
    await page.keyboard.press("Escape")
    expect(await page.evaluate(() => window.choices.cleaned)).toEqual(
      await page.evaluate(() => window.choices.highlighted),
    )
    await page.evaluate(() => window.choices.dispose())
  })

for (const multiline of [false, true])
  test(`copy field uses edited ${multiline ? "textarea" : "input"} value once`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "https://session-ui.test" })
    await page.evaluate((multiline) => {
      window.textField = window.fixture.textField(multiline)
      window.clipboardWrites = []
      const write = navigator.clipboard.writeText.bind(navigator.clipboard)
      navigator.clipboard.writeText = (value) => {
        window.clipboardWrites.push(value)
        return write(value)
      }
    }, multiline)
    await page.getByRole("textbox", { name: "Copy field" }).fill("after")
    await page.evaluate(() => {
      window.clipboardWrites.length = 0
    })
    await page.locator('[data-slot="input-copy-button"]').click()
    expect.soft(await page.evaluate(() => window.clipboardWrites)).toEqual(["after"])
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("after")
    await page.evaluate(() => window.textField.dispose())
  })

test("Markdown copies retained and newly adopted code buttons after streaming ends", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "https://session-ui.test" })
  await page.evaluate(() => {
    window.markdown = window.fixture.markdown("```text\nfirst\n```\n\n```text\nsecond\n```\n")
  })
  const buttons = page.locator('[data-slot="markdown-copy-button"] button')
  await expect(buttons).toHaveCount(2)
  await page.evaluate(() => window.markdown.setState("streaming", false))
  await expect(page.locator("pre.shiki")).toHaveCount(2)
  for (const [index, content] of ["first", "second"].entries()) {
    await buttons.nth(index).click()
    await expect(buttons.nth(index)).toHaveAttribute("aria-label", "Copied")
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(content)
  }
  await page.evaluate(() => window.markdown.dispose())
  await expect(buttons).toHaveCount(0)
})

test("file icons fall back for prototype names and preserve known names", async ({ page }) => {
  for (const [path, type, expanded, expected] of [
    ["constructor", "file", false, "Document"],
    ["__proto__", "file", false, "Document"],
    ["sample.constructor", "file", false, "Document"],
    ["sample.__proto__", "file", false, "Document"],
    ["constructor", "directory", false, "Folder"],
    ["constructor", "directory", true, "FolderOpen"],
    ["__proto__", "directory", true, "FolderOpen"],
    ["src", "directory", true, "FolderSrcOpen"],
    ["source.test.ts", "file", false, "TestTs"],
    ["README.md", "file", false, "Readme"],
  ] as const) {
    const result = await page.evaluate(
      ({ path, type, expanded }) => {
        const dispose = window.fixture.fileIcon(path, type, expanded)
        try {
          return document.querySelector('[data-component="file-icon"] use')?.getAttribute("href")?.split("#").at(-1)
        } finally {
          dispose()
        }
      },
      { path, type, expanded },
    )
    expect(result, `${type}: ${path}, expanded=${expanded}`).toBe(expected)
  }
})

for (const unmount of [false, true]) {
  test(`resize drag restores prior body styles ${unmount ? "on unmount" : "on release"}`, async ({ page }) => {
    await page.evaluate(() => {
      document.body.style.userSelect = "text"
      document.body.style.overflow = "clip"
      window.resize = window.fixture.resize()
    })
    const rect = await page.locator('[data-component="resize-handle"]').boundingBox()
    if (!rect) throw new Error("Missing resize handle")
    await page.mouse.move(rect.x + 10, rect.y + 10)
    await page.mouse.down()
    await page.mouse.move(rect.x + 50, rect.y + 10)
    expect(await page.evaluate(() => window.resize.calls)).toEqual([240])
    if (unmount) await page.evaluate(() => window.resize.dispose())
    if (!unmount) await page.mouse.up()
    expect
      .soft(
        await page.evaluate(() => ({
          userSelect: document.body.style.userSelect,
          overflow: document.body.style.overflow,
        })),
      )
      .toEqual({ userSelect: "text", overflow: "clip" })
    await page.mouse.move(rect.x + 70, rect.y + 10)
    expect.soft(await page.evaluate(() => window.resize.calls)).toEqual([240])
    if (unmount) await page.mouse.up()
    if (!unmount) await page.evaluate(() => window.resize.dispose())
  })
}

for (const kind of ["legacy", "user", "project"] as const) {
  test(`${kind} avatar updates when an image is loaded, replaced and removed`, async ({ page }) => {
    await page.evaluate(async (kind) => {
      window.avatar = await window.fixture.avatar(kind)
    }, kind)
    const avatar = page.locator(
      `[data-component="${kind === "legacy" ? "avatar" : kind === "user" ? "avatar-v2" : "project-avatar-v2"}"]`,
    )
    const surface = kind === "project" ? avatar.locator('[data-slot="project-avatar-surface"]') : avatar
    await expect(avatar).toHaveText("A")
    for (const color of ["red", "blue"]) {
      const src = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${color}"/></svg>`)}`
      await page.evaluate((src) => window.avatar.setState("src", src), src)
      await expect(avatar.locator("img")).toHaveAttribute("src", src)
      await expect(surface).toHaveAttribute("data-has-image", "")
    }
    await page.evaluate(() => window.avatar.setState("src", undefined))
    await expect(avatar.locator("img")).toHaveCount(0)
    await expect(avatar).toHaveText("A")
    if (kind !== "project")
      expect(await avatar.evaluate((node) => node.style.getPropertyValue("--avatar-bg"))).toBe("red")
    await page.evaluate(() => window.avatar.dispose())
  })
}

test("typewriter clears completed text and resumes a new value", async ({ page }) => {
  await page.evaluate(() => {
    window.typewriter = window.fixture.typewriter()
  })
  const text = page.locator('[data-fixture="typewriter"]')
  await expect(text).toContainText("hello")
  await page.evaluate(() => window.typewriter.setState("text", ""))
  await expect(text).toHaveText("")
  await page.evaluate(() => window.typewriter.setState("text", "again"))
  await expect(text).toContainText("again")
  await page.evaluate(() => window.typewriter.dispose())
})

test("clearing a list filter restores items and keyboard selection", async ({ page }) => {
  await page.evaluate(() => {
    window.list = window.fixture.list()
  })
  const items = page.locator('[data-slot="list-item"]')
  const input = page.locator('[data-slot="list-search-container"] input')
  await expect(items).toHaveText(["alpha", "beta"])
  await input.fill("beta")
  await expect(items).toHaveText(["beta"])
  await page.getByRole("button", { name: "Clear filter" }).click()
  await expect(input).toHaveValue("")
  await expect(items).toHaveText(["alpha", "beta"])
  await expect(input).toBeFocused()
  await input.press("Enter")
  expect(await page.evaluate(() => ({ filters: window.list.filters, selections: window.list.selections }))).toEqual({
    filters: ["beta", ""],
    selections: [{ value: "alpha", index: 0 }],
  })
  await page.evaluate(() => window.list.dispose())
})

for (const name of ["constructor", "toString", "__proto__"]) {
  test(`tool error card renders the external tool name ${name}`, async ({ page }) => {
    const result = await page.evaluate((name) => {
      const dispose = window.fixture.toolError(name)
      try {
        return {
          title: document.querySelector('[data-slot="basic-tool-tool-title"]')?.textContent,
          body: document.body.textContent,
        }
      } finally {
        dispose()
      }
    }, name)
    expect(result.title).toBe(name)
    expect(result.body).toContain("Example failure")
  })
}

for (const size of [10, 150_000]) {
  test(`file search highlights and navigates ${size} matches`, async ({ page }, testInfo) => {
    const result = await page.evaluate((size) => {
      const find = window.fixture.fileFind("x ".repeat(size))
      const start = performance.now()
      try {
        find.setQuery("x")
        const initial = {
          count: find.count(),
          index: find.index(),
          matches: CSS.highlights.get("opencode-find")?.size,
          active: CSS.highlights.get("opencode-find-current")?.size,
        }
        find.next(-1)
        const last = find.index()
        find.next(1)
        const first = find.index()
        find.setQuery("absent")
        return { initial, last, first, cleared: CSS.highlights.size, elapsedMs: performance.now() - start }
      } finally {
        find.dispose()
      }
    }, size)
    await testInfo.attach("production-search-timing", { body: JSON.stringify(result), contentType: "application/json" })
    console.log("SEARCH_METRICS", JSON.stringify({ size, ...result }))
    expect(result.initial).toEqual({ count: size, index: 0, matches: size - 1, active: 1 })
    expect(result.last).toBe(size - 1)
    expect(result.first).toBe(0)
    expect(result.cleared).toBe(0)
  })
}

test("ending a Markdown stream releases unused copy button observers", async ({ page }, testInfo) => {
  await page.evaluate(() => {
    // Keep the real browser observer behavior; track its cleanup at the DOM boundary.
    window.observed = new Map()
    const observe = MutationObserver.prototype.observe
    const disconnect = MutationObserver.prototype.disconnect
    MutationObserver.prototype.observe = function (target, options) {
      window.observed.set(this, target)
      return observe.call(this, target, options)
    }
    MutationObserver.prototype.disconnect = function () {
      window.observed.delete(this)
      return disconnect.call(this)
    }
  })
  const start = performance.now()
  const buttons = page.locator('[data-slot="markdown-copy-button"]')
  for (let index = 0; index < 3; index++) {
    await page.evaluate(() => {
      window.markdown = window.fixture.markdown("```text\nhello\n```\n")
    })
    await expect(buttons).toHaveCount(1)
    await page.evaluate(() => window.markdown.setState("streaming", false))
    await expect(page.locator("pre code")).toHaveText("hello\n")
    await page.waitForFunction(() => document.querySelector("pre")?.classList.contains("shiki"))
    await expect(buttons).toHaveCount(1)
    await page.evaluate(() => window.markdown.dispose())
  }
  const observers = await page.evaluate(() =>
    [...window.observed.values()].map((node) => ({
      connected: node.isConnected,
      node: node instanceof Element ? node.outerHTML.slice(0, 180) : node.nodeName,
    })),
  )
  const result = { elapsedMs: performance.now() - start, observers }
  console.log("MARKDOWN_METRICS", JSON.stringify(result))
  await testInfo.attach("production-markdown-timing", { body: JSON.stringify(result), contentType: "application/json" })
  expect(observers).toEqual([])
})

for (const file of ["file-0.txt", "constructor", "__proto__", "toString"]) {
  test(`review waits for explicit rendering of a large diff named ${file}`, async ({ page }, testInfo) => {
    const start = performance.now()
    await page.evaluate((file) => {
      window.review = window.fixture.review(file, 501)
    }, file)
    const row = page.locator(`[data-file="${file}"]`)
    const files = row.locator('[data-component="file"]')
    const actions = row.locator('[data-slot="session-review-large-diff-actions"] button')
    const result = {
      elapsedMs: performance.now() - start,
      mounted: await files.count(),
      actions: await actions.count(),
    }
    console.log("LARGE_DIFF_METRICS", JSON.stringify({ file, ...result }))
    await testInfo.attach("production-large-diff", { body: JSON.stringify(result), contentType: "application/json" })
    await expect(actions).toHaveCount(1)
    await expect(files).toHaveCount(0)
    await actions.click()
    await expect(files).toHaveCount(1)
    await expect(actions).toHaveCount(0)
    await page.evaluate(() => window.review.dispose())
  })
}

for (const file of ["file-0.txt", "constructor", "__proto__"]) {
  test(`review unmounts offscreen ${file} and preserves the focused file`, async ({ page }, testInfo) => {
    await page.addStyleTag({
      content: `
    [data-component="session-review"] { height: 600px; display: flex; flex-direction: column; }
    [data-slot="session-review-scroll"] { min-height: 0; flex: 1; position: relative; }
    .scroll-view__viewport { height: 100%; overflow: auto; }
    [data-slot="session-review-diff-wrapper"] { min-height: 1200px; }
  `,
    })
    await page.evaluate((file) => {
      window.review = window.fixture.review(file)
    }, file)
    const first = page.locator(`[data-file="${file}"] [data-component="file"]`)
    const last = page.locator('[data-file="file-7.txt"] [data-component="file"]')
    const viewport = page.locator(".scroll-view__viewport")
    await expect(first).toHaveCount(1)
    const start = performance.now()
    await viewport.evaluate((node) => {
      node.scrollTop = node.scrollHeight
    })
    await expect(last).toHaveCount(1)
    const mounted = await page.locator('[data-component="file"]').count()
    const elapsedMs = performance.now() - start
    console.log("REVIEW_METRICS", JSON.stringify({ mounted, elapsedMs }))
    await testInfo.attach("production-review-scroll", {
      body: JSON.stringify({ mounted, elapsedMs }),
      contentType: "application/json",
    })
    await expect(first).toHaveCount(0)
    await page.evaluate((file) => window.review.setState("focusedFile", file), file)
    await expect(first).toHaveCount(1)
    await page.evaluate(() => window.review.setState("focusedFile", ""))
    await expect(first).toHaveCount(0)
    await viewport.evaluate((node) => {
      node.scrollTop = 0
    })
    await expect(first).toHaveCount(1)
    await expect(last).toHaveCount(0)
    await page.evaluate(() => window.review.dispose())
  })
}
