import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

test("Web retains explicitly configured deprecated models and shows the connected backend version", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
    provider: {
      ...fixture.provider,
      connected: [...fixture.provider.connected, "deepseek"],
      all: [
        ...fixture.provider.all,
        {
          id: "deepseek",
          name: "DeepSeek",
          source: "config",
          env: [],
          options: {},
          models: {
            "deepseek-v4-flash": {
              id: "deepseek-v4-flash",
              name: "DeepSeek V4 Flash",
              status: "deprecated",
              release_date: "2020-01-01",
              limit: { context: 128000 },
            },
          },
        },
      ],
    },
  })
  await page.route(
    (url) => url.pathname === "/global/health",
    (route) => route.fulfill({ json: { healthy: true, version: "0.0.0-test-backend" } }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  const footer = page.locator(".settings-v2-nav-footer")
  await expect(footer).toContainText("Stodex")
  await expect(footer).not.toContainText("Desktop")
  await expect(footer).toContainText("v0.0.0-test-backend")
  await page.getByRole("tab", { name: "Models", exact: true }).click()
  const provider = page.locator('[data-component="settings-models-provider"]').filter({ hasText: "DeepSeek" })
  await expect(provider.getByText("DeepSeek V4 Flash", { exact: true }).first()).toBeVisible()
  await expect(provider.locator("input")).toBeChecked()
  await provider.locator('[data-slot="switch-control"]').click()
  await expect(provider.locator("input")).not.toBeChecked()
  await provider.locator('[data-slot="switch-control"]').click()
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click()
  await expect(page.getByText("DeepSeek V4 Flash", { exact: true }).first()).toBeVisible()
})
