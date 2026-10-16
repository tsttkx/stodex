import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
  waitForVisualSettle,
} from "../performance/timeline-stability/fixture"

for (const kind of [
  "read",
  "glob",
  "grep",
  "list",
  "bash",
  "skill",
  "webfetch",
  "websearch",
  "mcp-result",
  "mcp-pending",
  "error",
  "reasoning",
  "patch",
] as const) {
  test(`Web disclosure exposes content and reopens: ${kind}`, async ({ page, context }, info) => {
    const current = session({ title: "Disclosure audit" })
    const marker = `DETAIL_CONTENT_${kind}`
    const output =
      kind === "webfetch"
        ? `${marker}\r\n\r\n \t\r\nhttps://example.com/notes\r\n\r\nLast paragraph\r\n`
        : `${marker}\nhttps://example.com/notes`
    if (kind === "webfetch") await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = {
      path: "notes.md",
      filePath: "notes.md",
      command: "echo test",
      name: "review",
      description: "Review notes",
      pattern: "notes",
      query: "learning resources",
      url: "https://example.com/notes",
      prompt: marker,
    }
    const part =
      kind === "patch"
        ? toolPart(
            "prt_02_audit",
            "apply_patch",
            "completed",
            {},
            {
              output: "Updated files",
              metadata: {
                files: [
                  { file: "a.md", before: "", after: marker + " A\n", additions: 1, deletions: 0 },
                  { file: "b.md", before: "", after: marker + " B\n", additions: 1, deletions: 0 },
                ],
              },
            },
          )
        : kind === "reasoning"
          ? { id: "prt_02_audit", type: "reasoning" as const, text: marker, time: { start: 1, end: 2 } }
          : kind === "mcp-pending"
            ? toolPart("prt_02_audit", "mcp_lookup", "pending", input)
            : kind === "error"
              ? toolPart("prt_02_audit", "webfetch", "error", input, { error: marker })
              : toolPart("prt_02_audit", kind === "mcp-result" ? "mcp_lookup" : kind, "completed", input, {
                  output,
                  metadata: { exitCode: 0 },
                })
    await installSseTransport(page, { server: fixture.serverKey })
    await mockStodexServer(page, {
      sessions: [current],
      directory: current.directory,
      provider: fixture.provider,
      project: { ...fixture.project, vcs: undefined },
      pageMessages: () => ({
        items: [userMessage(), assistantMessage([textPart("prt_01_before", "检查工具详情。"), part])],
      }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: {
            newLayoutDesigns: true,
            showReasoningSummaries: true,
            shellToolPartsExpanded: false,
            editToolPartsExpanded: false,
          },
        }),
      )
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    const start = performance.now()
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const process = page.locator(".assistant-process")
    const header = process.locator(".assistant-process-header")
    await expect(header).toBeVisible()
    console.log("DISCLOSURE_READY", JSON.stringify({ kind, readyMs: performance.now() - start }))
    await header.click()
    const row = process.locator(kind === "reasoning" ? ".assistant-process-step-label" : ".web-tool-row").first()
    await expect(row).toBeVisible()
    await row.click()
    await expect(row).toHaveAttribute("aria-expanded", "true")
    const content = process
      .locator(kind === "reasoning" ? ".assistant-process-message" : ".web-tool-detail, .web-tool-output")
      .filter({ hasText: marker })
      .first()
    await expect(content).toBeVisible()
    if (kind === "webfetch" || kind === "websearch") {
      await expect(content.getByRole("link", { name: "https://example.com/notes", exact: true })).toHaveAttribute(
        "href",
        "https://example.com/notes",
      )
    }
    if (kind === "webfetch") {
      await expect(content.locator(".web-output-box pre")).toHaveJSProperty(
        "textContent",
        `${marker}\nhttps://example.com/notes\nLast paragraph`,
      )
      await content.getByRole("button", { name: "Copy result", exact: true }).click()
      await expect
        .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
        .toBe(output.replace(/\r\n/g, "\n"))
    }
    await row.click()
    await expect(content).not.toBeVisible()
    await row.click()
    await expect(content).toBeVisible()
    await header.click()
    await expect(process.locator(".assistant-process-steps")).toHaveAttribute("aria-hidden", "true")
    await expect
      .poll(() =>
        process
          .locator(".assistant-process-steps")
          .evaluate((element) => Math.round(element.getBoundingClientRect().height)),
      )
      .toBe(0)
    await header.click()
    await expect(content).toBeVisible()
    if (kind === "patch") {
      await process.locator(".web-tool-row").nth(1).click()
      await expect(process.locator('[data-edit-file="b.md"] diffs-container')).toContainText(marker + " B")
      await expect(process.locator('[data-edit-file="a.md"] diffs-container')).toBeVisible()
    }
    await waitForVisualSettle(page, [".assistant-process-steps"])
    await expect(content).toBeInViewport()
    await page.screenshot({ path: info.outputPath("disclosure.png") })
  })
}
