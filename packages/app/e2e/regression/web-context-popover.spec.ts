import { expect, test } from "@playwright/test"
import type { ContextData } from "@stodex-ai/schema/context-report"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
})

const report: ContextData = {
  categories: [
    { name: "System prompt", tokens: 7200, color: "promptBorder" },
    { name: "System tools", tokens: 25800, color: "inactive" },
    { name: "Messages", tokens: 168500, color: "purple_FOR_SUBAGENTS_ONLY" },
    { name: "Skills", tokens: 2400, color: "warning" },
    { name: "MCP tools (deferred)", tokens: 40000, color: "inactive", isDeferred: true },
    { name: "Free space", tokens: 396100, color: "promptBorder" },
  ],
  totalTokens: 203900,
  maxTokens: 600000,
  rawMaxTokens: 600000,
  percentage: 34,
  model: "Context fixture",
  gridRows: [],
  agents: [],
  memoryFiles: [],
  mcpTools: [],
  isAutoCompactEnabled: true,
  apiUsage: { input_tokens: 203900, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
}
for (const width of [1440, 390])
  for (const colorScheme of ["light", "dark"] as const) {
    test(`context circle opens the reference popover at ${width}px in ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme })
      await mockStodexServer(page, {
        sessions: [session()],
        directory: session().directory,
        project: fixture.project,
        provider: fixture.provider,
        pageMessages: () => ({ items: [] }),
      })
      const loaded = Promise.withResolvers<void>()
      const requests: string[] = []
      await page.route(/\/web\/session\/context(?:\?.*)?$/, async (route) => {
        requests.push(route.request().url())
        await loaded.promise
        await route.fulfill({ json: report })
      })
      await page.addInitScript(() =>
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })),
      )
      try {
        await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
        const button = page.getByRole("button", { name: "查看上下文用量", exact: true })
        await expect(button).toBeVisible()
        expect(requests).toEqual([])
        await button.click()
        const popup = page.locator(".web-context-popover")
        await expect(popup.getByRole("status")).toBeVisible()
        loaded.resolve()
        await expect(popup).toContainText("34.0%")
        await expect(popup).toContainText("203.9k / 600k")
        await expect(popup.locator("dt")).toHaveText([
          "系统提示词",
          "工具及子智能体",
          "对话消息",
          "连接器及 MCP",
          "技能",
        ])
        await expect(popup.locator("dd")).toHaveText(["1.2%", "4.3%", "28.1%", "0.0%", "0.4%"])
        expect(new URL(requests[0]).searchParams.get("sessionID")).toBe(sessionID)
        await expect(popup).toBeInViewport()
        expect(await popup.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
        await expect(popup.getByRole("slider")).toHaveCount(0)
        await popup.screenshot({ path: test.info().outputPath(`context-${width}-${colorScheme}.png`) })
        await popup.locator('[data-slot="popover-close-button"]').click()
        await expect(popup).toBeHidden()
        await expect(button).toBeFocused()
        await button.click()
        await expect(popup).toContainText("34.0%")
        const editor = page.locator('[data-component="prompt-input"]')
        await editor.click()
        await expect(popup).toBeHidden()
        await editor.pressSequentially("still editable")
        await expect(editor).toHaveText("still editable")
      } finally {
        loaded.resolve()
      }
    })
  }

test("a failed context report stays dismissible and never shows invented percentages", async ({ page }) => {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 500, json: { message: "Report unavailable" } }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.getByRole("button", { name: "View context usage", exact: true }).click()
  const popup = page.locator(".web-context-popover")
  await expect(popup.getByRole("alert")).toBeVisible()
  await expect(popup.locator(".web-context-categories")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(popup).toBeHidden()
})

test("a late context response cannot cross into another conversation", async ({ page }) => {
  const other = session({ id: "ses_context_popover_other", title: "Other context session" })
  const held = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions: [session(), other],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/web\/session\/context(?:\?.*)?$/, async (route) => {
    const id = new URL(route.request().url()).searchParams.get("sessionID")
    if (id === sessionID) await held.promise
    await route.fulfill({ json: { ...report, totalTokens: id === sessionID ? 203900 : 60000 } }).catch(() => {})
  })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const trigger = page.getByRole("button", { name: "View context usage", exact: true })
    await trigger.click()
    await expect(page.locator(".web-context-loading")).toBeVisible()
    await page.locator(`.web-history-recent [data-session-id="${other.id}"]`).click()
    await expect(page).toHaveURL(new RegExp(`${other.id}$`))
    held.resolve()
    await expect(page.locator(".web-context-popover")).toBeHidden()
    await trigger.click()
    await expect(page.locator(".web-context-total")).toContainText("10.0%")
    await expect(page.locator(".web-context-total")).not.toContainText("203.9k")
  } finally {
    held.resolve()
  }
})
