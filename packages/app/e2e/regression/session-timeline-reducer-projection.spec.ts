import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  completedAssistantInfo,
  messageUpdated,
  partUpdated,
  setupTimeline,
  shell,
  status,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("groups singleton and separated context operations at correct boundaries", async ({ page }) => {
  const parts = [
    toolPart("prt_boundary_01_read", "read", "completed", { filePath: "src/a.ts" }),
    textPart("prt_boundary_02_text", "Boundary text"),
    toolPart("prt_boundary_03_glob", "glob", "completed", { path: ".", pattern: "**/*.ts" }),
    toolPart("prt_boundary_04_grep", "grep", "completed", { path: ".", pattern: "stable" }),
    shell("prt_boundary_05_shell", "completed", "done"),
    toolPart("prt_boundary_06_list", "list", "completed", { path: "src" }),
  ]
  await setupTimeline(page, { messages: [userMessage(), assistantMessage(parts)] })

  const processes = page.locator(".assistant-process-header")
  await expect(processes).toHaveCount(2)
  await processes.nth(0).click()
  await processes.nth(1).click()
  const contexts = page.locator(".web-context-group")
  await expect(contexts).toHaveCount(3)
  const grouped = [["prt_boundary_01_read"], ["prt_boundary_03_glob", "prt_boundary_04_grep"], ["prt_boundary_06_list"]]
  for (const [index, ids] of grouped.entries()) {
    await contexts.nth(index).locator(":scope > .web-tool-row").click()
    expect(
      await contexts
        .nth(index)
        .locator("[data-timeline-part-id]")
        .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-timeline-part-id"))),
    ).toEqual(ids)
  }
  await expect(page.locator('[data-timeline-part-id="prt_boundary_02_text"]')).toContainText("Boundary text")
  await expect(page.locator('[data-tool-part-id="prt_boundary_05_shell"] > .web-tool-row')).toBeVisible()
  expect(
    await page
      .locator('[data-timeline-row="Process"], [data-timeline-row="AssistantPart"]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-timeline-row"))),
  ).toEqual(["Process", "AssistantPart", "Process"])
  await expect(page.locator('[data-timeline-row="Process"]').last().locator(".assistant-process-step")).toHaveCount(3)
})

test("reducer-hardening: converges when idle arrives before final part and message completion", async ({ page }) => {
  const textID = "prt_event_order_text"
  const assistant = assistantMessage([textPart(textID, "Partial")], { completed: false })
  const timeline = await setupTimeline(page, { messages: [userMessage(), assistant] })
  await timeline.send(status("busy"), 100)
  await timeline.send(status("idle"), 100)
  await timeline.send(partUpdated(textPart(textID, "Final after early idle")), 120)
  await timeline.send(messageUpdated(completedAssistantInfo(assistant.info)), 250)

  await expect(page.locator('[data-timeline-row="Thinking"]')).toHaveCount(0)
  await expect(page.locator(`[data-timeline-part-id="${textID}"]`)).toContainText("Final after early idle")
})
