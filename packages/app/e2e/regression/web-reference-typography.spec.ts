import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  session,
  sessionID,
  userMessage,
  assistantMessage,
  textPart,
  directory,
} from "../performance/timeline-stability/fixture"

test("reference typography and change card share the requested visual hierarchy", async ({ page }, info) => {
  await page.setViewportSize({ width: 807, height: 1050 })
  const names = [
    "packages/app/src/components/web-file-card.tsx",
    "packages/session-ui/src/components/markdown.tsx",
    "packages/session-ui/src/context/file-link.tsx",
  ]
  const diffs = Array.from({ length: 12 }, (_, i) => ({
    file: names[i] ?? `src/file-${i}.ts`,
    additions: [68, 9, 1, 110][i] ?? 0,
    deletions: [8, 2, 1, 9][i] ?? 0,
    status: "modified" as const,
    patch: "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n",
  }))
  await mockStodexServer(page.context(), {
    sessions: [session({ title: "排版与变更卡片对照" })],
    directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(undefined, { summary: { diffs } }),
        assistantMessage([
          textPart(
            "prt_reference_format",
            "复核完成。结论：**两卷答案链逐题复算未再发现实质性错误**；上次报的“三级第11题”问题是我误读，现撤销。\n\n## 需要撤销的误报\n\n三级第11题代码图放大后是 `while (n != -1)`（不是 -3），与题干“输入 -1 时停止”一致；输入 `6 3 8 9 -1` 后大于 5 的数为 6/8/9，共 3 个，答案 C 成立。此前“题干与代码矛盾”的结论作废。\n\n## 仍需修改：三级卷\n\n1. **第15题题干仍自相矛盾**：开头写“要计算跳跃格子走过的总距离”，结尾又问“总积分”。建议删去“走过的总距离”半句。\n2. 第7题“（考点：循环结构（while）”缺一个右括号；第10题“（考点：循环控制语句”同样缺右括号。\n3. 第11、12题标题“【中】”、第15题标题“【难】”，标签不完整。\n\n## 仍需修改：二级卷\n\n1. **第8题“答案:c”**——小写 c 且半角冒号，应为“答案：C”。\n2. 第11题“答案:C”也是半角冒号，建议统一全角。\n3. 判断题8“答案：正确”多一个空格。\n\n已按截图修改，并更新本机 Web，刷新页面即可看到。",
          ),
        ]),
      ],
    }),
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator(".web-edit-summary")).toBeVisible()
  await page.getByRole("heading", { name: "需要撤销的误报" }).scrollIntoViewIfNeeded()
  const markdown = page.locator('[data-component="markdown"]').first()
  await expect(markdown).toHaveCSS("font-size", "14px")
  await expect(markdown).toHaveCSS("color", "rgb(41, 42, 45)")
  for (const heading of await markdown.locator("h2").all()) {
    await expect(heading).toHaveCSS("font-size", "16px")
    await expect(heading).toHaveCSS("font-weight", "600")
    await expect(heading).toHaveCSS("color", "rgb(41, 42, 45)")
  }
  await expect(markdown.locator("code").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(markdown.locator("code").first()).toHaveCSS("padding", "0px")
  const card = page.locator(".web-edit-summary")
  expect((await page.locator(".web-turn-timing").boundingBox())!.width).toBeCloseTo(
    (await card.boundingBox())!.width,
    0,
  )
  await expect(card.locator('[data-slot="session-turn-diffs-label"]')).toHaveText("已编辑 12 个文件")
  await expect(card.locator(".web-edit-summary-icon")).toHaveCSS("width", "40px")
  await expect(card.locator('[data-slot="session-turn-diffs-header"]')).toHaveCSS("height", "66px")
  await expect(card.locator(".web-edit-summary-counts")).toHaveText("+188-20")
  const title = (await card.locator('[data-slot="session-turn-diffs-label"]').boundingBox())!
  const counts = (await card.locator(".web-edit-summary-counts").boundingBox())!
  expect(counts.x).toBe(title.x)
  expect(counts.y).toBeGreaterThanOrEqual(title.y + title.height)
  const rows = card.locator('[data-slot="session-turn-diff-trigger"]')
  await expect(rows).toHaveCount(3)
  await expect(rows.first()).toHaveCSS("height", "36px")
  await expect(rows.locator("svg")).toHaveCount(0)
  const more = card.getByRole("button", { name: "再显示 9 个文件" })
  await expect(more).toHaveCSS("background-color", "rgb(250, 249, 251)")
  // Check the actual rendered fonts, not only a CSS fallback declaration.
  await page.evaluate(() => document.fonts.ready)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("DOM.enable")
  await cdp.send("CSS.enable")
  const root = await cdp.send("DOM.getDocument")
  const node = await cdp.send("DOM.querySelector", {
    nodeId: root.root.nodeId,
    selector: '[data-component="markdown"] p',
  })
  const fonts = await cdp.send("CSS.getPlatformFontsForNode", { nodeId: node.nodeId })
  await info.attach("rendered-fonts", { body: JSON.stringify(fonts, null, 2), contentType: "application/json" })
  expect(fonts.fonts.some((font) => font.familyName === "Inter" && font.isCustomFont)).toBe(true)
  if (process.platform === "win32")
    expect(fonts.fonts.some((font) => font.familyName === "Microsoft YaHei" && font.glyphCount > 0)).toBe(true)
  await page.screenshot({ path: ".tmp/reference-typography-after.png" })
  await card.screenshot({ path: ".tmp/reference-card-after.png" })
  await more.click()
  await expect(rows).toHaveCount(12)
  await card.locator('[data-slot="session-turn-diffs-more"]').click()
  await expect(rows).toHaveCount(3)
  await page.setViewportSize({ width: 390, height: 844 })
  await card.scrollIntoViewIfNeeded()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await expect(card.getByRole("button", { name: "查看变更", exact: true })).toBeVisible()
  expect(
    await rows
      .first()
      .locator('[data-slot="session-turn-diff-filename"]')
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true)
  await page.screenshot({ path: ".tmp/reference-typography-mobile.png" })
})
