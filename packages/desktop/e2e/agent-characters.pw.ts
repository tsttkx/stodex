import { _electron, expect, test } from "@playwright/test"
import { createRequire } from "node:module"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("character cards use the native backend and retain a new role's appearance after reload", async ({
  request,
}, info) => {
  const root = info.outputPath("profile")
  const directory = info.outputPath("project")
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: ["desktop-test-window"] }))
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }),
  )
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root },
    timeout: 60000,
  })
  try {
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const toolbar = page.getByRole("navigation", { name: "窗口工具栏", exact: true })
    await expect(toolbar.locator("[data-desktop-menu]")).toHaveText(["文件", "编辑", "视图", "帮助"])
    await expect(
      page.locator(".web-sidebar-heading").getByRole("button", { name: "切换侧边栏", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.locator('header[data-slot="titlebar-v2"]').getByRole("button", { name: "切换菜单", exact: true }),
    ).toHaveCount(0)
    const fileMenu = toolbar.locator('[data-desktop-menu="file"]')
    await fileMenu.click()
    await expect(page.locator('.desktop-toolbar-menu [data-desktop-entry="window.new"]')).toBeVisible()
    await expect(page.locator('.desktop-toolbar-menu [data-desktop-entry="project.open"]')).not.toHaveAttribute(
      "aria-disabled",
      "true",
    )
    await page.screenshot({
      path: info.outputPath("native-menu-file.png"),
      clip: { x: 0, y: 0, width: 700, height: 400 },
    })
    if (!(await page.locator('.desktop-toolbar-menu [data-desktop-entry="web.project.create"]').isVisible()))
      await fileMenu.click()
    await page.locator('.desktop-toolbar-menu [data-desktop-entry="web.project.create"]').click()
    await expect(page.locator('[data-component="web-create-project"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.locator('[data-component="web-create-project"]')).toHaveCount(0)
    await fileMenu.click()
    await page.keyboard.press("ArrowRight")
    await expect(page.locator('.desktop-toolbar-menu [data-desktop-entry="edit.copy"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(toolbar.locator('[data-desktop-menu="edit"]')).toBeFocused()
    await fileMenu.click()
    await toolbar.locator('[data-desktop-menu="help"]').hover()
    await expect(page.locator('.desktop-toolbar-menu [data-desktop-entry="app.about"]')).toBeVisible()
    await page.keyboard.press("Escape")
    const sidebarToggle = toolbar.locator("button[aria-expanded]").first()
    await sidebarToggle.click()
    await expect(page.locator('[data-component="web-layout"]')).toHaveAttribute("data-sidebar-collapsed", "true")
    await sidebarToggle.click()
    await expect(page.locator('[data-component="web-layout"]')).toHaveAttribute("data-sidebar-collapsed", "false")
    if (process.platform === "win32") {
      await toolbar.locator('[data-desktop-menu="view"]').click()
      await page.locator('.desktop-toolbar-menu [data-desktop-entry="view.toggleFullscreen"]').click()
      await expect
        .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen()))
        .toBe(true)
      // Native window shortcuts run before renderer dispatch. CDP keyboard
      // events bypass Electron's before-input-event, so use its native input API.
      await app.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents
        contents.sendInputEvent({ type: "keyDown", keyCode: "F11" })
        contents.sendInputEvent({ type: "keyUp", keyCode: "F11" })
      })
      await expect
        .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen()))
        .toBe(false)
      await expect(toolbar).toBeVisible()
    }
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle())).toBe("Stodex")
    await expect(page.locator(".web-session-sidebar")).toHaveCSS("border-top-left-radius", "16px")
    await expect(page.locator(".web-rail")).toHaveCSS("border-inline-end-width", "0px")
    await expect(page.locator(".web-main")).toHaveCSS("border-top-right-radius", "16px")
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const headers = {
      authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
      "x-stodex-directory": directory,
    }
    const created = await request.post(`${server.url}/session`, { headers, data: { title: "角色卡片验收" } })
    expect(created.ok()).toBe(true)
    const session = await created.json()
    expect(typeof session.id).toBe("string")
    const opened = await request.post(`${server.url}/api/session/${session.id}/runtime/open`, { headers })
    expect(opened.ok(), `Opening the native session runtime returned ${opened.status()}: ${await opened.text()}`).toBe(
      true,
    )
    const childResponse = await request.post(`${server.url}/session`, {
      headers,
      data: { parentID: session.id, title: "Origin validation" },
    })
    expect(childResponse.ok()).toBe(true)
    const child = await childResponse.json()
    expect(child.parentID).toBe(session.id)
    // The child-session guard stops before admission or provider work. Reaching
    // it proves the actual packaged server accepts the native renderer origin.
    const nativeOrigin = await request.post(`${server.url}/web/session/${child.id}/submit`, {
      headers: { ...headers, origin: "oc://renderer" },
      data: {
        id: "msg_native_origin_check",
        prompt: { text: "Validate native transport only" },
        model: { providerID: "stodex", id: "origin-check" },
        agent: "general",
      },
    })
    expect(nativeOrigin.status()).toBe(503)
    expect(await nativeOrigin.json()).toMatchObject({ message: "Web prompt handoff requires an ordinary root session" })
    await page.addInitScript(
      (value) => localStorage.setItem("stodex.desktop.window.desktop-test-window.last-active-url", value),
      `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}?activity=agents`,
    )
    await page.reload()
    const manager = page.locator('[data-component="web-agent-manager"]')
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    await expect(page.locator(".web-conversation-heading")).toHaveText("智能体")
    await expect(page.locator('[data-component="web-session-header"]')).toHaveCount(0)
    await page.locator('[data-action="activity-usage"]').click()
    await expect(toolbar.getByRole("button", { name: "返回", exact: true })).toBeEnabled()
    await toolbar.getByRole("button", { name: "返回", exact: true }).click()
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    await expect(toolbar.getByRole("button", { name: "前进", exact: true })).toBeEnabled()
    await toolbar.getByRole("button", { name: "前进", exact: true }).click()
    await expect(manager).toBeHidden()
    await toolbar.getByRole("button", { name: "返回", exact: true }).click()
    await expect(manager.locator('[data-agent-name="general"]')).toBeVisible()
    const builtins = [
      "general",
      "explore",
      "plan",
      "coordinator",
      "intake",
      "architect",
      "scheduler",
      "worker",
      "reviewer",
    ]
    const initialCatalog = await request.get(`${server.url}/agent`, { headers })
    const initialAgents = (await initialCatalog.json()) as { name: string; native?: boolean }[]
    expect(
      initialAgents
        .filter((agent) => agent.native)
        .map((agent) => agent.name)
        .toSorted(),
    ).toEqual([...builtins, "compaction", "title", "summary", "statusline-setup"].toSorted())
    await writeFile(
      info.outputPath("agent-catalog.json"),
      JSON.stringify(
        initialAgents.map((agent) => ({
          name: agent.name,
          native: agent.native,
        })),
        null,
        2,
      ),
    )
    const cards = manager.locator(builtins.map((name) => `[data-agent-name="${name}"]`).join(","))
    await expect(cards).toHaveCount(builtins.length)
    await expect(manager.locator('[data-agent-name="compaction"], [data-agent-name="title"], [data-agent-name="summary"]')).toHaveCount(0)
    await expect(manager.locator('[data-agent-name="statusline-setup"]')).toHaveCount(0)
    await expect
      .poll(() =>
        cards
          .locator("img")
          .evaluateAll((images) =>
            images.every(
              (image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0,
            ),
          ),
      )
      .toBe(true)
    expect(
      await cards
        .locator("img")
        .evaluateAll((images) => new Set(images.map((image) => image.getAttribute("src"))).size),
    ).toBe(builtins.length)
    await page.screenshot({ path: info.outputPath("native-character-list.png") })
    await manager.locator('[data-agent-group="static"]').scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath("native-workflow-characters.png") })
    for (const name of builtins) {
      await manager.locator(`[data-agent-name="${name}"]`).click()
      await expect(manager.locator(".agent-detail-tasks li")).toHaveCount(2)
      await expect(manager.getByRole("button", { name: "查看定义", exact: true })).toHaveCount(0)
      await expect(manager.locator(".agent-detail-illustration img")).toBeVisible()
      if (name === "explore") await page.screenshot({ path: info.outputPath("native-character-detail.png") })
      await page.keyboard.press("Escape")
    }
    await manager.getByRole("button", { name: "新建角色", exact: true }).click()
    await manager.getByRole("textbox").fill("card-check")
    await manager.locator('[data-character="keeper"]').click()
    await manager.locator('[data-character-color="#edf5ee"]').click()
    await manager.getByRole("button", { name: "继续", exact: true }).click()
    await manager.getByRole("textbox").fill("验收原生客户端的角色创建与配置保存。")
    await manager.getByRole("button", { name: "继续", exact: true }).click()
    await manager.getByRole("textbox").fill("仅处理明确分配的任务，保留结果与证据。")
    await manager.getByRole("button", { name: "继续", exact: true }).click()
    await manager.getByRole("button", { name: "继承当前模型", exact: true }).click()
    await expect.poll(() => manager.getAttribute("data-page")).toMatch(/^(menu|memory)$/)
    if (await manager.getByRole("button", { name: /项目范围/ }).isVisible())
      await manager.getByRole("button", { name: /项目范围/ }).click()
    await expect(manager.getByRole("button", { name: "编辑角色", exact: true })).toBeVisible()
    const catalog = await request.get(`${server.url}/agent`, { headers })
    expect((await catalog.json()).find((agent: { name: string }) => agent.name === "card-check")).toMatchObject({
      name: "card-check",
      mode: "subagent",
      prompt: "仅处理明确分配的任务，保留结果与证据。",
    })
    await manager.getByRole("button", { name: "编辑角色", exact: true }).click()
    await expect(manager.getByRole("textbox").first()).toHaveValue("验收原生客户端的角色创建与配置保存。")
    const introduction = manager.getByRole("textbox").first()
    await introduction.focus()
    await introduction.press("End")
    await introduction.pressSequentially("X")
    await toolbar.locator('[data-desktop-menu="edit"]').click()
    await expect(toolbar.locator('[data-desktop-menu="edit"]')).toHaveAttribute("aria-expanded", "true")
    await page.locator('.desktop-toolbar-menu [data-desktop-entry="edit.undo"]').click()
    await expect(introduction).toHaveValue("验收原生客户端的角色创建与配置保存。")
    await expect(introduction).toBeFocused()
    await manager.locator('[data-character="scout"]').click()
    await manager.locator('[data-character-color="#fff3ec"]').click()
    await manager.getByRole("textbox").first().fill("核验原生客户端自定义角色的介绍与形象编辑。")
    await manager.getByRole("textbox").last().fill("保留原任务范围，报告核验依据。")
    await page.screenshot({ path: info.outputPath("native-custom-character-editor.png") })
    await manager.getByRole("button", { name: "保存", exact: true }).click()
    await expect(manager.getByRole("button", { name: "编辑角色", exact: true })).toBeVisible()
    await expect(manager.locator(".agent-detail-description")).toHaveText("核验原生客户端自定义角色的介绍与形象编辑。")
    await expect(manager.locator(".agent-detail-prompt")).toHaveText("保留原任务范围，报告核验依据。")
    const updated = await request.get(`${server.url}/agent`, { headers })
    expect((await updated.json()).find((agent: { name: string }) => agent.name === "card-check")).toMatchObject({
      description: "核验原生客户端自定义角色的介绍与形象编辑。",
      prompt: "保留原任务范围，报告核验依据。",
    })
    await page.keyboard.press("Escape")
    await page.reload()
    const card = manager.locator('[data-agent-name="card-check"]')
    await expect(card.locator("img")).toHaveAttribute("src", /scout.*\.webp/)
    await expect.poll(() => card.evaluate((el) => el.style.getPropertyValue("--role-pale"))).toBe("#fff3ec")
    await card.click()
    await expect(manager.locator(".agent-detail-description")).toHaveText("核验原生客户端自定义角色的介绍与形象编辑。")
    await expect(manager.locator(".agent-detail-prompt")).toHaveText("保留原任务范围，报告核验依据。")
    await page.screenshot({ path: info.outputPath("native-custom-character-detail.png") })
    expect(await manager.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    expect(errors).toEqual([])
  } finally {
    await app.close()
  }
})
