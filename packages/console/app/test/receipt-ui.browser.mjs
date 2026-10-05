import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium, expect } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/receipt-ui", import.meta.url))
const shared = fileURLToPath(new URL("./fixture/workspace-ui", import.meta.url)).replaceAll("\\", "/")
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-receipt-rpc",
      enforce: "pre",
      transform(source, id) {
        if (!id.replaceAll("\\", "/").endsWith("/billing/payment-section.tsx")) return
        return source
          .replace(/^import .*console-core.*\r?\n/gm, "")
          .replace(/^import .*auth.withActor.*\r?\n/m, "")
          .replace('from "../../common"', `from "${shared}/common.ts"`)
          .replace(
            /const getPaymentsInfo = query\([\s\S]*?\n}, "payment.list"\)/,
            `const getPaymentsInfo = query(async (workspaceID: string) => fetch('/fixture/payments?workspace=' + workspaceID).then(r => r.json()), "payment.list")`,
          )
          .replace(
            /const downloadReceipt = action\([\s\S]*?\n}, "receipt.download"\)/,
            `const downloadReceipt = action(async (workspaceID: string, paymentID: string) => {
      const response = await fetch('/fixture/receipt?workspace=' + workspaceID + '&payment=' + paymentID)
      if (!response.ok) throw new Error('Fixture receipt unavailable')
      return response.json()
    }, "receipt.download")`,
          )
      },
    },
    solid(),
  ],
  resolve: {
    alias: [
      { find: "~/context/i18n", replacement: `${shared}/i18n.ts` },
      { find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) },
    ],
  },
  build: { outDir: fileURLToPath(new URL("../.tmp/receipt-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23100, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = { pending: false, release: undefined, failed: false, requests: 0 }
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (url.pathname === "/fixture/payments")
      return route.fulfill({
        json: [
          { id: "pay_first", paymentID: "pi_first", timeCreated: "2026-10-01T00:00:00.000Z", amount: 100_000_000 },
        ],
      })
    if (url.pathname !== "/fixture/receipt") return route.continue()
    state.requests++
    if (state.pending)
      await new Promise((resolve) => {
        state.release = resolve
      })
    return route
      .fulfill(state.failed ? { status: 503, body: "unavailable" } : { json: "http://127.0.0.1:23100/receipt.html" })
      .catch(() => undefined)
  })
  try {
    await run(page, state, context)
    assert.deepEqual(errors, [])
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    state.release?.()
    await context.close()
  }
  console.log(results.at(-1))
}
async function openPending(page, state) {
  state.pending = true
  await page.goto("http://127.0.0.1:23100/wrk_first")
  const popup = page.waitForEvent("popup", { timeout: 1500 })
  await page.locator('[data-slot="receipt-button"]').click()
  return popup
}
try {
  await check(
    "receipt opens under user activation before the server response and detaches its opener",
    async (page, state) => {
      const popup = await openPending(page, state)
      assert.equal(await popup.evaluate(() => window.opener === null), true)
      await expect.poll(() => typeof state.release).toBe("function")
      await expect(page.locator('[data-slot="receipt-button"]')).toBeDisabled()
      state.release()
      await popup.waitForURL("**/receipt.html")
      await expect(page.locator('[data-slot="receipt-button"]')).toBeEnabled()
    },
  )
  await check(
    "receipt failure closes the temporary tab, displays an error and permits retry",
    async (page, state, context) => {
      state.failed = true
      const popup = await openPending(page, state)
      await expect.poll(() => typeof state.release).toBe("function")
      state.release()
      await expect(page.getByRole("alert")).toHaveText("Fixture receipt unavailable")
      await expect.poll(() => popup.isClosed()).toBe(true)
      assert.equal(context.pages().length, 1)
      state.failed = false
      state.pending = false
      const retry = page.waitForEvent("popup")
      await page.locator('[data-slot="receipt-button"]').click()
      await (await retry).waitForURL("**/receipt.html")
      await expect(page.getByRole("alert")).toHaveCount(0)
    },
  )
  for (const destination of ["Leave", "Second workspace"])
    await check(
      `${destination} prevents an old receipt request from navigating its temporary tab`,
      async (page, state) => {
        const popup = await openPending(page, state)
        await expect.poll(() => typeof state.release).toBe("function")
        await page.getByRole("link", { name: destination }).click()
        await expect.poll(() => popup.isClosed()).toBe(true)
        state.release()
        await expect.poll(() => popup.isClosed()).toBe(true)
        assert.notEqual(new URL(page.url()).pathname, "/receipt.html")
      },
    )
  await check("a browser-blocked popup makes no receipt request", async (page, state) => {
    await page.addInitScript(() => {
      window.open = () => null
    })
    await page.goto("http://127.0.0.1:23100/wrk_first")
    await page.locator('[data-slot="receipt-button"]').click()
    await page.waitForTimeout(200)
    assert.equal(state.requests, 0)
  })
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
}
await writeFile(
  new URL(`../.tmp/receipt-${process.argv[2] ?? "final"}.json`, import.meta.url),
  JSON.stringify(results, null, 2),
)
if (results.some((result) => result.status === "fail")) process.exitCode = 1
