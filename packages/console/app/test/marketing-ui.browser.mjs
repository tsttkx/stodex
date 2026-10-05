import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { readFile, writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium, devices } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/marketing-ui", import.meta.url))
const brandArchive = await readFile(new URL("../public/stodex-brand-assets.zip", import.meta.url))
let brandStatus = 200
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "brand-archive-http",
      configurePreviewServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== "/stodex-brand-assets.zip") return next()
          response.statusCode = brandStatus
          response.setHeader("content-type", brandStatus === 200 ? "application/zip" : "text/html")
          response.end(brandStatus === 200 ? brandArchive : "<html>Unavailable</html>")
        })
      },
    },
    solid(),
  ],
  resolve: {
    alias: [
      { find: "~/lib/github", replacement: `${root}/github.ts` },
      { find: "~/component/email-signup", replacement: `${root}/email.tsx` },
      { find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) },
    ],
  },
  build: { outDir: fileURLToPath(new URL("../.tmp/marketing-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23097, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run, options = {}) {
  const page = await browser.newPage(options)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  )
  // Clipboard permission/settlement is the controlled browser boundary.
  await page.addInitScript(() => {
    const state = { mode: "pending", pending: [], writes: [], detached: undefined }
    window.reviewClipboard = state
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText(text) {
          state.writes.push(text)
          if (state.mode === "rejected") return Promise.reject(new Error("Fixture permission denied"))
          if (state.mode === "success") return Promise.resolve()
          return new Promise((resolve, reject) => state.pending.push({ resolve, reject }))
        },
      },
    })
  })
  try {
    await run(page, errors)
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
    brandStatus = 200
  }
  console.log(results.at(-1))
}
try {
  for (const path of ["/", "/download", "/temp"])
    await check(`clipboard lifecycle ${path}`, async (page, errors) => {
      await page.goto(`http://127.0.0.1:23097${path}`)
      const button = page
        .locator(path === "/download" ? 'button[data-component="cli-row"]' : "button[data-copy]:visible")
        .first()
      await button.click()
      assert.equal(await button.getAttribute("data-copied"), null)
      assert.equal(
        await page.evaluate(() => window.reviewClipboard.writes[0]),
        "curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash",
      )
      await page.evaluate(() => window.reviewClipboard.pending.shift().resolve())
      await page.waitForFunction(() => !!document.querySelector("[data-copied]"))
      await page.waitForTimeout(1650)
      assert.equal(await button.getAttribute("data-copied"), null)
      await page.evaluate(() => {
        window.reviewClipboard.mode = "rejected"
      })
      await button.click()
      await page.waitForTimeout(50)
      assert.equal(await button.getAttribute("data-copied"), null)
      assert.deepEqual(errors, [])
      await page.evaluate(() => {
        window.reviewClipboard.mode = "pending"
      })
      await button.click()
      await button.evaluate((value) => {
        window.reviewClipboard.detached = value
      })
      await page.locator("#leave").click()
      await page.evaluate(() => window.reviewClipboard.pending.shift().resolve())
      await page.waitForTimeout(50)
      assert.equal(await page.evaluate(() => window.reviewClipboard.detached.hasAttribute("data-copied")), false)
      assert.deepEqual(errors, [])
    })
  for (const device of ["iPhone 13", "Pixel 7"])
    await check(
      `mobile download detection ${device}`,
      async (page, errors) => {
        await page.goto("http://127.0.0.1:23097/download")
        await page.waitForTimeout(100)
        assert.equal(await page.locator('[data-component="download-button"]').count(), 0)
        assert.equal(await page.locator('a[href$="/download/stable/windows-x64-nsis"]').count(), 1)
        assert.deepEqual(errors, [])
      },
      devices[device],
    )
  await check("clipboard settlements and repeated clicks keep the latest feedback", async (page, errors) => {
    await page.goto("http://127.0.0.1:23097/download")
    const button = page.locator('button[data-component="cli-row"]').first()
    await button.click()
    await button.click()
    await page.evaluate(() => window.reviewClipboard.pending[1].resolve())
    await page.waitForFunction(() => !!document.querySelector("[data-copied]"))
    await page.evaluate(() => window.reviewClipboard.pending[0].reject(new Error("Older request denied")))
    await page.waitForTimeout(50)
    assert.equal(await button.getAttribute("data-copied"), "")
    await page.evaluate(() => {
      window.reviewClipboard.mode = "success"
    })
    await button.click()
    await page.waitForTimeout(1000)
    await button.click()
    await page.waitForTimeout(700)
    assert.equal(await button.getAttribute("data-copied"), "")
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    })
    await button.click()
    assert.deepEqual(errors, [])
    await page.locator("#leave").click()
  })
  await check("brand files preserve filenames and real PNG/SVG bytes", async (page, errors) => {
    await page.goto("http://127.0.0.1:23097/brand")
    for (const extension of ["png", "svg"]) {
      const downloading = page.waitForEvent("download")
      await page
        .locator('[data-component="brand-grid"] button')
        .filter({ hasText: extension.toUpperCase() })
        .first()
        .click()
      const download = await downloading
      assert.equal(download.suggestedFilename(), `stodex-logo-light.${extension}`)
      assert.equal(await download.failure(), null)
      const bytes = await readFile(await download.path())
      if (extension === "png") assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
      if (extension === "svg") assert.match(bytes.toString(), /<svg\b/)
    }
    assert.deepEqual(errors, [])
  })
  await check("brand archive download preserves the zip data", async (page, errors) => {
    await page.goto("http://127.0.0.1:23097/brand")
    const downloading = page.waitForEvent("download")
    await page.locator('[data-component="download-button"]').click()
    const download = await downloading
    assert.equal(download.suggestedFilename(), "stodex-brand-assets.zip")
    assert.equal(brandArchive.equals(await readFile(await download.path())), true)
    assert.deepEqual(errors, [])
  })
  await check("brand HTTP failure never becomes a successful corrupt archive", async (page, errors) => {
    brandStatus = 503
    await page.goto("http://127.0.0.1:23097/brand")
    const downloading = page.waitForEvent("download")
    await page.locator('[data-component="download-button"]').click()
    const download = await downloading
    assert.notEqual(await download.failure(), null)
    assert.deepEqual(errors, [])
  })
  for (const locale of ["en-US", "es-ES"])
    await check(
      `legacy fake-workspace route returns to the existing ${locale} plan entry`,
      async (page, errors) => {
        await page.goto("http://127.0.0.1:23097/black/workspace")
        await page.waitForURL(locale === "en-US" ? "**/black" : "**/es/black", { timeout: 2500 })
        assert.equal(await page.locator('[data-id^="wrk_"]').count(), 0)
        assert.deepEqual(errors, [])
      },
      { locale },
    )
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
  await writeFile(
    fileURLToPath(new URL(`../.tmp/marketing-${process.argv[2] ?? "latest"}.json`, import.meta.url)),
    JSON.stringify(results, null, 2),
  )
}
if (results.some((result) => result.status !== "pass")) process.exitCode = 1
