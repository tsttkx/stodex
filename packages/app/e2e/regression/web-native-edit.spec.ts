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
} from "../performance/timeline-stability/fixture"
;(["create", "overwrite", "edit"] as const).forEach((operation) => {
  test(`native Markdown ${operation} opens its saved content and counts the edited file`, async ({ page }, info) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const current = session({ title: "Native Markdown edit" })
    const file = "五六年级奥数卷子资源汇总.md"
    const content =
      "# 五六年级奥数卷子资源汇总\n\n公开资料入口与使用说明。\n" +
      (operation === "create" ? Array.from({ length: 40 }, (_, i) => `- 资料入口 ${i + 1}\n`).join("") : "")
    await installSseTransport(page, { server: fixture.serverKey })
    await mockStodexServer(page, {
      sessions: [current],
      directory: current.directory,
      provider: fixture.provider,
      project: { ...fixture.project, vcs: undefined },
      pageMessages: () => ({
        items: [
          userMessage(),
          assistantMessage([
            textPart("prt_native_01", "整理公开资料入口。"),
            toolPart(
              "prt_native_02",
              operation === "edit" ? "edit" : "write",
              "completed",
              operation === "edit"
                ? { path: file, oldString: "旧入口\n", newString: content }
                : { path: file, content },
              {
                output: "File written successfully.",
                metadata: {
                  operation: operation === "edit" ? "edit" : "write",
                  filePath: file,
                  type: operation === "create" ? "create" : "update",
                  existed: operation !== "create",
                  content,
                  originalFile: operation === "create" ? null : "旧入口\n",
                  structuredPatch: [],
                },
              },
            ),
            textPart("prt_native_03", "资料已经整理完成。"),
          ]),
        ],
      }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, editToolPartsExpanded: false } }),
      )
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    const start = performance.now()
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const header = page.locator(".assistant-process-header")
    await expect(header).toBeVisible()
    const ready = performance.now() - start
    await header.click()
    const row = page.locator('[data-tool-part-id="prt_native_02"] .web-tool-row').first()
    await expect(row).toBeVisible()
    const opening = performance.now()
    await row.click()
    await expect(row).toHaveAttribute("aria-expanded", "true")
    console.log(
      "NATIVE_EDIT_METRICS",
      JSON.stringify({ readyMs: ready, toggleMs: performance.now() - opening, summary: await header.innerText() }),
    )
    await expect(header).toContainText("Edited files · 1")
    await expect(row).toContainText(operation === "create" ? "File created" : "File edited")
    await expect(page.locator('.web-edit-file-title [data-slot="diff-changes-additions"]')).toHaveText(
      operation === "create" ? "+43" : "+3",
    )
    await expect(page.locator('.web-edit-file-title [data-slot="diff-changes-deletions"]')).toHaveText(
      operation === "create" ? "-0" : "-1",
    )
    await expect(page.locator("[data-edit-file] diffs-container")).toContainText("公开资料入口与使用说明。")
    await expect(
      page.locator("[data-edit-file] diffs-container").getByText("公开资料入口与使用说明。", { exact: true }),
    ).toBeVisible()
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
    await page.locator(".web-edit-file-title").getByRole("button", { name: "Copy result", exact: true }).click()
    // Windows clipboard text uses CRLF even when the source file uses LF.
    await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"))).toBe(content)
    if (operation === "create") {
      await expect
        .poll(() =>
          page.locator(".web-edit-diff-scroll").evaluate((element) => element.scrollHeight > element.clientHeight),
        )
        .toBe(true)
      await page.locator(".web-edit-diff-scroll").evaluate((element) => (element.scrollTop = element.scrollHeight))
      await expect(
        page.locator("[data-edit-file] diffs-container").getByText("- 资料入口 40", { exact: true }),
      ).toBeVisible()
    }
    await row.click()
    await expect(page.locator("[data-edit-file] diffs-container")).toHaveCount(0)
    await row.click()
    await expect(page.locator("[data-edit-file] diffs-container")).toContainText("公开资料入口与使用说明。")
    await expect(
      page.locator("[data-edit-file] diffs-container").getByText("公开资料入口与使用说明。", { exact: true }),
    ).toBeVisible()
    await page.screenshot({ path: info.outputPath("native-edit.png") })
    expect(errors).toEqual([])
  })
})
