import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const childID = "ses_existing_static_coordinator"
const assistantID = "msg_1001_resume_assistant"
const callID = "call_resume_coordinator"
const description = "Revise the acceptance evidence in the existing coordinator"
const childAnswer = "Existing coordinator transcript: the original execution and review evidence remain intact."
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const result = {
  title: description,
  metadata: {
    sessionId: childID,
    parentSessionId: sessionID,
    background: true,
    model: "codemao/gpt-5.6-luna",
    coordinator_execution: "exe_original_review",
  },
  // The link must come from metadata, not a parsed task result or a title match.
  output: "<task_result>Existing coordinator resumed.</task_result>",
}

for (const source of ["snapshot", "live"] as const) {
  test(`Static Task ${source} wrapper opens the resumed child despite its old title and survives return/reload`, async ({
    page,
  }) => {
    const state = { completed: source === "snapshot", held: false, childReads: 0, writes: [] as string[] }
    const gate = Promise.withResolvers<void>()
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    const child = {
      ...session(),
      id: childID,
      parentID: sessionID,
      title: "Run the original read-only audit (@coordinator subagent)",
    }
    await mockStodexServer(page, {
      directory: session().directory,
      project: project(),
      provider: fixture.provider,
      sessions: [session(), child],
      pageMessages: () => ({ items: [] }),
      sessionStatus: {},
    })
    await page.route(
      (url) => url.pathname === `/session/${sessionID}/children`,
      (route) => route.fulfill({ json: [child] }),
    )
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      async (route) => {
        if (state.held) await gate.promise
        const messages: SessionMessage[] = [
          {
            id: "msg_1000_resume_user",
            type: "user",
            text: "Resume the existing Static coordinator.",
            time: { created: 1700000000000 },
          },
          {
            id: assistantID,
            type: "assistant",
            agent: "general",
            model: { providerID: "stodex", id: "claude-opus-4-6" },
            time: { created: 1700000000100, ...(state.completed ? { completed: 1700000000300 } : {}) },
            ...(state.completed ? { finish: "stop" } : {}),
            content: [
              {
                id: callID,
                type: "tool",
                name: "task",
                provider: { executed: false },
                time: { created: 1700000000100, ...(state.completed ? { completed: 1700000000200 } : {}) },
                state: state.completed
                  ? {
                      status: "completed",
                      input: { description, subagent_type: "coordinator", task_id: childID },
                      structured: result,
                      content: [],
                      outputPaths: [],
                    }
                  : {
                      status: "running",
                      input: { description, subagent_type: "coordinator", task_id: childID },
                      structured: {},
                      content: [],
                    },
              },
              { id: "txt_resume", type: "text", text: "Host resume request recorded." },
            ],
          },
        ]
        await route.fulfill({ json: { data: messages.toReversed(), cursor: {} } })
      },
    )
    await page.route(
      (url) => url.pathname === `/api/session/${childID}/message`,
      async (route) => {
        state.childReads += 1
        const messages: SessionMessage[] = [
          { id: "msg_0000_child_user", type: "user", text: "Original audit task.", time: { created: 1690000000000 } },
          {
            id: "msg_0001_child_assistant",
            type: "assistant",
            agent: "coordinator",
            model: { providerID: "stodex", id: "claude-opus-4-6" },
            time: { created: 1690000000100, completed: 1690000000200 },
            finish: "stop",
            content: [{ id: "txt_child", type: "text", text: childAnswer }],
          },
        ]
        await route.fulfill({ json: { data: messages.toReversed(), cursor: {} } })
      },
    )
    page.on("request", (request) => {
      if (["GET", "OPTIONS"].includes(request.method())) return
      const path = new URL(request.url()).pathname
      if (/^\/api\/session\/[^/]+\/runtime\/(?:open|close)$/.test(path) || path === "/session/usage") return
      state.writes.push(path)
    })
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    })
    try {
      await page.goto(href(sessionID))
      await transport.waitForConnection()
      const card = await taskCard(page)
      await expect(card).toContainText(description)
      if (source === "live") {
        expect(await card.evaluate((element) => element.closest("a")?.getAttribute("href") ?? null)).toBeNull()
        state.held = true
        state.completed = true
        await transport.send({
          directory: session().directory,
          payload: {
            id: "evt_static_resume_success",
            type: "session.next.tool.success",
            properties: {
              sessionID,
              assistantMessageID: assistantID,
              callID,
              timestamp: 1700000000200,
              structured: result,
              content: [],
              provider: { executed: false },
            },
          },
        })
      }
      await expect
        .poll(() => card.evaluate((element) => element.closest("a")?.getAttribute("href") ?? null))
        .toContain(`/session/${childID}`)
      await expect(card).toContainText("(background)")
      await card.click()
      await expect(page).toHaveURL(href(childID))
      await expect(page.locator('[data-component="session-timeline"]:visible')).toContainText(childAnswer)
      expect(state.childReads).toBeGreaterThan(0)
      state.held = false
      gate.resolve()
      await page.goBack()
      await expect(page).toHaveURL(href(sessionID))
      await expect(page.locator('[data-component="session-timeline"]:visible')).toContainText(
        "Host resume request recorded.",
      )
      await page.reload()
      const restored = await taskCard(page)
      await expect
        .poll(() => restored.evaluate((element) => element.closest("a")?.getAttribute("href") ?? null))
        .toContain(`/session/${childID}`)
      await restored.click()
      await expect(page).toHaveURL(href(childID))
      await expect(page.locator('[data-component="session-timeline"]:visible')).toContainText(childAnswer)
      await page.goBack()
      await expect(page).toHaveURL(href(sessionID))
      expect(state.writes).toEqual([])
    } finally {
      state.held = false
      gate.resolve()
    }
  })
}

async function taskCard(page: Page) {
  const timeline = page.locator('[data-component="session-timeline"]:visible')
  const process = timeline.locator(".assistant-process-header")
  await expect(process).toBeVisible()
  if ((await process.getAttribute("aria-expanded")) !== "true") await process.click()
  const row = timeline.locator(`[data-tool-part-id="${callID}"] > .web-tool-row`)
  await expect(row).toBeVisible()
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click()
  const card = timeline.locator(`[data-tool-part-id="${callID}"] [data-component="task-tool-card"]`)
  await expect(card).toBeVisible()
  return card
}
