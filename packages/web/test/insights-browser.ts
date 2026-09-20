import { after, before, test } from "node:test"
import { chromium, expect, type Browser, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

let browser: Browser
let page: Page
const errors: string[] = []
before(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, timeout: 15000 })
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] })
  page = await context.newPage()
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== "https://insights.test" || !["/report.html", "/empty.html"].includes(url.pathname)) return route.abort()
    await route.fulfill({ contentType: "text/html", body: await readFile(join(process.argv[2]!, url.pathname.slice(1)), "utf8") })
  })
})
after(async () => { await browser?.close() })

test("generated report runs copy controls and timezone changes without executing model markup", async () => {
  await page.goto("https://insights.test/report.html")
  expect(await page.locator("#hour-histogram .bar-value").allTextContents()).toEqual(["0", "0", "1", "0"])
  expect(await page.locator("body").getAttribute("data-injected")).toBeNull()
  expect(await page.locator("img").count()).toBe(0)
  await page.locator(".copy-all-btn").click()
  expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe("Add to CLAUDE.md\n\nRun tests\nAdd to CLAUDE.md\n\nCheck types")
  await page.locator("#timezone-select").selectOption({ label: "London (UTC)" })
  expect(await page.locator("#hour-histogram .bar-value").allTextContents()).toEqual(["1", "0", "0", "0"])
  await page.locator("#timezone-select").selectOption("custom")
  await page.locator("#custom-offset").fill("5.5")
  await page.locator("#custom-offset").dispatchEvent("change")
  expect(await page.locator("#hour-histogram .bar-value").allTextContents()).toEqual(["0", "1", "0", "0"])
  await page.locator("#custom-offset").fill("-3.5")
  await page.locator("#custom-offset").dispatchEvent("change")
  expect(await page.locator("#hour-histogram .bar-value").allTextContents()).toEqual(["0", "0", "0", "1"])
  await page.locator("#custom-offset").fill("")
  await page.locator("#custom-offset").dispatchEvent("change")
  expect(await page.locator("#hour-histogram .bar-value").allTextContents()).toEqual(["0", "0", "0", "1"])
  expect(errors).toEqual([])
})

test("empty report timezone changes do not throw", async () => {
  await page.goto("https://insights.test/empty.html")
  await page.locator("#timezone-select").selectOption({ label: "London (UTC)" })
  expect(errors).toEqual([])
})
