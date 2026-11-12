import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

async function openGuide(page: Page, path = "guide.md") {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [userMessage(), assistantMessage([textPart("prt_guide", `[Guide](${path})`)])] }),
    fileContent: () => ({ type: "text", content: "# Guide" }),
  })
  await page.addInitScript((server) => {
    if (window !== top) return
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.getByRole("button", { name: /^Guide Markdown/ }).click()
}

test("file actions and the divider remain usable after releasing over embedded content", async ({ page }) => {
  await openGuide(page)
  const toolbar = page.getByRole("toolbar", { name: "File actions" })
  await expect(toolbar.locator(".web-file-toolbar-group")).toHaveCount(4)
  await expect(toolbar.getByRole("button")).toHaveCount(5)
  const divider = page.getByRole("separator", { name: "Review and files", exact: true })
  await divider.press("Home")
  const min = await divider.getAttribute("aria-valuemin")
  const max = Number(await divider.getAttribute("aria-valuemax"))
  await expect(divider).toHaveAttribute("aria-valuenow", min!)
  // Exercise the actual divider against an opaque document, independently of the installed viewer.
  const handle = (await divider.boundingBox())!
  const x = handle.x + handle.width / 2
  await page.evaluate((left) => {
    const iframe = document.createElement("iframe")
    iframe.setAttribute("sandbox", "")
    iframe.title = "Embedded interaction fixture"
    iframe.style.cssText = `position:fixed;left:${left}px;top:30vh;width:80px;height:40vh;z-index:10;border:0`
    iframe.srcdoc = '<label><input type="checkbox">Check input</label>'
    document.body.append(iframe)
  }, x + 40)
  const iframe = page.getByTitle("Embedded interaction fixture")
  const checkbox = iframe.contentFrame().getByRole("checkbox", { name: "Check input" })
  await expect(checkbox).not.toBeChecked()
  const frame = (await iframe.boundingBox())!
  const y = frame.y + frame.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  const target = x + 80
  expect(Number(min) + 80).toBeLessThan(max)
  await page.mouse.move(target, y)
  await expect(divider).toHaveAttribute("aria-valuenow", String(Number(min) + 80))
  await page.mouse.up()
  await page.mouse.move(x, y)
  await expect(page.locator("body")).not.toHaveCSS("user-select", "none")
  await expect(divider).toHaveAttribute("aria-valuenow", String(Number(min) + 80))
  await checkbox.click()
  await expect(checkbox).toBeChecked()
  await toolbar.getByRole("button", { name: "More file actions" }).click()
  await expect(page.getByRole("menuitem", { name: "Go to file" })).toBeVisible()
})

test("the file toolbar drops leading folders and closes only below the filename width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openGuide(page, "architecture-notes/implementation-details/pkg/final-spec.md")
  const bar = page.getByRole("toolbar", { name: "File actions" })
  const divider = page.getByRole("separator", { name: "Review and files", exact: true })
  const filename = bar.locator("[data-current]")
  const path = bar.locator(".web-file-path-line")
  const actions = bar.locator(".web-file-toolbar-actions")
  await divider.press("Home")
  await expect(filename).toHaveText("final-spec.md")
  const full = (await bar.boundingBox())!
  const edge = (await divider.boundingBox())!
  const x = edge.x + edge.width / 2
  const y = edge.y + edge.height / 2
  const narrow = x + Math.round(full.width - 375)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(narrow, y)
  await page.mouse.up()
  await expect.poll(async () => Math.round((await bar.boundingBox())?.width ?? 0)).toBe(375)
  const line = (await path.boundingBox())!
  const controls = (await actions.boundingBox())!
  expect(Math.abs(line.y + line.height / 2 - controls.y - controls.height / 2)).toBeLessThan(2)
  expect(await filename.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect((await bar.getByText("architecture-notes", { exact: true }).boundingBox())!.y).toBeGreaterThanOrEqual(line.y + line.height)
  await page.mouse.move(narrow, y)
  await page.mouse.down()
  await page.mouse.move(narrow + 150, y)
  await page.mouse.up()
  await expect(divider).toHaveCount(0)
  await page.getByRole("button", { name: /^Guide Markdown/ }).click()
  await expect(filename).toBeVisible()
  await expect.poll(async () => Math.round((await bar.boundingBox())?.width ?? 0)).toBe(375)
  await page.setViewportSize({ width: 1310, height: 900 })
  await expect(divider).toHaveCount(0)
})
