import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

for (const width of [1440, 390])
  test(`reference activity icons, alignment and memory placement at ${width}px`, async ({ page }, info) => {
    page.on("pageerror", (error) => console.error(error))
    await page.setViewportSize({ width, height: 1100 })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, editToolPartsExpanded: false, shellToolPartsExpanded: false },
        }),
      )
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    }, fixture.serverKey)
    const notice = userMessage(
      [
        textPart(
          "prt_agent_notice",
          '<task-notification><task-id>task_design</task-id><task-type>local_agent</task-type><status>completed</status><summary>Agent "Chat css redesign" completed</summary><result>Checked icon alignment and keyboard navigation.</result></task-notification>',
        ),
      ],
      {
        id: "msg_task_notification_design",
        created: 1700000005000,
      },
    )
    const change = {
      file: "public/student-agent.css",
      additions: 2,
      deletions: 1,
      status: "modified" as const,
      patch:
        "--- a/public/student-agent.css\n+++ b/public/student-agent.css\n@@ -1 +1,2 @@\n-color: red;\n+color: gray;\n+gap: 7px;\n",
    }
    const memory = {
      ...textPart("prt_13_memory", "Saved 1 memory"),
      synthetic: true,
      metadata: {
        modelVisible: false,
        memorySavedVerb: "Saved",
        memorySavedPaths: ["C:/Users/PC/.config/stodex/projects/demo/memory/preferences.md"],
      },
    }
    const members = ["Chat style reference", "Chat css redesign", "Chat workspace shell"].map((name, i) => ({
      name, childID: `ses_${i}`, taskID: i === 1 ? "task_resumed" : `task_${i}`, parentID: sessionID,
      description: name, agent: "general", state: "settled", timeCreated: 1, timeUpdated: 2,
    }))
    await mockStodexServer(page.context(), {
      sessions: [session(), ...members.map(item => session({ id: item.childID, parentID: sessionID, title: item.name }))],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      vcsDiff: [change],
      pageMessages: () => ({
        items: [
          userMessage([textPart("prt_request", "按参考图统一图标、活动行和记忆提示。")]),
          assistantMessage([
            textPart("prt_00_intro", "我会统一图标的笔画、尺寸和文字基线，再检查实际交互。"),
            toolPart(
              "prt_01_command",
              "bash",
              "completed",
              {
                command:
                  "Get-Content public/student-agent.css; Get-Content public/student-agent.js -TotalCount 160; Get-Content public/student-agent.html",
              },
              { output: "Styles and scripts loaded" },
            ),
            textPart("prt_02_narration", "已找到样式来源，接下来调整工具活动行。"),
            toolPart(
              "prt_03_edit",
              "edit",
              "completed",
              { filePath: change.file },
              { metadata: { filediff: change }, output: "Edited" },
            ),
            textPart("prt_04_agents", "同步检查视觉细节和键盘操作。"),
            ...["Chat style reference", "Chat css redesign", "Chat workspace shell"].map((name, i) =>
              toolPart(
                `prt_0${i + 5}_agent_${i}`,
                "task",
                "completed",
                { description: name },
                {
                  metadata: {
                    status: "async_launched",
                    taskID: i === 1 ? "task_design" : `task_${i}`,
                    agentId: `ses_${i}`,
                    description: name,
                  },
                  output: "Agent started",
                },
              ),
            ),
            textPart("prt_08_browser_note", "检查浏览器中的渲染效果。"),
            toolPart("prt_09_browser", "mcp__browser__snapshot", "completed", {}, { output: "Browser verified" }),
            toolPart("prt_10_check", "bash", "completed", { command: "bun typecheck" }, { output: "Typecheck passed" }),
            { id: "prt_11_compact", type: "compaction", auto: true },
          ]),
          notice,
          assistantMessage(
            [
              textPart(
                "prt_12_answer",
                "已统一工具图标、灰色活动行和文字对齐。记忆更新显示在这段回复上方，点击即可查看对应文件。",
              ),
              memory,
              { ...memory, id: "prt_14_memory_again" },
            ],
            { id: "msg_9000_answer", parentID: notice.info.id, created: 1700000006000 },
          ),
        ],
      }),
    })
    await page.route(url => url.pathname === `/api/session/${sessionID}/agent-tasks`, route => route.fulfill({ json: { data: members } }))
    const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
    await page.goto(href)
    const timeline = page.locator('[data-component="session-timeline"]')
    const updated = timeline.locator('[data-component="web-memory-notice"]')
    await expect(updated).toHaveCount(1)
    await expect(updated.locator("summary")).toHaveText("已更新记忆")
    await expect(timeline).not.toContainText("Saved 1 memory")
    const answer = page.locator('[data-timeline-part-id="prt_12_answer"]')
    expect(await updated.evaluate((element) => element.nextElementSibling?.textContent)).toContain("已统一工具图标")
    expect(
      await updated.evaluate(
        (element) => element.nextElementSibling!.getBoundingClientRect().top - element.getBoundingClientRect().bottom,
      ),
    ).toBeLessThanOrEqual(12)
    await updated.locator("summary").focus()
    await page.keyboard.press("Enter")
    await expect(updated).toHaveAttribute("open", "")
    await expect(updated.locator("li")).toHaveCount(1)
    await page.keyboard.press("Enter")
    await expect(updated).not.toHaveAttribute("open", "")
    const agent = timeline.locator('[data-component="web-task-notification"][data-agent="true"]')
    await expect(agent).toContainText("Chat css redesign 已完成")
    const launch = timeline.locator(".web-agent-activity-line").filter({ hasText: "开始工作" })
    const spacing = async (row: typeof launch) => row.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return [rect.height, rect.top - el.closest("[data-timeline-row]")!.getBoundingClientRect().top]
    })
    const [height, inset] = await spacing(launch)
    expect(height).toBeGreaterThanOrEqual(24)
    expect(inset).toBe(12)
    expect(await spacing(agent.locator(".web-agent-activity-line"))).toEqual([24, 12])
    const links = launch.locator('[data-action="open-activity-agent"]')
    const first = links.first().locator("span").first()
    const muted = await first.evaluate(el => getComputedStyle(el).color)
    await first.hover()
    await expect.poll(() => first.evaluate(el => getComputedStyle(el).color)).not.toBe(muted)
    await expect(links.nth(1).locator("span").first()).toHaveCSS("color", muted)
    for (const [link, child] of [
      [agent.locator('[data-action="open-activity-agent"]'), members[1]!],
      [links.first(), members[0]!], [links.nth(2), members[2]!],
    ] as const) {
      const glyph = await link.locator("xpath=ancestor::div[contains(@class, 'web-agent-activity-line')]")
        .getByRole("button", { name: child.name, exact: true }).first().locator("svg").getAttribute("data-glyph")
      await link.click()
      const heading = page.locator(`[data-component="web-subagent-detail"][data-subagent-session-id="${child.childID}"] .web-subagent-heading`)
      await expect(heading).toContainText(child.name)
      await expect(heading.locator(".web-subagents-avatar")).toHaveAttribute("data-glyph", glyph!)
      await expect(page).toHaveURL(href)
      await expect(timeline.locator('[data-slot="notification-detail"]')).toHaveCount(0)
      await page.locator('[data-action="subagents-close"]:visible').first().click()
    }
    await expect(launch.locator(".web-subagents-avatar")).toHaveCount(3)
    const started = await launch.locator(".web-subagents-avatar").nth(1).getAttribute("data-glyph")
    expect(started).toMatch(/^(?:[0-9]|1[0-5])$/)
    expect(await agent.locator(".web-subagents-avatar").getAttribute("data-glyph")).toBe(started)
    const mixed = timeline.locator(".assistant-process-header").filter({ hasText: "已使用浏览器" })
    await expect(mixed.locator('[data-activity-icon="activity"]')).toHaveCount(1)
    const edit = timeline.locator('[data-edit-file="public/student-agent.css"]')
    await expect(edit.locator(".web-activity-file")).toHaveText("student-agent.css")
    await expect(edit.locator('[data-component="diff-changes"]')).toContainText("+2")
    await edit.locator(".web-tool-row").click()
    await expect(edit.locator('[data-component="file"][data-mode="diff"]')).toBeVisible()
    await edit.locator(".web-tool-row").click()
    await timeline
      .locator(".assistant-process-header")
      .filter({ hasText: /^运行了命令$/ })
      .click()
    const command = timeline.locator('[data-tool-part-id="prt_01_command"] .web-tool-row')
    await expect(command.locator('[data-activity-icon="terminal"]')).toHaveCount(1)
    await command.focus()
    await page.keyboard.press("Enter")
    await expect(timeline.locator('[data-tool-part-id="prt_01_command"] [data-slot="bash-pre"]')).toContainText(
      "Styles and scripts loaded",
    )
    await page.keyboard.press("Enter")
    const geometry = await timeline.evaluate((element) =>
      [
        ...element.querySelectorAll(
          ".assistant-process-header, .web-tool-row, .web-compaction-notice, .web-memory-notice > summary",
        ),
      ]
        .filter((row) => row.getBoundingClientRect().height && !row.closest('[aria-hidden="true"]'))
        .flatMap((row) => {
          const icon = row.querySelector(":scope > svg, :scope > .web-activity-agents")
          const text = row.querySelector(":scope > span:not(.web-activity-agents):not(.web-disclosure-chevron)")
          if (!icon || !text) return []
          const a = icon.getBoundingClientRect(),
            b = text.getBoundingClientRect()
          return [
            { gap: b.left - a.right, height: a.height, center: Math.abs((a.top + a.bottom - b.top - b.bottom) / 2) },
          ]
        }),
    )
    expect(geometry.length).toBeGreaterThan(5)
    for (const row of geometry) {
      expect(row.gap).toBe(7)
      expect(row.height).toBe(14)
      expect(row.center).toBeLessThanOrEqual(1)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    await answer.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath(`reference-${width}.png`), fullPage: true })
    for (const size of width >= 1024 ? [24, 12] : []) {
      await page.locator(".web-rail button").last().click()
      await page.locator('[data-action="settings-message-font-size"]').click()
      await page.getByRole("option", { name: `${size} px`, exact: true }).click()
      await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).click()
      for (const label of [
        first, links.last().locator("span").last(), agent.locator('[data-action="open-activity-agent"] span').last(),
        mixed.locator(".assistant-process-title"), command.locator("span").first(), updated.locator("summary"),
        timeline.locator(".web-compaction-notice").first(),
      ]) await expect(label).toHaveCSS("font-size", `${size}px`)
    }
    await page.reload()
    await expect(updated).toHaveCount(1)
    await expect(launch).toBeVisible()
  })

for (const state of ["completed", "stopped", "running"] as const) {
  test(`turn timing and shell command disclosure when ${state}`, async ({ page }) => {
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    }, fixture.serverKey)
    const command = { command: "Get-Date", description: "inspect the date" }
    const part = state === "running"
      ? toolPart("prt_cmd", "bash", "running", command)
      : toolPart("prt_cmd", "bash", "completed", command, { output: "Friday" })
    await mockStodexServer(page.context(), {
      sessions: [session()], directory: session().directory, project: fixture.project, provider: fixture.provider,
      sessionStatus: state === "running" ? { [sessionID]: { type: "busy" } } : {},
      pageMessages: () => ({ items: [
        userMessage([textPart("prt_question", "Check date")]),
        assistantMessage([part], {
          completed: state !== "running",
          created: state === "stopped" ? 1700000000000 : 1700000211000,
          error: state === "stopped" ? { name: "MessageAbortedError", data: { message: "Stopped" } } : undefined,
        }),
      ] }),
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const timing = page.locator(".web-turn-timing")
    if (state === "running") {
      await expect(page.getByRole("button", { name: "inspect the date", exact: true })).toBeVisible()
      await expect(timing).toBeHidden()
      await expect(timing).toHaveAttribute("aria-hidden", "true")
      return
    }
    await expect(timing).toHaveText(state === "stopped" ? "你在 1秒 后停止了" : "已处理 3分钟 32秒")
    await page.getByRole("button", { name: "运行了命令", exact: true }).click()
    const row = page.locator('[data-tool-part-id="prt_cmd"] .web-tool-row')
    await expect(row).toContainText("Get-Date")
    await row.focus()
    await page.keyboard.press("Enter")
    await expect(page.locator(".web-shell-title")).toHaveText("Shell")
    await expect(page.locator('[data-slot="bash-pre"]')).toContainText("Friday")
  })
}
