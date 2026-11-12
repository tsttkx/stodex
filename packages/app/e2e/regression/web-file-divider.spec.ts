import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("file actions and the divider remain usable after releasing over embedded content", async ({ page }) => {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [userMessage(), assistantMessage([textPart("prt_guide", "[Guide](guide.md)")])] }),
    fileContent: () => ({ type: "text", content: "# Guide" }),
  })
  await page.addInitScript((server) => {
    if (window !== top) return
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.getByRole("button", { name: /^Guide Markdown/ }).click()
  const toolbar = page.getByRole("toolbar", { name: "File actions" })
  await expect(toolbar.locator(".web-file-toolbar-group")).toHaveCount(4)
  await expect(toolbar.getByRole("button")).toHaveCount(5)
  const divider = page.getByRole("separator", { name: "Review and files", exact: true })
  await divider.press("Home")
  const min = await divider.getAttribute("aria-valuemin")
  const max = Number(await divider.getAttribute("aria-valuemax"))
  await expect(divider).toHaveAttribute("aria-valuenow", min!)
  // Exercise the actual divider against an opaque document, independently of the installed viewer.
  await page.locator(".web-file-workbench-content").evaluate((content) => {
    const iframe = document.createElement("iframe")
    iframe.setAttribute("sandbox", "allow-scripts")
    iframe.title = "Embedded interaction fixture"
    iframe.style.cssText = "display:block;width:100%;height:100%;border:0"
    iframe.srcdoc = "<button onclick=\"this.textContent='Clicked'\">Check input</button>"
    content.prepend(iframe)
  })
  const iframe = page.getByTitle("Embedded interaction fixture")
  const button = iframe.contentFrame().getByRole("button")
  await expect(button).toHaveText("Check input")
  const frame = (await iframe.boundingBox())!
  const handle = (await divider.boundingBox())!
  const x = handle.x + handle.width / 2
  const y = frame.y + frame.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(frame.x + frame.width - 10, y)
  await expect(divider).toHaveAttribute("aria-valuenow", String(max))
  await page.mouse.up()
  await page.mouse.move(x, y)
  await expect(page.locator("body")).not.toHaveCSS("user-select", "none")
  await expect(divider).toHaveAttribute("aria-valuenow", String(max))
  await button.click()
  await expect(button).toHaveText("Clicked")
  await toolbar.getByRole("button", { name: "More file actions" }).click()
  await expect(page.getByRole("menuitem", { name: "Go to file" })).toBeVisible()
})
