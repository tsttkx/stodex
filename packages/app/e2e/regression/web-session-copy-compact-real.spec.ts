import { configureAgentViewShortcut, openAgentView } from "../utils/agent-view"
import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test, type Page } from "@playwright/test"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { assertUnchangedSessionHistory } from "../utils/session-history-invariant"

test.beforeEach(async ({ page }) => configureAgentViewShortcut(page))

const directory = process.env.STODEX_CAPABILITIES_DIRECTORY ?? ""
const server = process.env.STODEX_CAPABILITIES_SERVER ?? "http://127.0.0.1:4096"
const model = {
  providerID: process.env.STODEX_CAPABILITIES_PROVIDER ?? "codemao",
  id: process.env.STODEX_CAPABILITIES_MODEL ?? "gpt-5.6-luna",
}
const client = createStodexClient({ headers: realServerHeaders(), baseUrl: server, directory })
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })
const history = async (sessionID: string) =>
  (await client.v2.session.messages({ sessionID, order: "asc" }, options())).data.data
type History = Awaited<ReturnType<typeof history>>

function conversation(messages: History) {
  return messages.flatMap((message) => {
    if (message.type === "user") return [{ role: "user", text: message.text }]
    if (message.type === "assistant")
      return [
        {
          role: "assistant",
          text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
        },
      ]
    return []
  })
}

async function submit(page: Page, text: string, action: "Enter" | "Send") {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill(text)
  if (action === "Enter") await input.press("Enter")
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
}

async function settled(sessionID: string, minimumAssistants: number) {
  await expect
    .poll(
      async () => {
        const messages = await history(sessionID)
        const assistants = messages.filter((message) => message.type === "assistant")
        return (
          assistants.length >= minimumAssistants &&
          assistants.every((message) => !!message.time.completed && !message.error)
        )
      },
      { timeout: 180_000, intervals: [250, 500, 1000, 2000] },
    )
    .toBe(true)
  await expect
    .poll(async () => (await client.session.status({}, options())).data[sessionID]?.type ?? "idle", { timeout: 30_000 })
    .toBe("idle")
  const messages = await history(sessionID)
  messages
    .filter((message) => message.type === "assistant")
    .forEach((message) => expect(message.model).toMatchObject(model))
  return messages
}

async function seed(page: Page, title: string) {
  expect(directory, "An isolated real test project must be explicitly selected").not.toBe("")
  await page.setViewportSize({ width: 1600, height: 1000 })
  const session = (await client.session.create({ title, model }, options())).data
  const marker = `STODEX_AUDIT_${session.id.slice(-10)}`
  await page.goto(`/server/${base64Encode(server)}/session/${session.id}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await submit(
    page,
    `Remember the audit marker ${marker} for the rest of this conversation. Do not use tools or edit files. Reply exactly with ${marker}.`,
    "Send",
  )
  const messages = await settled(session.id, 1)
  expect(conversation(messages).at(-1)?.text).toContain(marker)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
  return { session, marker, messages }
}

test.describe("Real Web compact, foreground branch and background fork", () => {
  test.skip(
    process.env.STODEX_CAPABILITIES_E2E !== "1",
    "Requires a selected running host, isolated project and real Luna model",
  )
  test.setTimeout(300_000)

  for (const action of ["Enter", "Send"] as const) {
    test(`/compact ${action} persists a real summary, survives reload and preserves follow-up context`, async ({
      page,
    }) => {
      const source = await seed(page, `Compact ${action} audit`)
      const writes: string[] = []
      page.on("request", (request) => {
        if (request.method() === "POST") writes.push(new URL(request.url()).pathname)
      })
      const response = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === `/api/session/${source.session.id}/compact`,
        { timeout: 180_000 },
      )
      await submit(page, "/compact", action)
      expect((await response).ok()).toBe(true)
      await expect
        .poll(
          async () => (await history(source.session.id)).filter((message) => message.type === "compaction").length,
          { timeout: 180_000 },
        )
        .toBe(1)
      const compacted = await history(source.session.id)
      const summary = compacted.find((message) => message.type === "compaction")!
      expect(summary.reason).toBe("manual")
      expect(summary.summary.trim()).not.toBe("")
      expect(`${summary.summary}\n${summary.recent}`).toContain(source.marker)
      expect(writes.filter((path) => path.endsWith("/compact"))).toEqual([`/api/session/${source.session.id}/compact`])
      expect(writes.some((path) => /\/(prompt|prompt_async|command)$/.test(path))).toBe(false)
      await page.reload()
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
      expect((await history(source.session.id)).find((message) => message.id === summary.id)).toEqual(summary)
      const assistants = compacted.filter((message) => message.type === "assistant").length
      await submit(page, "Reply only with the audit marker I asked you to remember. Do not use tools.", action)
      const completed = await settled(source.session.id, assistants + 1)
      expect(conversation(completed).at(-1)?.text).toContain(source.marker)
      expect(completed.filter((message) => message.type === "compaction")).toHaveLength(1)
      await expect(page).toHaveURL(new RegExp(`/session/${source.session.id}$`))
    })

    test(`/branch ${action} opens the foreground copy immediately and preserves independent durable histories`, async ({
      page,
    }) => {
      const source = await seed(page, `Branch ${action} audit`)
      const title = action === "Enter" ? undefined : `Review branch ${source.session.id.slice(-8)}`
      const response = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === `/session/${source.session.id}/fork`,
      )
      await submit(page, title ? `/branch ${title}` : "/branch", action)
      expect((await response).ok()).toBe(true)
      await expect(page).not.toHaveURL(new RegExp(`/session/${source.session.id}$`))
      const branchID = page.url().split("/session/")[1]?.split(/[?#]/)[0]!
      expect(branchID).toMatch(/^ses_/)
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(source.marker)
      const branch = (await client.session.get({ sessionID: branchID }, options())).data
      expect(branch.title).toBe(title ?? `${source.session.title} (Branch)`)
      expect(branch.directory).toBe(source.session.directory)
      expect(conversation(await history(branchID))).toEqual(conversation(source.messages))
      assertUnchangedSessionHistory(source.messages, await history(source.session.id), {
        sessionID: source.session.id,
        memoryDirectory: process.env.STODEX_CAPABILITIES_MEMORY_DIRECTORY,
      })
      await page.reload()
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(source.marker)
      const answer = `BRANCH_ONLY_${branchID.slice(-8)}`
      await submit(page, `Do not use tools. Reply exactly ${answer}.`, action)
      const completed = await settled(
        branchID,
        source.messages.filter((message) => message.type === "assistant").length + 1,
      )
      expect(conversation(completed).at(-1)?.text).toContain(answer)
      assertUnchangedSessionHistory(source.messages, await history(source.session.id), {
        sessionID: source.session.id,
        memoryDirectory: process.env.STODEX_CAPABILITIES_MEMORY_DIRECTORY,
        forbiddenText: answer,
      })
      await page.goto(`/server/${base64Encode(server)}/session/${source.session.id}`)
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(source.marker)
      await expect(page.locator('[data-component="session-timeline"]')).not.toContainText(answer)
    })

    for (const task of [false, true]) {
      test(`/fork ${action} ${task ? "with a task" : "without an empty task"} creates a real background conversation and keeps the foreground session`, async ({
        page,
      }) => {
        const source = await seed(page, `Fork ${action} ${task ? "task" : "history"} audit`)
        const originalURL = page.url()
        const answer = `FORK_ONLY_${source.session.id.slice(-8)}`
        const response = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === `/api/agent-view/${source.session.id}/fork`,
        )
        await submit(page, task ? `/fork Do not use tools. Reply exactly ${answer}.` : "/fork", action)
        const created = await response
        expect(created.ok()).toBe(true)
        const child = ((await created.json()) as { data: { sessionID: string; directory: string } }).data
        expect(child.sessionID).not.toBe(source.session.id)
        expect(child.directory).toBe(source.session.directory)
        expect(page.url()).toBe(originalURL)
        const before = conversation(source.messages)
        const copied = task
          ? await settled(child.sessionID, source.messages.filter((message) => message.type === "assistant").length + 1)
          : await history(child.sessionID)
        expect(conversation(copied).slice(0, before.length)).toEqual(before)
        if (task) expect(conversation(copied).at(-1)?.text).toContain(answer)
        if (!task) expect(conversation(copied)).toEqual(before)
        assertUnchangedSessionHistory(source.messages, await history(source.session.id), {
          sessionID: source.session.id,
          memoryDirectory: process.env.STODEX_CAPABILITIES_MEMORY_DIRECTORY,
          forbiddenText: answer,
        })
        await openAgentView(page)
        const row = page.locator(`[data-agent-job-id="${child.sessionID}"]`)
        await expect(row).toBeVisible()
        await row.click()
        await expect(page).toHaveURL(new RegExp(`/session/${child.sessionID}$`))
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(source.marker)
        if (task) await expect(page.locator('[data-component="session-timeline"]')).toContainText(answer)
        await page.getByRole("button", { name: "Main conversation", exact: true }).click()
        await expect(page).toHaveURL(new RegExp(`/session/${source.session.id}$`))
        await row.click()
        await expect(page).toHaveURL(new RegExp(`/session/${child.sessionID}$`))
        await page.reload()
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(task ? answer : source.marker)
        expect(conversation(await history(child.sessionID))).toEqual(conversation(copied))
        await openAgentView(page)
        await page.getByRole("button", { name: "Main conversation", exact: true }).click()
        await expect(page).toHaveURL(new RegExp(`/session/${source.session.id}$`))
        assertUnchangedSessionHistory(source.messages, await history(source.session.id), {
          sessionID: source.session.id,
          memoryDirectory: process.env.STODEX_CAPABILITIES_MEMORY_DIRECTORY,
          forbiddenText: answer,
        })
      })
    }
  }
})
