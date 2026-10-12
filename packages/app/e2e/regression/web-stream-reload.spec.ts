import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const id = "ses_stream_reload"
const otherID = "ses_stream_other"
const assistantID = "msg_stream_002"
const textID = "prt_stream_text"
const reasoningID = "prt_stream_reasoning"
const directory = session().directory
const peerServer = `http://127.0.0.1:${Number(new URL(fixture.serverKey).port) + 1}`
const href = (sessionID = id, server = fixture.serverKey) => `/server/${base64Encode(server)}/session/${sessionID}`
const timeline = (page: Page) => page.locator('[data-component="session-timeline"]:visible')
const answer = (page: Page) => timeline(page).locator(".web-assistant-row [data-markdown-block]").last()
type Wire = { directory: string; payload: { type: string; properties: Record<string, unknown> } }
const releaseHeldSnapshots = new WeakMap<Page, () => void>()

test.use({ viewport: { width: 1440, height: 960 } })
test.afterEach(async ({ page }) => releaseHeldSnapshots.get(page)?.())

test("paused busy native prefixes survive reload and a second independent browser context before Text.Ended", async ({
  page,
  browser,
}, info) => {
  const state = await setup(page)
  await state.open()
  await expect(answer(page)).toHaveText(state.text)
  await expect(page.locator('[data-action="prompt-submit"]:visible')).toHaveAttribute("aria-label", "Stop")
  await page.reload()
  await expect(answer(page)).toHaveText(state.text)
  const second = await browser.newContext({ baseURL: info.project.use.baseURL })
  try {
    const view = await second.newPage()
    const independent = await setup(view)
    await independent.open()
    await expect(answer(view)).toHaveText(state.text)
    await expect(view.locator('[data-action="prompt-submit"]:visible')).toHaveAttribute("aria-label", "Stop")
    expect(independent.endedEvents).toBe(0)
    expect(independent.writes).toEqual([])
  } finally {
    await second.close()
  }
  expect(state.endedEvents).toBe(0)
  expect(state.writes).toEqual([])
})

for (const order of ["snapshot-first", "delta-first"] as const) {
  test(`${order} merges a UTF16 overlapping delta once without losing Unicode`, async ({ page }) => {
    const state = await setup(page, order === "delta-first")
    await state.open(false)
    if (order === "snapshot-first") await expect(answer(page)).toHaveText(state.text)
    else await expect.poll(() => state.reads.length).toBeGreaterThan(0)
    // Offset starts before the final existing emoji: snapshot and live bytes overlap.
    const offset = state.text.length - "🧪".length
    const delta = "🧪后续🙂完整"
    await state.delta("text", delta, offset)
    await state.delta("text", delta, offset)
    // Let the real SDK stream reader and reactive render finish their browser
    // turn before releasing the held HTTP snapshot; never mutate client stores.
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    state.release()
    await expect(answer(page)).toHaveText(state.text.slice(0, offset) + delta)
    await state.end("最终正文🙂完整且只出现一次")
    await expect(answer(page)).toHaveText("最终正文🙂完整且只出现一次")
    expect(state.writes).toEqual([])
  })
}

test("reasoning prefix and live overlap remain complete while an unfinished text stream stays busy", async ({
  page,
}) => {
  const state = await setup(page)
  await state.open()
  await state.delta("reasoning", "🧪推导完成🙂", state.reasoning.length - "🧪".length)
  const process = timeline(page).locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click()
  await process.locator(".assistant-process-step-label").click()
  await expect(timeline(page).locator('[data-component="reasoning-part"]')).toHaveText(
    state.reasoning.slice(0, -2) + "🧪推导完成🙂",
  )
  await expect(page.locator('[data-action="prompt-submit"]:visible')).toHaveAttribute("aria-label", "Stop")
  expect(state.endedEvents).toBe(0)
})

test("a gap requests a real head refresh and drains its contiguous tail without duplication", async ({ page }) => {
  const state = await setup(page)
  await state.open()
  const initialReads = state.reads.length
  state.text += "中间🙂段"
  await state.delta("text", "尾部🧪", state.text.length)
  await expect.poll(() => state.reads.length).toBeGreaterThan(initialReads)
  await expect(answer(page)).toHaveText(state.text + "尾部🧪")
  expect(state.writes).toEqual([])
})

test("legacy deltas without offsets still append and late previous-session deltas do not pollute the selected session", async ({
  page,
}) => {
  const state = await setup(page)
  await state.open()
  await state.delta("text", "旧协议🙂")
  await expect(answer(page)).toHaveText(state.text + "旧协议🙂")
  await page
    .locator(`[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(otherID)}"]`)
    .click()
  await expect(page).toHaveURL(href(otherID))
  await expect(answer(page)).toHaveText("Other session intact")
  await state.delta("text", "前会话迟到🧪")
  await expect(answer(page)).toHaveText("Other session intact")
  expect(state.writes).toEqual([])
})

test("a late head response from the previous server cannot overwrite the same session ID on the selected server", async ({
  page,
}) => {
  const state = await setup(page, true)
  await state.open(false)
  await expect.poll(() => state.reads.filter((read) => !read.peer).length).toBeGreaterThan(0)
  await page.goto(href(id, peerServer))
  await expect(answer(page)).toHaveText("Peer server intact")
  state.release()
  await expect.poll(() => state.completedOldReads).toBeGreaterThan(0)
  await expect(answer(page)).toHaveText("Peer server intact")
  expect(state.writes).toEqual([])
})

async function setup(page: Page, hold = false) {
  const gate = Promise.withResolvers<void>()
  const state = {
    text: "已接收中文🙂🧪",
    reasoning: "检查中文🙂🧪",
    finished: false,
    hold,
    endedEvents: 0,
    completedOldReads: 0,
    reads: [] as { id: string; peer: boolean }[],
    writes: [] as string[],
    release() {
      state.hold = false
      gate.resolve()
    },
  }
  const sessions = [
    session({ id, title: "Paused streamed answer" }),
    session({ id: otherID, title: "Other conversation" }),
  ]
  releaseHeldSnapshots.set(page, state.release)
  await mockStodexServer(page, {
    directory,
    project: project(),
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [id]: { type: "busy" } },
  })
  const sse = await installSseTransport<Wire>(page, { server: fixture.serverKey })
  page.on("request", (request) => {
    if (
      /\/api\/session\/[^/]+\/(?:prompt|interrupt|model)$/.test(new URL(request.url()).pathname) &&
      request.method() !== "GET"
    )
      state.writes.push(request.url())
  })
  const messages = (sessionID: string, peer: boolean): SessionMessage[] => [
    {
      id: sessionID === otherID ? "msg_stream_other_001" : "msg_stream_001",
      type: "user",
      text: `Render ${sessionID}`,
      time: { created: 1700000000000 },
    },
    {
      id: sessionID === otherID ? "msg_stream_other_002" : assistantID,
      type: "assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 1700000000100, ...(state.finished ? { completed: 1700000000900 } : {}) },
      ...(state.finished ? { finish: "stop" as const } : {}),
      content: [
        {
          id: reasoningID,
          type: "reasoning",
          text: state.reasoning,
          time: { created: 1700000000100 },
        },
        {
          id: textID,
          type: "text",
          text: peer ? "Peer server intact" : sessionID === otherID ? "Other session intact" : state.text,
        },
      ],
    },
  ]
  await page.route(/\/api\/session\/active(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { data: state.finished ? {} : { [id]: { type: "running" } } } }),
  )
  await page.route(/\/api\/session\/[^/]+\/message(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const sessionID = url.pathname.split("/")[3]!
    const peer = url.searchParams.get("streamPeer") === "true"
    const snapshot = messages(sessionID, peer)
    const data = url.searchParams.get("order") === "desc" ? snapshot.toReversed() : snapshot
    const messageID = url.pathname.split("/")[5]
    state.reads.push({ id: sessionID, peer })
    if (state.hold && !peer) await gate.promise
    await route
      .fulfill({
        json: messageID ? { data: snapshot.find((message) => message.id === messageID) } : { data, cursor: {} },
      })
      .catch(() => {})
    if (!peer) state.completedOldReads++
  })
  // A second fixture origin uses the same session ID; requests stay controlled and never reach a live backend.
  await page.route(`${peerServer}/**`, (route) => {
    const url = new URL(route.request().url())
    url.host = new URL(fixture.serverKey).host
    url.searchParams.set("streamPeer", "true")
    return route.fallback({ url: url.href })
  })
  await page.addInitScript(
    ({ server, peer, directory, id, otherID }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
      )
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: [server, peer],
          projects: {
            [server]: [{ worktree: directory, expanded: true }],
            [peer]: [{ worktree: directory, expanded: true }],
          },
          lastProject: { [server]: directory, [peer]: directory },
        }),
      )
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([id, otherID].map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { server: fixture.serverKey, peer: peerServer, directory, id, otherID },
  )
  const emit = (type: string, properties: Record<string, unknown>) =>
    sse.send({
      directory,
      payload: {
        type,
        properties: { sessionID: id, assistantMessageID: assistantID, timestamp: 1700000000500, ...properties },
      },
    })
  return Object.assign(state, {
    async open(wait = true) {
      await page.goto(href())
      await sse.waitForConnection()
      if (wait) await expect(answer(page)).toHaveText(state.text)
    },
    delta(kind: "text" | "reasoning", delta: string, offset?: number) {
      return emit(`session.next.${kind}.delta`, {
        [kind === "text" ? "textID" : "reasoningID"]: kind === "text" ? textID : reasoningID,
        delta,
        ...(offset === undefined ? {} : { offset }),
      })
    },
    async end(text: string) {
      state.text = text
      state.finished = true
      state.endedEvents++
      await emit("session.next.text.ended", { textID, text })
      await emit("session.next.step.ended", {
        finish: "stop",
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        usageKnown: true,
        costKnown: true,
      })
    },
  })
}
