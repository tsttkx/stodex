import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test } from "@playwright/test"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"

const enabled = process.env.STODEX_CAPABILITIES_E2E === "1"
const directory = process.env.STODEX_CAPABILITIES_DIRECTORY ?? ""
const client = createStodexClient({
  headers: realServerHeaders(),
  baseUrl: process.env.STODEX_CAPABILITIES_SERVER ?? "http://127.0.0.1:4096",
  directory,
})
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })

test.describe("Real local Web skills and MCP", () => {
  test.skip(!enabled, "Requires an explicitly selected running production host and test directory")
  test.setTimeout(120_000)

  for (const command of ["skill", "doctor", "reload-plugins"]) {
    test(`/${command} works before the real model catalog arrives`, async ({ page }) => {
      const session = (await client.session.create({ title: `Web early /${command} audit` }, options())).data!
      const catalog = Promise.withResolvers<void>()
      const held: string[] = []
      const writes: string[] = []
      await page.route(/\/(?:agent|provider)(?:\?.*)?$/, async (route) => {
        held.push(new URL(route.request().url()).pathname)
        await catalog.promise
        await route.continue()
      })
      page.on("request", (request) => {
        if (request.method() === "POST") writes.push(new URL(request.url()).pathname)
      })
      try {
        await page.goto(`/server/${base64Encode(test.info().project.use.baseURL!)}/session/${session.id}`)
        const editor = page.locator('[data-component="prompt-input"]')
        await expect(editor).toBeVisible()
        await editor.fill(`/${command}`)
        const response = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === `/session/${session.id}/command` &&
            response.request().method() === "POST",
        )
        await page.locator('[data-action="prompt-submit"]').click()
        expect((await response).status()).toBe(200)
        expect(held.length).toBeGreaterThan(0)
        await expect
          .poll(
            async () =>
              (await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data?.data.length,
          )
          .toBe(2)
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(`/${command}`)
        await expect(editor).toBeEmpty()
        expect(writes.some((path) => /\/(prompt|prompt_async|resume)$/.test(path))).toBe(false)
        const messages = (await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data!
          .data
        expect(
          messages.every((message) => message.type === "synthetic" && message.metadata?.localCommandOutput === true),
        ).toBe(true)
        if (command === "skill") {
          await editor.fill("Keep this unsent draft while the catalog loads")
          await expect(page.locator('[data-action="prompt-submit"]')).toBeDisabled()
          await editor.press("Enter")
          await expect(page.locator('.web-loading .web-loading-ring').first()).toBeVisible()
          await expect(editor).toHaveText("Keep this unsent draft while the catalog loads")
          expect(writes.some((path) => /\/(prompt|prompt_async|resume)$/.test(path))).toBe(false)
          catalog.resolve()
          await page.unrouteAll({ behavior: "wait" })
          await expect(editor).toHaveText("Keep this unsent draft while the catalog loads")
        }
      } finally {
        catalog.resolve()
        await page.unrouteAll({ behavior: "wait" })
      }
    })
  }

  test("skill queries persist local output without model admission and settings show real capabilities", async ({
    page,
  }) => {
    expect(directory).not.toBe("")
    const selected = {
      providerID: process.env.STODEX_CAPABILITIES_PROVIDER ?? "codemao",
      id: process.env.STODEX_CAPABILITIES_MODEL ?? "gpt-5.6-luna",
    }
    const session = (await client.session.create({ title: "Web capabilities audit", model: selected }, options())).data!
    const other = (await client.session.create({ title: "Web capabilities switch audit", model: selected }, options()))
      .data!
    const before = (await client.session.get({ sessionID: session.id }, options())).data
    const base = test.info().project.use.baseURL!
    const href = (id: string) => `/server/${base64Encode(base)}/session/${id}`
    const writes: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST") writes.push(new URL(request.url()).pathname)
    })
    await page.goto(href(session.id))
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toBeVisible()
    for (const [index, alias] of ["/skill", "/skill"].entries()) {
      await editor.fill(alias)
      const response = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/session/${session.id}/command` &&
          response.request().method() === "POST",
      )
      await page.locator('[data-action="prompt-submit"]').click()
      expect((await response).status()).toBe(200)
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("description tokens")
      await expect
        .poll(
          async () =>
            (await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data?.data.length,
        )
        .toBe((index + 1) * 2)
    }
    const messages = (await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data!.data
    expect(
      messages.every(
        (message) =>
          message.type === "synthetic" &&
          message.metadata?.localCommandOutput === true &&
          message.metadata.modelVisible === false,
      ),
    ).toBe(true)
    expect(writes.some((path) => /\/(prompt|prompt_async|resume)$/.test(path))).toBe(false)
    expect((await client.session.get({ sessionID: session.id }, options())).data?.permission).toEqual(
      before?.permission,
    )
    await page.goto(href(other.id))
    await expect(
      page.locator('[data-component="session-timeline"]').filter({ hasText: "description tokens" }),
    ).toHaveCount(0)
    await page.goto(href(session.id))
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("ultracode")
    expect((await client.v2.session.messages({ sessionID: session.id, order: "asc" }, options())).data!.data).toEqual(
      messages,
    )

    await page.keyboard.press("Control+,")
    await page.getByRole("tab", { name: "Skills", exact: true }).click()
    const skills = (await client.v2.skill.list({ location: { directory } }, options())).data!.data
    for (const skill of skills)
      await expect(page.locator('[data-component="settings-skills"]')).toContainText(skill.name)
    await page.getByRole("tab", { name: "MCP", exact: true }).click()
    const mcp = (await client.mcp.status(undefined, options())).data ?? {}
    for (const name of Object.keys(mcp))
      await expect(page.locator('[data-component="settings-mcp"]')).toContainText(name)
    if (Object.keys(mcp).length === 0)
      await expect(page.locator('[data-component="settings-mcp"]')).toContainText(/No MCPs|未配置/)
    await test.info().attach("retained-capabilities-session", {
      body: JSON.stringify({
        sessionID: session.id,
        directory,
        skills: skills.map((skill) => skill.name),
        mcp: Object.keys(mcp),
      }),
      contentType: "application/json",
    })
  })
})
