import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test } from "@playwright/test"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"

const client = createStodexClient({
  headers: realServerHeaders(),
  baseUrl: process.env.STODEX_CAPABILITIES_SERVER ?? "http://127.0.0.1:4096",
  directory: process.env.STODEX_CAPABILITIES_DIRECTORY ?? "",
})
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })

test.describe("Real session status and recorded cost", () => {
  test.skip(
    process.env.STODEX_CAPABILITIES_E2E !== "1",
    "Requires an explicitly selected production host and workspace",
  )
  test.setTimeout(120_000)
  for (const action of ["Enter", "Send"] as const)
    test(`/${action} persists real cost across reload and displays target status`, async ({ page }) => {
      const session = (await client.session.create({ title: `Status and cost ${action} audit` }, options())).data
      expect(session.directory.replaceAll("\\", "/")).toBe(
        process.env.STODEX_CAPABILITIES_DIRECTORY!.replaceAll("\\", "/"),
      )
      const version = (await client.global.health(options())).data.version
      await page.goto(`/server/${base64Encode(test.info().project.use.baseURL!)}/session/${session.id}`)
      const input = page.locator('[data-component="prompt-input"]')
      await expect(input).toBeVisible()
      const prompts: string[] = []
      page.on("request", (request) => {
        if (request.method() === "POST" && /\/(prompt|prompt_async|resume)$/.test(new URL(request.url()).pathname))
          prompts.push(request.url())
      })
      await input.fill("/cost")
      const response = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/session/${session.id}/command` &&
          response.request().method() === "POST",
      )
      if (action === "Enter") await input.press("Enter")
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      expect((await response).status()).toBe(200)
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("No model usage recorded")
      const messages = (await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data.data
      expect(messages).toHaveLength(2)
      expect(
        messages.every(
          (message) =>
            message.type === "synthetic" &&
            message.metadata?.modelVisible === false &&
            message.metadata?.localCommandOutput === true,
        ),
      ).toBe(true)
      await page.reload()
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("No model usage recorded")
      expect((await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data.data).toEqual(
        messages,
      )
      await input.fill("/status")
      if (action === "Enter") await input.press("Enter")
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      const status = page.locator('[data-component="web-status"]')
      await expect(status).toBeVisible()
      await expect(status).toContainText(version)
      await expect(status).toContainText(session.id)
      await expect(status).toContainText(session.directory)
      await page.keyboard.press("Escape")
      await expect(status).toHaveCount(0)
      expect(prompts).toEqual([])
    })
})
