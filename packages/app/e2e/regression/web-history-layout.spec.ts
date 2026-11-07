import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  historyMessages,
  session,
  sessionID,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

const code = Array.from({ length: 24 }, (_, i) => `int value_${i} = ${i};`).join("\n")
const answer = [
  "## 扫描线",
  "**从左至右处理所有端点。**",
  "| 区间 | 数量 |\n| :--- | ---: |\n| 0～2 | 3 |",
  "```cpp\n" + code + "\n```",
  "所有端点处理完毕。",
].join("\n\n")

test("upward scrolling preserves visible text when older offscreen rows are remeasured", async ({ page }) => {
  const messages = historyMessages(60)
  messages.forEach((message, index) => {
    const part = message.parts[0]
    if (message.info.role === "assistant" && part?.type === "text")
      part.text = Array.from({ length: 3 + index % 9 }, (_, line) => `Paragraph ${index}, line ${line}. `.repeat(6)).join("\n\n")
  })
  await mockStodexServer(page, {
    sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
    pageMessages: () => ({ items: messages }),
  })
  await page.setViewportSize({ width: 1418, height: 502 })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await viewport.hover()
  for (let step = 0; step < 24; step++) {
    const before = await viewport.evaluate(root => root.scrollTop)
    const trace = viewport.evaluate(async (root, before) => {
      let anchor: { key: string; top: number } | undefined
      const offsets: number[] = []
      for (let frame = 0; frame < 24; frame++) {
        await new Promise<void>(done => requestAnimationFrame(() => done()))
        if (!anchor && root.scrollTop === before) continue
        if (!anchor) {
          const view = root.getBoundingClientRect()
          const row = Array.from(root.querySelectorAll<HTMLElement>('[data-timeline-key]')).find(el => {
            const rect = el.getBoundingClientRect()
            return rect.top <= view.top + view.height / 2 && rect.bottom > view.top + view.height / 2
          })
          if (row) anchor = { key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top }
        }
        if (!anchor) continue
        const row = root.querySelector(`[data-timeline-key="${CSS.escape(anchor.key)}"]`)
        offsets.push(row ? row.getBoundingClientRect().top - anchor.top : Number.MAX_SAFE_INTEGER)
      }
      return offsets
    }, before)
    await page.mouse.wheel(0, -190)
    const offsets = await trace
    expect(offsets.length).toBeGreaterThan(0)
    expect(Math.max(...offsets.map(Math.abs)), `step ${step}: ${offsets}`).toBeLessThan(2)
  }
})

test("an idle conversation never clips a tall preceding reply to a short row while measuring history", async ({ page }) => {
  const turns = historyMessages(1)
  const paragraph = turns[1]!.parts[0]!
  if (paragraph.type !== "text") throw new Error("Expected a historical reply")
  paragraph.text = Array.from({ length: 5 }, (_, i) => `**第 ${i + 1} 段**\n\n- 第一项\n- 第二项`).join("\n\n")
  const memory = {
    ...textPart("prt_z_memory", "Saved 1 memory"),
    synthetic: true,
    metadata: { modelVisible: false, memorySavedVerb: "Saved", memorySavedPaths: ["memory/preferences.md"] },
  }
  const gate = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
    beforeMessagesResponse: () => gate.promise,
    pageMessages: () => ({ items: [...turns, userMessage(), assistantMessage([textPart("prt_reply", "你好，有需要直接说。"), memory])] }),
  })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })))
  await page.setViewportSize({ width: 1536, height: 864 })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const trace = page.evaluate(async id => {
      const samples: number[] = []
      for (let frame = 0; frame < 240 && samples.length < 45; frame++) {
        await new Promise<void>(done => requestAnimationFrame(() => done()))
        const row = document.querySelector(`[data-timeline-part-id="${id}"]`)?.closest("[data-timeline-key]")
        if (!row?.firstElementChild || !document.querySelector('[data-timeline-part-id="prt_reply"]')) continue
        samples.push(row.firstElementChild.getBoundingClientRect().height - row.getBoundingClientRect().height)
      }
      return samples
    }, paragraph.id)
    gate.resolve()
    const clips = await trace
    expect(clips.length).toBe(45)
    expect(Math.max(...clips)).toBeLessThan(2)
  } finally {
    gate.resolve()
  }
})

test("a short history head keeps the latest reply in place as older turns fill the viewport", async ({ page }) => {
  const older = historyMessages(16)
  const gate = Promise.withResolvers<void>()
  const loading = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
    beforeMessagesResponse: async ({ before }) => {
      if (!before) return
      loading.resolve()
      await gate.promise
    },
    pageMessages: (_id, _limit, before) => before ? { items: older } : {
      items: [userMessage(), assistantMessage([textPart("prt_recent_short", "Latest completed reply")])],
      cursor: "older",
    },
  })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({general: {newLayoutDesigns: true}})))
  await page.setViewportSize({ width: 1280, height: 800 })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const reply = page.locator('[data-timeline-part-id="prt_recent_short"]')
    await expect(reply).toBeInViewport()
    await loading.promise
    const first = await reply.evaluate(el => el.getBoundingClientRect().top)
    gate.resolve()
    await expect(page.locator('[data-timeline-row="UserMessage"]').nth(1)).toBeAttached()
    const positions = await reply.evaluate(async el => {
      const samples: number[] = []
      for (let frame = 0; frame < 12; frame++) {
        await new Promise<void>(done => requestAnimationFrame(() => done()))
        samples.push(el.getBoundingClientRect().top)
      }
      return samples
    })
    expect(Math.max(...positions.map(top => Math.abs(top - first)))).toBeLessThan(2)
  } finally {
    gate.resolve()
  }
})

for (const action of ["open", "switch", "older history"] as const)
  test(`keeps the same Web reply layout through cold syntax highlighting on ${action}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 680 })
    const other = session({ id: "ses_other_layout", title: "Other conversation" })
    const messages = historyMessages(10)
    const rich = [userMessage(), assistantMessage([textPart("prt_layout", answer)])]
    // Historical messages must sort before the already visible ones.
    const earlier = messages.slice(0, 2)
    const oldAnswer = earlier[1]!.parts[0]!
    if (oldAnswer.type !== "text") throw new Error("Expected a text fixture")
    oldAnswer.text = answer
    const request = Promise.withResolvers<void>()
    const grammar = Promise.withResolvers<void>()
    await mockStodexServer(page, {
      sessions: [session(), other],
      provider: fixture.provider,
      directory: session().directory,
      project: fixture.project,
      pageMessages: (id, _limit, before) => {
        if (id === other.id) return { items: [] }
        if (action !== "older history") return { items: [...messages.slice(2), ...rich] }
        return before ? { items: earlier } : { items: messages.slice(2), cursor: messages[2]!.info.id }
      },
    })
    await page.route(/\/assets\/cpp-[^/]+\.js$/, async (route) => {
      request.resolve()
      await grammar.promise
      await route.continue()
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    const url = `/server/${base64Encode(fixture.serverKey)}/session/`
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    const body = page.locator(
      `[data-timeline-part-id="${action === "older history" ? oldAnswer.id : "prt_layout"}"] [data-component="markdown"]`,
    )
    try {
      await page.goto(url + (action === "switch" ? other.id : sessionID))
      if (action === "switch") await page.locator(`[data-session-id="${sessionID}"]`).first().click()
      if (action === "older history") {
        await viewport.hover()
        await page.mouse.wheel(0, -18000)
        await expect(body).toBeAttached()
        await page.mouse.wheel(0, -18000)
      }
      await request.promise
      await expect(body).toContainText("所有端点处理完毕")
      if (action === "older history") {
        await viewport.hover()
        await page.mouse.wheel(0, 120)
      }
      // Sample the position at the first and last paint, independently of the loading time.
      const sample = () =>
        body.evaluate(async (el) => {
          await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
          const rect = el.getBoundingClientRect()
          return {
            top: rect.top,
            height: rect.height,
            table: !!el.querySelector("table"),
            code: !!el.querySelector("pre"),
          }
        })
      const before = await sample()
      grammar.resolve()
      await expect(body.locator("pre code span.line")).toHaveCount(24)
      const after = await sample()
      await test
        .info()
        .attach("reply-layout", { body: JSON.stringify({ before, after }), contentType: "application/json" })
      expect(before, JSON.stringify({ before, after })).toMatchObject({ table: true, code: true })
      expect(Math.abs(before.height - after.height)).toBeLessThan(2)
      expect(Math.abs(before.top - after.top)).toBeLessThan(2)
    } finally {
      grammar.resolve()
    }
  })

test("prepending a page of taller replies keeps the visible paragraph at its reading position", async ({ page }) => {
  const messages = historyMessages(30)
  const older = messages.slice(0, -12)
  for (const msg of older) {
    const part = msg.parts[0]
    if (msg.info.role === "assistant" && part?.type === "text") part.text = answer
  }
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const delivered = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions: [session()],
    provider: fixture.provider,
    directory: session().directory,
    project: fixture.project,
    beforeMessagesResponse: async ({ before }) => {
      if (!before) return
      started.resolve()
      await release.promise
    },
    pageMessages: (_id, _limit, before) => {
      if (!before) return { items: messages.slice(-12), cursor: messages.at(-12)!.info.id }
      delivered.resolve()
      return { items: older }
    },
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.setViewportSize({ width: 1280, height: 680 })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  try {
    await expect(viewport.locator("[data-timeline-part-id]").last()).toBeVisible()
    await viewport.hover()
    await page.mouse.wheel(0, -18000)
    await started.promise
    const anchor = await viewport.evaluate((root) => {
      const view = root.getBoundingClientRect()
      const row = Array.from(root.querySelectorAll<HTMLElement>("[data-timeline-part-id]")).find((item) => {
        const rect = item.getBoundingClientRect()
        return rect.top >= view.top && rect.bottom <= view.bottom
      })
      if (!row) throw new Error("Could not find a visible historical reply")
      return { id: row.dataset.timelinePartId!, top: row.getBoundingClientRect().top }
    })
    const trace = viewport.evaluate(async (root, anchor) => {
      const samples: (number | null)[] = []
      for (let frame = 0; frame < 45; frame++) {
        await new Promise<void>((done) => requestAnimationFrame(() => done()))
        const row = root.querySelector(`[data-timeline-part-id="${anchor.id}"]`)
        samples.push(row ? Math.round(row.getBoundingClientRect().top - anchor.top) : null)
      }
      return samples
    }, anchor)
    release.resolve()
    await delivered.promise
    const offsets = await trace
    expect(offsets, JSON.stringify(offsets)).not.toContain(null)
    expect(Math.max(...offsets.map((y) => Math.abs(y!))), JSON.stringify(offsets)).toBeLessThan(2)
  } finally {
    release.resolve()
  }
})
