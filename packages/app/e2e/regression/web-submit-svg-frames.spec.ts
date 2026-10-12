import { readFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { session, sessionID } from "../performance/timeline-stability/fixture"

test("atomic submit SVG stays consistent across drawable frames and retained composer transitions", async ({
  page,
}, testInfo) => {
  const alternateID = "ses_svg_frame_other"
  const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
  const status = { [sessionID]: { type: "idle" }, [alternateID]: { type: "idle" } }
  const prompts: string[] = []
  const writes: string[] = []
  await page.addInitScript(
    ({ server, ids }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { server: fixture.serverKey, ids: [sessionID, alternateID] },
  )
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    sessions: [session(), session({ id: alternateID, title: "Other SVG session" })],
    directory: session().directory,
    project: fixture.project,
    provider: {
      all: [
        ...fixture.provider.all,
        {
          id: "local",
          name: "Local",
          models: { luna: { id: "luna", name: "Local Luna", limit: { context: 200_000 } } },
        },
      ],
      connected: ["stodex", "local"],
      default: { stodex: "claude-opus-4-6", local: "luna" },
    },
    pageMessages: () => ({ items: [] }),
    sessionStatus: status,
  })
  await page.route(/\/session\/status(?:\?.*)?$/, (route) => route.fulfill({ json: status }))
  await page.route(/\/config(?:\?.*)?$/, (route) => route.fulfill({ json: { model: "stodex/claude-opus-4-6" } }))
  await page.route(/\/api\/session\/[^/]+\/(model|agent)(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, (route) => {
    prompts.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 204 })
  })
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  await page.goto(href(sessionID))
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  await transport.waitForConnection()
  const source = await readFile(new URL("../utils/submit-svg-observer.js", import.meta.url), "utf8")
  const observing = page.evaluate<unknown>(source.replace("})(60000)", "})(15000)"))
  const submit = page.locator('[data-action="prompt-submit"]')
  const editor = page.locator('[data-component="prompt-input"]')
  const inspect = async (busy: boolean) => {
    await expect(submit).toHaveCount(1)
    await expect
      .poll(() =>
        submit.evaluate((element) => ({
          label: element.getAttribute("aria-label"),
          icon: element.getAttribute("data-icon"),
          href: element.querySelector("svg use")?.getAttribute("href"),
          uses: element.querySelectorAll("svg use").length,
        })),
      )
      .toEqual({
        label: busy ? "Stop" : "Send",
        icon: busy ? "stop" : "arrow-up",
        href: busy ? "#stodex-icon-stop" : "#stodex-icon-arrow-up",
        uses: 1,
      })
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
  }
  const picker = async () => {
    await page.locator('[data-action="prompt-model"]').click()
    await expect(page.locator('[data-option-key="stodex:claude-opus-4-6"]')).toHaveAttribute(
      "data-selected-model",
      "true",
    )
    await page.keyboard.press("Escape")
  }
  const emit = async (busy: boolean, id: string) => {
    status[sessionID].type = busy ? "busy" : "idle"
    await transport.send({
      directory: session().directory,
      payload: { id, type: "session.status", properties: { sessionID, status: status[sessionID] } },
    })
  }
  const screenshots: unknown[] = []
  try {
    await picker()
    await editor.fill("Controlled SVG frame diagnosis")
    await inspect(false)
    await submit.click()
    await expect.poll(() => prompts.length).toBe(1)
    await expect(editor).toHaveText("")
    await emit(true, "evt_svg_frames_busy")
    await inspect(true)
    await picker()
    for (const id of [alternateID, sessionID, alternateID, sessionID]) {
      await page
        .locator(`[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(id)}"]`)
        .click()
      await expect(page).toHaveURL(href(id))
      await inspect(id === sessionID)
    }
    await submit.hover()
    await expect(page.locator('[data-component="tooltip-v2"]')).toBeVisible()
    const button = await submit.elementHandle()
    if (!button) throw new Error("Submit button unavailable for same-node screenshot bracket")
    const snapshot = () =>
      button.evaluate((element) => ({
        at: Date.now(),
        connected: element.isConnected,
        pathname: location.pathname,
        icon: element.getAttribute("data-icon"),
        label: element.getAttribute("aria-label"),
        href: element.querySelector("svg use")?.getAttribute("href"),
      }))
    const before = await snapshot()
    await page.screenshot({ path: testInfo.outputPath("stop-same-node-bracket.png") })
    const after = await snapshot()
    screenshots.push({ before, after })
    expect(before.connected && after.connected).toBe(true)
    expect(before.icon).toBe("stop")
    expect(after.href).toBe("#stodex-icon-stop")
    await editor.fill("A follow-up changes Stop into Send")
    await inspect(false)
    await editor.fill("")
    await inspect(true)
    await emit(false, "evt_svg_frames_idle")
    await inspect(false)
    await expect(submit).toBeDisabled()
  } finally {
    const observed = await observing
    if (!record(observed) || !Array.isArray(observed.samples)) throw new Error("Malformed read-only observation")
    await testInfo.attach("atomic-submit-svg-observations", {
      body: JSON.stringify({ observed, screenshots }, null, 2),
      contentType: "application/json",
    })
    const mutationMismatches = observed.samples.filter(
      (entry) =>
        record(entry) &&
        String(entry.phase).includes("mutation") &&
        Array.isArray(entry.buttons) &&
        entry.buttons.some((button) => record(button) && button.mismatch === true),
    ).length
    console.log(
      JSON.stringify({
        frames: observed.frames,
        drawableMismatches: observed.mismatchedFrames,
        longestDrawableMismatch: observed.longest,
        mutationMismatches,
        dropped: observed.dropped,
        observationCostMs: observed.costMs,
      }),
    )
  }
  const observed = await observing
  if (!record(observed)) throw new Error("Malformed read-only observation")
  expect(observed.frames).toBeGreaterThan(30)
  expect(observed.dropped).toBe(0)
  expect(observed.mismatchedFrames).toBe(0)
  expect(writes.some((path) => /\/(interrupt|command)$/.test(path))).toBe(false)
  expect(prompts).toHaveLength(1)
})

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
