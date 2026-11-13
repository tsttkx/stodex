import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
const document = `<!doctype html><html><head><title>Interactive preview</title><link rel="stylesheet" href="theme.css"></head><body><h1>HTML preview</h1><button id="counter">Count 0</button><p id="isolation"></p><img src="picture.png" alt="Local picture"><script>try {parent.localStorage.getItem('preview-secret');document.querySelector('#isolation').textContent='NOT ISOLATED'} catch {document.querySelector('#isolation').textContent='Isolated'}</script><script src="counter.js"></script></body></html>`

async function setup(page: Page) {
  const reads: string[] = []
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
            "prt_html_preview",
            "[Demo](docs/demo.html)\n\n[Second](docs/second.htm)\n\n[Code](docs/counter.js)",
          ),
        ]),
      ],
    }),
    fileList: (parent) =>
      (parent === "." ? ["docs"] : ["docs/demo.html", "docs/second.htm", "docs/theme.css", "docs/counter.js", "docs/picture.png"]).map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${session().directory}/${path}`,
        type: path === "docs" ? "directory" : "file",
        ignored: false,
      })),
    fileContent: (path) => {
      reads.push(path)
      if (path.endsWith(".png")) return { type: "binary", encoding: "base64", mimeType: "image/png", content: png }
      if (path.endsWith(".css"))
        return { type: "text", content: "h1 {color: rgb(25, 85, 180)} body {background: #fff} #counter {padding:12px}" }
      if (path.endsWith(".js"))
        return {
          type: "text",
          content:
            "let count=0; document.querySelector('#counter').onclick=()=>document.querySelector('#counter').textContent='Count '+(++count)",
        }
      return { type: "text", content: document }
    },
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("preview-secret", "must-not-be-readable")
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  return reads
}

test("the divider tracks fast drags into an HTML preview and releases over its iframe", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  const iframe = page.locator('[data-component="web-html-preview"] > iframe')
  const counter = iframe.contentFrame().frameLocator("iframe").getByRole("button")
  await expect(counter).toHaveText("Count 0")
  const handle = page.getByRole("separator", { name: "Review and files", exact: true })
  await handle.press("Home")
  const min = Number(await handle.getAttribute("aria-valuemin"))
  await expect(handle).toHaveAttribute("aria-valuenow", String(min))
  const box = (await handle.boundingBox())!
  const frame = (await iframe.boundingBox())!
  const y = frame.y + frame.height / 2
  const x = box.x + box.width / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 120, y)
  await page.mouse.up()
  await page.mouse.move(x, y)
  await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(0)
  await expect(page.locator("body")).not.toHaveCSS("user-select", "none")
  await expect(handle).toHaveAttribute("aria-valuenow", String(min + 120))
  const end = (await handle.boundingBox())!
  await page.mouse.move(end.x + end.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(end.x + end.width / 2 - 90, y)
  await page.mouse.up()
  await expect(handle).toHaveAttribute("aria-valuenow", String(min + 30))
  await counter.click()
  await expect(counter).toHaveText("Count 1")
})

test("a resize interrupted by window blur releases the shield and permits the next drag", async ({ page }) => {
  await setup(page)
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  await expect(page.locator('[data-component="web-html-preview"] iframe')).toBeVisible()
  const handle = page.getByRole("separator", { name: "Review and files", exact: true })
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(1)
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(0)
  await expect(page.locator("body")).not.toHaveCSS("user-select", "none")
  await page.mouse.up()
  await handle.press("Home")
  const next = (await handle.boundingBox())!
  await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2)
  await page.mouse.down()
  await page.mouse.move(next.x + next.width / 2 + 80, next.y + next.height / 2)
  await page.mouse.up()
  await expect(handle).toHaveAttribute("aria-valuenow", String(Number(await handle.getAttribute("aria-valuemin")) + 80))
  await expect(page.locator('[data-component="resize-shield"]')).toHaveCount(0)
})

test("HTML opens rendered in the sidebar, runs scripts and local assets, and retains unsaved source edits", async ({
  page,
  context,
}) => {
  const reads = await setup(page)
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  const preview = page.locator('[data-component="web-html-preview"]')
  const frame = page.frameLocator('[data-component="web-html-preview"] > iframe').frameLocator("iframe")
  await expect(frame.getByRole("heading", { name: "HTML preview" })).toBeVisible()
  await expect(frame.getByRole("heading")).toHaveCSS("color", "rgb(25, 85, 180)")
  await frame.getByRole("button", { name: "Count 0" }).click()
  await expect(frame.getByRole("button", { name: "Count 1" })).toBeVisible()
  await expect(frame.getByText("Isolated", { exact: true })).toBeVisible()
  await expect.poll(() => frame.getByRole("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1)
  await expect(preview.locator('[role="status"]')).toHaveCount(0)
  expect(context.pages()).toHaveLength(1)
  expect(reads).toEqual(expect.arrayContaining(["docs/theme.css", "docs/counter.js", "docs/picture.png"]))
  const modes = page.locator('[data-component="web-markdown-file"]')
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  const editor = modes.locator('[data-component="web-file-editor"]')
  await expect(editor.locator(".view-lines")).toContainText("HTML preview")
  await editor.locator(".view-lines").click()
  await page.keyboard.press("Control+End")
  await page.keyboard.insertText("\n<h2>Unsaved HTML proof</h2>")
  await expect(editor.locator(".view-lines")).toContainText("Unsaved HTML proof")
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click()
  await expect(frame.getByRole("heading", { name: "Unsaved HTML proof" })).toBeVisible()
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  await expect(editor.locator(".view-lines")).toContainText("Unsaved HTML proof")
  await page.getByRole("button", { name: /^Second HTM/ }).click()
  await expect(frame.getByRole("heading", { name: "HTML preview" })).toBeVisible()
  await page.getByRole("button", { name: /^Code JS/ }).click()
  await expect(page.locator('[data-component="web-file-editor"] .view-lines')).toContainText("let count=0")
  await expect(page.locator('[data-component="web-html-preview"]')).toHaveCount(0)
})

test("delayed sidebar file reads show a centered animated ring without loading text, and recover from errors", async ({
  page,
}) => {
  await setup(page)
  const release = Promise.withResolvers<void>()
  let fail = true
  await page.route(
    (url) => url.pathname === "/file/content" && url.searchParams.get("path") === "docs/demo.html",
    async (route) => {
      if (!fail) return route.fallback()
      await release.promise
      return route.fulfill({ status: 503, json: { message: "HTML fixture unavailable" } })
    },
  )
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  const preview = page.locator('[data-component="web-file-preview"]')
  const loading = preview.locator('[data-component="web-loading"]')
  try {
    await expect(loading).toBeVisible()
    await expect(loading).toHaveText("")
    await expect(loading.locator(".web-loading-ring")).toHaveCSS("animation-name", "web-loading-ring-turn")
    await page.emulateMedia({ reducedMotion: "reduce" })
    await expect(loading.locator(".web-loading-ring")).toHaveCSS("animation-name", "none")
    const bounds = await preview.boundingBox()
    const ring = await loading.locator(".web-loading-ring").boundingBox()
    expect(Math.abs(ring!.x + ring!.width / 2 - bounds!.x - bounds!.width / 2)).toBeLessThan(2)
    expect(Math.abs(ring!.y + ring!.height / 2 - bounds!.y - bounds!.height / 2)).toBeLessThan(2)
  } finally {
    release.resolve()
  }
  await expect(preview.getByRole("alert")).toBeVisible()
  fail = false
  await preview.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(
    page
      .frameLocator('[data-component="web-html-preview"] > iframe')
      .frameLocator("iframe")
      .getByRole("heading", { name: "HTML preview" }),
  ).toBeVisible()
})

test("HTML asset errors remain explicit and retryable", async ({ page }) => {
  await setup(page)
  let fail = true
  await page.route(
    (url) => url.pathname === "/file/content" && url.searchParams.get("path") === "docs/theme.css",
    (route) => (fail ? route.fulfill({ status: 503, json: { message: "Stylesheet unavailable" } }) : route.fallback()),
  )
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  const preview = page.locator('[data-component="web-html-preview"]')
  await expect(preview.getByRole("alert")).toBeVisible()
  fail = false
  await preview.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(
    page
      .frameLocator('[data-component="web-html-preview"] > iframe')
      .frameLocator("iframe")
      .getByRole("button", { name: "Count 0" }),
  ).toBeVisible()
})

test("an older backend cannot silently present a script-blocked HTML preview as working", async ({ page }) => {
  await page.clock.install()
  await setup(page)
  const policy = (await page.request.get("/")).headers()["content-security-policy"]!
  await page.route("**/stodex-html-preview.html", async (route) => {
    const response = await route.fetch()
    return route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": policy } })
  })
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  const preview = page.locator('[data-component="web-html-preview"]')
  await expect(preview.getByRole("alert")).toContainText("updated Stodex server")
  await page.clock.fastForward(16_000)
  await expect(preview.getByRole("alert")).toContainText("updated Stodex server")
  await expect(preview.locator("iframe")).toHaveCount(0)
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  await expect(page.locator('[data-component="web-file-editor"] .view-lines')).toContainText("HTML preview")
})

test("a delayed preview document can recover after the timeout without losing the pending frame", async ({ page }) => {
  await page.clock.install()
  await setup(page)
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route("**/stodex-html-preview.html", async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback()
    requested.resolve()
    await release.promise
    return route.fallback()
  })
  await page.getByRole("button", { name: /^Demo HTML/ }).click()
  await requested.promise
  try {
    await page.clock.fastForward(16_000)
    await expect(page.locator('[data-component="web-html-preview"] [role="alert"]')).toBeVisible()
    await expect(page.locator('[data-component="web-html-preview"] > iframe')).toHaveCount(1)
  } finally {
    release.resolve()
  }
  const frame = page.frameLocator('[data-component="web-html-preview"] > iframe').frameLocator("iframe")
  await expect(frame.getByRole("heading", { name: "HTML preview" })).toBeVisible()
  await expect(page.locator('[data-component="web-html-preview"] [role="alert"]')).toHaveCount(0)
})
