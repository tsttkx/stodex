import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { assistantMessage, session, sessionID, textPart, userMessage } from "../performance/timeline-stability/fixture"

const description = "这是完整的中文验收说明，需要保留所有文字并在单元格内正常换行，阅读时不能每行只显示一个汉字。"
const rows = Array.from({ length: 24 }, (_, index) => [
  `T${String(index + 1).padStart(2, "0")}`,
  "UI-A",
  "Done",
  `check-${String(index + 1).padStart(2, "0")}`,
  description,
  "Verified",
])

test.afterEach(async ({ page }, info) => {
  if (page.isClosed()) return
  const geometry = await page.locator('[data-component="markdown"] table').evaluateAll((tables) =>
    tables.map((table) => ({
      client: table.clientWidth,
      scroll: table.scrollWidth,
      height: table.getBoundingClientRect().height,
      cells: Array.from(table.querySelectorAll("tbody tr:first-child td"), (cell) => {
        const range = document.createRange()
        range.selectNodeContents(cell)
        return {
          text: cell.textContent,
          width: cell.getBoundingClientRect().width,
          height: cell.getBoundingClientRect().height,
          lines: Array.from(range.getClientRects(), (rect) => ({ width: rect.width, top: rect.top })),
          wordBreak: getComputedStyle(cell).wordBreak,
          overflowWrap: getComputedStyle(cell).overflowWrap,
        }
      }),
    })),
  )
  await info.attach("message-table-geometry", {
    body: JSON.stringify(geometry, null, 2),
    contentType: "application/json",
  })
})

test("Narrow message tables preserve all 24 rows and identifiers with contained horizontal scrolling", async ({
  page,
}) => {
  await openTable(
    page,
    [
      "| ID | Area | Status | Check | 中文说明 | Result |",
      "| --- | --- | --- | --- | --- | --- |",
      ...rows.map((row) => `| ${row.join(" | ")} |`),
    ].join("\n"),
  )
  const table = page.locator('[data-component="markdown"] table')
  await expect(table.locator("tbody tr")).toHaveCount(24)
  expect(
    await table
      .locator("tbody tr")
      .evaluateAll((elements) =>
        elements.map((row) => Array.from(row.querySelectorAll("td"), (cell) => cell.textContent)),
      ),
  ).toEqual(rows)
  await expect
    .poll(() => table.evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth))
    .toBe(true)

  const first = table.locator("tbody tr").first()
  for (const column of [0, 1, 2]) {
    expect(
      await first
        .locator("td")
        .nth(column)
        .evaluate((element) => {
          const range = document.createRange()
          range.selectNodeContents(element)
          return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size
        }),
    ).toBe(1)
  }
  const chinese = await first
    .locator("td")
    .nth(4)
    .evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const rects = Array.from(range.getClientRects())
      return {
        lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
        widest: Math.max(...rects.map((rect) => rect.width)),
        fontSize: parseFloat(getComputedStyle(element).fontSize),
      }
    })
  expect(chinese.lines).toBeGreaterThan(1)
  expect(chinese.widest).toBeGreaterThan(chinese.fontSize * 2)

  await table.locator("th").first().scrollIntoViewIfNeeded()
  const bounds = (await table.boundingBox())!
  await page.mouse.move(bounds.x + Math.min(120, bounds.width / 2), Math.max(40, bounds.y + 20))
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
  const outer = await viewport.evaluate((element) => element.scrollTop)
  await page.mouse.wheel(280, 0)
  await expect.poll(() => table.evaluate((element) => element.parentElement!.scrollLeft)).toBeGreaterThan(0)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await table.locator("tbody tr").last().scrollIntoViewIfNeeded()
  await expect(table.locator("tbody tr").last()).toContainText("T24")

  await page.reload()
  await expect(table.locator("tbody tr")).toHaveCount(24)
  await expect
    .poll(() => table.evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth))
    .toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("All-Chinese six-column acceptance tables preserve sixty readable rows within narrow messages", async ({
  page,
}) => {
  const headings = ["用例编号", "功能模块", "执行状态", "操作步骤", "验收说明", "测试结果"]
  const numerals = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"]
  const chineseRows = Array.from({ length: 60 }, (_, index) => {
    const number = index + 1
    const label =
      number < 10
        ? numerals[number]
        : `${number < 20 ? "" : numerals[Math.floor(number / 10)]}十${numerals[number % 10]}`
    return [
      `用例${label}`,
      "模型选择",
      "操作完成",
      "切换模型后刷新页面并检查原来的选择是否保留",
      description,
      "符合预期",
    ]
  })
  await openTable(
    page,
    [
      `| ${headings.join(" | ")} |`,
      "| --- | --- | --- | --- | --- | --- |",
      ...chineseRows.map((row) => `| ${row.join(" | ")} |`),
    ].join("\n"),
  )
  const table = page.locator('[data-component="markdown"] table')
  await expect(table.locator("th")).toHaveText(headings)
  await expect(table.locator("tbody tr")).toHaveCount(60)
  expect(
    await table
      .locator("tbody tr")
      .evaluateAll((elements) =>
        elements.map((row) => Array.from(row.querySelectorAll("td"), (cell) => cell.textContent)),
      ),
  ).toEqual(chineseRows)
  await expect
    .poll(() => table.evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth))
    .toBe(true)

  const columns = await table
    .locator("tbody tr")
    .first()
    .locator("td")
    .evaluateAll((cells) =>
      cells.map((cell) => {
        const range = document.createRange()
        range.selectNodeContents(cell)
        const rects = Array.from(range.getClientRects())
        return {
          text: cell.textContent,
          widest: Math.max(...rects.map((rect) => rect.width)),
          lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
          fontSize: parseFloat(getComputedStyle(cell).fontSize),
        }
      }),
    )
  for (const column of columns) {
    expect(column.widest, `Readable Chinese column: ${column.text}`).toBeGreaterThan(column.fontSize * 2)
  }
  expect(columns[4].lines).toBeGreaterThan(1)

  await table.locator("th").first().scrollIntoViewIfNeeded()
  const bounds = (await table.boundingBox())!
  await page.mouse.move(bounds.x + Math.min(120, bounds.width / 2), Math.max(40, bounds.y + 20))
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
  const outer = await viewport.evaluate((element) => element.scrollTop)
  await page.mouse.wheel(280, 0)
  await expect.poll(() => table.evaluate((element) => element.parentElement!.scrollLeft)).toBeGreaterThan(0)
  const horizontal = await table.evaluate((element) => element.parentElement!.scrollLeft)
  await page.mouse.wheel(-280, 0)
  await expect.poll(() => table.evaluate((element) => element.parentElement!.scrollLeft)).toBeLessThan(horizontal)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await table.locator("tbody tr").last().scrollIntoViewIfNeeded()
  await expect(table.locator("tbody tr").last().locator("td").first()).toHaveText("用例六十")

  await page.reload()
  await expect(table.locator("th")).toHaveText(headings)
  await expect(table.locator("tbody tr")).toHaveCount(60)
  expect(
    await table
      .locator("tbody tr")
      .evaluateAll((elements) =>
        elements.map((row) => Array.from(row.querySelectorAll("td"), (cell) => cell.textContent)),
      ),
  ).toEqual(chineseRows)
  await expect
    .poll(() => table.evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth))
    .toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("Short two-column tables fit narrow messages while long URL and code tokens remain readable", async ({ page }) => {
  const url = `https://example.invalid/${"unbroken".repeat(18)}`
  const token = "UNBROKEN_TOKEN_".repeat(12)
  await openTable(
    page,
    [
      "| ID | Status |",
      "| --- | --- |",
      "| T01 | Done |",
      "",
      "| Link | Token |",
      "| --- | --- |",
      `| ${url} | \`${token}\` |`,
    ].join("\n"),
  )
  const tables = page.locator('[data-component="markdown"] table')
  await expect(tables).toHaveCount(2)
  expect(
    await tables
      .first()
      .evaluate((element) => element.parentElement!.scrollWidth <= element.parentElement!.clientWidth),
  ).toBe(true)
  await expect(tables.last().locator("td").first()).toHaveText(url)
  await expect(tables.last().locator("code")).toHaveText(token)
  await expect
    .poll(() =>
      tables.last().evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth),
    )
    .toBe(true)
  expect(
    await tables
      .last()
      .locator("code")
      .evaluate((element) => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)),
  ).toBeLessThan(2)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

for (const width of [390, 1280]) {
  test(`Real W50 and W51 short-header Chinese tables remain readable and copy exactly at ${width}px`, async ({
    page,
    context,
  }) => {
    // Verbatim rows from the real Luna delivery, whose short headings exposed
    // body cells wrapping at two Han characters despite horizontal scrolling.
    const headings = ["编号", "场景", "前置条件", "操作步骤", "预期结果", "执行状态"]
    const actualRows = [
      [
        "W50",
        "工作流权限传递",
        "子任务需要授权",
        "启动工作流；查看权限请求；选择同意或拒绝",
        "权限按任务隔离",
        "未执行",
      ],
      ["W51", "断网后自动重连", "已建立会话", "断开网络；等待提示；恢复网络", "自动重连并更新状态", "未执行"],
    ]
    const url = `https://example.invalid/${"unbroken".repeat(18)}`
    const token = "UNBROKEN_TOKEN_".repeat(12)
    const markdown = [
      ...actualRows.flatMap((row, index) => [
        `## ${index === 0 ? "子任务与工作流" : "恢复与异常"}`,
        "",
        `| ${headings.join(" | ")} |`,
        "|---|---|---|---|---|---|",
        `| ${row.join(" | ")} |`,
        "",
      ]),
      "| ID | Status |",
      "| --- | --- |",
      "| T01 | Done |",
      "",
      "| Link | Token |",
      "| --- | --- |",
      `| ${url} | \`${token}\` |`,
    ].join("\n")
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await openTable(page, markdown, width)
    const tables = page.locator('[data-component="markdown"] table')
    await expect(tables).toHaveCount(4)
    for (const [index, row] of actualRows.entries()) {
      const table = tables.nth(index)
      await expect(table.locator("th")).toHaveText(headings)
      await expect(table.locator("tbody td")).toHaveText(row)
      const geometry = await table.locator("tbody td").evaluateAll((cells) =>
        cells.map((cell) => {
          const range = document.createRange()
          range.selectNodeContents(cell)
          const rects = Array.from(range.getClientRects())
          return {
            lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
            widest: Math.max(...rects.map((rect) => rect.width)),
            font: parseFloat(getComputedStyle(cell).fontSize),
          }
        }),
      )
      expect(
        geometry[1].lines,
        `${row[0]} seven-character scene must not become a four-line column`,
      ).toBeLessThanOrEqual(2)
      expect(geometry[3].widest, `${row[0]} operation text must have readable line width`).toBeGreaterThanOrEqual(
        geometry[3].font * 4,
      )
      if (width === 390)
        expect(
          await table.evaluate((element) => element.parentElement!.scrollWidth > element.parentElement!.clientWidth),
        ).toBe(true)
    }
    expect(
      await tables
        .nth(2)
        .evaluate((element) => element.parentElement!.scrollWidth <= element.parentElement!.clientWidth),
    ).toBe(true)
    await expect(tables.last().locator("tbody td").first()).toHaveText(url)
    await expect(tables.last().locator("code")).toHaveText(token)
    expect(
      await tables
        .last()
        .locator("code")
        .evaluate(
          (element) => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight),
        ),
    ).toBeLessThan(2)
    await tables.last().locator("th").first().scrollIntoViewIfNeeded()
    const bounds = (await tables.last().boundingBox())!
    await page.mouse.move(bounds.x + Math.min(120, bounds.width / 2), bounds.y + 20)
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
    const outer = await viewport.evaluate((element) => element.scrollTop)
    await page.mouse.wheel(280, 0)
    await expect.poll(() => tables.last().evaluate((element) => element.parentElement!.scrollLeft)).toBeGreaterThan(0)
    expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

    const answer = page.locator(".web-response-footer")
    await answer.hover()
    await answer.getByRole("button", { name: "Copy response", exact: true }).click()
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
      .toBe(markdown)
    await page.reload()
    await expect(tables).toHaveCount(4)
    await expect(tables.nth(0).locator("tbody td")).toHaveText(actualRows[0])
    await expect(tables.nth(1).locator("tbody td")).toHaveText(actualRows[1])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await answer.hover()
    await answer.getByRole("button", { name: "Copy response", exact: true }).click()
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n")))
      .toBe(markdown)
  })
}

async function openTable(page: Page, markdown: string, width = 390) {
  await page.setViewportSize({ width, height: 844 })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessionStatus: { [sessionID]: { type: "idle" } },
    pageMessages: () => ({ items: [userMessage(), assistantMessage([textPart("prt_table_answer", markdown)])] }),
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
}
