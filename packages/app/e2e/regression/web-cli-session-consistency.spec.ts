import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test, type Page } from "@playwright/test"
import { createStodexClient, type SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

// This suite intentionally uses a real, already-running server and model. It is
// opt-in and retains its sessions so another CLI/Web client can inspect them.
const enabled = process.env.STODEX_CLI_WEB_E2E === "1"
const server = process.env.STODEX_CLI_WEB_SERVER ?? "http://127.0.0.1:43566"
const directory = process.env.STODEX_CLI_WEB_DIRECTORY ?? ""
const providerID = process.env.STODEX_CLI_WEB_PROVIDER ?? "tiaohe"
const modelID = process.env.STODEX_CLI_WEB_MODEL ?? "gpt-5.6-luna"
const client = createStodexClient({ headers: realServerHeaders(), baseUrl: server, directory })
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })

test.describe("Real CLI and Web session continuity", () => {
  test.skip(!enabled, "Requires an explicitly selected, already-running isolated server and real model")
  test.describe.configure({ timeout: 240_000 })

  test("CLI history, Web continuation, live CLI updates and offline recovery use one session", async ({
    page,
    context,
  }) => {
    expect(directory, "An isolated project directory must be explicitly supplied").not.toBe("")
    const marker = "CLI_WEB_ORCHID_6106"
    const sessionID = process.env.STODEX_CLI_WEB_SEED_SESSION ?? (await createSession("CLI-Web continuity"))
    await test.info().attach("retained-session", {
      body: JSON.stringify({ sessionID, directory, server }),
      contentType: "application/json",
    })
    const before = await messages(sessionID)
    await openRuntime(sessionID)
    if (!before.some((message) => message.type === "user" && message.text.includes(marker))) {
      await client.v2.session.prompt(
        { sessionID, prompt: { text: `请记住短语 ${marker}。本轮仅回复“已记住 ${marker}”。不要调用工具或修改文件。` } },
        options(),
      )
      await completed(
        sessionID,
        before.map((message) => message.id),
        marker,
      )
    }

    const requests: { method: string; path: string }[] = []
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname
      if (path.includes(sessionID)) requests.push({ method: request.method(), path })
    })
    await openWeb(page, sessionID)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)

    const initial = await messages(sessionID)
    const prompt = `现在从 Web 继续同一任务：上一轮让我记住的核验短语是什么？只回复该短语，不要调用工具或修改文件。核验请求 ${Date.now()}。`
    await sendWeb(page, sessionID, prompt)
    await completed(
      sessionID,
      initial.map((message) => message.id),
      marker,
    )
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(prompt)
    const afterWeb = await messages(sessionID)
    expect(afterWeb.filter((message) => message.type === "user" && message.text === prompt)).toHaveLength(1)
    expect((await client.session.get({ sessionID }, options())).data?.directory).toBe(directory)
    expect(
      requests.some((request) => request.path === `/api/session/${sessionID}/prompt` && request.method === "POST"),
    ).toBe(true)
    expect(requests.some((request) => request.path === `/session/${sessionID}/prompt_async`)).toBe(false)

    const live = `CLI_LIVE_REPLY_6106_${Date.now()}`
    const attachment = path.join(directory, "test", "cli-web-continuity-note.txt")
    await mkdir(path.dirname(attachment), { recursive: true })
    await writeFile(attachment, `CLI/Web attachment continuity fixture\n${live}\n`, "utf8")
    await client.v2.session.prompt(
      {
        sessionID,
        prompt: {
          text: "继续当前任务。请只回复随附文本文件最后一行的核验短语，不修改任何文件。",
          files: [
            {
              uri: `data:text/plain;base64,${(await readFile(attachment)).toString("base64")}`,
              name: "cli-web-continuity-note.txt",
            },
          ],
        },
      },
      options(),
    )
    await completed(
      sessionID,
      afterWeb.map((message) => message.id),
      live,
    )
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(live)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("cli-web-continuity-note.txt")

    const beforeOffline = await messages(sessionID)
    const recovered = `CLI_OFFLINE_REPLY_6106_${Date.now()}`
    await context.setOffline(true)
    try {
      await client.v2.session.prompt(
        { sessionID, prompt: { text: `本轮只回复 ${recovered}，不要调用工具或修改文件。` } },
        options(),
      )
      await completed(
        sessionID,
        beforeOffline.map((message) => message.id),
        recovered,
      )
    } finally {
      await context.setOffline(false)
    }
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(recovered, { timeout: 30_000 })
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(recovered)
    await page.locator('[data-component="session-timeline"] .scroll-view__viewport').first().hover()
    await page.mouse.wheel(0, -5_000)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
    await test.info().attach("durable-cli-history", {
      body: JSON.stringify({ sessionID, messages: await messages(sessionID), requests }),
      contentType: "application/json",
    })
  })

  test("a legacy prompt remains visible and usable when Web continues through V2", async ({ page }) => {
    expect(directory).not.toBe("")
    const sessionID = await createSession("Legacy-Web continuity")
    const marker = "LEGACY_WEB_ASTER_6106"
    await test.info().attach("retained-session", {
      body: JSON.stringify({ sessionID, directory, server }),
      contentType: "application/json",
    })
    await client.session.promptAsync(
      {
        sessionID,
        noReply: true,
        model: { providerID, modelID },
        parts: [
          {
            type: "text",
            text: `旧版会话记忆核验：请记住短语 ${marker}，等待下一条消息再回复。不要调用工具或修改文件。`,
          },
        ],
      },
      options(),
    )
    await expect
      .poll(async () =>
        ((await client.session.messages({ sessionID }, options())).data ?? []).some((message) =>
          message.parts.some((part) => part.type === "text" && part.text.includes(marker)),
        ),
      )
      .toBe(true)
    const legacy = (await client.session.messages({ sessionID }, options())).data ?? []
    expect(
      legacy.some((message) => message.parts.some((part) => part.type === "text" && part.text.includes(marker))),
    ).toBe(true)

    await openWeb(page, sessionID)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
    const before = await messages(sessionID)
    const prompt = "从 Web 继续刚才的旧版任务：前一条消息要求记住的短语是什么？只回复短语，不调用工具或修改文件。"
    await sendWeb(page, sessionID, prompt)
    await completed(
      sessionID,
      before.map((message) => message.id),
      marker,
    )
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(prompt)
    const visible = await page.locator('[data-component="session-timeline"]').innerText()
    expect(visible.indexOf(marker)).toBeLessThan(visible.indexOf(prompt))
    expect((await client.session.get({ sessionID }, options())).data?.id).toBe(sessionID)
    await test.info().attach("mixed-durable-history", {
      body: JSON.stringify({
        sessionID,
        legacy: (await client.session.messages({ sessionID }, options())).data,
        projected: await messages(sessionID),
      }),
      contentType: "application/json",
    })
  })
})

async function createSession(title: string) {
  const session = (
    await client.session.create(
      { title: `${title} audit ${Date.now()}`, model: { providerID, id: modelID } },
      options(),
    )
  ).data
  if (!session) throw new Error("Session creation returned no session")
  return session.id
}

async function openRuntime(sessionID: string) {
  await client.v2.session.openRuntime({ sessionID }, options())
  await client.v2.session.switchModel({ sessionID, model: { providerID, id: modelID } }, options())
}

async function messages(sessionID: string) {
  const result: SessionMessage[] = []
  const cursors = new Set<string>()
  const ids = new Set<string>()
  let cursor: string | undefined
  do {
    const response = await client.v2.session.messages(
      { sessionID, limit: 200, ...(cursor ? { cursor } : { order: "asc" as const }) },
      options(),
    )
    if (!response.data) throw new Error(`CLI/Web history response missing for ${sessionID}`)
    response.data.data.forEach((message) => {
      if (ids.has(message.id)) throw new Error(`CLI/Web history repeated message ${message.id} in ${sessionID}`)
      ids.add(message.id)
      result.push(message)
    })
    cursor = response.data.cursor.next
    if (cursor && cursors.has(cursor)) throw new Error(`CLI/Web history repeated pagination cursor in ${sessionID}`)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return result
}

async function completed(sessionID: string, previous: string[], marker: string) {
  await expect
    .poll(
      async () => {
        const assistants = (await messages(sessionID))
          .filter((message): message is Extract<SessionMessage, { type: "assistant" }> => message.type === "assistant")
          .filter((message) => !previous.includes(message.id))
        const status = (await client.session.status({}, options())).data?.[sessionID]?.type ?? "idle"
        return {
          status,
          validReply: assistants.some(
            (message) =>
              message.model.providerID === providerID &&
              message.model.id === modelID &&
              !message.error &&
              message.time.completed !== undefined &&
              message.content.some((part) => part.type === "text" && part.text.includes(marker)),
          ),
          pendingAssistants: assistants
            .filter((message) => message.time.completed === undefined)
            .map((message) => message.id),
          assistantErrors: assistants.flatMap((message) =>
            message.error
              ? [
                  {
                    messageID: message.id,
                    model: `${message.model.providerID}/${message.model.id}`,
                    type: message.error.type,
                    message: message.error.message,
                  },
                ]
              : [],
          ),
        }
      },
      {
        timeout: 90_000,
        intervals: [250, 500, 1_000],
        message: `CLI/Web ${sessionID} must become idle with an error-free ${providerID}/${modelID} reply containing ${marker}; assistantErrors preserves provider failures such as 429, quota or gateway_concurrency_limit`,
      },
    )
    .toEqual({ status: "idle", validReply: true, pendingAssistants: [], assistantErrors: [] })
}

async function openWeb(page: Page, sessionID: string) {
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
    ),
  )
  const base = test.info().project.use.baseURL
  if (!base) throw new Error("The production preview baseURL is required")
  await page.goto(`/server/${base64Encode(base)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
}

async function sendWeb(page: Page, sessionID: string, text: string) {
  const response = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/session/${sessionID}/prompt` && response.request().method() === "POST",
  )
  await page.locator('[data-component="prompt-input"]').fill(text)
  await page.locator('[data-action="prompt-submit"]').click()
  expect((await response).ok()).toBe(true)
}
