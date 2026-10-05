import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium, expect } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/lite-ui", import.meta.url))
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-lite-server-boundary",
      enforce: "pre",
      transform(source, id) {
        if (!id.replaceAll("\\", "/").endsWith("/go/lite-section.tsx")) return
        // Only server operations become loopback calls; actual Router actions and UI run unchanged.
        return source
          .replace(/^import .*console-core.*\r?\n/gm, "")
          .replace(/^import .*auth.withActor.*\r?\n/m, "")
          .replace(/^import .*referral-invite.*\r?\n/m, "")
          .replace('from "../../common"', `from "${root.replaceAll("\\", "/")}/common.ts"`)
          .replace(
            /export const queryLiteSubscription = query\([\s\S]*?function LiteUsageItem/,
            `
export const queryLiteSubscription = query(async (workspaceID: string) => fetch('/fixture/subscription?workspace=' + workspaceID).then(r => r.json()), "lite.subscription.get")
type LiteSubscription = Awaited<ReturnType<typeof queryLiteSubscription>>
async function request(name: string, workspaceID: string) {
  const response = await fetch('/fixture/' + name + '?workspace=' + workspaceID)
  if (!response.ok) throw new Error('Fixture connection failed')
  return json(await response.json(), { revalidate: queryLiteSubscription.key })
}
const createLiteCheckoutUrl = action(async (workspaceID: string, _success: string, _cancel: string, method?: string) => request('checkout-' + (method ?? 'card'), workspaceID), "liteCheckoutUrl")
const createSessionUrl = action(async (workspaceID: string, _return: string) => request('portal', workspaceID), "liteSessionUrl")
const setLiteUseBalance = action(async (form: FormData) => request('balance', String(form.get('workspaceID'))), "setLiteUseBalance")
const setGoProviderRouting = action(async (form: FormData) => request('routing', String(form.get('workspaceID'))), "go.providerRouting.set")
function LiteUsageItem`,
          )
      },
    },
    solid(),
  ],
  resolve: { alias: [{ find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) }] },
  build: { outDir: fileURLToPath(new URL("../.tmp/lite-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23098, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const page = await browser.newPage()
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = { subscribed: false, failure: "returned", useBalance: false, requests: [], delay: 0, resetInSec: 60 }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (!url.pathname.startsWith("/fixture/")) return route.continue()
    if (url.pathname === "/fixture/subscription")
      return route.fulfill({
        json: state.subscribed
          ? {
              mine: true,
              useBalance: state.useBalance,
              region: ["us"],
              rollingUsage: { usagePercent: 0, resetInSec: state.resetInSec },
              weeklyUsage: { usagePercent: 0, resetInSec: state.resetInSec },
              monthlyUsage: { usagePercent: 0, resetInSec: state.resetInSec },
            }
          : null,
      })
    state.requests.push(url.pathname + url.search)
    if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay))
    if (state.failure === "transport") return route.fulfill({ status: 503, body: "unavailable" })
    if (state.failure === "returned") return route.fulfill({ json: { error: "Fixture operation denied" } })
    if (url.pathname === "/fixture/balance") state.useBalance = !state.useBalance
    return route.fulfill({ json: { data: url.pathname === "/fixture/balance" ? undefined : "/done" } })
  })
  try {
    await run(page, state)
    assert.deepEqual(errors, [])
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
  }
  console.log(results.at(-1))
}
try {
  for (const [seconds, translations] of [
    [
      120,
      [
        ["ru", "2 минуты"],
        ["uk", "2 хвилини"],
        ["pl", "2 minuty"],
        ["br", "2 minutos"],
        ["en", "2 minutes"],
      ],
    ],
    [
      300,
      [
        ["ru", "5 минут"],
        ["uk", "5 хвилин"],
        ["pl", "5 minut"],
        ["br", "5 minutos"],
        ["en", "5 minutes"],
      ],
    ],
    [
      172800,
      [
        ["ru", "2 дня 0 часов"],
        ["uk", "2 дні 0 годин"],
        ["pl", "2 dni 0 godzin"],
        ["br", "2 dias 0 hora"],
        ["en", "2 days 0 hours"],
      ],
    ],
  ])
    await check(`${seconds}-second reset updates all usage rows when language changes`, async (page, state) => {
      state.subscribed = true
      state.resetInSec = seconds
      await page.goto("http://127.0.0.1:23098/wrk_first")
      const rows = page.locator('[data-slot="reset-time"]')
      await expect(rows).toHaveCount(3)
      for (const [locale, duration] of translations) {
        await page.getByRole("combobox", { name: "Fixture language" }).selectOption(locale)
        for (const row of await rows.all()) await expect(row).toContainText(duration)
      }
      assert.deepEqual(state.requests, [])
    })
  for (const failure of ["returned", "transport"])
    await check(`portal ${failure} failure is visible and retryable`, async (page, state) => {
      state.subscribed = true
      state.failure = failure
      await page.goto("http://127.0.0.1:23098/wrk_first")
      const button = page.locator('[data-slot="title-row"] button')
      await button.click()
      await expect(page.getByRole("alert")).toContainText(
        failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
      )
      await expect(button).toBeEnabled()
      state.failure = "success"
      await button.click()
      await page.waitForURL("**/done")
    })
  for (const method of ["card", "alipay", "upi"])
    await check(`checkout ${method} failure is visible at its entry and retryable`, async (page, state) => {
      await page.goto("http://127.0.0.1:23098/wrk_first")
      if (method !== "card") await page.locator('[data-slot="other-methods"]').click()
      const button =
        method === "card"
          ? page.locator('[data-slot="subscribe-button"]')
          : page.locator('[data-slot="method-button"]').filter({ hasText: method === "alipay" ? "Alipay" : "UPI" })
      await button.click()
      const alert =
        method === "card"
          ? page.locator('section > [role="alert"]')
          : page.locator('[data-slot="modal-actions"] + [role="alert"]')
      await expect(alert).toContainText("Fixture operation denied")
      await expect(button).toBeEnabled()
      state.failure = "transport"
      await button.click()
      await expect(alert).toContainText("Fixture connection failed")
      await expect(button).toBeEnabled()
      state.failure = "success"
      await button.click()
      await page.waitForURL("**/done")
    })
  await check("failed balance toggle retains server state and clears the error after retry", async (page, state) => {
    state.subscribed = true
    await page.goto("http://127.0.0.1:23098/wrk_first")
    const checkbox = page.locator('input[type="checkbox"]')
    await page.locator('[data-slot="toggle-label"]').click()
    await expect(page.getByRole("alert")).toContainText("Fixture operation denied")
    await expect(checkbox).not.toBeChecked()
    state.failure = "success"
    await page.locator('[data-slot="toggle-label"]').click()
    await expect(checkbox).toBeChecked()
    await expect(page.getByRole("alert")).toHaveCount(0)
  })
  await check("a pending checkout cannot redirect a different workspace", async (page, state) => {
    state.failure = "success"
    state.delay = 500
    await page.goto("http://127.0.0.1:23098/wrk_first")
    await page.locator('[data-slot="subscribe-button"]').click()
    await page.getByRole("link", { name: "Second workspace" }).click()
    await page.waitForURL("**/wrk_second")
    await page.waitForTimeout(700)
    assert.equal(new URL(page.url()).pathname, "/wrk_second")
    await expect(page.locator('[data-slot="subscribe-button"]')).toBeEnabled()
    await page.goBack()
    await page.waitForURL("**/wrk_first")
    await expect(page.locator('[data-slot="subscribe-button"]')).toBeEnabled()
  })
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
}
await writeFile(
  new URL(`../.tmp/lite-${process.argv[2] ?? "final"}.json`, import.meta.url),
  JSON.stringify(results, null, 2),
)
if (results.some((result) => result.status === "fail")) process.exitCode = 1
