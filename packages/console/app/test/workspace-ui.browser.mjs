import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/workspace-ui", import.meta.url))
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-server-boundary",
      enforce: "pre",
      transform(source, id) {
        if (id.replaceAll("\\", "/").endsWith("/usage/usage-section.tsx"))
          return source
            .replace(/^import .*console-core\/billing.*\r?\n/m, "")
            .replace(/^import .*auth.withActor.*\r?\n/m, "")
            .replace(
              /async function getUsageInfo[\s\S]*?\n}\r?\n/,
              `async function getUsageInfo(workspaceID: string, page: number) { return fetch('/fixture/usage?workspace=' + workspaceID + '&page=' + page).then(r => r.json()) }
`,
            )
            .replace('from "../../common"', `from "${root.replaceAll("\\", "/")}/common.ts"`)
        if (id.replaceAll("\\", "/").endsWith("/usage/graph-section.tsx"))
          return source
            .replace(/^import .*console-core.*\r?\n/gm, "")
            .replace(/^import .*auth.withActor.*\r?\n/m, "")
            .replace(
              /async function getCosts[\s\S]*?\n}\r?\n/,
              `async function getCosts(workspaceID: string, year: number, month: number) { return fetch('/fixture/costs?workspace=' + workspaceID + '&year=' + year + '&month=' + month).then(r => r.json()) }
`,
            )
        if (id.replaceAll("\\", "/").endsWith("/members/member-section.tsx"))
          return source
            .replace(/^import .*console-core.*\r?\n/gm, "")
            .replace(/^import .*auth.withActor.*\r?\n/m, "")
            .replace(
              /const listMembers = query\([\s\S]*?\n}, "member.list"\)/,
              `const listMembers = query(async () => fetch('/fixture/members').then(r => r.json()), "member.list")`,
            )
            .replace(
              /const (inviteMember|removeMember|updateMember) = action\(async \(form: FormData\) => \{[\s\S]*?\n}, "([^"]+)"\)/g,
              (_, name, key) =>
                `const ${name} = action(async (form: FormData) => json(await fetch('/fixture/member?id=' + form.get('id')).then(r => r.json()), { revalidate: listMembers.key }), "${key}")`,
            )
        return
      },
    },
    solid(),
  ],
  resolve: {
    alias: [
      { find: "~/context/i18n", replacement: `${root}/i18n.ts` },
      { find: "~/context/language", replacement: `${root}/language.ts` },
      { find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) },
    ],
  },
  build: { outDir: fileURLToPath(new URL("../.tmp/workspace-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23095, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, callback) {
  try {
    await callback()
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  }
  console.log(results.at(-1))
}
try {
  const context = await browser.newContext()
  context.setDefaultTimeout(5000)
  const requests = []
  let delay = false
  let costsDelay = false
  const errors = []
  await context.addInitScript(() => {
    const listeners = new Set()
    const add = document.addEventListener.bind(document)
    const remove = document.removeEventListener.bind(document)
    document.addEventListener = (type, listener, options) => {
      if (type === "click" && listener) listeners.add(listener)
      add(type, listener, options)
    }
    document.removeEventListener = (type, listener, options) => {
      if (type === "click" && listener) listeners.delete(listener)
      remove(type, listener, options)
    }
    Object.defineProperty(document, "reviewClickListeners", { get: () => listeners.size })
  })
  const page = await context.newPage()
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (!url.pathname.startsWith("/fixture/")) return route.continue()
    requests.push(url.pathname + url.search)
    if (url.pathname === "/fixture/members")
      return route.fulfill({
        json: {
          actorRole: "admin",
          actorID: "usr_admin",
          members: ["first", "second"].map((id) => ({
            id,
            email: `${id}@example.test`,
            role: "member",
            monthlyLimit: null,
            monthlyUsage: 0,
            timeSeen: null,
            timeMonthlyUsageUpdated: null,
          })),
        },
      })
    if (url.pathname === "/fixture/member")
      return route.fulfill({
        json: url.searchParams.get("id") === "second" ? { error: "fixture update failed" } : { data: {} },
      })
    const workspace = url.searchParams.get("workspace")
    const pageNumber = Number(url.searchParams.get("page"))
    if (url.pathname === "/fixture/usage") {
      if (delay && workspace === "wrk_first" && pageNumber === 1)
        await new Promise((resolve) => setTimeout(resolve, 300))
      return route.fulfill({
        json: Array.from({ length: pageNumber === 2 ? 3 : 50 }, (_, index) => ({
          id: `${workspace}-${pageNumber}-${index}`,
          model: `${workspace}-page-${pageNumber}`,
          timeCreated: "2026-10-01T00:00:00.000Z",
          inputTokens: 1,
          outputTokens: 2,
          cost: 0,
        })),
      })
    }
    const month = Number(url.searchParams.get("month"))
    if (costsDelay && month === new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1).getMonth())
      await new Promise((resolve) => setTimeout(resolve, 350))
    return route.fulfill({
      json: {
        usage: [
          {
            date: `${url.searchParams.get("year")}-${String(month + 1).padStart(2, "0")}-01`,
            model: `${workspace}-month-${month}`,
            totalCost: 1e8,
            plan: null,
            keyId: null,
          },
        ],
        keys: [],
      },
    })
  })
  const ready = async () => {
    await page.goto("http://127.0.0.1:23095/wrk_first")
    await page.locator('[data-slot="usage-model"]').first().waitFor()
  }
  await check("outside-click-listeners-are-released", async () => {
    await ready()
    const baseline = await page.evaluate(() => Reflect.get(document, "reviewClickListeners"))
    for (let index = 0; index < 5; index++) {
      await page.locator('[data-slot="breakdown-button"]').first().click()
      await page.locator('[data-slot="breakdown-popup"]').waitFor()
      await page.locator('[data-slot="section-title"] h2').first().click()
    }
    assert.equal(await page.evaluate(() => Reflect.get(document, "reviewClickListeners")), baseline)
  })
  await check("rapid-next-click-keeps-page-and-data-together", async () => {
    await ready()
    requests.length = 0
    delay = true
    await page
      .locator('[data-slot="pagination"] button')
      .last()
      .evaluate((element) => {
        element.click()
        element.click()
      })
    await page.waitForFunction(
      () => document.querySelector('[data-slot="usage-model"]')?.textContent === "wrk_first-page-1",
    )
    assert.equal(requests.filter((request) => request.includes("/usage?") && request.includes("page=1")).length, 1)
    await page.locator('[data-slot="pagination"] button').last().click()
    await page.waitForFunction(
      () => document.querySelector('[data-slot="usage-model"]')?.textContent === "wrk_first-page-2",
    )
    assert.equal(await page.locator('[data-slot="usage-model"]').count(), 3)
  })
  await check("workspace-switch-discards-inflight-old-page", async () => {
    await ready()
    delay = true
    await page.locator('[data-slot="pagination"] button').last().click()
    await page.getByRole("link", { name: "Second workspace" }).click()
    await page.waitForFunction(
      () => document.querySelector('[data-slot="usage-model"]')?.textContent === "wrk_second-page-0",
    )
    await page.waitForTimeout(500)
    assert.equal(await page.locator('[data-slot="usage-model"]').first().textContent(), "wrk_second-page-0")
    assert.equal(await page.locator('[data-slot="pagination"] button').first().isDisabled(), true)
  })
  await check("month-switch-discards-stale-costs", async () => {
    await ready()
    costsDelay = true
    const previous = page.locator('[data-slot="month-button"]').first()
    await previous.click()
    await previous.click()
    await page.waitForTimeout(600)
    await page.getByRole("button", { name: "workspace.cost.allModels", exact: true }).click()
    const expected = `wrk_first-month-${new Date(new Date().getFullYear(), new Date().getMonth() - 2, 1).getMonth()}`
    assert((await page.locator('[data-slot="model-item"]').allTextContents()).includes(expected))
  })
  await check("member-update-does-not-close-another-edit", async () => {
    await ready()
    const rows = page.locator('[data-slot="members-table-element"] tbody tr')
    await rows.nth(0).getByRole("button", { name: "workspace.members.edit", exact: true }).click()
    await rows.nth(1).getByRole("button", { name: "workspace.members.edit", exact: true }).click()
    await rows.nth(0).getByRole("button", { name: "workspace.members.save", exact: true }).click()
    await rows.nth(0).getByRole("button", { name: "workspace.members.edit", exact: true }).waitFor()
    assert.equal(await rows.nth(1).locator('[data-slot="inline-edit-form"]').count(), 1)
    await rows.nth(1).getByRole("button", { name: "workspace.members.save", exact: true }).click()
    await rows.nth(1).getByRole("alert").waitFor()
    assert.equal(await rows.nth(1).getByRole("alert").textContent(), "fixture update failed")
    assert.equal(await rows.nth(0).getByRole("alert").count(), 0)
  })
  await check("no-browser-runtime-errors", async () => assert.deepEqual(errors, []))
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(() => resolve()))
}
await writeFile(
  new URL(`../.tmp/workspace-ui-${process.argv[2] ?? "latest"}.json`, import.meta.url),
  JSON.stringify(results, null, 2),
)
if (results.some((result) => result.status !== "pass")) process.exitCode = 1
