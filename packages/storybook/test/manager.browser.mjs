import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { preview } from "vite"

const require = createRequire(new URL("../../web/package.json", import.meta.url))
const { chromium, expect } = require("@playwright/test")
const entries = Object.values(
  JSON.parse(await readFile(new URL("../.tmp/review-build/index.json", import.meta.url), "utf8")).entries,
)
const server = await preview({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  build: { outDir: ".tmp/review-build" },
  preview: { host: "127.0.0.1", port: 23104, strictPort: true },
})
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
page.setDefaultTimeout(10000)
const errors = []
const consoleErrors = []
page.on("pageerror", (error) => errors.push(error.message))
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text())
})
await page.route("**/*", (route) =>
  new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
)
const results = []
try {
  const story = entries.find((item) => item.type === "story" && item.importPath.endsWith("/button.stories.tsx"))
  assert.ok(story)
  await page.goto(`http://127.0.0.1:23104/?path=/story/${story.id}`)
  const toggle = page.getByRole("switch", { name: /^(Light|Dark)$/ })
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  const frame = page.frameLocator("#storybook-preview-iframe")
  await expect(frame.locator("#storybook-root")).not.toBeEmpty()
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "true")
  await expect(frame.locator("html")).toHaveClass(/dark/)
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  await expect(frame.locator("html")).toHaveClass(/light/)
  results.push({ name: "production manager theme button and preview stay in sync", status: "pass" })
  const prompt = entries.filter(
    (item) => item.type === "story" && item.importPath.endsWith("/prompt-input.stories.tsx"),
  )
  assert.ok(prompt.length)
  for (const item of prompt) {
    await page.goto(`http://127.0.0.1:23104/iframe.html?id=${item.id}&viewMode=story`)
    await expect(page.locator('[contenteditable="true"]').first()).toBeVisible()
    await expect(page.locator(".sb-errordisplay")).not.toBeVisible()
    results.push({ name: `production prompt story ${item.id}`, status: "pass" })
  }
  assert.deepEqual(errors, [])
} catch (error) {
  results.push({
    name: "production Storybook integration",
    status: "fail",
    error: String(error),
    errors,
    consoleErrors,
    manager: await page.evaluate(() => ({
      tools: Object.keys(window.__STORYBOOK_API__?.addons.getElements("tool") ?? {}),
      types: window.__STORYBOOK_API__?.types,
      url: location.href,
    })),
    buttons: await page
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map((button) => ({
          text: button.textContent?.trim().slice(0, 60),
          title: button.getAttribute("title"),
          label: button.getAttribute("aria-label"),
          pressed: button.getAttribute("aria-pressed"),
        })),
      ),
  })
  process.exitCode = 1
} finally {
  await browser.close()
  await new Promise((resolve, reject) => server.httpServer.close((error) => (error ? reject(error) : resolve())))
  await writeFile(new URL("../.tmp/manager-browser-results.json", import.meta.url), JSON.stringify(results, null, 2))
}
console.log(results)
