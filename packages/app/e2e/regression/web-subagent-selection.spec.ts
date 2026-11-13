import { expect, test } from "@playwright/test"
import { writeFile } from "node:fs/promises"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const streaming of [false, true])
  test(`selecting words in a ${streaming ? "streaming" : "completed"} long child transcript preserves both reading positions`, async ({
    page,
  }, info) => {
    const childID = "ses_child_selection"
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    const messages = Array.from({ length: 45 }, (_, index) => [
      {
        id: `msg_select_${index}_a`,
        type: "user",
        text: `Request ${index}: ${"请检查字典编辑、JSON 导入与版本对比。".repeat((index % 3) + 2)}`,
        time: { created: 1700000000000 + index * 2000 },
      },
      {
        id: `msg_select_${index}_b`,
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: {
          created: 1700000001000 + index * 2000,
          ...(!streaming || index !== 44 ? { completed: 1700000001900 + index * 2000 } : {}),
        },
        ...(!streaming || index !== 44 ? { finish: "stop" } : {}),
        content: [
          {
            id: `prt_select_${index}`,
            type: "text",
            text: Array.from(
              { length: index === 44 ? 32 : (index % 4) + 2 },
              (_, paragraph) =>
                `Reply ${index}, paragraph ${paragraph}: ${"Reading this paragraph and selecting words must retain the same viewport position. ".repeat(3)}`,
            ).join("\n\n"),
          },
        ],
      },
    ]).flat()
    const child = { ...session(), id: childID, parentID: sessionID, title: "Selection review" }
    await mockStodexServer(page, {
      sessions: [session(), child],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
    })
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "*",
    }
    await page.route(`**/api/session/${sessionID}/agent-tasks*`, (route) =>
      route.request().method() === "OPTIONS"
        ? route.fulfill({ status: 204, headers })
        : route.fulfill({
            headers,
            json: {
              data: [
                {
                  taskID: "task_selection",
                  childID,
                  parentID: sessionID,
                  name: "Selection review",
                  description: "Check child reading stability",
                  agent: "general",
                  state: "running",
                  timeCreated: 1700000000000,
                  timeUpdated: 1700000000000,
                },
              ],
            },
          }),
    )
    await page.route(`**/api/session/${childID}/message*`, (route) =>
      route.request().method() === "OPTIONS"
        ? route.fulfill({ status: 204, headers })
        : route.fulfill({ headers, json: { data: messages.toReversed(), cursor: {} } }),
    )
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await transport.waitForConnection()
    await page.locator('[data-action="subagents-menu"]').click()
    await page.locator('[data-action="subagents-toggle"]').click()
    await page.locator(`button[data-subagent-session-id="${childID}"]`).click()
    const transcript = page.locator(`.web-workflow-transcript[data-session-id="${childID}"]`)
    await expect(transcript.locator("article[data-message-id]")).not.toHaveCount(0)
    const host = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    const draft = page.locator('[data-component="prompt-input"]')
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Performance.enable")
    const initialMetrics = await cdp.send("Performance.getMetrics")
    const results = []
    for (const fraction of [0, 0.25, 0.65, 1]) {
      await transcript.evaluate(
        (element, fraction) => element.scrollTo(0, fraction * (element.scrollHeight - element.clientHeight)),
        fraction,
      )
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      if (fraction === 1)
        await expect(async () => {
          await transcript.evaluate((element) => element.scrollTo(0, element.scrollHeight))
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
          )
          expect(
            await transcript.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop),
          ).toBeLessThan(2)
        }).toPass({ timeout: 10000 })
      await draft.fill("Keep the parent draft while selecting")
      const anchor = await transcript.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        const nodes = [...element.querySelectorAll<HTMLElement>('[data-component="markdown"] p')]
        const node = nodes.find((node) => {
          const box = node.getBoundingClientRect()
          return box.top >= bounds.top + 10 && box.bottom <= bounds.bottom - 10
        })!
        const box = node.getBoundingClientRect()
        return {
          messageID: node.closest("article")!.dataset.messageId!,
          text: node.textContent!,
          y: box.top,
          x: box.left + 25,
          clickY: box.top + 10,
          scroll: element.scrollTop,
        }
      })
      const parentTop = await host.evaluate((element) => element.scrollTop)
      await page.mouse.click(anchor.x, anchor.clickY)
      await page.mouse.click(anchor.x, anchor.clickY, { clickCount: 2 })
      if (streaming && fraction === 1) {
        const properties = {
          sessionID: childID,
          assistantMessageID: "msg_select_44_b",
          textID: "prt_selection_stream",
          timestamp: 1700000100000,
        }
        await transport.send({
          directory: session().directory,
          payload: { id: "evt_selection_start", type: "session.next.text.started", properties },
        })
        for (let index = 0; index < 12; index++) {
          await transport.send({
            directory: session().directory,
            payload: {
              id: `evt_selection_delta_${index}`,
              type: "session.next.text.delta",
              properties: {
                ...properties,
                delta: `\n\nLive continuation ${index}: ${"Output continues while the reader selects words. ".repeat(3)}`,
              },
            },
          })
          await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
        }
        await expect(transcript).toContainText("Live continuation 11")
      }
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      )
      const after = await transcript.evaluate(
        (element, anchor) => ({
          scroll: element.scrollTop,
          y: [...element.querySelectorAll<HTMLElement>("p")]
            .find((node) => node.textContent === anchor.text)
            ?.getBoundingClientRect().top,
          selected: window.getSelection()?.toString(),
        }),
        anchor,
      )
      results.push({
        fraction,
        messageID: anchor.messageID,
        before: anchor.scroll,
        after,
        drift: after.y === undefined ? null : after.y - anchor.y,
        parentDrift: (await host.evaluate((element) => element.scrollTop)) - parentTop,
      })
      await expect(draft).toHaveText("Keep the parent draft while selecting")
    }
    const metrics = await cdp.send("Performance.getMetrics")
    const bounds = (await page.locator('[data-component="web-subagent-detail"]').boundingBox())!
    await page.screenshot({
      path: info.outputPath("selection-preserved.png"),
      clip: { ...bounds, height: Math.min(bounds.height, 380) },
    })
    await writeFile(
      info.outputPath("selection-metrics.json"),
      JSON.stringify({ results, initialMetrics, metrics }, null, 2),
    )
    console.log(JSON.stringify(results))
    for (const result of results) {
      expect(result.after.selected?.length).toBeGreaterThan(0)
      expect(result.drift).not.toBeNull()
      expect(Math.abs(result.drift!)).toBeLessThan(2)
      expect(result.parentDrift).toBe(0)
    }
  })
