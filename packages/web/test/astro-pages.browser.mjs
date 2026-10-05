import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
const require = createRequire(import.meta.url)
const consoleRequire = createRequire(new URL("../../console/app/package.json", import.meta.url))
const { preview } = await import(pathToFileURL(consoleRequire.resolve("vite")).href)
const { chromium, expect } = require("@playwright/test")
const server = await preview({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  build: { outDir: "dist" },
  preview: { host: "127.0.0.1", port: 23102, strictPort: true },
})
const browser = await chromium.launch({ headless: true })
const results = []
const base = "http://127.0.0.1:23102"
async function check(name, run) {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  )
  try {
    const result = await run(page)
    assert.deepEqual(errors, [])
    results.push({ name, status: result === "skip" ? "skip" : "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
  }
  console.log(results.at(-1))
}
try {
  await check("production docs install copy only confirms a completed clipboard write", async (page) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () =>
            new Promise((resolve, reject) =>
              document.addEventListener(
                "fixture-clipboard",
                (event) => (event.detail ? resolve() : reject(new Error("Fixture denied"))),
                { once: true },
              ),
            ),
        },
      }),
    )
    await page.goto(`${base}/docs/`)
    if ((await page.locator("button.command").count()) === 0) return "skip"
    const button = page.locator("button.command").first()
    await button.click()
    assert.equal(await button.evaluate((node) => node.classList.contains("success")), false)
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-clipboard", { detail: false })))
    await expect(button).not.toHaveClass(/success/)
    await button.click()
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("fixture-clipboard", { detail: true })))
    await expect(button).toHaveClass(/success/)
  })
  await check("production docs repeated copy does not invert its feedback", async (page) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } }),
    )
    await page.goto(`${base}/docs/`)
    if ((await page.locator("button.command").count()) === 0) return "skip"
    const button = page.locator("button.command").first()
    await button.click()
    await expect(button).toHaveClass(/success/)
    await button.click()
    assert.equal(await button.evaluate((node) => node.classList.contains("success")), true)
    await page.waitForTimeout(1650)
    await expect(button).not.toHaveClass(/success/)
  })
  await check("production docs work without Clipboard API", async (page) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }),
    )
    await page.goto(`${base}/docs/`)
    if ((await page.locator("button.command").count()) === 0) return "skip"
    await page.locator("button.command").first().click()
    await expect(page.locator("button.command.success")).toHaveCount(0)
  })
  await check("language selection persists the real selected language", async (page) => {
    await page.goto(`${base}/docs/cli/`)
    const select = page.locator("opencode-language-select select:visible").first()
    await select.selectOption({ label: "简体中文" })
    await page.waitForURL("**/docs/zh-cn/cli/**")
    assert.equal((await page.context().cookies()).find((cookie) => cookie.name === "oc_locale")?.value, "zh-cn")
  })
  await check("both generated schemas are served from the Astro output directory", async (page) => {
    for (const file of ["config.json", "tui.json"]) {
      const response = await page.request.get(`${base}/docs/${file}`)
      assert.equal(response.status(), 200)
      const schema = await response.json()
      assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
    }
  })
} finally {
  await browser.close()
  await new Promise((resolve, reject) => server.httpServer.close((error) => (error ? reject(error) : resolve())))
  await writeFile(
    fileURLToPath(new URL("../.tmp/astro-pages-results.json", import.meta.url)),
    JSON.stringify(results, null, 2),
  )
}
if (results.some((result) => result.status === "fail")) process.exitCode = 1
