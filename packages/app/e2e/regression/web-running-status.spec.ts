import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  event,
  partUpdated,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

for (const scenario of ["tool", "waiting", "narration", "initial", "reasoning", "reasoning-hidden", "settled"] as const) {
  test(`Web has one current activity indicator: ${scenario}`, async ({ page }, info) => {
    const current = session({ title: "Single running status" })
    const command =
      "bun run build > .tmp/running-status-production-build.log 2>&1; Get-Content .tmp/running-status-production-build.log -Tail 5"
    const parts =
      scenario === "initial"
        ? []
        : scenario.startsWith("reasoning")
          ? [
              {
                id: "prt_reasoning",
                type: "reasoning" as const,
                text: "Reviewing the available sources",
                time: { start: 1700000001000 },
              },
            ]
          : [
              textPart("prt_note", "继续查找公开资料。"),
              scenario === "tool"
                ? toolPart("prt_running", "bash", "running", { command, description: "Checking headless Edge setup" })
                : toolPart("prt_running", "bash", "completed", { command: "bun run build" }, { output: "Done" }),
              ...(scenario === "narration" ? [textPart("prt_narration", "构建完成，正在核对结果。")] : []),
            ]
    const transport = await installSseTransport(page, { server: fixture.serverKey })
    const status = { [sessionID]: { type: scenario === "settled" ? "idle" : "busy" } }
    const history = { message: assistantMessage(parts, { completed: scenario === "settled" }) }
    await mockStodexServer(page, {
      sessions: [current],
      directory: current.directory,
      provider: fixture.provider,
      project: { ...fixture.project, vcs: undefined },
      sessionStatus: status,
      pageMessages: () => ({ items: [userMessage(), history.message] }),
    })
    await page.addInitScript(({ server, showReasoningSummaries }) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    }, { server: fixture.serverKey, showReasoningSummaries: scenario === "reasoning" })
    const start = performance.now()
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
    const activity = page.locator('.assistant-process[data-active="true"], .web-live-command-list[data-active="true"], [data-slot="session-turn-thinking"]')
    const header = page.locator(".assistant-process-header, .web-live-command-list .web-tool-row")
    if (scenario !== "initial" && scenario !== "reasoning-hidden") await expect(header).toBeVisible()
    else await expect(activity).toBeVisible()
    if (scenario === "tool") {
      await expect(header).toContainText("Checking headless Edge setup")
      await expect(activity).toHaveCount(1)
      await expect(page.locator('[data-slot="session-turn-thinking"]')).toHaveCount(0)
      await expect(header.locator(":scope > span").first()).toHaveCSS("overflow", "hidden")
      await expect(header.locator(".web-disclosure-chevron")).toHaveCSS("opacity", "1")
      const sweep = header.locator('[data-slot="text-shimmer-char-shimmer"]')
      await expect(sweep).toHaveCSS("animation-duration", "0.85s")
      const positions = await sweep.evaluate(async el => {
        const first = getComputedStyle(el).backgroundPosition
        await new Promise(done => setTimeout(done, 100))
        return [first, getComputedStyle(el).backgroundPosition]
      })
      expect(positions[0]).not.toBe(positions[1])
      await page.emulateMedia({ reducedMotion: "reduce" })
      await expect(sweep).toHaveCSS("animation-name", "none")
      await page.emulateMedia({ reducedMotion: "no-preference" })
    } else if (scenario === "settled") {
      await expect(header).toContainText("运行了命令")
      await expect(activity).toHaveCount(0)
    } else if (scenario.startsWith("reasoning")) {
      await expect(activity).toHaveCount(1)
      await expect(activity).toContainText("Reviewing the available sources")
    } else {
      await expect(activity).toHaveCount(1)
      await expect(activity).toContainText("思考中")
    }
    console.log("RUNNING_STATUS_METRICS", JSON.stringify({ scenario, readyMs: performance.now() - start }))
    await page.screenshot({ path: info.outputPath("running-status.png") })
    if (scenario === "tool") {
      await expect(header).toHaveAttribute("aria-expanded", "false")
      await header.click()
      await expect(header).toHaveAttribute("aria-expanded", "true")
      await transport.waitForConnection()
      await transport.send(partUpdated(toolPart("prt_running", "bash", "running", {
        command, description: "Creating temporary verification script",
      })))
      await expect(header).toContainText("Creating temporary verification script")
      await expect(header).toHaveAttribute("aria-expanded", "true")
      const step = page.locator('[data-tool-part-id="prt_running"] .web-tool-row')
      await step.click()
      history.message = assistantMessage([
        textPart("prt_note", "继续查找公开资料。"),
        toolPart("prt_running", "bash", "completed", { command }, { output: "Done" }),
      ])
      await transport.send(
        event("message.part.updated", {
          sessionID,
          time: Date.now(),
          part: history.message.parts[1],
        }),
      )
      await expect(activity).toContainText("思考中")
      await expect(activity).toHaveCount(1)
      await expect(header).toHaveAttribute("aria-expanded", "true")
      await expect(page.locator('[data-slot="bash-pre"]')).toContainText("Done")
      status[sessionID].type = "idle"
      await transport.send(event("session.status", { sessionID, status: { type: "idle" } }))
      await expect(activity).toHaveCount(0)
      await expect(header).toContainText("运行了命令")
      await header.click()
      await expect(step).toHaveAttribute("aria-expanded", "true")
      await header.click()
      await expect(step).toContainText("bun run build")
      await expect(page.locator('[data-slot="bash-pre"]')).toContainText("Done")
    }
  })
}
