import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  messageUpdated,
  partDelta,
  partUpdated,
  reasoningPart,
  session,
  sessionID,
  status,
  textPart,
  toolPart,
  userMessage,
  type TimelineEvent,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

test("Web process steps expose real reasoning, added files, edits and command output", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const messages = [
    userMessage(),
    assistantMessage([
      {
        ...reasoningPart("prt_thought", "Check the finite input boundary before editing."),
        time: { start: 1700000001000, end: 1700000003000 },
      },
      toolPart(
        "prt_read",
        "read",
        "completed",
        { filePath: "src/demo.ts" },
        {
          output:
            "<path>src/demo.ts</path>\n<type>file</type>\n<content>\n1: export const value = 1\n</content>\n<system-reminder>Internal instruction</system-reminder>",
        },
      ),
      toolPart("prt_write", "write", "completed", { filePath: "src/demo.ts", content: "export const value = 1\n" }),
      toolPart(
        "prt_edit",
        "edit",
        "completed",
        { filePath: "src/demo.ts", oldString: "value = 1", newString: "value = 2" },
        {
          metadata: {
            filediff: {
              file: "src/demo.ts",
              before: "export const value = 1\n",
              after: "export const value = 2\n",
              additions: 1,
              deletions: 1,
            },
          },
        },
      ),
      toolPart(
        "prt_bash",
        "bash",
        "completed",
        { command: "bun test", description: "Run the project tests" },
        { output: "2 pass\n0 fail" },
      ),
      textPart(
        "prt_answer",
        "# Verified result\n\nThe `value` is **2**.\n\n- Added a file\n- Edited the value\n\n> Tests passed.\n\n| Check | Result |\n| --- | --- |\n| Tests | Pass |",
      ),
    ]),
  ]
  await openConversation(page, messages)
  const process = page.locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  await expect(header).toContainText("Thought")
  await expect(header).toContainText("2 s")
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await header.click()
  const thought = process.locator(".assistant-process-step-label")
  await thought.click()
  await expect(process.locator('[data-component="reasoning-part"]')).toContainText("finite input boundary")
  await expect(process.locator('[data-component="reasoning-part"] [data-component="markdown"]')).toHaveCSS(
    "font-size",
    "14px",
  )
  await thought.click()
  await expect(process.locator('[data-component="reasoning-part"]')).toHaveCount(0)
  await process.locator(".web-context-group > button").click()
  const read = process.locator('[data-timeline-part-id="prt_read"]')
  await read.locator(".web-tool-row").click()
  await expect(read.locator("pre")).toContainText("export const value = 1")
  await expect(read.locator("pre")).not.toContainText("<path>")
  await expect(read.locator("pre")).not.toContainText("Internal instruction")
  await read.getByRole("button", { name: "Copy parameters", exact: true }).click()
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
    .toBe(JSON.stringify({ filePath: "src/demo.ts" }, null, 2))
  await read.getByRole("button", { name: "Copy result", exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("1: export const value = 1")
  await read.locator(".web-tool-row").click()
  await expect(read.locator("pre")).toHaveCount(0)

  const write = process.locator('[data-tool-part-id="prt_write"]')
  await write.locator(".web-tool-row").click()
  await expect(write.locator('[data-component="write-content"]')).toBeVisible()
  const edit = process.locator('[data-tool-part-id="prt_edit"]')
  await edit.locator(".web-tool-row").click()
  await expect(edit.locator('[data-component="edit-content"]')).toBeVisible()
  await expect
    .poll(async () => (await edit.locator('[data-component="edit-content"]').boundingBox())?.height ?? 0)
    .toBeGreaterThan(30)
  const shell = process.locator('[data-tool-part-id="prt_bash"]')
  await shell.locator(".web-tool-row").click()
  await expect(shell.locator('[data-slot="bash-pre"]')).toContainText("2 pass")
  await shell.getByRole("button", { name: "Copy result", exact: true }).click()
  await expect
    .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
    .toBe("2 pass\n0 fail")
  const code = await write.locator('[data-component="write-content"]').elementHandle()
  await header.scrollIntoViewIfNeeded()
  await header.click()
  await expect(process.locator(".assistant-process-steps")).toHaveAttribute("aria-hidden", "true")
  await expect(process.locator(".assistant-process-steps")).toHaveAttribute("inert", "")
  await expect(header).toBeFocused()
  await header.click()
  expect(
    await write.locator('[data-component="write-content"]').evaluate((element, original) => element === original, code),
  ).toBe(true)
  await expect(process.locator(".assistant-process-steps")).not.toHaveAttribute("inert")
  await expect(write.locator('[data-component="write-content"]')).toBeVisible()
  await expect(edit.locator('[data-component="edit-content"]')).toBeVisible()
  await expect(shell.locator('[data-slot="bash-pre"]')).toContainText("2 pass")

  const answer = page.locator('[data-timeline-part-id="prt_answer"] [data-component="markdown"]')
  await expect(answer).toHaveCSS("font-size", "15px")
  await expect(answer).toHaveCSS("line-height", "25.5px")
  await expect(answer.locator("h1")).toHaveCSS("font-weight", "650")
  await expect(answer.locator("table")).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("Web tool expansion preserves the visible row and nested output scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await openConversation(page, [
    userMessage(),
    assistantMessage([
      ...Array.from({ length: 5 }, (_, index) =>
        toolPart(`prt_command_${index}`, "bash", "completed", { command: `echo ${index}` }, { output: `${index}` }),
      ),
      toolPart(
        "prt_read",
        "read",
        "completed",
        { filePath: "src/large.ts" },
        {
          output: Array.from({ length: 100 }, (_, index) => `${index + 1}: ${"long source line ".repeat(15)}`).join(
            "\n",
          ),
        },
      ),
      textPart(
        "prt_answer",
        Array.from({ length: 30 }, (_, index) => `Paragraph ${index}. ${"Verified result. ".repeat(12)}`).join("\n\n"),
      ),
    ]),
  ])
  const process = page.locator(".assistant-process")
  await process.locator(".assistant-process-header").click()
  const trigger = process.locator('[data-tool-part-id="prt_command_3"] .web-tool-row')
  await trigger.click({ trial: true })
  // Playwright can scroll the row again before pointerdown when it is covered by the composer.
  await trigger.evaluate((element) =>
    element.addEventListener(
      "pointerdown",
      () => element.setAttribute("data-click-top", String(element.getBoundingClientRect().top)),
      { once: true },
    ),
  )
  await trigger.click()
  const clicked = await trigger.getAttribute("data-click-top")
  expect(clicked).not.toBeNull()
  const before = Number(clicked)
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(process.locator('[data-tool-part-id="prt_command_3"] [data-slot="bash-pre"]')).toContainText("3")
  await expect.poll(async () => Math.abs((await trigger.boundingBox())!.y - before)).toBeLessThan(2)
  await trigger.press("Enter")
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect.poll(async () => Math.abs((await trigger.boundingBox())!.y - before)).toBeLessThan(2)

  await process.locator(".web-context-group > button").click()
  await process.locator('[data-timeline-part-id="prt_read"] .web-tool-row').click()
  const output = process.locator('[data-timeline-part-id="prt_read"] pre')
  await output.scrollIntoViewIfNeeded()
  await output.hover()
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
  const outer = await viewport.evaluate((element) => element.scrollTop)
  await page.mouse.wheel(0, 200)
  await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
  await page.mouse.wheel(200, 0)
  await expect.poll(() => output.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

for (const failed of [false, true]) {
  test(`Web process state follows streamed completion${failed ? " with a failed tool" : ""}`, async ({ page }) => {
    const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
    const messages = [
      userMessage(),
      assistantMessage(
        [
          {
            ...reasoningPart("prt_thought", "Review the input boundary."),
            time: { start: 1700000001000, end: 1700000003000 },
          },
          toolPart("prt_running", "bash", "running", { command: "bun test" }),
          textPart("prt_answer", "Checking the result"),
        ],
        { completed: false },
      ),
    ]
    const remote = await openConversation(page, messages, true)
    await transport.waitForConnection()
    const process = page.locator(".assistant-process")
    const header = process.locator(".assistant-process-header")
    await expect(header).toContainText("Thinking")
    await expect(header).toHaveAttribute("aria-expanded", "true")
    await expect.poll(async () => Number((await header.innerText()).match(/(\d+) s/)?.[1])).toBeGreaterThan(2)
    await header.click()
    await transport.send(partDelta("prt_answer", " while the command runs."))
    await expect(page.locator('[data-timeline-part-id="prt_answer"]')).toContainText("while the command runs")
    await expect(header).toHaveAttribute("aria-expanded", "false")
    await header.press("Enter")
    await expect(header).toHaveAttribute("aria-expanded", "true")
    await process.locator(".assistant-process-step-label").focus()
    const finished = assistantMessage([
      {
        ...reasoningPart("prt_thought", "Review the input boundary."),
        time: { start: 1700000001000, end: 1700000003000 },
      },
      failed
        ? toolPart("prt_running", "bash", "error", { command: "bun test" }, { error: "A test failed" })
        : toolPart("prt_running", "bash", "completed", { command: "bun test" }, { output: "2 pass\n0 fail" }),
      textPart("prt_answer", "Checking the result while the command runs."),
    ])
    // A history read after idle must observe the state already published by SSE.
    messages[1] = finished
    remote.idle()
    const history = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/session/${sessionID}/message`,
    )
    await transport.send(partUpdated(finished.parts[1]))
    await transport.send(messageUpdated(finished.info))
    await transport.send(status("idle"))
    const persisted: TimelineMessage[] = await (await history).json()
    expect(persisted[1]?.parts.find((part) => part.id === "prt_running")).toMatchObject({
      state: { status: failed ? "error" : "completed" },
    })
    await expect(header).toContainText("Thought")
    await expect(header).not.toContainText("Failed")
    await expect(header).toContainText("2 s")
    await expect(header).toHaveAttribute("aria-expanded", "false")
    await expect(header).toBeFocused()
    await expect(process.locator(".assistant-process-steps")).toHaveAttribute("inert", "")
    if (failed) {
      await header.click()
      await process.locator('[data-tool-part-id="prt_running"] .web-tool-row').click()
      await expect(process).toContainText("A test failed")
    }
    await page.reload()
    await expect(header).toContainText("Thought")
    await expect(header).not.toContainText("Failed")
  })
}

test("recovered tool errors stay inspectable without marking the completed process failed", async ({ page }) => {
  await openConversation(page, [
    userMessage(),
    assistantMessage([
      toolPart("prt_missing", "read", "error", { filePath: "src/missing.ts" }, { error: "File not found" }),
      toolPart(
        "prt_recovered",
        "read",
        "completed",
        { filePath: "src/actual.ts" },
        { output: "export const value = 2" },
      ),
      toolPart("prt_test", "bash", "error", { command: "bun test" }, { error: "Expected 2, received 1" }),
      toolPart("prt_retest", "bash", "completed", { command: "bun test" }, { output: "2 pass, 0 fail" }),
      textPart("prt_answer", "The corrected implementation passes both tests."),
    ]),
  ])
  const process = page.locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  await expect(header).toContainText("Thought")
  await expect(header).not.toContainText("Failed")
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await header.click()
  await process.locator(".web-context-group > button").click()
  await process.locator('[data-timeline-part-id="prt_missing"] .web-tool-row').click()
  await expect(process.locator('[data-timeline-part-id="prt_missing"] pre')).toContainText("File not found")
  await process.locator('[data-tool-part-id="prt_test"] .web-tool-row').click()
  await expect(process).toContainText("Expected 2, received 1")
  await process.locator('[data-tool-part-id="prt_retest"] .web-tool-row').click()
  await expect(process).toContainText("2 pass, 0 fail")
  await expect(page.locator('[data-timeline-part-id="prt_answer"]')).toContainText("passes both tests")
})

test("a real model failure remains visible separately from the thinking summary", async ({ page }) => {
  await openConversation(page, [
    userMessage(),
    assistantMessage([reasoningPart("prt_thought", "Inspect the source before answering.")], {
      error: { name: "UnknownError", data: { message: "Provider request failed after retries" } },
    }),
  ])
  await expect(page.locator(".assistant-process-header")).toContainText("Thought")
  await expect(page.locator(".error-card")).toHaveText("Provider request failed after retries")
  await page.reload()
  await expect(page.locator(".error-card")).toHaveText("Provider request failed after retries")
})

for (const aborted of [false, true]) {
  test(`a historical unfinished process stays settled during the next Web request${aborted ? " after an explicit stop" : " without completion metadata"}`, async ({
    page,
  }) => {
    const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
    const messages: TimelineMessage[] = [
      userMessage(),
      assistantMessage([reasoningPart("prt_old_thought", "This earlier request was stopped.")], {
        completed: false,
        ...(aborted ? { error: { name: "MessageAbortedError" as const, data: { message: "Stopped" } } } : {}),
      }),
    ]
    const remote = await openConversation(page, messages)
    await transport.waitForConnection()
    // The process itself remains addressable across idle, new-user admission and reload.
    const historical = page.locator(".assistant-process").first()
    await expect(historical).toHaveAttribute("data-active", "false")
    await historical.locator(".assistant-process-header").click()
    await expect(historical.locator(".assistant-process-header")).toHaveAttribute("aria-expanded", "true")
    const nextUser = userMessage(undefined, { id: "msg_2000_next_user", created: 1700000010000 })
    messages.push(nextUser)
    remote.busy()
    await transport.send(messageUpdated(nextUser.info))
    for (const part of nextUser.parts) await transport.send(partUpdated(part))
    await transport.send(status("busy"))
    await expect(historical).toHaveAttribute("data-active", "false")
    await expect(historical.locator(".web-thinking-dot")).toHaveCount(0)
    await expect(historical.locator(".assistant-process-header")).toHaveAttribute("aria-expanded", "true")
    await page.reload()
    await transport.waitForConnection()
    await expect(historical).toHaveAttribute("data-active", "false")
    const next = assistantMessage([reasoningPart("prt_next_thought", "Only the current request is working.")], {
      id: "msg_2001_next_assistant",
      parentID: nextUser.info.id,
      created: 1700000011000,
      completed: false,
    })
    messages.push(next)
    await transport.send(messageUpdated(next.info))
    for (const part of next.parts) await transport.send(partUpdated(part))
    await expect(page.locator(".assistant-process")).toHaveCount(2)
    await expect(historical).toHaveAttribute("data-active", "false")
    await expect(page.locator(".assistant-process").last()).toHaveAttribute("data-active", "true")
    const finished = assistantMessage([reasoningPart("prt_next_thought", "Only the current request is working.")], {
      id: next.info.id,
      parentID: nextUser.info.id,
      created: 1700000011000,
    })
    messages[messages.length - 1] = finished
    remote.idle()
    await transport.send(messageUpdated(finished.info))
    await transport.send(status("idle"))
    await expect(page.locator('.assistant-process[data-active="true"]')).toHaveCount(0)
  })
}

for (const source of ["snapshot", "live"] as const) {
  test(`native memory notices preserve the final answer and copy action through ${source} and reload`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    const answerText = "Readonly review complete. LEDGER_LUNA_FINISHED"
    const history: SessionMessage[] = [
      { id: "msg_1000_memory_command", type: "user", text: "/memory", time: { created: 1700000000000 } },
      {
        id: "msg_1001_memory_command_output",
        type: "synthetic",
        sessionID,
        text: "Memory command output remains visible",
        time: { created: 1700000000100 },
        metadata: { memoryCommandOutput: true, modelVisible: false, parentID: "msg_1000_memory_command" },
      },
      {
        id: "msg_1002_review_user",
        type: "user",
        text: "Review the ledger without edits",
        time: { created: 1700000001000 },
      },
      {
        id: "msg_1003_review_answer",
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 1700000001100, completed: 1700000002000 },
        finish: "stop",
        content: [
          { id: "prt_2000_memory_narration", type: "text", text: "Inspecting the ledger contract before answering." },
          { id: "prt_2001_memory_final", type: "text", text: answerText },
        ],
      },
    ]
    const notices: Extract<SessionMessage, { type: "synthetic" }>[] = ["Saved", "Improved"].map((verb, index) => ({
      id: `msg_100${4 + index}_memory_notice`,
      type: "synthetic",
      sessionID,
      text: `${verb} 2 memories`,
      time: { created: 1700000003000 + index },
      // Real durable sidechain shape: there is no parentID or displayRole.
      metadata: {
        modelVisible: false,
        memorySavedVerb: verb,
        memorySavedPaths: ["C:/Stodex/memory/feedback.md", "C:/Stodex/memory/project.md"],
      },
    }))
    if (source === "snapshot") history.push(...notices)
    await openConversation(page, [], false, history)
    await transport.waitForConnection()
    const answer = page.locator('[data-component="text-part"][data-timeline-part-id="prt_2001_memory_final"]')
    if (source === "live") {
      await expect(answer).toBeVisible()
      for (const notice of notices) {
        history.push(notice)
        const refreshed = page.waitForResponse(
          (response) => new URL(response.url()).pathname === `/api/session/${sessionID}/message`,
        )
        await transport.send({
          directory: session().directory,
          payload: {
            id: `evt_${notice.id}`,
            type: "session.next.synthetic",
            properties: {
              sessionID,
              messageID: notice.id,
              text: notice.text,
              metadata: notice.metadata,
              timestamp: notice.time.created,
            },
          },
        })
        await refreshed
        await expect(page.getByText(notice.text, { exact: true })).toBeVisible()
        await expect(answer).toBeVisible()
      }
    }
    const inspect = async () => {
      const header = page.locator(".assistant-process-header")
      await expect(header).toHaveAttribute("aria-expanded", "false")
      await expect(answer).toContainText(answerText)
      await expect(answer).toBeVisible()
      expect(await answer.evaluate((element) => element.closest(".assistant-process") === null)).toBe(true)
      for (const notice of notices) {
        const row = page.locator(`[data-component="text-part"][data-timeline-part-id="${notice.id}:text"]`)
        await expect(row).toContainText(notice.text)
        await expect(row).toBeVisible()
        expect(await row.evaluate((element) => element.closest(".assistant-process") === null)).toBe(true)
        await expect(row.locator('[data-slot="text-part-copy-wrapper"]')).toHaveCount(0)
      }
      await expect(page.getByText("Memory command output remains visible", { exact: true })).toBeVisible()
      await answer.hover()
      await expect(answer.locator('[data-slot="text-part-copy-wrapper"]')).toHaveCSS("pointer-events", "auto")
      await answer.getByRole("button", { name: "Copy response", exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(answerText)
      await header.click()
      const note = page.locator(".assistant-process-step-label")
      await expect(note).toContainText("Inspecting the ledger contract")
      await expect(note).toHaveAttribute("aria-expanded", "false")
      await note.click()
      await expect(
        page.locator('.assistant-process [data-timeline-part-id="prt_2000_memory_narration"]'),
      ).toContainText("Inspecting the ledger contract")
      await note.click()
      await expect(note).toHaveAttribute("aria-expanded", "false")
      await expect(page.locator('.assistant-process [data-timeline-part-id="prt_2000_memory_narration"]')).toHaveCount(
        0,
      )
      await header.click()
      await expect(answer).toBeVisible()
    }
    await inspect()
    await page.reload()
    await inspect()
  })
}

test("legacy assistant text resembling a memory notice remains ordinary narration", async ({ page }) => {
  await openConversation(page, [
    userMessage(),
    assistantMessage([
      textPart("prt_3000_legacy_memory_words", "Saved 2 memories"),
      textPart("prt_3001_legacy_final", "Legacy final answer"),
    ]),
  ])
  const inspect = async () => {
    await expect(page.locator('[data-timeline-part-id="prt_3001_legacy_final"]')).toBeVisible()
    await expect(page.locator(".assistant-process-header")).toHaveAttribute("aria-expanded", "false")
    await page.locator(".assistant-process-header").click()
    const note = page.locator(".assistant-process-step-label")
    await expect(note).toContainText("Saved 2 memories")
    await expect(note).toHaveAttribute("aria-expanded", "false")
    await note.click()
    await expect(
      page.locator('.assistant-process [data-timeline-part-id="prt_3000_legacy_memory_words"]'),
    ).toContainText("Saved 2 memories")
    await note.click()
    await expect(note).toHaveAttribute("aria-expanded", "false")
    await expect(page.locator('.assistant-process [data-timeline-part-id="prt_3000_legacy_memory_words"]')).toHaveCount(
      0,
    )
    await page.locator(".assistant-process-header").click()
  }
  await inspect()
  await page.reload()
  await inspect()
})

async function openConversation(page: Page, messages: TimelineMessage[], working = false, native?: SessionMessage[]) {
  const sessionStatus = { [sessionID]: { type: working ? "busy" : "idle" } }
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus,
  })
  if (native)
    await page.route(`**/api/session/${sessionID}/message?*`, (route) =>
      route.fulfill({
        json: { data: native.toReversed(), cursor: {} },
        headers: { "access-control-allow-origin": "*" },
      }),
    )
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({
        general: {
          newLayoutDesigns: true,
          showReasoningSummaries: true,
          editToolPartsExpanded: false,
          shellToolPartsExpanded: false,
        },
      }),
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  return {
    idle: () => (sessionStatus[sessionID] = { type: "idle" }),
    busy: () => (sessionStatus[sessionID] = { type: "busy" }),
  }
}
