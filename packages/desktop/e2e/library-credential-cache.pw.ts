import { _electron, expect, test } from "@playwright/test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native settings save a fake credential without persisting it in the HTTP cache", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  const project = resolve(root, "project")
  const home = resolve(root, "home")
  await Promise.all([desktop, project, home].map((directory) => mkdir(directory, { recursive: true })))
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-credential-cache"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const credential = "fictional-native-editor-cache-credential-regression"
  const provider = "cache-qa"
  const model = "cache-writer"
  const isolatedEnvironment = { ...process.env }
  delete isolatedEnvironment.STODEX_CONFIG
  delete isolatedEnvironment.STODEX_CONFIG_DIR
  delete isolatedEnvironment.STODEX_CONFIG_CONTENT
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    cwd: project,
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: {
      ...isolatedEnvironment,
      STODEX_TEST_HOME: home, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1",
    },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setContentSize(1460, 940)
      window.emit("focus")
    })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const observed = await page.evaluate(async (fixture) => {
      const headers = { authorization: fixture.authorization, "x-stodex-directory": fixture.project }
      const update = await fetch(fixture.url + "/global/config", {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          enabled_providers: [fixture.provider],
          model: `${fixture.provider}/${fixture.model}`,
          models: [{
            providerName: fixture.provider, catalogProvider: "openai", model: fixture.model, apiFormat: "openai_chat",
            baseUrl: "http://127.0.0.1:9/v1", apiKey: fixture.credential,
          }],
        }),
      })
      const saved = await fetch(fixture.url + "/global/config", { headers })
      const config = await fetch(fixture.url + "/config", { headers })
      const catalog = await fetch(fixture.url + "/provider", { headers })
      const models = await fetch(fixture.url + "/api/model", { headers })
      return {
        statuses: [update, saved, config, catalog, models].map((entry) => entry.status),
        controls: [update, saved, config, catalog, models].map((entry) => entry.headers.get("cache-control")),
        hasEditableCredential: [(await saved.text()).includes(fixture.credential), (await config.text()).includes(fixture.credential)],
        publicCatalogExposesCredentials: [(await catalog.text()).includes(fixture.credential), (await models.text()).includes(fixture.credential)],
      }
    }, { url: server.url, authorization, project, provider, model, credential })
    expect(observed).toEqual({
      statuses: [200, 200, 200, 200, 200],
      controls: ["no-store", "no-store", "no-store", "no-store", "no-store"],
      hasEditableCredential: [true, true],
      publicCatalogExposesCredentials: [false, false],
    })

    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const title = "模型缓存验收页"
    const body = "此页只用于查看虚构模型。"
    const saved = await request.put(`${server.url}/web/workbench/item`, {
      headers: { authorization, "x-stodex-directory": directory },
      data: { title, description: "", data: { kind: "page", content: body } },
    })
    expect(saved.ok()).toBe(true)
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    await page.locator('[data-action="activity-library"]').click()
    const main = page.locator('.wb-page[data-page="library"] .wb-main')
    await main.getByRole("button", { name: title, exact: true }).click()
    const editor = main.locator(".wb-page-content")
    await editor.getByText(body, { exact: true }).click()
    await editor.press("Control+End")
    await editor.press("Enter")
    await editor.press("/")
    await main.getByRole("menuitem", { name: "用 AI 生成", exact: true }).click()
    const generate = editor.getByRole("region", { name: "用 AI 生成", exact: true })
    await generate.getByRole("button", { name: "选择模型", exact: true }).click()
    const choice = page.locator(`[role="menuitemradio"][data-option-key="${provider}:${model}"]`)
    const label = (await choice.locator(".truncate").first().innerText()).trim()
    await choice.click()
    await expect(generate.getByRole("button", { name: "选择模型", exact: true })).toContainText(label)
  } finally {
    await app.close()
  }

  const cache = resolve(root, "session", "Cache", "Cache_Data")
  const entries = (await readdir(cache, { withFileTypes: true })).filter((entry) => entry.isFile())
  expect(entries.length).toBeGreaterThan(0)
  for (const entry of entries) {
    const content = await readFile(resolve(cache, entry.name))
    expect(content.includes(Buffer.from(credential))).toBe(false)
  }
})
