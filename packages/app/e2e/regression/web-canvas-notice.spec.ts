import { expect, test } from "@playwright/test"
import { writeFile } from "node:fs/promises"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { assistantMessage, messageUpdated, partUpdated, sessionID, setupTimeline, textPart, userMessage, userText } from "../performance/timeline-stability/fixture"

test("conversation workflow notices have a visible disclosure and exclude drafts created from the global page", async ({ page }, info) => {
  const items: Workbench.Item[] = [{
    id: "wsi_018bcfe56801_00000000-0000-4000-8000-000000000001",
    revision: "v1",
    title: "交付核对",
    description: "核对报告和交付清单",
    createdAt: 1700000000500,
    updatedAt: 1700000000500,
    sourceSessionID: sessionID,
    data: {
      kind: "workflow", name: "verify-delivery",
      nodes: [
        { id: "n_start", kind: "start", title: "Start", prompt: "", agent: "general", x: 0, y: 0 },
        { id: "n_output", kind: "output", title: "Output", prompt: "", agent: "general", x: 320, y: 0 },
      ],
      edges: [{ source: "n_start", target: "n_output" }],
    },
  }]
  const saves: Workbench.Save[] = []
  const reply = assistantMessage([textPart("prt_canvas_notice_answer", "已建立交付工作流。")])
  const fixture = await setupTimeline(page, {
    messages: [
      userMessage([userText("核对一下交付清单")]),
      assistantMessage([textPart("prt_before_workflow", "先检查交付清单。")], { id: "msg_before_workflow", created: items[0].createdAt - 100 }),
      reply,
    ],
    locale: "zh",
    viewport: { width: 1120, height: 800 },
    settings: { newLayoutDesigns: true },
  })
  await page.route((url) => url.pathname.startsWith("/web/workbench"), async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith("/runs")) return route.fulfill({ json: { runs: [] } })
    if (url.pathname.endsWith("/check")) return route.fulfill({ json: { issues: [] } })
    if (url.pathname.endsWith("/workflow")) return route.fulfill({ json: null })
    if (route.request().method() === "PUT") {
      const save = route.request().postDataJSON() as Workbench.Save
      saves.push(save)
      const saved = {
        ...save,
        id: save.id ?? `wsi_018bcfe56801_${crypto.randomUUID()}`,
        revision: "v1",
        createdAt: 1700000003000 + saves.length,
        updatedAt: 1700000003000 + saves.length,
        parentID: save.parentID ?? undefined,
      }
      items.push(saved)
      return route.fulfill({ json: saved })
    }
    if (url.pathname === "/web/workbench") return route.fulfill({
      json: { items: items.map((entry) => ({
        id: entry.id, revision: entry.revision, title: entry.title, description: entry.description,
        createdAt: entry.createdAt, updatedAt: entry.updatedAt, sourceSessionID: entry.sourceSessionID, kind: entry.data.kind,
      })) },
    })
    return route.fulfill({ json: items.find((entry) => entry.id === url.searchParams.get("id")) })
  })
  await page.reload()
  await fixture.transport.waitForConnection()
  const timeline = page.locator('[data-component="session-timeline"]')
  const card = timeline.locator(`[data-canvas-card="${items[0].id}"]`)
  const disclosure = card.locator(".canvas-card-heading")
  const opening = card.getByRole("button", { name: "打开画布", exact: true })
  await expect(disclosure).toBeVisible()
  const before = timeline.getByText("先检查交付清单。", { exact: true })
  const after = timeline.getByText("已建立交付工作流。", { exact: true })
  await expect(before).toBeVisible()
  await expect(after).toBeVisible()
  const y = (element: typeof card) => element.evaluate((el) => el.getBoundingClientRect().top)
  const top = await y(disclosure)
  expect(await y(before)).toBeLessThan(top)
  expect(await y(after)).toBeLessThan(top)
  // Hydration can restore the completion reply to its own notification turn.
  const notice = userMessage([userText("<task-notification><task-id>run_1</task-id><status>completed</status><summary>工作流已结束</summary></task-notification>")], {
    id: "msg_workflow_notification_1", created: items[0].createdAt + 100,
  })
  await fixture.send(messageUpdated(notice.info))
  await fixture.send(partUpdated(notice.parts[0]))
  await fixture.send(messageUpdated({ ...reply.info, parentID: notice.info.id }))
  await expect(timeline.locator('[data-timeline-key^="assistant-part:msg_workflow_notification_1:"]').getByText("已建立交付工作流。")).toBeVisible()
  expect(Math.abs(await y(disclosure) - top)).toBeLessThanOrEqual(2)
  await page.mouse.move(0, 0)
  const closed = await disclosure.evaluate((el) => {
    const arrow = el.querySelector(".canvas-card-chevron")!
    return { opacity: getComputedStyle(arrow).opacity, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height }
  })
  await disclosure.focus()
  await page.keyboard.press("Enter")
  await expect(disclosure).toHaveAttribute("aria-expanded", "true")
  await expect(card.getByText("核对报告和交付清单", { exact: true })).toBeVisible()
  await expect(opening).toBeVisible()
  await expect.poll(async () => (await card.boundingBox())?.height).toBeGreaterThan(closed.height + 24)
  const expandedHeight = (await card.boundingBox())!.height
  await page.screenshot({ path: info.outputPath("workflow-notice-expanded.png"), animations: "disabled" })
  await disclosure.click()
  await expect(opening).toBeHidden()
  await page.locator('[data-action="activity-workflows"]').click()
  const workflows = page.locator('.wb-page[data-page="workflows"]')
  await workflows.locator(".wb-heading").getByRole("button", { name: "新建工作流", exact: true }).click()
  await expect.poll(() => items.length).toBe(2)
  await page.locator('[data-action="activity-home"]').click()
  await expect(disclosure).toBeVisible()
  await expect(timeline.getByText("已建立交付工作流。", { exact: true })).toBeVisible()
  const manual = items[1]
  const observations = {
    closed, expandedHeight, manualSource: manual.sourceSessionID ?? null,
    globalDraftUnderReply: await timeline.locator(`[data-canvas-card="${manual.id}"]`).count(),
  }
  await writeFile(info.outputPath("workflow-notice.json"), JSON.stringify(observations, null, 2))
  await info.attach("observations", { body: JSON.stringify(observations, null, 2), contentType: "application/json" })
  await page.screenshot({ path: info.outputPath("workflow-notice.png"), animations: "disabled" })
  expect(closed.opacity).toBe("1")
  expect(manual.sourceSessionID).toBeUndefined()
  await expect(timeline.locator(`[data-canvas-card="${manual.id}"]`)).toHaveCount(0)
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator('[data-action="session-card-canvas"]').click()
  await page.locator('[data-component="canvas-workflow-panel"]').getByRole("button", { name: "新建", exact: true }).click()
  await expect.poll(() => saves.length).toBe(2)
  expect(items[2].sourceSessionID).toBe(sessionID)
})
