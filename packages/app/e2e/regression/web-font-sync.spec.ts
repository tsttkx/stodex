import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

async function setup(page: Page) {
  await mockStodexServer(page, { ...fixture, pageMessages })
  await page.addInitScript(server => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    if (!localStorage.getItem("settings.v3"))
      localStorage.setItem("settings.v3", JSON.stringify({ appearance: { messageFontSize: 18 } }))
  }, fixture.serverKey)
}
const url = `/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`
const message = (page: Page) => page.locator('[data-slot="user-message-text"]').first()
async function choose(page: Page, value: number) {
  await page.locator(".web-rail button").last().click()
  await page.locator('[data-action="settings-message-font-size"]').click()
  await page.getByRole("option", { name: `${value} px`, exact: true }).click()
  await page.getByRole("dialog").getByText("正文字号", { exact: true }).click()
  await page.getByRole("button", { name: "关闭", exact: true }).click()
}

test("an empty configuration saves local preferences and subsequent edits once", async ({ page }) => {
  await setup(page)
  const writes: number[] = []
  let reads = 0
  await page.route("**/global/config", route => {
    if (route.request().method() === "PATCH") writes.push(route.request().postDataJSON().fonts.messageFontSize)
    if (route.request().headers()["cache-control"] === "no-cache") reads++
    return route.fulfill({ json: writes.length ? { fonts: { messageFontSize: writes.at(-1) } } : {} })
  })
  await page.goto(url)
  await expect.poll(() => writes).toEqual([18])
  await choose(page, 22)
  await expect.poll(() => writes).toEqual([18, 22])
  await page.reload()
  await expect(message(page)).toHaveCSS("font-size", "22px")
  await expect.poll(() => reads).toBeGreaterThan(1)
  expect(writes).toEqual([18, 22])
})

test("failed font writes survive reload and retry ahead of the old server value", async ({ page }) => {
  await setup(page)
  let serverSize = 0
  let fail = false
  const writes: number[] = []
  await page.route("**/global/config", route => {
    if (route.request().method() === "PATCH") {
      const value = route.request().postDataJSON().fonts.messageFontSize
      writes.push(value)
      if (fail) return route.fulfill({ status: 503, json: { message: "Unavailable" } })
      serverSize = value
    }
    return route.fulfill({ json: { fonts: serverSize ? { messageFontSize: serverSize } : {} } })
  })
  await page.goto(url)
  await expect.poll(() => serverSize).toBe(18)
  fail = true
  await choose(page, 21)
  await expect(page.getByText(/字体设置未能同步到本机服务/)).toBeVisible()
  await expect(message(page)).toHaveCSS("font-size", "21px")
  fail = false
  await page.reload()
  await expect.poll(() => serverSize).toBe(21)
  await expect(message(page)).toHaveCSS("font-size", "21px")
  await expect.poll(() => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("settings.v3")!).pendingFonts ?? {}))).toEqual([])
  expect(writes).toEqual([18, 21, 21])
})
