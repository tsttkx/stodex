import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  historyMessages,
  partDelta,
  setupTimeline,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

const code = Array.from({ length: 24 }, (_, i) => `int value_${i} = ${i};`).join("\n")

test("rapid history reversals keep readable content in the viewport", async ({ page }) => {
  await setupTimeline(page, { messages: historyMessages(160), settings: { newLayoutDesigns: true } })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await viewport.hover()
  const monitor = await viewport.evaluateHandle(root => {
    let frame = 0
    let empty = 0
    let samples = 0
    const tick = () => {
      const view = root.getBoundingClientRect()
      const visible = [...root.querySelectorAll<HTMLElement>('[data-timeline-key]')].some(row => {
        const rect = row.getBoundingClientRect()
        if (rect.bottom <= view.top || rect.top >= view.bottom) return false
        const content = row.firstElementChild
        if (!content?.checkVisibility({ contentVisibilityAuto: true })) return false
        const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          if (!walker.currentNode.textContent?.trim()) continue
          const range = document.createRange()
          range.selectNodeContents(walker.currentNode)
          const box = range.getBoundingClientRect()
          if (box.height > 0 && box.top < view.bottom && box.bottom > view.top) return true
        }
        return false
      })
      samples++
      if (!visible) empty++
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => { cancelAnimationFrame(frame); return { empty, samples } }
  })
  for (const delta of [-420, -1200, -700, 1200, -1500, 950, 3000])
    for (let n = 0; n < 4; n++) await page.mouse.wheel(0, delta)
  const result = await monitor.evaluate(stop => stop())
  expect(result.samples).toBeGreaterThan(20)
  expect(result.empty).toBe(0)
})

test("small wheel steps and reversals near the live end stay where the reader stops", async ({ page }) => {
  const live = textPart("prt_wheel_live", "Streaming reply")
  const timeline = await setupTimeline(page, { messages: [...historyMessages(60), userMessage(), assistantMessage([live], { completed: false })], settings: { newLayoutDesigns: true } })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await viewport.hover()
  const distance = () => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await expect.poll(distance).toBeLessThan(1)
  let expected = 0
  for (const delta of [-4, -4, -12, 16, -8, 12]) {
    const before = await distance()
    await page.mouse.wheel(0, delta)
    await expect.poll(distance).not.toBe(before)
    await viewport.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
    expected -= delta
    expect(await distance(), `after wheel ${delta}`).toBeCloseTo(expected, 0)
    if (expected === 4 && delta < 0) {
      const last = viewport.getByText("Streaming reply", { exact: true })
      const y = (await last.boundingBox())!.y
      await timeline.send(partDelta(live.id, "\n\nMore text. ".repeat(15)))
      await expect(viewport.getByText("More text.", { exact: true }).first()).toBeAttached()
      await expect.poll(async () => Math.abs((await last.boundingBox())!.y - y)).toBeLessThan(1)
      expected = await distance()
    }
  }
})

test("large text and tool rows keep their on-screen position through wheel reversals", async ({ page }) => {
  const messages = historyMessages(75)
  messages.forEach(({ info, parts }, index) => {
    const part = parts[0]
    if (info.role !== "assistant" || part?.type !== "text") return
    part.text = Array(1 + index % 9).fill(part.text).join("\n\n")
    parts.push({ ...toolPart(`prt_shell_${index}`, "bash", "completed", { command: "pwd" }, { output: "/project" }), sessionID, messageID: info.id })
  })
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory, provider: fixture.provider, project: fixture.project,
    pageMessages: () => ({ items: messages }),
  })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({
    general: { newLayoutDesigns: true }, appearance: { messageFontSize: 24 },
  })))
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await viewport.hover()
  for (const direction of [-1, 1, -1, 1]) {
    for (let i = 0; i < (direction < 0 ? 30 : 15); i++) {
      const delta = direction * 205
      const before = await viewport.evaluate(el => {
        const y = el.getBoundingClientRect().top + el.clientHeight / 2
        const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(node => {
          const rect = node.getBoundingClientRect()
          return rect.top <= y && rect.bottom > y
        })
        if (!row) throw new Error("No rendered row at the reading position")
        return { key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top }
      })
      await page.mouse.wheel(0, delta)
      const row = viewport.locator(`[data-timeline-key="${before.key}"]`)
      const top = await row.evaluate(async node => {
        for (let n = 0; n < 5; n++) await new Promise(requestAnimationFrame)
        return node.getBoundingClientRect().top
      })
      expect(Math.abs(top - before.top + delta), `wheel ${delta}, step ${i}, row ${before.key}`).toBeLessThan(2)
    }
  }
})

for (const lastPage of ["first page", "empty", "older turn"] as const) {
  test(`the first prompt has no loading gutter after the last history page: ${lastPage}`, async ({ page }) => {
    const messages = historyMessages(10)
    const reads: number[] = []
    await mockStodexServer(page, {
      sessions: [session()], directory: session().directory, provider: fixture.provider, project: fixture.project,
      pageMessages: (_id, limit, before) => {
        if (!before) return { items: messages.slice(2), cursor: lastPage === "first page" ? undefined : "earlier" }
        reads.push(limit)
        return { items: lastPage === "empty" ? [] : messages.slice(0, 2) }
      },
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    const first = viewport.locator('[data-timeline-row="UserMessage"] [data-slot="user-message-text"]').first()
    await expect(first).toBeAttached()
    await viewport.hover()
    await page.mouse.wheel(0, -18000)
    const expectedReads = lastPage === "first page" ? 0 : 1
    // The prompt rail reads older pages independently of the viewport.
    await expect.poll(() => reads.filter(limit => limit !== 64).length).toBe(expectedReads)
    await expect(page.locator("[data-history-space]")).toHaveCount(0)
    await page.mouse.wheel(0, -18000)
    await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBe(0)
    const gap = await first.evaluate(el => el.getBoundingClientRect().top -
      el.closest(".scroll-view__viewport")!.getBoundingClientRect().top)
    expect(gap).toBeGreaterThanOrEqual(0)
    expect(gap).toBeLessThan(64)
    await expect(page.locator('[data-slot="session-history-loading"]')).toHaveCount(0)
    expect(reads.filter(limit => limit !== 64)).toHaveLength(expectedReads)
    expect(reads.filter(limit => limit === 64).length).toBeLessThanOrEqual(expectedReads)
  })
}

test("an empty final page keeps the reader on the same text after scrolling away from the loader", async ({ page }) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const messages = historyMessages(24)
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory, provider: fixture.provider, project: fixture.project,
    beforeMessagesResponse: async ({ before }) => {
      if (!before) return
      started.resolve()
      await release.promise
    },
    pageMessages: (_id, _limit, before) => before ? { items: [] } : { items: messages, cursor: "earlier" },
  })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
    await viewport.hover()
    await page.mouse.wheel(0, -18000)
    await started.promise
    await page.mouse.wheel(0, 520)
    await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(400)
    const anchor = await viewport.evaluate(el => {
      const top = el.getBoundingClientRect().top
      const part = [...el.querySelectorAll<HTMLElement>("[data-timeline-part-id]")].find(item => {
        const y = item.getBoundingClientRect().top
        return y > top && y < top + el.clientHeight
      })!
      return { id: part.dataset.timelinePartId, top: part.getBoundingClientRect().top }
    })
    release.resolve()
    await expect(page.locator("[data-history-space]")).toHaveCount(0)
    const part = viewport.locator(`[data-timeline-part-id="${anchor.id}"]`)
    await expect.poll(async () => Math.abs((await part.boundingBox())!.y - anchor.top)).toBeLessThan(2)
  } finally {
    release.resolve()
  }
})

test("switching history shows the selected reply within five seconds while file links are pending", async ({ page }) => {
  const target = session({ id: "ses_switch_target", title: "Other history" })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const searches: string[] = []
  const targetMessages = [
    userMessage(undefined, { id: "msg_switch_user" }),
    assistantMessage([textPart("prt_switch_reply", "Restored target reply")], { id: "msg_switch_reply", parentID: "msg_switch_user" }),
  ]
  for (const bundle of targetMessages) {
    bundle.info.sessionID = target.id
    for (const part of bundle.parts) part.sessionID = target.id
  }
  await mockStodexServer(page, {
    sessions: [session(), target], directory: target.directory, provider: fixture.provider, project: fixture.project,
    pageMessages: id => ({ items: id === target.id ? targetMessages : [
      userMessage(), assistantMessage([textPart("prt_files", "Files: `report-one.md`, `report-two.md`, `report-three.md`.")]),
    ] }),
    findFiles: async input => {
      if (!input.query.startsWith("report-")) return []
      searches.push(input.query)
      started.resolve()
      await release.promise
      return []
    },
  })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({general: {newLayoutDesigns: true}})))
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await started.promise
    const start = performance.now()
    await page.locator(`a[data-action="history-session-select"][data-session-id="${target.id}"]`).first().click()
    await expect(page.getByText("Restored target reply", { exact: true })).toBeInViewport({ timeout: 5000 })
    expect(performance.now() - start).toBeLessThan(5000)
    expect(searches).toHaveLength(1)
  } finally {
    release.resolve()
  }
})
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

test("several older rows resizing together keep the visible reply steady after wheel reversals", async ({ page }) => {
  await setupTimeline(page, {
    messages: historyMessages(70),
    viewport: { width: 1280, height: 680 },
    settings: { newLayoutDesigns: true },
  })
  const root = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(root.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await root.hover()
  for (const delta of [-1400, 240, -320]) {
    const before = await root.evaluate(el => el.scrollTop)
    await page.mouse.wheel(0, delta)
    await expect.poll(async () => Math.sign(delta) * (await root.evaluate(el => el.scrollTop) - before)).toBeGreaterThan(0)
  }
  const offsets = await root.evaluate(async el => {
    const view = el.getBoundingClientRect()
    const rows = [...el.querySelectorAll<HTMLElement>('[data-timeline-key]')]
    const anchor = rows.find(row => {
      const rect = row.getBoundingClientRect()
      return rect.top < view.top + view.height / 2 && rect.bottom >= view.top + view.height / 2
    })
    const older = rows.filter(row => row.getBoundingClientRect().bottom < view.top).slice(-5)
    if (!anchor || older.length < 3) throw new Error("Expected visible content and mounted older rows")
    const top = anchor.getBoundingClientRect().top
    const offsets: (number | null)[] = []
    for (const padding of ["1650px", "12px"]) {
      for (const row of older) (row.firstElementChild as HTMLElement).style.paddingBottom = padding
      for (let i = 0; i < 12; i++) {
        await new Promise<void>(done => requestAnimationFrame(() => done()))
        offsets.push(anchor.isConnected ? anchor.getBoundingClientRect().top - top : null)
      }
    }
    return offsets
  })
  expect(offsets).not.toContain(null)
  expect(Math.max(...offsets.map(y => Math.abs(y!))), JSON.stringify(offsets)).toBeLessThan(2)
})

for (const height of ["short", "one screen"] as const) {
  test(`a ${height} history head shows the latest reply while preparing the previous screen`, async ({ page }) => {
    const latest = height === "short"
      ? "Latest completed reply"
      : Array.from({ length: 21 }, (_, index) => `Paragraph ${index + 1} of the latest completed reply.`).join("\n\n")
    const older = historyMessages(16)
    const pageSizes: number[] = []
    const gate = Promise.withResolvers<void>()
    const loading = Promise.withResolvers<void>()
    await mockStodexServer(page, {
      sessions: [session()], provider: fixture.provider, directory: session().directory, project: fixture.project,
      beforeMessagesResponse: async ({ before }) => {
        if (!before) return
        loading.resolve()
        await gate.promise
      },
      pageMessages: (_id, limit, before) => {
        if (!before) return {
          items: [userMessage(), assistantMessage([textPart("prt_recent_short", latest)])],
          cursor: "older",
        }
        pageSizes.push(limit)
        return { items: older.slice(-limit) }
      },
    })
    await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({general: {newLayoutDesigns: true}})))
    await page.setViewportSize({ width: 1280, height: 800 })
    try {
      await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
      const reply = page.locator('[data-timeline-part-id="prt_recent_short"]')
      await expect(reply).toBeInViewport()
      await loading.promise
      if (height === "short") {
        const gap = await page.locator('[data-timeline-row="UserMessage"]').first().evaluate(row =>
          row.getBoundingClientRect().top - row.closest(".scroll-view__viewport")!.getBoundingClientRect().top)
        expect(gap).toBeLessThanOrEqual(40)
      } else {
        const screens = await reply.evaluate((node) => {
          const viewport = node.closest<HTMLElement>(".scroll-view__viewport")!
          const space = Number(viewport.closest<HTMLElement>("[data-history-space]")?.dataset.historySpace ?? 0)
          return (viewport.scrollHeight - space) / viewport.clientHeight
        })
        expect(screens).toBeGreaterThan(1)
        expect(screens).toBeLessThanOrEqual(2)
      }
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
      if (height === "one screen") expect(Math.max(...positions.map(top => Math.abs(top - first)))).toBeLessThan(2)
      await expect(reply).toBeInViewport()
      await expect(page.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
      expect(pageSizes.filter(limit => limit !== 64)).toEqual([8])
      expect(pageSizes.filter(limit => limit === 64).length).toBeLessThanOrEqual(1)
    } finally {
      gate.resolve()
    }
  })
}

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
    await page.route((url) => /\/(?:assets|\.vite\/deps)\/cpp-[^/]+\.js$/.test(url.pathname), async (route) => {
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

for (const gesture of ["wheel", "reverse", "keyboard", "touch", "thumb", "automatic"] as const) test(`prepending taller replies preserves the reading position: ${gesture}`, async ({ page }) => {
  const reverse = gesture === "reverse"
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
  const indicator = page.locator('[data-slot="session-history-loading"]')
  try {
    await expect(viewport.locator("[data-timeline-part-id]").last()).toBeVisible()
    await expect(indicator).toHaveCount(0)
    await viewport.hover()
    if (gesture === "automatic") {
      // A small real wheel movement pauses follow, but cannot reach the history boundary.
      const top = await viewport.evaluate(el => el.scrollTop)
      expect(top).toBeGreaterThan(300)
      await page.mouse.wheel(0, -40)
      await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeLessThan(top)
      await viewport.evaluate(el => { el.scrollTop = 0 })
    } else if (gesture === "keyboard") {
      await viewport.press("Home")
      await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeLessThan(1)
    } else if (gesture === "thumb") {
      const box = (await viewport.locator("..").locator(".scroll-view__thumb").boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x, (await viewport.boundingBox())!.y)
      await page.mouse.up()
    } else if (gesture === "touch") {
      const cdp = await page.context().newCDPSession(page)
      const box = (await viewport.boundingBox())!
      for (let swipe = 0; swipe < 10 && (swipe === 0 || await viewport.evaluate(el => el.scrollTop > 0)); swipe++) {
        const x = Math.round(box.x + box.width / 2)
        const y = Math.round(box.y + 60)
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
        for (const offset of [50, 150, 250, 350]) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + offset }] })
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      }
    } else {
      await page.mouse.wheel(0, -18000)
    }
    await started.promise
    if (gesture === "automatic") {
      await expect(indicator).toHaveCount(0)
      return
    }
    await expect(indicator).toBeVisible()
    if (gesture === "thumb" || gesture === "touch" || gesture === "keyboard") return
    await expect(indicator.locator("span")).toHaveCSS("animation-name", "web-loading-ring-turn")
    await expect(indicator).toHaveCSS("pointer-events", "none")
    const pane = (await viewport.boundingBox())!
    const ring = (await indicator.boundingBox())!
    expect(Math.abs(ring.x + ring.width / 2 - pane.x - pane.width / 2)).toBeLessThan(2)
    expect(ring.y - pane.y).toBeLessThan(110)
    const first = await viewport.locator("[data-timeline-key]").first().boundingBox()
    expect(first!.y - (ring.y + ring.height)).toBeGreaterThan(0)
    if (reverse) {
      const top = await viewport.evaluate(el => el.scrollTop)
      await page.mouse.wheel(0, 144)
      await expect.poll(() => viewport.evaluate(el => el.scrollTop)).toBeCloseTo(top + 144, 0)
      await expect(indicator).toBeVisible()
    }
    const anchor = await viewport.evaluate((root) => {
      const view = root.getBoundingClientRect()
      const row = Array.from(root.querySelectorAll<HTMLElement>("[data-timeline-part-id]")).find((item) => {
        const rect = item.getBoundingClientRect()
        return rect.top >= view.top && rect.bottom <= view.bottom
      })
      if (!row) throw new Error("Could not find a visible historical reply")
      return { id: row.dataset.timelinePartId!, top: row.getBoundingClientRect().top }
    })
    const trace = viewport.evaluate(async (root, { anchor, reverse }) => {
      const samples: (number | null)[] = []
      for (let frame = 0; frame < 45; frame++) {
        await new Promise<void>((done) => requestAnimationFrame(() => done()))
        const row = root.querySelector(`[data-timeline-part-id="${anchor.id}"]`)
        // Inertial scrolling continues to move the viewport without a new wheel or touchstart event.
        if (reverse && frame === 8) root.scrollBy({ top: 36, behavior: "instant" })
        samples.push(row ? Math.round(row.getBoundingClientRect().top - anchor.top + (reverse && frame >= 8 ? 36 : 0)) : null)
      }
      return samples
    }, { anchor, reverse })
    release.resolve()
    await delivered.promise
    const offsets = await trace
    await expect(indicator).toHaveCount(0)
    expect(offsets, JSON.stringify(offsets)).not.toContain(null)
    expect(Math.max(...offsets.map((y) => Math.abs(y!))), JSON.stringify(offsets)).toBeLessThan(2)
  } finally {
    release.resolve()
  }
})

test("restores only saved recaps under their own turn after opening and reloading Web", async ({ page }) => {
  const messages = historyMessages(3)
  const owner = messages[3]!.info.id
  await mockStodexServer(page, {
    sessions: [session({ metadata: { turnRecaps: { [owner]: "Saved review checkpoint", msg_absent: "Unrelated checkpoint" } } })],
    provider: fixture.provider, directory: session().directory, project: fixture.project,
    pageMessages: () => ({ items: messages }),
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  for (let visit = 0; visit < 2; visit++) {
    if (visit) await page.reload()
    const timeline = page.locator('[data-component="session-timeline"]')
    const row = timeline.locator('[data-timeline-row="Recap"]')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText("Saved review checkpoint")
    await expect(timeline).not.toContainText("Unrelated checkpoint")
    await expect(timeline.getByText("Historical response 2.", { exact: false })).toBeAttached()
    const text = await timeline.innerText()
    expect(text.indexOf("Historical response 1.")).toBeLessThan(text.indexOf("Saved review checkpoint"))
    expect(text.indexOf("Saved review checkpoint")).toBeLessThan(text.indexOf("Historical response 2."))
  }
})

test("native wheel reversals keep the reading position when another stream delta arrives", async ({ page }) => {
  const activePart = textPart("prt_scroll_live", "Live answer")
  const timeline = await setupTimeline(page, {
    messages: [...historyMessages(60), userMessage(), assistantMessage([activePart], { completed: false })],
    viewport: { width: 1280, height: 690 }, settings: { newLayoutDesigns: true },
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.getByText("Live answer", { exact: true })).toBeInViewport()
  await viewport.hover()
  for (const delta of [-280, -280, 160, -200, 160, -240]) {
    const before = await viewport.evaluate(root => {
      const view = root.getBoundingClientRect()
      const center = view.top + view.height / 2
      const rows = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")]
      const row = rows.find(el => el.getBoundingClientRect().bottom >= center && el.getBoundingClientRect().top <= center)
      if (!row) throw new Error("Missing wheel anchor")
      return { key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top }
    })
    await page.mouse.wheel(0, delta)
    const marker = viewport.locator(`[data-timeline-key="${before.key}"]`)
    await expect.poll(() => marker.evaluate((el, top) => el.getBoundingClientRect().top - top, before.top),
      { message: `visible displacement after wheel ${delta} at ${before.key}` }).toBeCloseTo(-delta, 0)
  }
  const anchor = await viewport.evaluate(root => {
    const view = root.getBoundingClientRect()
    const row = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(el => {
      const rect = el.getBoundingClientRect()
      return rect.top >= view.top && rect.bottom < view.bottom && el.textContent?.includes("Historical response")
    })
    if (!row) throw new Error("Missing visible history anchor")
    return { key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top }
  })
  const samples = viewport.evaluate(async (root, anchor) => {
    const offsets = []
    for (let i = 0; i < 40; i++) {
      await new Promise(requestAnimationFrame)
      const row = root.querySelector(`[data-timeline-key="${CSS.escape(anchor.key)}"]`)
      offsets.push(row ? Math.abs(row.getBoundingClientRect().top - anchor.top) : Infinity)
    }
    return offsets
  }, anchor)
  await timeline.send(partDelta(activePart.id, " continued ".repeat(100)))
  expect(Math.max(...await samples)).toBeLessThan(2)
  await page.mouse.wheel(0, 9000)
  await expect(viewport.getByText("Live answer continued", { exact: false }).first()).toBeInViewport()
})
