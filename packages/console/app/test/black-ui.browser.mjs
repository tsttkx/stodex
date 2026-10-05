import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium, expect } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/black-ui", import.meta.url))
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-black-rpc-boundary",
      enforce: "pre",
      transform(source, id) {
        if (!id.replaceAll("\\", "/").endsWith("/black/subscribe/[plan].tsx")) return
        return source
          .replace(/^import .*console-(core|resource).*\r?\n/gm, "")
          .replace(/^import .*context\/auth.*\r?\n/gm, "")
          .replace(
            /const getEnabled = query\([\s\S]*?interface SuccessData/,
            `
async function request(name: string, input?: unknown) {
  const response = await fetch('/fixture/' + name, { method: 'POST', body: JSON.stringify(input) })
  if (!response.ok) throw new Error('Fixture ' + name + ' unavailable')
  return response.json()
}
const getEnabled = query(async () => request('enabled'), 'black.subscribe.enabled')
const getWorkspaces = query(async (plan: string) => request('workspaces', { plan }), 'black.subscribe.workspaces')
const createSetupIntent = async (input: unknown) => request('setup', input)
const bookSubscription = async (input: unknown) => request('book', input)
interface SuccessData`,
          )
      },
    },
    solid(),
  ],
  resolve: {
    alias: [
      { find: "@stripe/stripe-js/pure", replacement: `${root}/stripe.tsx` },
      { find: "solid-stripe", replacement: `${root}/stripe.tsx` },
      { find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) },
    ],
  },
  build: { outDir: fileURLToPath(new URL("../.tmp/black-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23099, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = { enabled: true, failure: "", stored: false, booked: false, delay: "", calls: [] }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (!url.pathname.startsWith("/fixture/")) return route.continue()
    const name = url.pathname.slice("/fixture/".length)
    const input = route.request().postDataJSON()
    state.calls.push({ name, input })
    if (state.delay === name && (name !== "setup" || input.plan === "20"))
      await new Promise((resolve) => setTimeout(resolve, 500))
    if (state.failure === name) return route.fulfill({ status: 503, body: "unavailable" })
    if (name === "enabled") return route.fulfill({ json: state.enabled })
    if (name === "workspaces")
      return route.fulfill({
        json: [
          {
            id: "wrk_first",
            name: "First",
            billing: {
              paymentMethodID: state.stored ? "pm_first" : null,
              paymentMethodType: "card",
              paymentMethodLast4: "4242",
              subscriptionPlan: state.booked ? "100" : null,
              timeSubscriptionBooked: state.booked ? "2026-01-01" : null,
            },
          },
        ],
      })
    if (name === "setup") return route.fulfill({ json: { clientSecret: `fixture_${input.plan}` } })
    if (name === "book")
      return route.fulfill({ json: { plan: input.plan, paymentMethodType: "card", paymentMethodLast4: "4242" } })
    if (name === "confirm")
      return route.fulfill({ json: { setupIntent: { status: "succeeded", payment_method: "pm_first" } } })
    return route.fulfill({ json: {} })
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
  await check("paused pages perform no workspace, payment SDK, setup or booking calls", async (page, state) => {
    state.enabled = false
    state.stored = true
    await page.goto("http://127.0.0.1:23099/20")
    await page.waitForTimeout(300)
    assert.deepEqual(
      state.calls.map((call) => call.name),
      ["enabled"],
    )
  })
  for (const plan of ["invalid", "__proto__"])
    await check(`invalid plan ${plan} is not converted into another plan`, async (page, state) => {
      await page.goto(`http://127.0.0.1:23099/${plan}`)
      await expect(page.getByRole("alert")).toBeVisible()
      assert.deepEqual(
        state.calls.map((call) => call.name),
        ["enabled"],
      )
    })
  for (const name of ["setup", "load", "book"])
    await check(`initial ${name} failure is shown`, async (page, state) => {
      state.failure = name
      state.stored = name === "book"
      await page.goto("http://127.0.0.1:23099/20")
      await expect(page.getByRole("alert")).toContainText(`Fixture ${name} unavailable`)
    })
  await check(
    "payment submit, confirmation and booking failures release the button and can retry",
    async (page, state) => {
      await page.goto("http://127.0.0.1:23099/20")
      const button = page.locator('[data-slot="submit-button"]')
      for (const name of ["submit", "confirm", "book"]) {
        state.failure = name
        await button.click()
        await expect(page.getByRole("alert")).toContainText(`Fixture ${name} unavailable`)
        await expect(button).toBeEnabled()
      }
      state.failure = ""
      await button.click()
      await expect(page.locator('[data-slot="success"]')).toContainText("4242")
      assert.equal(state.calls.filter((call) => call.name === "book").at(-1).input.paymentMethodID, "pm_first")
    },
  )
  await check(
    "existing booking shows its actual plan without booking again or loading payment SDK",
    async (page, state) => {
      state.stored = true
      state.booked = true
      await page.goto("http://127.0.0.1:23099/20")
      await expect(page.locator('[data-slot="success"]')).toContainText("100")
      assert.deepEqual(
        state.calls.map((call) => call.name),
        ["enabled", "workspaces"],
      )
    },
  )
  await check("late setup responses cannot overwrite a newly selected plan", async (page, state) => {
    state.delay = "setup"
    await page.goto("http://127.0.0.1:23099/20")
    await expect.poll(() => state.calls.some((call) => call.name === "setup")).toBe(true)
    await page.getByRole("link", { name: "Plan 100" }).click()
    await page.locator('[data-fixture-secret="fixture_100"]').waitFor()
    await page.waitForTimeout(650)
    await expect(page.locator("[data-fixture-secret]")).toHaveAttribute("data-fixture-secret", "fixture_100")
    await expect(page.locator('[data-slot="amount"]')).toHaveText("$100")
  })
  await check("leaving while card confirmation is pending prevents a later booking", async (page, state) => {
    state.delay = "confirm"
    await page.goto("http://127.0.0.1:23099/20")
    await page.locator('[data-slot="submit-button"]').click()
    await expect.poll(() => state.calls.some((call) => call.name === "confirm")).toBe(true)
    await page.getByRole("link", { name: "Leave" }).click()
    await page.waitForTimeout(650)
    assert.equal(
      state.calls.some((call) => call.name === "book"),
      false,
    )
  })
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
}
await writeFile(
  new URL(`../.tmp/black-${process.argv[2] ?? "final"}.json`, import.meta.url),
  JSON.stringify(results, null, 2),
)
if (results.some((result) => result.status === "fail")) process.exitCode = 1
