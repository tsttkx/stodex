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
const selected = entries.filter(
  (item) => item.type === "story" && item.importPath.replaceAll("\\", "/").includes("/ui/src/"),
)
assert.ok(selected.length > 100, `Expected the reviewed UI stories, found ${selected.length}`)
const server = await preview({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  build: { outDir: ".tmp/review-build" },
  preview: { host: "127.0.0.1", port: 23108, strictPort: true },
})
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
page.setDefaultTimeout(5000)
const errors = []
page.on("pageerror", (error) => errors.push(error.message))
await page.route("**/*", (route) =>
  new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
)
const results = []
try {
  for (const story of selected) {
    errors.length = 0
    try {
      await page.goto(`http://127.0.0.1:23108/iframe.html?id=${story.id}&viewMode=story`)
      await expect(page.locator("body")).toHaveClass(/sb-show-main/)
      await expect(page.locator(".sb-errordisplay")).not.toBeVisible()
      await expect(page.locator('[data-component="storybook-error"]')).not.toBeVisible()
      await page.waitForTimeout(50)
      assert.deepEqual(errors, [])
      results.push({ id: story.id, status: "pass" })
    } catch (error) {
      results.push({
        id: story.id,
        status: "fail",
        error: String(error),
        errors: [...errors],
        text: (await page.locator("body").innerText()).slice(0, 1500),
      })
    }
  }
  for (const id of ["settings-trigger", "custom-trigger-style", "disabled"]) {
    errors.length = 0
    try {
      await page.goto(`http://127.0.0.1:23108/iframe.html?id=components-select--${id}&viewMode=story`)
      const trigger = page.getByRole("button", { name: "One", exact: true })
      await expect(trigger).toHaveText("One")
      if (id === "disabled") {
        await expect(trigger).toBeDisabled()
      } else {
        await trigger.click()
        await expect(page.getByRole("option", { name: "Two", exact: true })).toBeVisible()
        await page.keyboard.press("Escape")
        await expect(page.getByRole("listbox")).not.toBeVisible()
      }
      assert.deepEqual(errors, [])
      results.push({ id: `select-${id}-interaction`, status: "pass" })
    } catch (error) {
      results.push({ id: `select-${id}-interaction`, status: "fail", error: String(error), errors: [...errors] })
    }
  }
  errors.length = 0
  try {
    await page.goto("http://127.0.0.1:23108/iframe.html?id=components-toast--promise&viewMode=story")
    await page.getByRole("button", { name: "Show promise toast" }).click()
    await expect(page.getByText("Saved", { exact: true })).toBeVisible()
    assert.deepEqual(errors, [])
    results.push({ id: "toast-promise-click", status: "pass" })
  } catch (error) {
    results.push({
      id: "toast-promise-click",
      status: "fail",
      error: String(error),
      errors: [...errors],
      text: (await page.locator("body").innerText()).slice(0, 1500),
    })
  }
} finally {
  await browser.close()
  await new Promise((resolve, reject) => server.httpServer.close((error) => (error ? reject(error) : resolve())))
  await writeFile(new URL("../.tmp/ui-stories-browser-results.json", import.meta.url), JSON.stringify(results, null, 2))
}
const failed = results.filter((item) => item.status === "fail")
console.log({ stories: selected.length, passed: results.length - failed.length, failed })
if (failed.length) process.exitCode = 1
