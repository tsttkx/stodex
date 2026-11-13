import { expect, test } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../../smoke/session-timeline.fixture"
import { mockStodexServer } from "../../utils/mock-server"
import { installSseTransport } from "../../utils/sse-transport"
import { startChromeTrace } from "../chrome-trace"
import { session, sessionID } from "./fixture"

test("native history reconciliation stays interactive across streaming, disclosure and a full-history jump", async ({
  page,
}, info) => {
  const history: SessionMessage[] = Array.from({ length: 240 }, (_, index): SessionMessage[] => {
    const id = `msg_native_${String(index).padStart(4, "0")}`
    return [
      { id: `${id}_user`, type: "user", text: `Review original source ${index}`, time: { created: index * 3 + 1 } },
      {
        id: `${id}_assistant`,
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: index * 3 + 2, completed: index * 3 + 3 },
        content: [
          {
            id: "text",
            type: "text",
            text: `Source review ${index}\n\n| Evidence | Result |\n| --- | --- |\n${"| Original constraint | Verified |\n".repeat(30)}`,
          },
          {
            id: "read",
            type: "tool",
            name: "read",
            time: { created: index * 3 + 2, completed: index * 3 + 3 },
            state: {
              status: "completed",
              input: { filePath: `src/history-${index}.ts` },
              structured: {},
              content: [{ type: "text", text: "Preserved original source.\n".repeat(200) }],
            },
          },
        ],
      },
    ]
  }).flat()
  const current: Extract<SessionMessage, { type: "assistant" }> = {
    id: "msg_zzzz_live_assistant",
    type: "assistant",
    agent: "general",
    model: { providerID: "stodex", id: "claude-opus-4-6" },
    time: { created: Date.now() },
    content: [
      { id: "intro", type: "text", text: "Native stream remains active." },
      {
        id: "thought",
        type: "reasoning",
        text: "Inspecting original evidence.\n".repeat(600),
        time: { created: Date.now() },
      },
    ],
  }
  const messages: SessionMessage[] = [
    ...history,
    { id: "msg_zzzz_live_user", type: "user", text: "Continue source review", time: { created: Date.now() - 1 } },
    current,
  ]
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessionStatus: { [sessionID]: { type: "busy" } },
    pageMessages: () => ({ items: [] }),
  })
  const observed = { reads: 0, sequence: 0 }
  // Use the real native wire shape. Legacy info/parts fixtures skip part_order reconciliation.
  await page.route(`**/api/session/${sessionID}/message?*`, async (route) => {
    observed.reads++
    await route.fulfill({ json: { data: messages.toReversed(), cursor: {} } })
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.getByText("Native stream remains active.", { exact: true })).toBeInViewport()
  await transport.waitForConnection()
  const stopTrace = await startChromeTrace(page, info.title)
  const event = (type: string, properties: Record<string, unknown>) => ({
    directory: session().directory,
    payload: {
      id: `native-event-${++observed.sequence}`,
      type: `session.next.${type}`,
      properties: { sessionID, assistantMessageID: current.id, timestamp: Date.now(), ...properties },
    },
  })
  try {
    for (const cycle of [0, 1, 2]) {
      const callID = `native-write-${cycle}`
      await transport.send(event("tool.input.started", { callID, name: "write" }))
      await transport.burst(
        Array.from({ length: 384 }, () =>
          event("tool.input.delta", {
            callID,
            delta: "Preserve original source and constraints.\n".repeat(4),
          }),
        ),
      )
      const input = page.locator('[contenteditable="true"]').first()
      await input.fill(`Still responsive after burst ${cycle}`)
      await expect(input).toHaveText(`Still responsive after burst ${cycle}`)
      const process = viewport.locator(".assistant-process-header").last()
      await process.click()
      await expect(process).toHaveAttribute("aria-expanded", cycle % 2 === 0 ? "true" : "false")
      const filePath = `src/live-${cycle}.ts`
      current.content.push({
        id: callID,
        type: "tool",
        name: "write",
        time: { created: Date.now(), completed: Date.now() },
        state: { status: "completed", input: { filePath }, structured: {}, content: [{ type: "text", text: "Saved" }] },
      })
      const reads = observed.reads
      await transport.send(event("tool.called", { callID, tool: "write", input: { filePath } }))
      await transport.send(
        event("tool.success", {
          callID,
          tool: "write",
          input: { filePath },
          structured: {},
          content: [{ type: "text", text: "Saved" }],
        }),
      )
      await expect.poll(() => observed.reads).toBeGreaterThan(reads)
    }
    await viewport.hover()
    await page.mouse.wheel(0, -10_000_000)
    const jump = page.locator('[data-slot="session-jump-to-latest"] button')
    await expect(jump).toBeEnabled()
    await expect
      .poll(() => viewport.evaluate((el) => (el.scrollHeight - el.clientHeight - el.scrollTop) / el.clientHeight))
      .toBeGreaterThan(20)
    // The current message must remain off screen while the background task emits.
    await transport.send(event("reasoning.delta", { reasoningID: "thought", delta: " Continuing evidence review." }))
    await expect(viewport.getByText("Native stream remains active.", { exact: true })).not.toBeInViewport()
    await jump.click()
    await expect(viewport.getByText("Native stream remains active.", { exact: true })).toBeInViewport()
    await expect(page.locator('[contenteditable="true"]').first()).toHaveText("Still responsive after burst 2")
    await page.locator('[contenteditable="true"]').first().fill("")
    await expect(page.getByRole("button", { name: /^(Stop|停止)$/ })).toBeVisible()
  } finally {
    const trace = await stopTrace?.()
    if (trace) await info.attach("chrome-trace", { path: trace, contentType: "application/json" })
  }
})
