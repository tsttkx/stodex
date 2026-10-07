import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { buildPrompt } from "@stodex-ai/schema/loop"
import { aggregateInsightsData } from "@stodex-ai/core/session/insights"
import { generateInsightsHtmlReport } from "@stodex-ai/core/session/insights-report"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const sessionID = fixture.sessions[0]!.id
const reportID = "296b4a65-33c6-4c34-9870-e207950ea0aa"
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
async function setup(page: Page, draft = false) {
  await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(/\/api\/session\/[^/]+\/(agent|model)(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.addInitScript(
    ({ draft, server, directory }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      if (draft)
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify([{ type: "draft", draftID: "draft_analysis", server, directory }]),
        )
    },
    { draft, server: fixture.serverKey, directory: fixture.directory },
  )
  await page.goto(draft ? "/new-session?draftId=draft_analysis" : href)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const writes: string[] = []
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  return writes
}
async function submit(page: Page, text: string, action: "Enter" | "Send") {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill(text)
  await expect(input).toHaveText(text)
  if (action === "Enter") await input.press("Enter")
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
}
for (const action of ["Enter", "Send"] as const) {
  test(`draft analysis commands via ${action} never create an empty session`, async ({ page }) => {
    const writes = await setup(page, true)
    await submit(page, "/insights", action)
    await expect(page.locator('[data-component="web-insights"]')).toHaveCount(0)
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("/insights")
    await submit(page, "/loop", action)
    await expect(page.getByRole("dialog")).toContainText("Usage: /loop")
    await page.keyboard.press("Escape")
    await submit(page, "/keybindings", action)
    await expect(page.getByRole("tab", { name: /shortcuts|快捷键/i })).toHaveAttribute("aria-selected", "true")
    expect(writes).toEqual([])
    await expect(page).toHaveURL(/\/new-session\?draftId=draft_analysis$/)
  })
  test(`/loop without arguments via ${action} is local usage, not a model request`, async ({ page }) => {
    const writes = await setup(page)
    await submit(page, "/loop", action)
    await expect(page.getByRole("dialog")).toContainText("Usage: /loop [interval] <prompt>")
    expect(writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  })
  test(`/loop arguments via ${action} use exactly the shared CLI prompt and target session`, async ({ page }) => {
    await setup(page)
    const prompts: { text: string; path: string; directory: string }[] = []
    await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, (route) => {
      const request = route.request()
      const url = new URL(request.url())
      prompts.push({
        text: request.postDataJSON().prompt.text,
        path: url.pathname,
        directory: decodeURIComponent(
          request.headers()["x-stodex-directory"] ?? url.searchParams.get("directory") ?? "",
        ),
      })
      return route.fulfill({ status: 204 })
    })
    await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
    await submit(page, "/loop 5m 检查部署", action)
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts).toEqual([
      { text: buildPrompt("5m 检查部署"), path: `/api/session/${sessionID}/prompt`, directory: fixture.directory },
    ])
  })
  test(`/keybindings via ${action} opens the real Web shortcut editor without provider work`, async ({ page }) => {
    const writes = await setup(page)
    await submit(page, "/keybindings", action)
    const tab = page.getByRole("tab", { name: /shortcuts|快捷键/i })
    await expect(tab).toHaveAttribute("aria-selected", "true")
    await expect(page.getByRole("dialog")).toContainText(/Reset|重置/)
    expect(writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
  })
  test(`/insights via ${action} generates, renders and downloads the target server report`, async ({ page }) => {
    const writes = await setup(page)
    const calls: { method: string; path: string; directory: string; host: string }[] = []
    await page.route(/\/session\/[^/]+\/insights(?:\/[^/?]+)?(?:\?.*)?$/, (route) => {
      const request = route.request()
      const url = new URL(request.url())
      calls.push({
        method: request.method(),
        path: url.pathname,
        host: url.origin,
        directory: decodeURIComponent(
          request.headers()["x-stodex-directory"] ?? url.searchParams.get("directory") ?? "",
        ),
      })
      return route.fulfill({
        json: {
          id: reportID,
          sessionID,
          html: "<!doctype html><html><body><h1>REAL_REPORT_CONTENT</h1></body></html>",
        },
      })
    })
    await submit(page, "/insights", action)
    const report = page.locator('[data-component="web-insights"]')
    await expect(report).toContainText("Your shareable insights report is ready.")
    await expect(page.frameLocator('iframe[title="Stodex session insights report"]').getByRole("heading")).toHaveText(
      "REAL_REPORT_CONTENT",
    )
    await expect(report.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts")
    const download = page.waitForEvent("download")
    await report.getByRole("button", { name: "Download report" }).click()
    expect((await download).suggestedFilename()).toBe(`stodex-insights-${reportID}.html`)
    expect(calls).toEqual([
      { method: "POST", path: `/session/${sessionID}/insights`, directory: fixture.directory, host: fixture.serverKey },
      {
        method: "GET",
        path: `/session/${sessionID}/insights/${reportID}`,
        directory: fixture.directory,
        host: fixture.serverKey,
      },
    ])
    expect(writes.some((path) => /\/(prompt|prompt_async|command)$/.test(path))).toBe(false)
  })
}

test("insights failure remains visible and retries the same session without a model prompt", async ({ page }) => {
  const writes = await setup(page)
  const calls: string[] = []
  await page.route(/\/session\/[^/]+\/insights(?:\?.*)?$/, (route) => {
    calls.push(new URL(route.request().url()).pathname)
    return calls.length === 1
      ? route.fulfill({ status: 400, json: { message: "Insights generation unavailable" } })
      : route.fulfill({ json: { id: reportID, sessionID, html: "<h1>Retry report</h1>" } })
  })
  await submit(page, "/insights", "Send")
  const report = page.locator('[data-component="web-insights"]')
  await expect(report.getByRole("alert")).toContainText("Insights generation unavailable")
  await report.getByRole("button", { name: "Retry" }).click()
  await expect(report).toContainText("Your shareable insights report is ready.")
  expect(calls).toEqual(Array(2).fill(`/session/${sessionID}/insights`))
  expect(writes.some((path) => /\/(prompt|prompt_async|command)$/.test(path))).toBe(false)
})

test("a late insights response cannot appear after switching the target session", async ({ page }) => {
  await setup(page)
  const response = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  await page.route(/\/session\/[^/]+\/insights(?:\?.*)?$/, async (route) => {
    started.resolve()
    await response.promise
    await route.fulfill({ json: { id: reportID, sessionID, html: "<h1>OLD_SESSION_REPORT</h1>" } }).catch(() => {})
  })
  try {
    await submit(page, "/insights", "Send")
    await started.promise
    await expect(page.locator('[data-component="web-insights"]')).toContainText("Analyzing your sessions...")
    const other = fixture.sessions[1]!.id
    await page.evaluate(
      (url) => {
        history.pushState(null, "", url)
        window.dispatchEvent(new PopStateEvent("popstate"))
      },
      `/server/${base64Encode(fixture.serverKey)}/session/${other}`,
    )
    await expect(page.locator('[data-component="web-insights"]')).toHaveCount(0)
    response.resolve()
    await expect(page).toHaveURL(new RegExp(`/session/${other}$`))
    await expect(page.locator('iframe[title="Stodex session insights report"]')).toHaveCount(0)
  } finally {
    response.resolve()
  }
})

test("the real sandboxed insights report copies individual recommendations and all checked additions", async ({
  page,
  context,
}) => {
  await setup(page)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const html = generateInsightsHtmlReport(aggregateInsightsData([]), {
    suggestions: {
      claude_md_additions: [
        {
          addition: "Always run the focused tests.",
          why: "Repeatable verification",
          prompt_scaffold: "Update project instructions",
        },
        { addition: "Preserve Unicode: 中文 🐱", why: "Exact text", prompt_scaffold: "Add this rule" },
      ],
      features_to_try: [
        {
          feature: "Focused checks",
          one_liner: "Run the affected suite",
          why_for_you: "Preserve behavior",
          example_code: "bun test\nprintf '中文'",
        },
      ],
    },
  })
  await page.route(/\/session\/[^/]+\/insights(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { id: reportID, sessionID, html } }),
  )
  await submit(page, "/insights", "Send")
  const frame = page.frameLocator('iframe[title="Stodex session insights report"]')
  await expect(page.locator('[data-component="web-insights"] iframe')).toHaveAttribute("sandbox", "allow-scripts")
  await frame.locator(".feature-example .copy-btn").click()
  await expect(frame.locator(".feature-example .copy-btn")).toHaveText("Copied!")
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText().then((text) => text.replaceAll("\r\n", "\n"))))
    .toBe("bun test\nprintf '中文'")
  await frame.locator(".claude-md-item .copy-btn").first().click()
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText().then((text) => text.replaceAll("\r\n", "\n"))))
    .toBe("Update project instructions\n\nAlways run the focused tests.")
  // Clicking the label's nested Copy button can toggle its checkbox; explicitly choose both additions.
  await frame.locator("#cmd-0").check()
  await frame.locator("#cmd-1").check()
  await frame.getByRole("button", { name: "Copy All Checked", exact: true }).click()
  await expect(frame.locator(".copy-all-btn")).toHaveText("Copied 2 items!")
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText().then((text) => text.replaceAll("\r\n", "\n"))))
    .toBe("Update project instructions\n\nAlways run the focused tests.\nAdd this rule\n\nPreserve Unicode: 中文 🐱")
})

test("retrying an insights download retries the saved report without running analysis again", async ({ page }) => {
  await setup(page)
  const calls: string[] = []
  await page.route(/\/session\/[^/]+\/insights(?:\/[^/?]+)?(?:\?.*)?$/, (route) => {
    const method = route.request().method()
    calls.push(method)
    return method === "GET" && calls.filter((item) => item === "GET").length === 1
      ? route.fulfill({ status: 400, json: { message: "Report download temporarily unavailable" } })
      : route.fulfill({ json: { id: reportID, sessionID, html: "<h1>Existing report</h1>" } })
  })
  await submit(page, "/insights", "Send")
  const report = page.locator('[data-component="web-insights"]')
  await report.getByRole("button", { name: "Download report", exact: true }).click()
  await expect(report.getByRole("alert")).toHaveText("Report download temporarily unavailable")
  const download = page.waitForEvent("download")
  await report.getByRole("button", { name: "Retry download", exact: true }).click()
  expect((await download).suggestedFilename()).toBe(`stodex-insights-${reportID}.html`)
  expect(calls).toEqual(["POST", "GET", "GET"])
})

test("closing insights cancels a pending download before the dialog exit animation finishes", async ({ page }) => {
  await setup(page)
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const downloads: string[] = []
  page.on("download", (download) => downloads.push(download.suggestedFilename()))
  await page.route(/\/session\/[^/]+\/insights(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "GET") {
      started.resolve()
      await release.promise
    }
    await route.fulfill({ json: { id: reportID, sessionID, html: "<h1>Closed report</h1>" } }).catch(() => {})
  })
  try {
    await submit(page, "/insights", "Send")
    await page.getByRole("button", { name: "Download report", exact: true }).click()
    await started.promise
    // Trigger close and release the network response in the same browser action, before the 100ms cleanup.
    await page.exposeFunction("releaseInsightsDownload", () => release.resolve())
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
      return (window as unknown as { releaseInsightsDownload: () => Promise<void> }).releaseInsightsDownload()
    })
    await expect(page.locator('[data-component="web-insights"]')).toHaveCount(0)
    expect(downloads).toEqual([])
  } finally {
    release.resolve()
  }
})
