import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { previewPdf } from "../utils/preview-pdf"

const html = "<!doctype html><h1>Interactive file</h1><button onclick=\"this.textContent='Clicked'\">Click me</button>"
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="

async function setup(page: Page, name = "guide.md") {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          textPart(
            "prt_workbench",
            `[HTML](docs/demo.html)\n\n[Guide](docs/${name})\n\n[Picture](docs/picture.png)\n\n[Report](docs/report.pdf)\n\n[Code](docs/code.ts)`,
          ),
        ]),
      ],
    }),
    fileList: (parent) =>
      (parent === "."
        ? ["docs"]
        : ["docs/demo.html", `docs/${name}`, "docs/picture.png", "docs/report.pdf", "docs/code.ts"]
      ).map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${session().directory}/${path}`,
        type: path === "docs" ? "directory" : "file",
        ignored: false,
      })),
    fileContent: (path) =>
      path.endsWith(".png")
        ? { type: "binary", encoding: "base64", mimeType: "image/png", content: png }
        : path.endsWith(".pdf")
          ? { type: "binary", encoding: "base64", mimeType: "application/pdf", content: previewPdf() }
          : {
              type: "text",
              content: path.endsWith(".html")
                ? html
                : path.endsWith(".md")
                  ? "# File guide"
                  : "const fileToolbar = true",
            },
  })
  await page.addInitScript((server) => {
    if (window !== top) return
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
}

for (const source of [false, true])
  test(`a long filename can shrink and expand without closing the ${source ? "source" : "preview"}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setup(page, "2026-11-12-energy-setops-design.md")
    await page.getByRole("button", { name: "Guide Markdown", exact: true }).click()
    if (source) {
      await page.getByRole("button", { name: "More file actions", exact: true }).click()
      await page.getByRole("menuitem", { name: "Source", exact: true }).click()
      await expect(page.locator('[data-component="web-file-editor"] .view-lines')).toContainText("File guide")
    }
    const panel = page.getByRole("complementary", { name: "Review and files", exact: true })
    const handle = page.getByRole("separator", { name: "Review and files", exact: true })
    const toolbar = panel.locator(".web-file-workbench-toolbar")
    await expect(toolbar).toBeVisible()
    expect(await toolbar.evaluate((element) => getComputedStyle(element).fontFamily)).toBe(
      await page.locator('[data-component="prompt-input"]').evaluate((element) => getComputedStyle(element).fontFamily),
    )
    await handle.press("Home")
    const bounds = (await panel.boundingBox())!
    const drag = (await handle.boundingBox())!
    const start = drag.x + drag.width / 2
    const y = drag.y + drag.height / 2
    // The name already supports ellipsis; a usable 420px pane must stay open.
    await page.mouse.move(start, y)
    await page.mouse.down()
    await page.mouse.move(start + bounds.width - 420, y, { steps: 8 })
    await page.mouse.up()
    await expect(panel).toBeVisible()
    expect((await panel.boundingBox())!.width).toBeCloseTo(420, -1)
    const name = toolbar.locator(".web-file-crumb[data-current]")
    expect(await name.evaluate((el) => el.clientWidth)).toBeGreaterThan(80)
    expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    const row = (await toolbar.boundingBox())!
    for (const button of await toolbar.getByRole("button").all()) {
      const box = (await button.boundingBox())!
      expect(box.y).toBeGreaterThanOrEqual(row.y)
      expect(box.y + box.height).toBeLessThanOrEqual(row.y + row.height)
      expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width)
    }
    await handle.press("ArrowRight")
    await expect(panel).toBeVisible()
    expect((await panel.boundingBox())!.width).toBeCloseTo(404, -1)
    await handle.press("ArrowLeft")
    await page.screenshot({ path: info.outputPath(`long-filename-${source ? "source" : "preview"}.png`) })
    const narrow = (await handle.boundingBox())!
    await page.mouse.move(narrow.x + narrow.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(narrow.x + narrow.width / 2 - 120, y, { steps: 8 })
    await page.mouse.up()
    await expect(panel).toBeVisible()
    expect((await panel.boundingBox())!.width).toBeGreaterThan(530)
    await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(0)
    expect(await page.evaluate(() => document.body.style.userSelect)).not.toBe("none")
    const wide = (await handle.boundingBox())!
    await page.mouse.move(wide.x + wide.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(wide.x + wide.width / 2 + 220, y, { steps: 8 })
    // Deliberately collapsing a genuinely unusable pane still waits for release.
    await expect(panel).toBeVisible()
    await page.mouse.up()
    await expect(panel).toHaveCount(0)
    await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(0)
    await page.getByRole("button", { name: "Open tabs", exact: true }).click()
    await expect(toolbar).toBeVisible()
    expect((await panel.boundingBox())!.width).toBeGreaterThan(530)
  })

test("HTML, Markdown, images, PDF and source share the same breadcrumb and file actions", async ({
  page,
  context,
}, info) => {
  await setup(page)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  for (const [label, path] of [
    ["HTML HTML file", "docs/demo.html"],
    ["Guide Markdown", "docs/guide.md"],
    ["Picture PNG file", "docs/picture.png"],
    ["Report PDF document", "docs/report.pdf"],
    ["Code TS file", "docs/code.ts"],
  ]) {
    await page.getByRole("button", { name: label, exact: true }).click()
    const toolbar = page.locator('[data-component="web-file-workbench"]:visible [role="toolbar"]')
    await expect(toolbar).toBeVisible()
    await expect(toolbar.locator(".web-file-breadcrumb [data-current]")).toHaveText(path.split("/").at(-1)!)
    for (const button of await toolbar.getByRole("button").all()) await expect(button).toHaveAttribute("type", "button")
    await toolbar.getByRole("button", { name: "Copy file path", exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`${session().directory}/${path}`.replaceAll("\\", "/"))
    await expect(toolbar.locator(".web-file-toolbar-group")).toHaveCount(4)
    await expect(toolbar.getByRole("button")).toHaveCount(5)
    await expect(toolbar.getByRole("button", { name: "Open file", exact: true })).toBeEnabled()
  }
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  const frame = page.frameLocator('[data-component="web-html-preview"] > iframe').frameLocator("iframe")
  await frame.getByRole("button", { name: "Click me", exact: true }).click()
  await expect(frame.getByRole("button", { name: "Clicked", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await expect(page.getByRole("menuitem")).toHaveText(["Default app", "Open containing folder", "Save as…"])
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  const pending = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "Download file", exact: true }).click()
  const download = await pending
  expect(download.suggestedFilename()).toBe("demo.html")
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(Buffer.concat(chunks).toString()).toBe(html)
  await page.screenshot({ path: info.outputPath("file-workbench.png") })
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Go to file", exact: true }).click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Show files", exact: true }).click()
  await expect(page.getByRole("combobox", { name: "Filter files", exact: true })).toBeVisible()
})

for (const width of [900, 390])
  test(`file actions remain visible and keyboard accessible at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
    const toolbar = page.locator('[data-component="web-file-workbench"]:visible [role="toolbar"]')
    const bounds = (await toolbar.boundingBox())!
    for (const button of await toolbar.getByRole("button").all()) {
      const box = (await button.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(bounds.x)
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1)
    }
    const open = toolbar.getByRole("button", { name: "Open file", exact: true })
    await open.focus()
    await page.keyboard.press("Enter")
    await expect(page.getByRole("menuitem", { name: "Default app", exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(open).toBeFocused()
    await page.emulateMedia({ reducedMotion: "reduce" })
    await expect(open).toHaveCSS("transition-duration", "0s")
    await page.screenshot({ path: info.outputPath(`file-workbench-${width}.png`) })
  })

test("native open and containing folder dispatch the displayed file and show readable failures", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  const calls: unknown[] = []
  await page.route("**/native/file/open", async (route) => {
    calls.push(route.request().postDataJSON())
    await route.fulfill({
      status: calls.length === 1 ? 200 : 404,
      json: calls.length === 1 ? true : { message: "The selected file no longer exists." },
    })
  })
  for (const name of ["Default app", "Open containing folder"]) {
    await page.getByRole("button", { name: "Open file", exact: true }).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  expect(calls).toEqual([
    { path: `${session().directory}/docs/demo.html`.replaceAll("\\", "/"), action: "open" },
    { path: `${session().directory}/docs/demo.html`.replaceAll("\\", "/"), action: "reveal" },
  ])
  await expect(page.getByText("The selected file no longer exists.", { exact: true })).toBeVisible()
})

for (const [label, name, bytes] of [
  ["HTML HTML file", "demo.html", Buffer.from(html)],
  ["Picture PNG file", "picture.png", Buffer.from(png, "base64")],
  ["Report PDF document", "report.pdf", Buffer.from(previewPdf(), "base64")],
  ["Guide Markdown", "guide.md", Buffer.from("# File guide")],
  ["Code TS file", "code.ts", Buffer.from("const fileToolbar = true")],
] as const)
  test(`save as writes exact ${name} bytes through a browser file handle`, async ({ page }) => {
    await setup(page)
    await page.getByRole("button", { name: label, exact: true }).click()
    // Supply a real Chromium file handle at the system chooser boundary.
    await page.evaluate(async (name) => {
      const directory = await navigator.storage.getDirectory()
      Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        value: async (options: { suggestedName: string }) => {
          document.documentElement.dataset.saveName = options.suggestedName
          document.documentElement.dataset.saveActivation = String(navigator.userActivation.isActive)
          return directory.getFileHandle(name, { create: true })
        },
      })
    }, name)
    await page.getByRole("button", { name: "Open file", exact: true }).click()
    await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
    await expect
      .poll(() =>
        page.evaluate(async (name) => {
          const directory = await navigator.storage.getDirectory()
          const file = await (await directory.getFileHandle(name)).getFile()
          return [...new Uint8Array(await file.arrayBuffer())]
        }, name),
      )
      .toEqual([...bytes])
    expect(await page.locator("html").getAttribute("data-save-name")).toBe(name)
    expect(await page.locator("html").getAttribute("data-save-activation")).toBe("true")
  })

test("download during a pending reload exports the refreshed bytes", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  const frame = page.frameLocator('[data-component="web-html-preview"] > iframe').frameLocator("iframe")
  await expect(frame.getByRole("heading", { name: "Interactive file" })).toBeVisible()
  const request = page.waitForRequest("**/file/content**")
  const gate = Promise.withResolvers<void>()
  await page.route("**/file/content**", async (route) => {
    await gate.promise
    await route.fulfill({ json: { type: "text", content: "<h1>Updated</h1>" } })
  })
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Reload file", exact: true }).click()
  await request
  const downloaded = page.waitForEvent("download")
  try {
    await page.getByRole("button", { name: "More file actions", exact: true }).click()
    await page.getByRole("menuitem", { name: "Download file", exact: true }).click()
  } finally {
    gate.resolve()
  }
  const result = await downloaded
  expect(await readFile((await result.path())!, "utf8")).toBe("<h1>Updated</h1>")
})

test("save as exports the visible unsaved editor draft", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  const lines = page.locator('[data-component="web-file-editor"] .view-lines')
  await expect(lines).toContainText("Interactive file")
  await lines.click()
  await page.keyboard.press("Control+a")
  await page.keyboard.insertText("未保存的另存为内容")
  await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory()
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: () => directory.getFileHandle("draft.html", { create: true }),
    })
  })
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await (await (await navigator.storage.getDirectory()).getFileHandle("draft.html")).getFile()).text(),
      ),
    )
    .toBe("未保存的另存为内容")
})

test("cancelling save as is silent and unsupported pickers use a correct download", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  const downloads: string[] = []
  page.on("download", (download) => downloads.push(download.suggestedFilename()))
  await page.evaluate(() =>
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async () => {
        throw new DOMException("Cancelled", "AbortError")
      },
    }),
  )
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page.getByText("Unable to open this file", { exact: true })).toHaveCount(0)
  expect(downloads).toEqual([])
  await page.evaluate(() =>
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: undefined }),
  )
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  const pending = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
  const download = await pending
  expect(download.suggestedFilename()).toBe("demo.html")
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  expect(Buffer.concat(chunks).toString()).toBe(html)
})

test("file toolbar can copy when the async clipboard API is unavailable", async ({ page, context }) => {
  await setup(page)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }))
  await page.getByRole("button", { name: "Copy file path", exact: true }).click()
  await page.evaluate(() => Reflect.deleteProperty(navigator, "clipboard"))
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`${session().directory}/docs/demo.html`.replaceAll("\\", "/"))
})

test("copy options, reload and file errors retain the correct document", async ({ page, context }) => {
  await setup(page)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  for (const [name, expected] of [
    ["Copy absolute path", `${session().directory}/docs/demo.html`.replaceAll("\\", "/")],
    ["Copy relative path", "docs/demo.html"],
    ["Copy file contents", html],
  ]) {
    await page.getByRole("button", { name: "Copy options", exact: true }).click()
    await page.getByRole("menuitem", { name, exact: true }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
  }
  await page.getByRole("button", { name: "Picture PNG file", exact: true }).click()
  await page.getByRole("button", { name: "Copy options", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: "Copy file contents", exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  )
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  await page.route("**/file/content**", (route) => route.fulfill({ status: 503, json: { message: "Reload denied" } }))
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Reload file", exact: true }).click()
  await expect(page.getByRole("region", { name: "Notifications (alt+T)" })).toContainText("Reload denied")
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  const pending = page.waitForEvent("download", { timeout: 1500 }).catch(() => undefined)
  await page.getByRole("menuitem", { name: "Download file", exact: true }).click()
  expect(await pending).toBeUndefined()
})

test("save failures abort the unfinished write and allow another attempt", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
  await page.evaluate(() =>
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: async () => ({
        createWritable: async () => ({
          write: async () => {
            throw new DOMException("Disk is full", "QuotaExceededError")
          },
          close: async () => {
            throw new Error("A failed write must not commit")
          },
          abort: async () => {
            document.documentElement.dataset.writeAborted = "true"
          },
        }),
      }),
    }),
  )
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
  await expect(page.getByText("Disk is full", { exact: true })).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("data-write-aborted", "true")
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: "Save as…", exact: true })).toBeEnabled()
  await page.keyboard.press("Escape")
  await page.evaluate(async () => {
    const directory = await navigator.storage.getDirectory()
    Object.defineProperty(window, "showSaveFilePicker", {
      configurable: true,
      value: () => directory.getFileHandle("retry.html", { create: true }),
    })
  })
  await page.getByRole("button", { name: "Open file", exact: true }).click()
  await page.getByRole("menuitem", { name: "Save as…", exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await (await (await navigator.storage.getDirectory()).getFileHandle("retry.html")).getFile()).text(),
      ),
    )
    .toBe(html)
})
