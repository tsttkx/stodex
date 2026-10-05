import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"

const require = createRequire(import.meta.url)
const { chromium, expect } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const root = fileURLToPath(new URL("./fixture/billing-ui", import.meta.url))
const config = {
  configFile: false,
  root,
  plugins: [
    {
      name: "local-billing-server-boundary",
      enforce: "pre",
      transform(source, id) {
        const path = id.replaceAll("\\", "/")
        if (path.endsWith("/routes/workspace/common.tsx")) {
          const format = source.match(/export function formatBalance\([\s\S]*?\n}/)?.[0]
          assert.ok(format)
          return `import { action, query } from '@solidjs/router'
            ${format}
            export const querySessionInfo = query(async (workspaceID: string) => {
              const response = await fetch('/fixture/session?workspace=' + workspaceID)
              return response.json()
            }, 'session.get')
            export const queryBillingInfo = query(async (workspaceID: string) => {
              const response = await fetch('/fixture/billing?workspace=' + workspaceID)
              return response.json()
            }, 'billing.get')
            export const createCheckoutUrl = action(async (workspaceID: string, amount: number) => {
              const response = await fetch('/fixture/checkout?workspace=' + workspaceID + '&amount=' + amount)
              if (!response.ok) throw new Error('Fixture connection failed')
              return response.json()
            }, 'checkoutUrl')`
        }
        if (
          /\/workspace\/\[id\]\/(?:new-user-section|model-section|provider-section|keys\/key-section|settings\/settings-section|members\/member-section)\.tsx$/.test(
            path,
          )
        )
          return source
            .replace(/^import .*console-core.*\r?\n/gm, "")
            .replace(/^import .*auth.withActor.*\r?\n/m, "")
            .replace(
              /const (\w+) = query\(async \(workspaceID: string\) => \{[\s\S]*?\n}, "([^"]+)"\)/g,
              (_, name, key) =>
                `const ${name} = query(async (workspaceID: string) => fetch('/fixture/${name}?workspace=' + workspaceID).then(response => response.json()), '${key}')`,
            )
            .replace(
              /const (\w+) = action\(async \(form: FormData\) => \{[\s\S]*?\n}, "([^"]+)"\)/g,
              (_, name, key) => {
                const revalidate = {
                  provider: "provider.list",
                  key: "key.list",
                  member: "member.list",
                  workspace: "workspace.get",
                  model: "model.info",
                }[key.split(".")[0]]
                assert.ok(revalidate)
                return `const ${name} = action(async (form: FormData) => {
                const response = await fetch('/fixture/${name}', { method: 'POST', body: form })
                if (!response.ok) throw new Error('Fixture connection failed')
                return json(await response.json(), { revalidate: '${revalidate}' })
              }, '${key}')`
              },
            )
        if (!path.endsWith("/billing/billing-section.tsx")) return
        // Compile the actual UI and Router; replace only remote server actions.
        return source
          .replace(/^import .*console-core.*\r?\n/gm, "")
          .replace(/^import .*auth.withActor.*\r?\n/m, "")
          .replace(
            /const createSessionUrl = action\([\s\S]*?\n}, "sessionUrl"\)/,
            `const createSessionUrl = action(async (workspaceID: string) => {
            const response = await fetch('/fixture/portal?workspace=' + workspaceID)
            if (!response.ok) throw new Error('Fixture connection failed')
            return response.json()
          }, 'sessionUrl')`,
          )
      },
    },
    solid(),
  ],
  resolve: { alias: [{ find: "~", replacement: fileURLToPath(new URL("../src", import.meta.url)) }] },
  build: { outDir: fileURLToPath(new URL("../.tmp/billing-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23107, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run, initial = {}) {
  if (process.env.REVIEW_CASE && !name.startsWith(process.env.REVIEW_CASE)) return
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = {
    customer: true,
    failure: false,
    pending: false,
    release: undefined,
    requests: [],
    section: "",
    admin: true,
    billingPending: false,
    billingRelease: undefined,
    clipboard: false,
    clipboardFailure: false,
    clipboardPending: false,
    clipboardRelease: undefined,
    clipboardWrites: [],
    keyRows: { wrk_first: [], wrk_second: [] },
    models: [],
    disabledModels: { wrk_first: [], wrk_second: [] },
    workspaceNames: { wrk_first: "First workspace", wrk_second: "Second workspace" },
    memberRows: {
      wrk_first: [{ id: "member_first", email: "first@example.invalid", role: "member", monthlyLimit: 10 }],
      wrk_second: [{ id: "member_second", email: "second@example.invalid", role: "member", monthlyLimit: 20 }],
    },
    providerRows: {
      wrk_first: [{ provider: "openai", credentialsDisplay: "fixture-first" }],
      wrk_second: [{ provider: "openai", credentialsDisplay: "fixture-second" }],
    },
    ...initial,
  }
  if (state.clipboard) {
    await page.exposeFunction("fixtureWriteClipboard", async (value) => {
      state.clipboardWrites.push(value)
      if (state.clipboardPending)
        await new Promise((resolve) => {
          state.clipboardRelease = resolve
        })
      if (state.clipboardFailure) throw new Error("Fixture clipboard denied")
    })
    // Browser capability boundary only; the production click handlers remain unchanged.
    await page.addInitScript((missing) => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: missing ? undefined : { writeText: (value) => window.fixtureWriteClipboard(value) },
      })
    }, state.clipboard === "missing")
  }
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== "127.0.0.1") return route.abort()
    if (!url.pathname.startsWith("/fixture/")) return route.continue()
    if (url.pathname === "/fixture/session") return route.fulfill({ json: { isAdmin: state.admin, isBeta: true } })
    if (url.pathname === "/fixture/getUsageInfo") return route.fulfill({ json: [] })
    if (url.pathname === "/fixture/listKeys")
      return route.fulfill({ json: state.keyRows[url.searchParams.get("workspace")] })
    if (url.pathname === "/fixture/listProviders")
      return route.fulfill({ json: state.providerRows[url.searchParams.get("workspace")] })
    if (url.pathname === "/fixture/getModelsInfo")
      return route.fulfill({
        json: { all: state.models, disabled: state.disabledModels[url.searchParams.get("workspace")] },
      })
    if (url.pathname === "/fixture/getWorkspaceInfo")
      return route.fulfill({
        json: { id: url.searchParams.get("workspace"), name: state.workspaceNames[url.searchParams.get("workspace")] },
      })
    if (url.pathname === "/fixture/listMembers")
      return route.fulfill({
        json: {
          actorID: "fixture_admin",
          actorRole: state.admin ? "admin" : "member",
          members: state.memberRows[url.searchParams.get("workspace")],
        },
      })
    if (url.pathname === "/fixture/billing") {
      if (state.billingPending)
        await new Promise((resolve) => {
          state.billingRelease = resolve
        })
      return route.fulfill({
        json: {
          balance: 1000000000,
          customerID: state.customer ? "cus_fixture" : null,
          reloadAmount: url.searchParams.get("workspace") === "wrk_first" ? 20 : 40,
          reloadAmountMin: 10,
          paymentMethodType: "card",
          paymentMethodLast4: "4242",
        },
      })
    }
    const fields =
      route.request().method() === "POST"
        ? Object.fromEntries(
            await new Request(route.request().url(), {
              method: "POST",
              headers: route.request().headers(),
              body: route.request().postDataBuffer(),
            }).formData(),
          )
        : undefined
    state.requests.push(fields ? { action: url.pathname, ...fields } : url.pathname + url.search)
    if (state.pending)
      await new Promise((resolve) => {
        state.release = resolve
      })
    if (state.failure === "transport") return route.fulfill({ status: 503, body: "unavailable" })
    if (state.failure === "returned") return route.fulfill({ json: { error: "Fixture operation denied" } })
    if (url.pathname === "/fixture/saveProvider") {
      const rows = state.providerRows[fields.workspaceID]
      const existing = rows.find((row) => row.provider === fields.provider)
      if (existing) existing.credentialsDisplay = "fixture-updated"
      if (!existing) rows.push({ provider: fields.provider, credentialsDisplay: "fixture-updated" })
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/removeProvider") {
      state.providerRows[fields.workspaceID] = state.providerRows[fields.workspaceID].filter(
        (row) => row.provider !== fields.provider,
      )
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/createKey") {
      state.keyRows[fields.workspaceID].push({
        id: "key_created",
        name: fields.name,
        keyDisplay: "fixture-created",
        email: "fixture@example.invalid",
      })
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/removeKey") {
      state.keyRows[fields.workspaceID] = state.keyRows[fields.workspaceID].filter((row) => row.id !== fields.id)
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/updateWorkspace") {
      state.workspaceNames[fields.workspaceID] = fields.name
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/updateModel") {
      state.disabledModels[fields.workspaceID] = state.disabledModels[fields.workspaceID].filter(
        (id) => id !== fields.model,
      )
      if (fields.enabled === "true") state.disabledModels[fields.workspaceID].push(fields.model)
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/inviteMember") {
      state.memberRows[fields.workspaceID].push({
        id: `member_created_${state.requests.length}`,
        email: fields.email,
        role: fields.role,
        monthlyLimit: Number(fields.limit) || null,
      })
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/updateMember") {
      const member = state.memberRows[fields.workspaceID].find((row) => row.id === fields.id)
      member.monthlyLimit = Number(fields.limit) || null
      member.role = fields.role
      return route.fulfill({ json: { data: true } })
    }
    if (url.pathname === "/fixture/removeMember") {
      state.memberRows[fields.workspaceID] = state.memberRows[fields.workspaceID].filter((row) => row.id !== fields.id)
      return route.fulfill({ json: { data: true } })
    }
    return route.fulfill({ json: { data: "/done" } })
  })
  try {
    await page.goto(`http://127.0.0.1:23107/wrk_first/${state.section}`)
    if (!state.section) await expect(page.locator('[data-slot="balance-value"]')).toHaveText("$10.00")
    await run(page, state)
    assert.deepEqual(errors, [])
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error), pageErrors: errors, requests: state.requests })
  } finally {
    state.release?.()
    state.billingRelease?.()
    state.clipboardRelease?.()
    await page.close()
  }
  console.log(results.at(-1))
}
try {
  for (const entry of ["checkout", "portal", "enable"])
    for (const failure of ["returned", "transport"])
      await check(
        `${entry} ${failure} failure is visible and retryable`,
        async (page, state) => {
          if (entry === "checkout") await page.getByRole("button", { name: "Add Balance", exact: true }).click()
          const button =
            entry === "checkout"
              ? page.getByRole("button", { name: "Add", exact: true })
              : entry === "portal"
                ? page.getByRole("button", { name: "Manage", exact: true })
                : page.locator('[data-slot="enable-billing-button"]')
          state.failure = failure
          await button.click()
          await expect(page.getByRole("alert")).toHaveText(
            failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
          )
          await expect(button).toBeEnabled()
          state.failure = false
          await button.click()
          await page.waitForURL("**/done")
        },
        { customer: entry !== "enable" },
      )
  for (const entry of ["checkout", "portal"])
    await check(`pending ${entry} cannot redirect another workspace`, async (page, state) => {
      if (entry === "checkout") await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      state.pending = true
      await page.getByRole("button", { name: entry === "checkout" ? "Add" : "Manage", exact: true }).click()
      await expect.poll(() => !!state.release).toBe(true)
      await page.getByRole("link", { name: "Second workspace" }).click()
      await page.waitForURL("**/wrk_second")
      await expect(page.getByRole("button", { name: "Add Balance", exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      await expect(page.getByRole("spinbutton")).toHaveValue("40")
      await page.getByRole("spinbutton").fill("60")
      const response = page.waitForResponse(`**/fixture/${entry}*`)
      state.release()
      await response
      // Let the action's resolved promise and potential location assignment settle.
      await page.waitForTimeout(100)
      assert.equal(new URL(page.url()).pathname, "/wrk_second")
      await expect(page.getByRole("spinbutton")).toHaveValue("60")
      await expect(page.getByRole("button", { name: "Add", exact: true })).toBeEnabled()
      await expect(page.getByRole("alert")).toHaveCount(0)
    })
  for (const amount of ["35.5", "9"])
    await check(`invalid amount ${amount} is rejected without silently changing it`, async (page, state) => {
      await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      await page.getByRole("spinbutton").fill(amount)
      await page.getByRole("button", { name: "Add", exact: true }).click()
      await expect(page.getByRole("spinbutton")).toHaveValue(amount)
      assert.deepEqual(state.requests, [])
      await page.getByRole("spinbutton").fill("35")
      await page.getByRole("button", { name: "Add", exact: true }).click()
      await page.waitForURL("**/done")
      assert.deepEqual(state.requests, ["/fixture/checkout?workspace=wrk_first&amount=35"])
    })
  for (const entry of ["checkout", "portal"])
    await check(`pending ${entry} cannot navigate after leaving billing`, async (page, state) => {
      if (entry === "checkout") await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      state.pending = true
      await page.getByRole("button", { name: entry === "checkout" ? "Add" : "Manage", exact: true }).click()
      await expect.poll(() => !!state.release).toBe(true)
      await page.getByRole("link", { name: "Leave billing" }).click()
      await page.waitForURL("**/outside")
      const response = page.waitForResponse(`**/fixture/${entry}*`)
      state.release()
      await response
      await page.waitForTimeout(100)
      assert.equal(new URL(page.url()).pathname, "/outside")
      await expect(page.getByText("Outside billing", { exact: true })).toBeVisible()
    })
  for (const failure of ["returned", "transport"])
    await check(`old workspace ${failure} error cannot affect a new checkout`, async (page, state) => {
      await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      state.pending = true
      state.failure = failure
      await page.getByRole("button", { name: "Add", exact: true }).click()
      await expect.poll(() => !!state.release).toBe(true)
      await page.getByRole("link", { name: "Second workspace" }).click()
      await page.waitForURL("**/wrk_second")
      await page.getByRole("button", { name: "Add Balance", exact: true }).click()
      await page.getByRole("spinbutton").fill("60")
      const response = page.waitForResponse("**/fixture/checkout*")
      state.release()
      await response
      await expect(page.getByRole("spinbutton")).toHaveValue("60")
      await expect(page.getByRole("alert")).toHaveCount(0)
      state.pending = false
      state.failure = false
      await page.getByRole("button", { name: "Add", exact: true }).click()
      await page.waitForURL("**/done")
      assert.deepEqual(state.requests, [
        "/fixture/checkout?workspace=wrk_first&amount=20",
        "/fixture/checkout?workspace=wrk_second&amount=60",
      ])
    })
  await check("cancelling a failed checkout clears errors and restores the saved default", async (page, state) => {
    await page.getByRole("button", { name: "Add Balance", exact: true }).click()
    await page.getByRole("spinbutton").fill("35")
    state.failure = "transport"
    await page.getByRole("button", { name: "Add", exact: true }).click()
    await expect(page.getByRole("alert")).toHaveText("Fixture connection failed")
    await page.getByRole("button", { name: "Cancel", exact: true }).click()
    await page.getByRole("button", { name: "Add Balance", exact: true }).click()
    await expect(page.getByRole("alert")).toHaveCount(0)
    await expect(page.getByRole("spinbutton")).toHaveValue("20")
    state.failure = false
    await page.getByRole("spinbutton").press("Enter")
    await page.waitForURL("**/done")
  })
  await check("pending checkout retains its submitted amount and prevents a duplicate request", async (page, state) => {
    await page.getByRole("button", { name: "Add Balance", exact: true }).click()
    await page.getByRole("spinbutton").fill("35")
    state.pending = true
    state.failure = "returned"
    await page.getByRole("button", { name: "Add", exact: true }).click()
    await expect.poll(() => !!state.release).toBe(true)
    await expect(page.getByRole("spinbutton")).toBeDisabled()
    await expect(page.locator('[data-slot="form-actions"] [type="submit"]')).toBeDisabled()
    assert.deepEqual(state.requests, ["/fixture/checkout?workspace=wrk_first&amount=35"])
    state.release()
    await expect(page.getByRole("alert")).toHaveText("Fixture operation denied")
    await expect(page.getByRole("spinbutton")).toBeEnabled()
    await expect(page.getByRole("spinbutton")).toHaveValue("35")
  })
  for (const failure of ["returned", "transport"])
    await check(
      `home checkout ${failure} failure is visible and retryable`,
      async (page, state) => {
        state.failure = failure
        const button = page.locator('[data-slot="billing-info"] button')
        await button.click()
        await expect(page.getByRole("alert")).toHaveText(
          failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
        )
        await expect(button).toBeEnabled()
        state.failure = false
        await button.click()
        await page.waitForURL("**/done")
      },
      { section: "home", customer: false },
    )
  for (const destination of ["Second workspace", "Leave billing"])
    await check(
      `home checkout cannot redirect after ${destination}`,
      async (page, state) => {
        state.pending = true
        await page.locator('[data-slot="billing-info"] button').click()
        await expect.poll(() => !!state.release).toBe(true)
        await page.getByRole("link", { name: destination }).click()
        const target = destination === "Second workspace" ? "/wrk_second/home" : "/outside"
        await page.waitForURL(`**${target}`)
        const response = page.waitForResponse("**/fixture/checkout*")
        state.release()
        await response
        await page.waitForTimeout(100)
        assert.equal(new URL(page.url()).pathname, target)
        if (destination === "Second workspace")
          await expect(page.locator('[data-slot="billing-info"] button')).toBeEnabled()
      },
      { section: "home", customer: false },
    )
  await check(
    "home checkout waits for billing information",
    async (page, state) => {
      await expect.poll(() => !!state.billingRelease).toBe(true)
      const button = page.locator('[data-slot="billing-info"] button')
      await expect(button).toBeVisible()
      await expect(button).toBeDisabled()
      assert.deepEqual(state.requests, [])
      state.billingPending = false
      state.billingRelease()
      await expect(button).toBeEnabled()
      await button.click()
      await page.waitForURL("**/done")
      assert.deepEqual(state.requests, ["/fixture/checkout?workspace=wrk_first&amount=20"])
    },
    { section: "home", customer: false, billingPending: true },
  )
  await check(
    "home checkout is unavailable to ordinary members",
    async (page, state) => {
      await expect(page.getByRole("heading", { name: "Models", exact: true })).toBeVisible()
      await expect(page.locator('[data-slot="billing-info"]')).toHaveCount(0)
      assert.deepEqual(state.requests, [])
    },
    { section: "home", customer: false, admin: false },
  )
  for (const action of ["save", "remove"])
    for (const failure of ["returned", "transport"])
      await check(
        `workspace provider ${action} ${failure} failure stays visible and retryable`,
        async (page, state) => {
          const row = page
            .locator('[data-slot="provider-row"]')
            .filter({ has: page.getByText("OpenAI", { exact: true }) })
          if (action === "save") {
            await row.getByRole("button", { name: "Edit", exact: true }).click()
            await row.locator('[name="credentials"]').fill("fixture-only-credential")
          }
          const button = row.getByRole("button", { name: action === "save" ? "Save" : "Delete", exact: true })
          await row.hover()
          state.failure = failure
          await button.click()
          await expect(row.locator('[data-slot="form-error"]')).toHaveText(
            failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
          )
          await expect(button).toBeEnabled()
          state.failure = false
          await button.click()
          if (action === "save") await expect(row.locator('[data-slot="provider-key"]')).toHaveText("fixture-updated")
          if (action === "remove")
            await expect(row.getByRole("button", { name: "Configure", exact: true })).toBeVisible()
        },
        { section: "home" },
      )
  await check(
    "workspace provider editing does not follow a workspace switch",
    async (page, state) => {
      const row = page.locator('[data-slot="provider-row"]').filter({ has: page.getByText("OpenAI", { exact: true }) })
      await row.getByRole("button", { name: "Edit", exact: true }).click()
      await row.locator('[name="credentials"]').fill("fixture-only-credential")
      await page.getByRole("link", { name: "Second workspace" }).click()
      await page.waitForURL("**/wrk_second/home")
      await expect(row.locator('[name="credentials"]')).toHaveCount(0)
      await expect(row.locator('[data-slot="provider-key"]')).toHaveText("fixture-second")
      assert.deepEqual(state.requests, [])
    },
    { section: "home" },
  )
  for (const failure of [false, "returned", "transport"])
    await check(
      `workspace provider old ${failure || "success"} cannot close or change a new edit`,
      async (page, state) => {
        const row = page
          .locator('[data-slot="provider-row"]')
          .filter({ has: page.getByText("OpenAI", { exact: true }) })
        await row.getByRole("button", { name: "Edit", exact: true }).click()
        await row.locator('[name="credentials"]').fill("fixture-first-credential")
        state.failure = failure
        state.pending = true
        await row.getByRole("button", { name: "Save", exact: true }).click()
        await expect.poll(() => !!state.release).toBe(true)
        await page.getByRole("link", { name: "Second workspace" }).click()
        await page.waitForURL("**/wrk_second/home")
        await row.getByRole("button", { name: "Edit", exact: true }).click()
        await row.locator('[name="credentials"]').fill("fixture-second-credential")
        await expect(row.getByRole("button", { name: "Save", exact: true })).toBeEnabled()
        const response = page.waitForResponse("**/fixture/saveProvider")
        state.release()
        await response
        await expect(row.locator('[name="credentials"]')).toHaveValue("fixture-second-credential")
        await expect(row.locator('[data-slot="form-error"]')).toHaveCount(0)
        state.pending = false
        state.failure = false
        await row.getByRole("button", { name: "Save", exact: true }).click()
        await expect(row.locator('[data-slot="provider-key"]')).toHaveText("fixture-updated")
        assert.equal(state.requests[1].workspaceID, "wrk_second")
        assert.equal(state.requests[1].credentials, "fixture-second-credential")
      },
      { section: "home" },
    )
  for (const failure of ["returned", "transport"])
    await check(
      `workspace key create ${failure} failure is visible and retryable`,
      async (page, state) => {
        await page.getByRole("button", { name: "Create API Key", exact: true }).click()
        await page.locator('[name="name"]').fill("Fixture key")
        state.failure = failure
        await page.getByRole("button", { name: "Create", exact: true }).click()
        await expect(page.locator('[data-slot="form-error"]')).toHaveText(
          failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
        )
        await expect(page.getByRole("button", { name: "Create", exact: true })).toBeEnabled()
        state.failure = false
        await page.getByRole("button", { name: "Create", exact: true }).click()
        await expect(page.locator('[name="name"]')).toHaveCount(0)
        await expect(page.locator('[data-slot="key-name"]')).toHaveText("Fixture key")
      },
      { section: "keys" },
    )
  for (const failure of ["returned", "transport"])
    await check(
      `workspace key delete ${failure} failure is visible and retryable`,
      async (page, state) => {
        state.failure = failure
        await page.locator('[data-slot="api-keys-table-element"] tbody tr').hover()
        await page.getByRole("button", { name: "Delete", exact: true }).click()
        await expect(page.locator('[data-slot="form-error"]')).toHaveText(
          failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
        )
        await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeEnabled()
        state.failure = false
        await page.getByRole("button", { name: "Delete", exact: true }).click()
        await expect(page.locator('[data-slot="key-name"]')).toHaveCount(0)
      },
      {
        section: "keys",
        keyRows: {
          wrk_first: [
            { id: "key_first", name: "Fixture first", keyDisplay: "fixture-first", email: "fixture@example.invalid" },
          ],
          wrk_second: [],
        },
      },
    )
  await check(
    "workspace key creation form does not follow workspace changes",
    async (page, state) => {
      await page.getByRole("button", { name: "Create API Key", exact: true }).click()
      await page.locator('[name="name"]').fill("First key")
      await page.getByRole("link", { name: "Second workspace" }).click()
      await page.waitForURL("**/wrk_second/keys")
      await expect(page.locator('[name="name"]')).toHaveCount(0)
      assert.deepEqual(state.requests, [])
    },
    { section: "keys" },
  )
  await check(
    "workspace key old success cannot close a new creation form",
    async (page, state) => {
      await page.getByRole("button", { name: "Create API Key", exact: true }).click()
      await page.locator('[name="name"]').fill("First key")
      state.pending = true
      await page.getByRole("button", { name: "Create", exact: true }).click()
      await expect.poll(() => !!state.release).toBe(true)
      await page.getByRole("link", { name: "Second workspace" }).click()
      await page.waitForURL("**/wrk_second/keys")
      await page.getByRole("button", { name: "Create API Key", exact: true }).click()
      await page.locator('[name="name"]').fill("Second key")
      await expect(page.getByRole("button", { name: "Create", exact: true })).toBeEnabled()
      const response = page.waitForResponse("**/fixture/createKey")
      state.release()
      await response
      await expect(page.locator('[name="name"]')).toHaveValue("Second key")
      state.pending = false
      await page.getByRole("button", { name: "Create", exact: true }).click()
      await expect(page.locator('[data-slot="key-name"]')).toHaveText("Second key")
      assert.equal(state.requests[1].workspaceID, "wrk_second")
    },
    { section: "keys" },
  )
  await check(
    "workspace key deletion prevents a repeated submission",
    async (page, state) => {
      state.pending = true
      await page.locator('[data-slot="api-keys-table-element"] tbody tr').hover()
      await page.getByRole("button", { name: "Delete", exact: true }).click()
      await expect.poll(() => !!state.release).toBe(true)
      await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeDisabled()
      assert.equal(state.requests.length, 1)
      state.release()
      await expect(page.locator('[data-slot="key-name"]')).toHaveCount(0)
    },
    {
      section: "keys",
      keyRows: {
        wrk_first: [
          { id: "key_first", name: "Fixture first", keyDisplay: "fixture-first", email: "fixture@example.invalid" },
        ],
        wrk_second: [],
      },
    },
  )
  for (const failure of ["returned", "transport"])
    await check(
      `models ${failure} failure preserves confirmed status and permits retry`,
      async (page, state) => {
        const row = page.locator('[data-slot="model-row"]')
        const input = row.locator('input[type="checkbox"]')
        await expect(input).toBeChecked()
        state.failure = failure
        await row.locator('[data-slot="model-toggle-label"]').click()
        await expect(row.getByRole("alert")).toHaveText(
          failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
        )
        await expect(input).toBeChecked()
        await expect(input).toBeEnabled()
        state.failure = false
        await row.locator('[data-slot="model-toggle-label"]').click()
        await expect(input).not.toBeChecked()
        assert.equal(state.requests.length, 2)
        assert.equal(state.requests[1].enabled, "true")
      },
      { section: "home", models: [{ id: "gpt-fixture", name: "Fixture GPT" }] },
    )
  await check(
    "models pending toggle preserves confirmed status and prevents duplicates",
    async (page, state) => {
      const row = page.locator('[data-slot="model-row"]')
      const input = row.locator('input[type="checkbox"]')
      state.pending = true
      await row.locator('[data-slot="model-toggle-label"]').click()
      await expect.poll(() => !!state.release).toBe(true)
      await expect(input).toBeDisabled()
      await expect(input).toBeChecked()
      // Send the native pointer click even though Playwright sees the associated control is disabled.
      await row.locator('[data-slot="model-toggle-label"]').click({ force: true })
      assert.equal(state.requests.length, 1)
      state.release()
      await expect(input).not.toBeChecked()
      await expect(input).toBeEnabled()
      state.pending = false
      await row.locator('[data-slot="model-toggle-label"]').click()
      await expect(input).toBeChecked()
      assert.equal(state.requests[1].enabled, "false")
    },
    { section: "home", models: [{ id: "gpt-fixture", name: "Fixture GPT" }] },
  )
  for (const failure of [false, "returned", "transport"])
    await check(
      `models old ${failure || "success"} stays with its original workspace`,
      async (page, state) => {
        const row = page.locator('[data-slot="model-row"]')
        state.pending = true
        state.failure = failure
        await row.locator('[data-slot="model-toggle-label"]').click()
        await expect.poll(() => !!state.release).toBe(true)
        await page.getByRole("link", { name: "Second workspace" }).click()
        await page.waitForURL("**/wrk_second/home")
        const response = page.waitForResponse("**/fixture/updateModel")
        state.release()
        await response
        await page.waitForTimeout(100)
        await expect(row.locator('input[type="checkbox"]')).toBeChecked()
        await expect(row.locator('input[type="checkbox"]')).toBeEnabled()
        await expect(row.getByRole("alert")).toHaveCount(0)
        assert.equal(state.requests[0].workspaceID, "wrk_first")
      },
      { section: "home", models: [{ id: "gpt-fixture", name: "Fixture GPT" }] },
    )
  await check(
    "models toggle has an accessible model name and remains disabled for members",
    async (page, state) => {
      const input = page.getByRole("checkbox", { name: "Fixture GPT", exact: true })
      await expect(input).toHaveCount(1)
      await expect(input).toBeDisabled()
      await page.locator('[data-slot="model-toggle-label"]').click({ force: true })
      assert.deepEqual(state.requests, [])
    },
    { section: "home", models: [{ id: "gpt-fixture", name: "Fixture GPT" }], admin: false },
  )
  for (const section of ["settings", "members"]) {
    const field = section === "settings" ? "name" : "email"
    const open = section === "settings" ? "Edit" : "Invite Member"
    const submit = section === "settings" ? "Save" : "Invite Member"
    const first = section === "settings" ? "Updated first" : "first-invite@example.invalid"
    const second = section === "settings" ? "Updated second" : "second-invite@example.invalid"
    const endpoint = section === "settings" ? "updateWorkspace" : "inviteMember"
    for (const failure of ["returned", "transport"])
      await check(
        `administration ${section} ${failure} failure is visible and retryable`,
        async (page, state) => {
          await page.getByRole("button", { name: open, exact: true }).click()
          await page.locator(`[name="${field}"]`).fill(first)
          state.failure = failure
          const button = page.locator('[data-slot="create-form"]').getByRole("button", { name: submit, exact: true })
          await button.click()
          await expect(page.locator('[data-slot="form-error"]')).toHaveText(
            failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
          )
          await expect(button).toBeEnabled()
          state.failure = false
          await button.click()
          await expect(page.locator(`[name="${field}"]`)).toHaveCount(0)
          await expect(page.getByText(first, { exact: true })).toBeVisible()
        },
        { section },
      )
    await check(
      `administration ${section} unsent input is reset on workspace change`,
      async (page, state) => {
        await page.getByRole("button", { name: open, exact: true }).click()
        await page.locator(`[name="${field}"]`).fill(first)
        await page.getByRole("link", { name: "Second workspace" }).click()
        await page.waitForURL(`**/wrk_second/${section}`)
        await expect(page.locator(`[name="${field}"]`)).toHaveCount(0)
        assert.deepEqual(state.requests, [])
      },
      { section },
    )
    for (const failure of [false, "returned", "transport"])
      await check(
        `administration ${section} old ${failure || "success"} does not affect another workspace`,
        async (page, state) => {
          await page.getByRole("button", { name: open, exact: true }).click()
          await page.locator(`[name="${field}"]`).fill(first)
          state.failure = failure
          state.pending = true
          await page.locator('[data-slot="create-form"]').getByRole("button", { name: submit, exact: true }).click()
          await expect.poll(() => !!state.release).toBe(true)
          await page.getByRole("link", { name: "Second workspace" }).click()
          await page.waitForURL(`**/wrk_second/${section}`)
          await expect(page.locator(`[name="${field}"]`)).toHaveCount(0)
          await page.getByRole("button", { name: open, exact: true }).click()
          await page.locator(`[name="${field}"]`).fill(second)
          const response = page.waitForResponse(`**/fixture/${endpoint}`)
          state.release()
          await response
          await page.waitForTimeout(100)
          await expect(page.locator(`[name="${field}"]`)).toHaveValue(second)
          await expect(page.locator('[data-slot="form-error"]')).toHaveCount(0)
          state.failure = false
          state.pending = false
          await page.locator('[data-slot="create-form"]').getByRole("button", { name: submit, exact: true }).click()
          await expect(page.getByText(second, { exact: true })).toBeVisible()
          assert.equal(state.requests[1].workspaceID, "wrk_second")
          assert.equal(state.requests[1][field], second)
        },
        { section },
      )
  }
  for (const action of ["edit", "delete"])
    for (const failure of ["returned", "transport"])
      await check(
        `administration member ${action} ${failure} failure remains visible and retryable`,
        async (page, state) => {
          const row = page.locator('[data-slot="members-table-element"] tbody tr').first()
          await row.hover()
          if (action === "edit") {
            await row.getByRole("button", { name: "Edit", exact: true }).click()
            await row.locator('[data-slot="member-usage"] input').fill("30")
          }
          const button = row.getByRole("button", { name: action === "edit" ? "Save" : "Delete", exact: true })
          state.failure = failure
          await button.click()
          await expect(row.locator('[data-slot="form-error"]')).toHaveText(
            failure === "returned" ? "Fixture operation denied" : "Fixture connection failed",
          )
          await expect(button).toBeEnabled()
          state.failure = false
          await button.click()
          if (action === "edit") await expect(row.locator('[data-slot="member-usage"]')).toHaveText("$0.00 / $30")
          if (action === "delete") await expect(row).toHaveCount(0)
        },
        { section: "members" },
      )
  await check(
    "administration member deletion prevents repeated submission",
    async (page, state) => {
      const row = page.locator('[data-slot="members-table-element"] tbody tr').first()
      await row.hover()
      state.pending = true
      const button = row.getByRole("button", { name: "Delete", exact: true })
      await button.click()
      await expect.poll(() => !!state.release).toBe(true)
      await expect(button).toBeDisabled()
      assert.equal(state.requests.length, 1)
      state.release()
      await expect(row).toHaveCount(0)
    },
    { section: "members" },
  )
  await check(
    "administration ordinary members have no invitation or row mutation buttons",
    async (page, state) => {
      await expect(page.locator('[data-slot="member-email"]')).toHaveText("first@example.invalid")
      await expect(page.getByRole("button", { name: /^(Invite Member|Edit|Delete)$/ })).toHaveCount(0)
      assert.deepEqual(state.requests, [])
    },
    { section: "members", admin: false },
  )
  for (const section of ["home", "keys"]) {
    const initial = {
      section,
      clipboard: true,
      keyRows: {
        wrk_first: [
          {
            id: "key_first",
            name: "First key",
            key: "fixture-first-key-only",
            keyDisplay: "fixture-first",
            email: "fixture@example.invalid",
          },
        ],
        wrk_second: [
          {
            id: "key_second",
            name: "Second key",
            key: "fixture-second-key-only",
            keyDisplay: "fixture-second",
            email: "fixture@example.invalid",
          },
        ],
      },
    }
    await check(
      `clipboard ${section} rejected write remains retryable without an unhandled error`,
      async (page, state) => {
        const button = page.getByTitle("Copy API key", { exact: true })
        state.clipboardFailure = true
        await button.click()
        await expect.poll(() => state.clipboardWrites.length).toBe(1)
        await page.waitForTimeout(100)
        await expect(button).toBeEnabled()
        state.clipboardFailure = false
        await button.click()
        await expect(button).toBeDisabled()
        assert.deepEqual(state.clipboardWrites, ["fixture-first-key-only", "fixture-first-key-only"])
        await expect(button).toBeEnabled()
      },
      initial,
    )
    await check(
      `clipboard ${section} missing browser API does not throw`,
      async (page) => {
        const button = page.getByTitle("Copy API key", { exact: true })
        await button.click()
        await page.waitForTimeout(100)
        await expect(button).toBeEnabled()
      },
      { ...initial, clipboard: "missing" },
    )
    for (const pending of [false, true])
      await check(
        `clipboard ${section} ${pending ? "pending" : "completed"} copy does not mark another workspace copied`,
        async (page, state) => {
          const button = page.getByTitle("Copy API key", { exact: true })
          state.clipboardPending = pending
          await button.click()
          await expect.poll(() => state.clipboardWrites.length).toBe(1)
          if (!pending) await expect(button).toBeDisabled()
          await page.getByRole("link", { name: "Second workspace" }).click()
          await page.waitForURL(`**/wrk_second/${section}`)
          await expect(page.locator('[data-slot="key-value"]').first()).toContainText("fixture-")
          if (pending) {
            await expect.poll(() => !!state.clipboardRelease).toBe(true)
            state.clipboardRelease()
          }
          await page.waitForTimeout(100)
          assert.equal(await button.isEnabled(), true)
          state.clipboardPending = false
          await button.click()
          await expect(button).toBeDisabled()
          assert.deepEqual(state.clipboardWrites, ["fixture-first-key-only", "fixture-second-key-only"])
        },
        initial,
      )
  }
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
}
if (process.env.REVIEW_RESULT_PATH) await writeFile(process.env.REVIEW_RESULT_PATH, JSON.stringify(results, null, 2))
if (results.some((result) => result.status === "fail")) process.exitCode = 1
