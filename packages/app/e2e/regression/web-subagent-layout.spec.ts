import { expect, test, type Locator, type Page } from "@playwright/test"
import type { CoordinatorRunSnapshot } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const childID = "ses_subagent_layout"
const file = ".stodex/executions/exe_layout_regression/artifacts/review-package/independent_package_audit.py"
const source =
  Array.from({ length: 240 }, (_, index) => `assert verify_package_${index}("${"long path ".repeat(12)}")`).join("\n") +
  "\n"
const report =
  "## 审查报告\n\n已完成独立复核，测试结果均通过。\n\n| 检查项 | 结果 |\n| --- | --- |\n| 输入校验 | 通过 |\n| 归档内容 | 通过 |\n\n### 修复建议\n\n无需返工。"

for (const [colorScheme, initialWidth] of [
  ["light", 1440],
  ["dark", 1440],
  ["light", 390],
  ["dark", 390],
] as const) {
  test(`embedded reviewer keeps changes and following replies separate in ${colorScheme} mode at ${initialWidth}px`, async ({
    page,
  }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.emulateMedia({ colorScheme })
    await page.setViewportSize({ width: initialWidth, height: 900 })
    const panel = await open(page)
    const transcript = panel.locator(".web-workflow-transcript")
    const card = panel.locator('[data-component="subagent-changes"]')
    const toggle = card.locator(".web-subagent-change-file")
    const heading = panel.getByRole("heading", { name: "problem-03-package", exact: true })
    const editor = page.locator('[data-component="prompt-input"]')
    if (initialWidth > 767) await editor.fill("Keep the parent draft")
    await expect(card.locator("header")).toHaveCSS("flex-direction", "row")
    await expect(toggle).toHaveText(/independent_package_audit.py/)
    await expect(toggle).toHaveAttribute("title", file)

    for (const width of initialWidth > 767 ? [1440, 1050, 1440] : [390]) {
      await page.setViewportSize({ width, height: 900 })
      await toggle.scrollIntoViewIfNeeded()
      await toggle.click()
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      const diff = card.locator(".web-edit-diff-scroll")
      await expect(diff.locator("[data-line]").filter({ hasText: "verify_package_0(" })).toBeVisible()
      await expect.poll(() => diff.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(240)
      expect(await diff.evaluate((element) => element.scrollHeight)).toBeGreaterThan(240)
      await separated(transcript)
      await diff.hover()
      const before = await transcript.evaluate((element) => element.scrollTop)
      const headerTop = (await heading.boundingBox())!.y
      await page.mouse.wheel(0, 400)
      await expect.poll(() => diff.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBe(before)
      await expect.poll(async () => (await heading.boundingBox())!.y).toBeCloseTo(headerTop, 0)
      await diff.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
      await expect(diff.locator("[data-line]").filter({ hasText: "verify_package_239(" })).toBeInViewport()
      await expect
        .poll(() => transcript.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeLessThanOrEqual(1)
      await page.screenshot({ path: test.info().outputPath(`review-${width}.png`) })
      await toggle.click()
      await expect(diff).toHaveCount(0)
      await separated(transcript)
      await transcript.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
      await expect(transcript.getByText("Following reply stays below the file card.", { exact: true })).toBeInViewport()
      await separated(transcript)
    }
    if (initialWidth > 767) await expect(editor).toHaveText("Keep the parent draft")
    await expect(page).toHaveURL(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    expect(errors).toEqual([])
  })
}

for (const initialWidth of [1440, 390]) {
  test(`reviewer selection and expanded files survive viewport changes from ${initialWidth}px`, async ({ page }) => {
    await page.setViewportSize({ width: initialWidth, height: 900 })
    const panel = await open(page)
    const transcript = panel.locator(".web-workflow-transcript")
    const original = await transcript.elementHandle()
    const heading = panel.getByRole("heading", { name: "problem-03-package", exact: true })
    const toggle = panel.locator(".web-subagent-change-file")
    await toggle.scrollIntoViewIfNeeded()
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(heading).toBeVisible()
    const editor = page.locator('[data-component="prompt-input"]')
    if (initialWidth > 767) await editor.fill("Keep the parent draft")

    for (const [index, width] of [390, 1440, 390, 1440].entries()) {
      await page.setViewportSize({ width, height: 900 })
      await expect(heading, `Reviewer should remain open at ${width}px after resize ${index + 1}`).toBeVisible()
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      expect(await original!.evaluate((element) => element.isConnected)).toBe(true)
      await expect.poll(() => transcript.evaluate((element) => element.clientHeight)).toBeGreaterThan(100)
      await separated(transcript)
      await expect
        .poll(() => transcript.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeLessThanOrEqual(1)
      await expect(page).toHaveURL(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    }
    if (initialWidth > 767) await expect(editor).toHaveText("Keep the parent draft")
    await page.setViewportSize({ width: 390, height: 900 })
    await panel.locator('[data-action="subagents-close"]').click()
    await expect(panel).toHaveCount(0)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(panel).toHaveCount(0)
  })
}

async function separated(transcript: Locator) {
  await expect
    .poll(() =>
      transcript.evaluate((element) => {
        const rows = [...element.querySelectorAll("article[data-message-id]")].map((row) => row.getBoundingClientRect())
        return rows.slice(1).every((row, index) => row.top >= rows[index].bottom - 1)
      }),
    )
    .toBe(true)
  await expect
    .poll(() =>
      transcript.evaluate((element) => {
        return [...element.querySelectorAll(".web-subagent-prose, .web-subagent-changes")].every((child) => {
          const row = child.closest("article")!.getBoundingClientRect()
          const box = child.getBoundingClientRect()
          return box.top >= row.top - 1 && box.bottom <= row.bottom + 1
        })
      }),
    )
    .toBe(true)
  await expect(transcript.locator(".web-subagent-turn-footer time")).toHaveCount(0)
}

test("child reply actions appear only near the footer and remain visible with keyboard focus", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const panel = await open(page)
  const footer = panel.locator(".web-subagent-turn-footer").last()
  const actions = footer.locator('[data-slot="text-part-copy-wrapper"]')
  const copy = actions.getByRole("button").first()
  await footer.scrollIntoViewIfNeeded()
  await page.mouse.move(0, 0)
  await expect(actions).toHaveCSS("opacity", "0")
  await footer.hover()
  await expect(actions).toHaveCSS("opacity", "1")
  await page.mouse.move(0, 0)
  await expect(actions).toHaveCSS("opacity", "0")
  await copy.focus()
  await expect(copy).toBeFocused()
  await expect(actions).toHaveCSS("opacity", "1")
  await panel.getByRole("button", { name: "Navigate back", exact: true }).focus()
  await expect(actions).toHaveCSS("opacity", "0")
})

async function open(page: Page) {
  const child = {
    ...session(),
    id: childID,
    parentID: sessionID,
    title: "problem-03-package",
    metadata: { staticWorkflow: { executionID: "layout-review", role: "reviewer", status: "completed" } },
  }
  const coordinator: CoordinatorRunSnapshot = {
    execution: {
      id: "layout-review",
      label: "layout-review",
      status: "completed",
      graphRevision: 1,
      createdAt: 1700000000000,
    },
    tasks: [
      {
        id: "review",
        title: "problem-03-package",
        status: "completed",
        stateKind: "done",
        retryCount: 0,
        reviewEscalated: false,
        phase: 1,
        phaseName: "packaging",
        dependencies: [],
      },
    ],
    jobs: [{ id: childID, taskID: "review", role: "reviewer", status: "completed", createdAt: 1700000000000 }],
  }
  const messages = [
    userMessage([userText("独立审阅测试包，并检查归档和输入边界。")]),
    assistantMessage([
      toolPart(
        "prt_layout_patch",
        "apply_patch",
        "completed",
        {},
        {
          output: "Applied audit file",
          metadata: {
            files: [
              {
                filePath: `${session().directory}/${file}`,
                relativePath: file,
                type: "add",
                additions: 240,
                deletions: 0,
                patch: `--- /dev/null\n+++ ${file}\n@@ -0,0 +1,240 @@\n${source
                  .trimEnd()
                  .split("\n")
                  .map((line) => `+${line}`)
                  .join("\n")}\n`,
              },
            ],
          },
        },
      ),
    ]),
    assistantMessage([textPart("prt_layout_report", report)], { id: "msg_1002_layout_report", created: 1700000002000 }),
    userMessage([userText("保留审阅结论。", { id: "prt_layout_followup" })], {
      id: "msg_1003_layout_followup",
      created: 1700000003000,
    }),
    assistantMessage([textPart("prt_layout_end", "Following reply stays below the file card.")], {
      id: "msg_1004_layout_end",
      parentID: "msg_1003_layout_followup",
      created: 1700000004000,
    }),
  ].map((message) => ({
    info: { ...message.info, sessionID: childID },
    parts: message.parts.map((part) => ({ ...part, sessionID: childID })),
  }))
  await mockStodexServer(page, {
    sessions: [session(), child],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: (id) => ({ items: id === childID ? messages : [] }),
  })
  await page.route(/\/session\/[^/]+\/children(?:\?.*)?$/, (route) => route.fulfill({ json: [child] }))
  await page.route(/\/experimental\/coordinator\/state(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { ...coordinator, executions: [coordinator] } }),
  )
  await page.route(/\/teams(?:\?.*)?$/, (route) => route.fulfill({ json: [] }))
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(async () => {
    await expect(editor).toHaveAttribute("contenteditable", "true")
    await editor.fill("/workflow")
    await expect(editor).toHaveText("/workflow")
  }).toPass({ timeout: 10_000 })
  await editor.press("Enter")
  const panel = page.locator('[data-component="web-subagents"]')
  await panel.locator('[data-run-id="layout-review"]').click()
  await panel.locator('[data-phase-id="1"]').click()
  await panel.locator(`[data-agent-id="${childID}"]`).click()
  await expect(panel.locator(".web-subagent-detail")).toBeVisible()
  return panel
}
