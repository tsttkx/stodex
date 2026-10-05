import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"

const require = createRequire(import.meta.url)
const { chromium, expect } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/reload-ui", import.meta.url))
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-reload-server-boundary",
      enforce: "pre",
      transform(source, id) {
        if (!/\/billing\/(reload|monthly-limit|redeem)-section\.tsx$/.test(id.replaceAll("\\", "/"))) return
        // Preserve the real component, Router actions, localization and query revalidation.
        return source
          .replace(/^import .*console-core.*\r?\n/gm, "")
          .replace(/^import .*auth.withActor.*\r?\n/m, "")
          .replace('from "../../common"', `from "${root.replaceAll("\\", "/")}/common.ts"`)
          .replace(
            /const (reload|setReload|setMonthlyLimit|redeem) = action\(async \(form: FormData\) => \{[\s\S]*?\n}, "([^"]+)"\)/g,
            (_, name, key) => `const ${name} = action(async (form: FormData) => {
              const response = await fetch('/fixture/${name}', { method: 'POST', body: form })
              if (!response.ok) throw new Error('Fixture reload unavailable')
              return json(await response.json(), { revalidate: queryBillingInfo.key })
            }, "${key}")`,
          )
      },
    },
    solid(),
  ],
  resolve: { alias: [{ find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) }] },
  build: { outDir: fileURLToPath(new URL("../.tmp/reload-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23106, strictPort: true },
}

await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, locale, run, initial = {}) {
  if (process.env.REVIEW_CASE && !name.startsWith(process.env.REVIEW_CASE)) return
  const context = await browser.newContext({ locale })
  const page = await context.newPage()
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = {
    failure: false,
    pending: false,
    release: undefined,
    requests: [],
    amounts: { wrk_first: [20, 5], wrk_second: [40, 10] },
    failedRecharge: false,
    section: "",
    limits: { wrk_first: 50, wrk_second: 90 },
    ...initial,
  }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (!url.pathname.startsWith("/fixture/")) return route.continue()
    if (url.pathname === "/fixture/billing") {
      const [reloadAmount, reloadTrigger] = state.amounts[url.searchParams.get("workspace")]
      return route.fulfill({
        json: {
          reload: true,
          reloadAmount,
          reloadTrigger,
          reloadAmountMin: 10,
          reloadTriggerMin: 5,
          reloadError: state.failedRecharge ? "Fixture payment failed" : null,
          timeReloadError: state.failedRecharge ? "2026-10-04T00:00:00Z" : null,
          monthlyLimit: state.limits[url.searchParams.get("workspace")],
          monthlyUsage: 0,
        },
      })
    }
    const fields = Object.fromEntries(
      await new Request(route.request().url(), {
        method: "POST",
        headers: route.request().headers(),
        body: route.request().postDataBuffer(),
      }).formData(),
    )
    state.requests.push(fields)
    if (state.pending)
      await new Promise((resolve) => {
        state.release = resolve
      })
    if (state.failure === "returned") return route.fulfill({ json: { error: "Fixture operation denied" } })
    if (state.failure) return route.fulfill({ status: 503, body: "unavailable" })
    if (url.pathname === "/fixture/setReload" && fields.reload === "true")
      state.amounts[fields.workspaceID] = [Number(fields.reloadAmount), Number(fields.reloadTrigger)]
    if (url.pathname === "/fixture/reload") state.failedRecharge = false
    if (url.pathname === "/fixture/setMonthlyLimit") state.limits[fields.workspaceID] = Number(fields.limit)
    return route.fulfill({ json: { data: true } })
  })
  try {
    await page.goto(`http://127.0.0.1:23106/wrk_first/${state.section}`)
    if (!state.section) await expect(page.locator('[data-slot="title-row"] p')).toContainText("$20")
    if (state.section === "limit") await expect(page.locator('[data-slot="value"]')).toHaveText("50")
    await run(page, state)
    assert.deepEqual(errors, [])
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error), pageErrors: errors, requests: state.requests })
  } finally {
    state.release?.()
    await context.close()
  }
  console.log(results.at(-1))
}

try {
  await check("Korean summary identifies the recharge amount and threshold correctly", "ko-KR", async (page) => {
    const summary = page.locator('[data-slot="title-row"] p')
    await expect(summary).toContainText(/충전 금액은\s*\$20/)
    await expect(summary).toContainText(/기준 잔액은\s*\$5/)
    await page.locator('[data-slot="title-row"] button').click()
    await expect(page.locator('[name="reloadAmount"]')).toHaveValue("20")
    await expect(page.locator('[name="reloadTrigger"]')).toHaveValue("5")
  })
  await check("Turkish summary identifies the recharge amount and balance threshold", "tr-TR", async (page) => {
    const summary = page.locator('[data-slot="title-row"] p')
    await expect(summary).toContainText(/Yükleme tutarı:\s*\$20/)
    await expect(summary).toContainText(/bakiye eşiği:\s*\$5/)
    await page.locator('[data-slot="title-row"] button').click()
    await expect(page.locator('[name="reloadAmount"]')).toHaveValue("20")
    await expect(page.locator('[name="reloadTrigger"]')).toHaveValue("5")
  })
  await check("saving keeps amount and threshold distinct and refreshes the summary", "en-US", async (page, state) => {
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.locator('[name="reloadAmount"]').fill("35")
    await page.locator('[name="reloadTrigger"]').fill("8")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.locator('[data-slot="title-row"] p')).toContainText(/reload\s*\$35.*reaches\s*\$8/)
    assert.deepEqual(state.requests, [
      { reload: "true", reloadAmount: "35", reloadTrigger: "8", workspaceID: "wrk_first" },
    ])
  })
  await check("transport failure stays visible and allows retry", "en-US", async (page, state) => {
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    state.failure = true
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("Fixture reload unavailable")
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled()
    state.failure = false
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.locator('[name="reloadAmount"]')).toHaveCount(0)
  })
  await check("switching workspace discards the old edit form", "en-US", async (page, state) => {
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.locator('[name="reloadAmount"]').fill("35")
    await page.getByRole("link", { name: "Second workspace" }).click()
    await expect(page.locator('[data-slot="title-row"] p')).toContainText("$40")
    await expect(page.locator('[name="reloadAmount"]')).toHaveCount(0)
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await expect(page.locator('[name="reloadAmount"]')).toHaveValue("40")
    await expect(page.locator('[name="reloadTrigger"]')).toHaveValue("10")
    assert.deepEqual(state.requests, [])
  })
  await check("returned errors remain visible and reopening starts with saved values", "en-US", async (page, state) => {
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await page.locator('[name="reloadAmount"]').fill("35")
    state.failure = "returned"
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.getByRole("alert")).toHaveText("Fixture operation denied")
    await expect(page.locator('[name="reloadAmount"]')).toHaveValue("35")
    await page.getByRole("button", { name: "Cancel", exact: true }).click()
    await page.getByRole("button", { name: "Edit", exact: true }).click()
    await expect(page.getByRole("alert")).toHaveCount(0)
    await expect(page.locator('[name="reloadAmount"]')).toHaveValue("20")
    state.failure = false
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(page.locator('[name="reloadAmount"]')).toHaveCount(0)
  })
  for (const failure of [false, "returned", "transport"])
    await check(
      `previous workspace ${failure || "success"} response cannot change the current edit`,
      "en-US",
      async (page, state) => {
        await page.getByRole("button", { name: "Edit", exact: true }).click()
        await page.locator('[name="reloadAmount"]').fill("35")
        state.pending = true
        state.failure = failure
        await page.getByRole("button", { name: "Save", exact: true }).click()
        await expect.poll(() => !!state.release).toBe(true)
        await page.getByRole("link", { name: "Second workspace" }).click()
        await expect(page.locator('[data-slot="title-row"] p')).toContainText("$40")
        await page.getByRole("button", { name: "Edit", exact: true }).click()
        await page.locator('[name="reloadAmount"]').fill("60")
        await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled()
        const response = page.waitForResponse("**/fixture/setReload")
        state.release()
        await response
        await expect(page.locator('[name="reloadAmount"]')).toHaveValue("60")
        await expect(page.getByRole("alert")).toHaveCount(0)
        state.pending = false
        state.failure = false
        await page.getByRole("button", { name: "Save", exact: true }).click()
        await expect(page.locator('[data-slot="title-row"] p')).toContainText(/reload\s*\$60.*reaches\s*\$10/)
        assert.equal(state.requests[0].workspaceID, "wrk_first")
        assert.equal(state.requests[1].workspaceID, "wrk_second")
      },
    )
  for (const failure of ["returned", "transport"])
    await check(
      `failed recharge ${failure} retry is visible and retryable`,
      "en-US",
      async (page, state) => {
        state.failure = failure
        await page.getByRole("button", { name: "Retry", exact: true }).click()
        await expect(page.getByRole("alert")).toHaveText(
          failure === "returned" ? "Fixture operation denied" : "Fixture reload unavailable",
        )
        await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled()
        state.failure = false
        await page.getByRole("button", { name: "Retry", exact: true }).click()
        await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0)
        assert.deepEqual(state.requests, [{ workspaceID: "wrk_first" }, { workspaceID: "wrk_first" }])
      },
      { failedRecharge: true },
    )
  for (const section of ["limit", "redeem"])
    for (const failure of ["returned", "transport"])
      await check(
        `${section} ${failure} failure is visible and retryable`,
        "en-US",
        async (page, state) => {
          if (section === "limit") await page.getByRole("button", { name: "Edit Limit", exact: true }).click()
          await page
            .locator(section === "limit" ? '[name="limit"]' : '[name="code"]')
            .fill(section === "limit" ? "60" : "FIXTURE")
          const button = page.getByRole("button", { name: section === "limit" ? "Set" : "Redeem", exact: true })
          state.failure = failure
          await button.click()
          await expect(page.locator('[data-slot="form-error"]')).toHaveText(
            failure === "returned" ? "Fixture operation denied" : "Fixture reload unavailable",
          )
          await expect(button).toBeEnabled()
          state.failure = false
          await button.click()
          if (section === "limit") {
            await expect(page.locator('[name="limit"]')).toHaveCount(0)
            await expect(page.locator('[data-slot="value"]')).toHaveText("60")
          }
          if (section === "redeem") await expect(page.locator('[data-slot="form-success"]')).toBeVisible()
        },
        { section },
      )
  for (const section of ["limit", "redeem"])
    await check(
      `${section} workspace switch discards old input`,
      "en-US",
      async (page) => {
        if (section === "limit") await page.getByRole("button", { name: "Edit Limit", exact: true }).click()
        await page
          .locator(section === "limit" ? '[name="limit"]' : '[name="code"]')
          .fill(section === "limit" ? "60" : "FIXTURE")
        await page.getByRole("link", { name: "Second workspace" }).click()
        await page.waitForURL(`**/wrk_second/${section}`)
        if (section === "limit") await expect(page.locator('[name="limit"]')).toHaveCount(0)
        if (section === "redeem") await expect(page.locator('[name="code"]')).toHaveValue("")
      },
      { section },
    )
  for (const section of ["limit", "redeem"])
    await check(
      `${section} old success cannot affect a new workspace form`,
      "en-US",
      async (page, state) => {
        if (section === "limit") await page.getByRole("button", { name: "Edit Limit", exact: true }).click()
        await page
          .locator(section === "limit" ? '[name="limit"]' : '[name="code"]')
          .fill(section === "limit" ? "60" : "FIXTURE")
        state.pending = true
        await page.getByRole("button", { name: section === "limit" ? "Set" : "Redeem", exact: true }).click()
        await expect.poll(() => !!state.release).toBe(true)
        await page.getByRole("link", { name: "Second workspace" }).click()
        await page.waitForURL(`**/wrk_second/${section}`)
        if (section === "limit") await page.getByRole("button", { name: "Edit Limit", exact: true }).click()
        await page
          .locator(section === "limit" ? '[name="limit"]' : '[name="code"]')
          .fill(section === "limit" ? "120" : "SECOND")
        await expect(
          page.getByRole("button", { name: section === "limit" ? "Set" : "Redeem", exact: true }),
        ).toBeEnabled()
        const response = page.waitForResponse(`**/fixture/${section === "limit" ? "setMonthlyLimit" : "redeem"}`)
        state.release()
        await response
        await expect(page.locator(section === "limit" ? '[name="limit"]' : '[name="code"]')).toHaveValue(
          section === "limit" ? "120" : "SECOND",
        )
        await expect(page.locator('[data-slot="form-success"]')).toHaveCount(0)
        state.pending = false
        await page.getByRole("button", { name: section === "limit" ? "Set" : "Redeem", exact: true }).click()
        if (section === "limit") await expect(page.locator('[data-slot="value"]')).toHaveText("120")
        if (section === "redeem") await expect(page.locator('[data-slot="form-success"]')).toBeVisible()
        assert.equal(state.requests[1].workspaceID, "wrk_second")
      },
      { section },
    )
  await check(
    "Italian limit button describes the action before saving",
    "it-IT",
    async (page) => {
      await page.getByRole("button", { name: "Modifica Limite", exact: true }).click()
      await expect(page.getByRole("button", { name: "Imposta", exact: true })).toBeVisible()
    },
    { section: "limit" },
  )
  await check(
    "French limit action and usage include the right wording and currency",
    "fr-FR",
    async (page) => {
      await expect(page.locator('[data-slot="usage-status"]')).toContainText("est de $0")
      await page.getByRole("button", { name: "Modifier la limite", exact: true }).click()
      await expect(page.getByRole("button", { name: "Définir", exact: true })).toBeVisible()
    },
    { section: "limit" },
  )
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
}
if (process.env.REVIEW_RESULT_PATH) await writeFile(process.env.REVIEW_RESULT_PATH, JSON.stringify(results, null, 2))
if (results.some((result) => result.status === "fail")) process.exitCode = 1
