import { _electron, expect, test } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { spawnServerProcess } from "../src/main/server-process"

// Opt-in replay of saved conversations using a SQLite backup, the packaged desktop and its shipped server.
// No fixture provider, intercepted requests, model calls, or changes to the source database.
test("switches and scrolls real saved conversations in the packaged desktop", async ({}, info) => {
  const exe = process.env.STODEX_ELECTRON_EXECUTABLE
  const database = process.env.STODEX_HISTORY_BACKUP
  const computer = process.env.STODEX_HISTORY_COMPUTER_SESSION
  const sessions = computer ? [computer] : process.env.STODEX_HISTORY_SESSIONS?.split(",").filter(Boolean)
  test.skip(!exe || !database || !sessions || (!computer && sessions.length < 2))
  if (!exe || !database || !sessions) return
  test.setTimeout(240_000)
  const root = info.outputPath("profile")
  const dirs = Object.fromEntries(["DATA", "CACHE", "STATE", "CONFIG"].map(key =>
    ["XDG_" + key + "_HOME", path.join(root, key.toLowerCase())]))
  await Promise.all([...Object.values(dirs), path.join(root, "desktop")].map(dir => mkdir(dir, { recursive: true })))
  const socket = createServer()
  await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve))
  const address = socket.address()
  if (!address || typeof address === "string") throw new Error("Port unavailable")
  await new Promise<void>(resolve => socket.close(() => resolve()))
  const url = "http://127.0.0.1:" + address.port
  const password = randomUUID()
  const backend = spawnServerProcess({
    executable: path.join(path.dirname(exe), "resources", "stodex-cli.exe"), args: ["desktop-server"],
    cwd: root, password, url,
    env: { ...process.env, ...dirs, STODEX_DB: path.resolve(database), STODEX_PORT: String(address.port),
      STODEX_SERVER_USERNAME: "stodex", STODEX_SERVER_PASSWORD: password },
  })
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  try {
    await backend.health.wait
    const headers = { authorization: "Basic " + Buffer.from("stodex:" + password).toString("base64") }
    const records = await Promise.all(sessions.map(async id => {
      const response = await fetch(url + "/session/" + id, { headers })
      if (!response.ok) throw new Error("Saved conversation lookup failed " + response.status)
      return await response.json() as { id: string; directory: string; title: string }
    }))
    const db = new DatabaseSync(database, { readOnly: true })
    const promptIDs = records.map(record => db.prepare(
      "SELECT id FROM session_message WHERE session_id=? AND type='user' UNION SELECT id FROM message WHERE session_id=? AND json_extract(data,'$.role')='user'",
    ).all(record.id, record.id).map(row => String(row.id)))
    const computerCalls = computer ? db.prepare(`
      SELECT json_extract(call.value, '$.name') AS tool, json_extract(call.value, '$.state.status') AS status
      FROM session_message AS message, json_each(message.data, '$.content') AS call
      WHERE message.session_id = ? AND json_extract(call.value, '$.type') = 'tool'
      AND json_extract(call.value, '$.name') GLOB 'computer-control_*'
      ORDER BY message.seq, call.key
    `).all(computer) : []
    db.close()
    await writeFile(path.join(root, "desktop/stodex.settings"), JSON.stringify({
      windowIds: ["history-replay"], defaultServerUrl: url, firstLaunchOnboardingComplete: true,
    }))
    const projects = [...new Set(records.map(record => record.directory))].map(worktree => ({ worktree, expanded: true }))
    await writeFile(path.join(root, "desktop/stodex.global.dat"), JSON.stringify({
      ...(computer && { language: JSON.stringify({ locale: "zh" }) }),
      server: JSON.stringify({ list: [{ type: "http", http: { url, username: "stodex", password } }],
        projects: { local: projects, [url]: projects }, lastProject: { [url]: records[0].directory } }),
    }))
    app = await _electron.launch({ executablePath: exe, args: ["--force-device-scale-factor=" + (process.env.STODEX_HISTORY_DPR ?? 1)],
      env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root } })
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 920))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    async function historyLink(id: string) {
      const link = page.locator(`a[data-action="history-session-select"][data-session-id="${id}"]:visible`).first()
      // The recent list is paginated. Use the actual history navigation even for older records.
      for (let n = 0; n < 80 && !(await link.count()); ++n) {
        const recent = page.locator(".web-history-recent")
        await recent.evaluate(el => {
          let node: HTMLElement | null = el as HTMLElement
          while (node && node.scrollHeight <= node.clientHeight + 1) node = node.parentElement
          if (node) node.scrollTop = node.scrollHeight
        })
        await page.waitForTimeout(90)
      }
      await expect(link).toBeVisible()
      return link
    }
    const timeline = page.locator('[data-component="session-timeline"]')
    await expect(page.locator(".web-history-recent")).toBeVisible({ timeout: 40_000 })
    await (await historyLink(records[0].id)).click()
    await expect(timeline.locator("[data-message-id]").first()).toBeAttached({ timeout: 50_000 })
    if (process.env.STODEX_HISTORY_POSITION) {
      const viewport = timeline.locator(".scroll-view__viewport")
      const capture = async (index: number, anchor?: { key: string; top: number }) => {
        const link = await historyLink(records[index].id)
        const probe = await link.evaluateHandle((el, input) => {
          const ids = new Set(input.ids)
          const frames: { time: number; gap: number; painted: boolean; top: number; bottom: number; view: number; key?: string; offset?: number; anchor?: number; tail?: number; tailKey?: string }[] = []
          let raf = 0
          let timer = 0
          let start = 0
          const sample = () => {
            const root = document.querySelector<HTMLElement>('[data-component="session-timeline"] .scroll-view__viewport')
            const view = root?.getBoundingClientRect()
            const mounted = root && view ? Array.from(root.querySelectorAll<HTMLElement>("[data-timeline-key]")).flatMap(element => {
              const message = element.querySelector<HTMLElement>("[data-message-id]")
              if (!message) return []
              const rect = element.getBoundingClientRect()
              const content = message.getBoundingClientRect()
              const painted = !!message.firstElementChild?.childElementCount &&
                Math.min(rect.bottom, content.bottom, view.bottom) - Math.max(rect.top, content.top, view.top) > 1
              return [{ key: element.dataset.timelineKey!, target: ids.has(message.dataset.messageId!), top: rect.top - view.top, end: rect.bottom - view.top, painted }]
            }) : []
            const rows = mounted.filter(row => row.target)
            const center = rows.find(row => row.top <= view!.height / 2 && row.end > view!.height / 2)
            const visible = center ?? rows.find(row => row.end > 0 && row.top < view!.height)
            const now = performance.now() - start
            frames.push({ time: Math.round(now), gap: Math.round(now - (frames.at(-1)?.time ?? 0)), painted: mounted.some(row => row.painted),
              top: root?.scrollTop ?? 0, bottom: root ? root.scrollHeight - root.clientHeight - root.scrollTop : 0,
              view: view?.height ?? 0, key: visible?.key, offset: visible?.top,
              anchor: input.anchor && rows.find(row => row.key === input.anchor!.key)?.top,
              tail: rows.at(-1)?.end, tailKey: rows.at(-1)?.key })
            raf = requestAnimationFrame(() => { timer = window.setTimeout(sample, 0) })
          }
          el.addEventListener("click", () => { start = performance.now(); raf = requestAnimationFrame(() => { timer = window.setTimeout(sample, 0) }) }, { capture: true, once: true })
          return () => { cancelAnimationFrame(raf); clearTimeout(timer); return frames }
        }, { ids: promptIDs[index], anchor })
        await link.click()
        await expect(page).toHaveTitle(new RegExp(records[index].title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        await expect.poll(() => timeline.locator("[data-message-id]").first().getAttribute("data-message-id")
          .then(id => promptIDs[index].includes(id ?? ""))).toBe(true)
        await page.waitForTimeout(1900)
        const frames = await probe.evaluate(stop => stop())
        await probe.dispose()
        const first = frames.findIndex(frame => !!frame.key)
        expect(first).toBeGreaterThanOrEqual(0)
        const visible = frames.slice(first)
        const tail = visible.filter(frame => frame.tailKey === visible.at(-1)?.tailKey).map(frame => frame.tail!)
        const result = { index, anchor, firstMs: frames[first]?.time, frames: visible.length,
          blankFrames: frames.filter(frame => !frame.painted).length, blankAfterFirst: visible.filter(frame => !frame.key).length,
          maxBottomError: Math.max(...visible.map(frame => Math.abs(frame.bottom))),
          tailDrift: Math.max(...tail) - Math.min(...tail),
          missingAnchor: anchor && visible.filter(frame => frame.anchor === undefined).length,
          maxAnchorError: anchor && Math.max(0, ...visible.flatMap(frame => frame.anchor === undefined ? [] : [Math.abs(frame.anchor - anchor.top)])),
          maxFrame: Math.max(...frames.map(frame => frame.gap)),
        }
        console.log("SWITCH_POSITION", JSON.stringify(result))
        await writeFile(info.outputPath("position-" + samples.length + ".json"), JSON.stringify({ result, frames }))
        samples.push(result)
      }
      const samples: { index: number; anchor?: { key: string; top: number }; blankFrames: number; blankAfterFirst: number; maxBottomError: number; tailDrift: number; missingAnchor?: number; maxAnchorError?: number }[] = []
      await capture(1)
      await capture(0)
      await capture(1)
      const bounds = (await viewport.boundingBox())!
      await page.mouse.move(bounds.x + bounds.width * .65, bounds.y + bounds.height * .5)
      for (const delta of [-410, -480, -550]) {
        await page.mouse.wheel(0, delta)
        await page.waitForTimeout(120)
      }
      await page.waitForTimeout(650)
      const anchor = await viewport.evaluate(el => {
        const rect = el.getBoundingClientRect()
        if (el.scrollHeight - el.clientHeight - el.scrollTop < 120) throw new Error("Did not leave the latest reply")
        const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-timeline-key]"))
        const element = rows.find(row => {
          const box = row.getBoundingClientRect()
          return row.querySelector("[data-message-id]") && box.top <= rect.top + rect.height / 2 && box.bottom > rect.top + rect.height / 2
        })
        if (!element) throw new Error("No visible reading anchor")
        return { key: element.dataset.timelineKey!, top: element.getBoundingClientRect().top - rect.top }
      })
      await capture(0)
      await capture(1, anchor)
      await capture(0)
      await capture(1, anchor)
      // Reverse the route again while the intermediate conversation is still opening.
      await (await historyLink(records[0].id)).click()
      await capture(1, anchor)
      expect(errors).toEqual([])
      for (const sample of samples) {
        expect(sample.blankFrames).toBe(0)
        expect(sample.blankAfterFirst).toBe(0)
        if (sample.anchor) {
          expect(sample.missingAnchor).toBe(0)
          expect(sample.maxAnchorError).toBeLessThanOrEqual(2)
        } else {
          expect(sample.maxBottomError).toBeLessThanOrEqual(2)
          expect(sample.tailDrift).toBeLessThanOrEqual(2)
        }
      }
      return
    }
    if (computer) {
      // Replay the actual saved DeepSeek turn, including its failed calls and final screenshots.
      expect(computerCalls.length).toBeGreaterThan(1)
      const header = timeline.getByRole("button", { name: "电脑操控", exact: true })
      const steps = timeline.locator('.web-tool-row:has([data-activity-icon="computer"])')
      for (let replay = 0; replay < 2; replay++) {
        if (replay) await page.reload()
        const titles = timeline.locator(".assistant-process-title:visible")
        await expect(titles.first()).toBeVisible({ timeout: 40_000 })
        await writeFile(info.outputPath("headings-" + replay + ".json"), JSON.stringify(await titles.allInnerTexts()))
        if (process.env.STODEX_HISTORY_BASELINE) {
          await expect(titles.filter({ hasText: "computer-control_list_windows" }).first()).toBeVisible()
          return
        }
        await expect(header).toHaveCount(1, { timeout: 40_000 })
        await expect(header).toHaveAttribute("aria-expanded", "false")
        await expect(steps).toHaveCount(0)
        expect(await titles.allInnerTexts()).not.toContainEqual(expect.stringMatching(/computer-control_|mcp__/))
        await header.click()
        await expect(steps).toHaveCount(computerCalls.length)
        expect(await steps.allTextContents()).not.toContainEqual(expect.stringMatching(/computer-control_|mcp__/))
        const failures = steps.filter({ hasText: /失败/ })
        await expect(failures).toHaveCount(computerCalls.filter(call => call.status === "error").length)
        if (await failures.count()) {
          await failures.first().click()
          await expect(failures.first().locator("xpath=../..").locator('[data-component="tool-output"]')).toBeVisible()
        }
        const capture = steps.filter({ hasText: /^截取窗口$/ }).last()
        if (computerCalls.some(call => call.tool === "computer-control_capture_window" && call.status === "completed")) {
          await capture.click()
          await expect(capture.locator("xpath=../..").locator(".web-tool-image img")).toBeVisible()
        }
        await header.click()
        await expect(steps).toHaveCount(0)
      }
      await header.screenshot({ path: info.outputPath("computer-control-header.png") })
      await writeFile(info.outputPath("computer-control.json"), JSON.stringify({
        header: await header.innerText(), calls: computerCalls.length,
        failures: computerCalls.filter(call => call.status === "error").length, replays: 2, errors,
      }))
      expect(errors).toEqual([])
      return
    }
    const results = []
    for (const target of [...records.slice(1), records[0], ...records.slice(1), records[0]]) {
      const link = await historyLink(target.id)
      const cpu = process.env.STODEX_HISTORY_PROFILE ? await page.context().newCDPSession(page) : undefined
      if (cpu) {
        await cpu.send("Profiler.enable")
        await cpu.send("Profiler.start")
      }
      const probe = await link.evaluateHandle((el, ids) => {
        const targetIDs = new Set(ids)
        const frames: { ms: number; gap: number; rows: number; loading: boolean; target: boolean }[] = []
        let raf = 0
        const begin = () => {
          const start = performance.now()
          let prev = start
          const sample = (now: number) => {
            const timeline = document.querySelector('[data-component="session-timeline"]')
            const viewport = timeline?.getBoundingClientRect()
            const rows = viewport ? Array.from(timeline!.querySelectorAll<HTMLElement>("[data-message-id]")).filter(row => {
              const box = row.getBoundingClientRect()
              return box.height > 1 && box.bottom > viewport.top && box.top < viewport.bottom && row.firstElementChild?.childElementCount
            }) : []
            const scroll = timeline?.querySelector<HTMLElement>(".scroll-view__viewport")
            frames.push({ ms: Math.max(0,Math.round(now-start)), gap: Math.max(0, Math.round((now-prev)*10)/10), rows: rows.length,
              ...(!rows.length ? { timeline: !!timeline, scroll: scroll?.scrollTop, extent: scroll?.scrollHeight,
                mounted: timeline?.querySelectorAll("[data-timeline-key]").length,
                panels: Array.from(document.querySelectorAll("main [data-component]")).slice(0,12).map(el => el.getAttribute("data-component")) } : {}),
              loading: !!document.querySelector('.web-session-loading'), target: rows.some(row => targetIDs.has(row.dataset.messageId!)) })
            prev = now
            raf = requestAnimationFrame(sample)
          }
          raf = requestAnimationFrame(sample)
        }
        el.addEventListener("click", begin, {capture:true,once:true})
        return () => { cancelAnimationFrame(raf); return frames }
      }, promptIDs[records.indexOf(target)])
      await link.click()
      const point = await timeline.boundingBox({ timeout: 1500 }).catch(() => null)
      if (point) await page.mouse.move(point.x + point.width*.7, point.y+point.height*.55)
      for (const dy of [-590,-990,-700,790,930]) {
        await page.mouse.wheel(0,dy)
        await page.waitForTimeout(70)
      }
      await expect(page).toHaveTitle(new RegExp(target.title.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")), { timeout: 50_000 })
      await expect(timeline.locator("[data-message-id]").first()).toBeAttached({ timeout: 50_000 })
      await page.waitForTimeout(550)
      const frames = await probe.evaluate(stop => stop())
      await probe.dispose()
      if (cpu) {
        const { profile } = await cpu.send("Profiler.stop")
        await writeFile(info.outputPath("switch-" + (results.length + 1) + ".cpuprofile"), JSON.stringify(profile))
        await cpu.detach()
      }
      const result = { target: records.indexOf(target), samples: frames.length,
        body: frames.find(f => f.target && f.rows)?.ms,
        blankFrames: frames.filter(f => f.rows === 0).length,
        maxFrame: Math.max(...frames.map(f => f.gap)), }
      results.push(result)
      await writeFile(info.outputPath("switch-" + results.length + ".json"), JSON.stringify(frames))
      console.log("SAVED_HISTORY", JSON.stringify(result))
      if (process.env.STODEX_HISTORY_SCROLL) {
        const profiler = process.env.STODEX_HISTORY_SCROLL_PROFILE ? await page.context().newCDPSession(page) : undefined
        if (profiler) {
          await profiler.send("Profiler.enable")
          await profiler.send("Profiler.start")
        }
        const bounds = (await timeline.boundingBox())!
        await page.mouse.move(bounds.x + bounds.width * .65, bounds.y + bounds.height * .55)
        const clock = await timeline.locator(".scroll-view__viewport").evaluateHandle(view => {
          const gaps: number[] = []
          const longFrames: PerformanceEntry[] = []
          const observer = PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")
            ? new PerformanceObserver(list => longFrames.push(...list.getEntries()))
            : undefined
          observer?.observe({ type: "long-animation-frame" })
          let last = 0, events = 0, frame = 0
          const scrolled = () => { events++ }
          view.addEventListener("scroll", scrolled, { passive: true })
          const sample = (now: number) => {
            if (last) gaps.push(now - last)
            last = now
            frame = requestAnimationFrame(sample)
          }
          frame = requestAnimationFrame(sample)
          return () => {
            cancelAnimationFrame(frame)
            view.removeEventListener("scroll", scrolled)
            if (observer) longFrames.push(...observer.takeRecords())
            observer?.disconnect()
            return { events, gaps, longFrames: longFrames.map(frame => frame.toJSON()) }
          }
        })
        for (const delta of [-420, 400, -560, 560]) {
          for (let n = 0; n < 5; n++) {
            await page.mouse.wheel(0, delta)
            await page.waitForTimeout(40)
          }
        }
        await page.waitForTimeout(180)
        const { events, gaps, longFrames } = await clock.evaluate(stop => stop())
        await clock.dispose()
        if (profiler) {
          const { profile } = await profiler.send("Profiler.stop")
          await writeFile(info.outputPath("scroll-" + results.length + ".cpuprofile"), JSON.stringify(profile))
          await profiler.detach()
        }
        const sorted = gaps.toSorted((a, b) => a - b)
        const measure = { events, frames: gaps.length, p95: sorted[Math.floor(sorted.length * .95)], max: sorted.at(-1) }
        if (longFrames.length) await writeFile(info.outputPath("long-frames-" + results.length + ".json"), JSON.stringify(longFrames))
        await writeFile(info.outputPath("scroll-" + results.length + ".json"), JSON.stringify(measure))
        console.log("SCROLL", JSON.stringify(measure))
        expect(events).toBeGreaterThan(0)
      }
      const details = page.locator('[data-component="web-session-header"] button:visible:has([data-header-icon="details"])')
      await expect(details).toBeEnabled()
      await details.click()
      await expect(page.locator('[data-component="web-session-card"]')).toBeVisible()
      await page.keyboard.press("Escape")
      if (results.length === 1 && process.env.STODEX_HISTORY_ACTIONS) {
        const ticks = page.locator(".web-prompt-ticks")
        await expect.poll(() => ticks.locator("button[data-prompt-id]").count(), { timeout: 40_000 }).toBeGreaterThan(8)
        const jumps = []
        const tools: { kind: string; open: boolean; drift: number | null }[] = []
        async function toggleDisclosure(selector: string, kind: string, find = false) {
          const candidate = () => timeline.evaluate((el, selector) => {
            const view = el.querySelector(".scroll-view__viewport")!.getBoundingClientRect()
            const middle = view.top + view.height / 2
            return Array.from(el.querySelectorAll<HTMLButtonElement>(selector))
              .flatMap(button => {
                const r = button.getBoundingClientRect()
                const x = r.left + Math.min(24,r.width / 2)
                const y = r.top + r.height / 2
                const id = button.getAttribute("aria-controls")
                return id && r.height && y > view.top && y < view.bottom && button.contains(document.elementFromPoint(x,y))
                  ? [{id,x,y}] : []
              })
              .sort((a,b) => Math.abs(a.y-middle) - Math.abs(b.y-middle)).at(0)
          }, selector)
          let point = await candidate()
          for (let n = 0; !point && find && n < 10; n++) {
            const bounds = (await timeline.boundingBox())!
            await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height * .55)
            await page.mouse.wheel(0, n < 6 ? 380 : -720)
            await page.waitForTimeout(150)
            point = await candidate()
          }
          if (!point) return
          const button = timeline.locator(`button[aria-controls="${point.id}"]`)
          if (!await button.count()) return
          const open = await button.getAttribute("aria-expanded") !== "true"
          const measure = await button.evaluateHandle(el => {
            let clicked: number | undefined
            el.addEventListener("pointerdown", () => { clicked = el.getBoundingClientRect().top }, { capture: true, once: true })
            return () => !el.isConnected || clicked === undefined ? null : Math.round(el.getBoundingClientRect().top-clicked)
          })
          await page.mouse.click(point.x,point.y)
          await page.waitForTimeout(650)
          const drift = await measure.evaluate(read => read())
          await measure.dispose()
          tools.push({ kind, open, drift })
          console.log("TOOL", JSON.stringify(tools.at(-1)))
          return point.id
        }
        const pages: string[] = []
        page.on("response", response => {
          const url = new URL(response.url())
          if (/message/.test(url.pathname)) pages.push([url.pathname.split("/").at(-1), url.searchParams.get("limit"), response.status()].join("/"))
        })
        for (const fraction of [0.8, 0.25, 0.65]) {
          const id = await ticks.evaluate((el, fraction) => {
            const rect = el.getBoundingClientRect()
            const visible = Array.from(el.querySelectorAll<HTMLElement>("[data-prompt-id]"))
              .filter(button => { const b = button.getBoundingClientRect(); return b.top >= rect.top && b.bottom <= rect.bottom })
            return visible[Math.floor(visible.length * fraction)].dataset.promptId!
          }, fraction)
          const trace = await timeline.evaluateHandle((el, id) => {
            const view = el.querySelector<HTMLElement>(".scroll-view__viewport")!
            const records: { ms: number; top: number; first: string | undefined; index: string | undefined; target: number | undefined; height: number }[] = []
            const now = performance.now()
            let blank = 0
            const take = () => {
              const rows = el.querySelectorAll<HTMLElement>("[data-message-id]")
              const viewport = view.getBoundingClientRect()
              if (!Array.from(rows).some(row => {
                const b = row.getBoundingClientRect()
                return b.height > 0 && b.bottom > viewport.top && b.top < viewport.bottom && row.firstElementChild?.childElementCount
              })) blank++
              records.push({ ms: Math.round(performance.now()-now), top:Math.round(view.scrollTop), height:view.scrollHeight,
                first:rows[0]?.dataset.messageId,index:rows[0]?.closest<HTMLElement>("[data-index]")?.dataset.index,
                target: document.getElementById("message-" + id)?.getBoundingClientRect().top })
            }
            take()
            const timer = setInterval(take, 100)
            return () => { clearInterval(timer); return { blank, samples: records.filter((x,i) => !i || x.top !== records[i-1].top || x.first !== records[i-1].first || x.height !== records[i-1].height || x.target !== records[i-1].target) } }
          }, id)
          await ticks.locator(`[data-prompt-id="${id}"]`).click()
          const anchor = timeline.locator(`[id="message-${id}"]`)
          const start = Date.now()
          // No wheel or pointer input between selecting the mark and verifying its position.
          const found = await expect(anchor).toBeInViewport({ timeout: 18_000 }).then(() => true, () => false)
          const landingMs = Date.now() - start
          await page.waitForTimeout(500)
          const state = await timeline.evaluate((el, id) => {
            const view = el.querySelector<HTMLElement>(".scroll-view__viewport")!
            const viewport = view.getBoundingClientRect()
            const visible = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]")).filter(row => {
              const r = row.getBoundingClientRect()
              return r.height > 1 && r.bottom > viewport.top && r.top < viewport.bottom && row.firstElementChild?.childElementCount
            })
            const anchor = document.getElementById("message-" + id)?.getBoundingClientRect()
            return { stayed: !!anchor && anchor.bottom > viewport.top && anchor.top < viewport.bottom,
              correctHash: localStorage.getItem("stodex.desktop.window.history-replay.last-active-url")?.endsWith("#message-" + id),
              anchorInDOM: !!anchor, anchorTop: anchor ? Math.round(anchor.top) : undefined,
              visibleRows: visible.length, visibleTarget: visible.some(row => row.dataset.messageId === id),
              rendered: el.querySelectorAll("[data-timeline-key]").length, scroll: Math.round(view.scrollTop),
              height: view.scrollHeight, viewport: view.clientHeight }
          }, id)
          const observation = await trace.evaluate(end => end())
          jumps.push({ found, ...state, pages: pages.splice(0), landingMs, blankSamples: observation.blank })
          await writeFile(info.outputPath("rail-" + jumps.length + ".json"), JSON.stringify({ id, ...observation }))
          await trace.dispose()
          console.log("RAIL", JSON.stringify(jumps.at(-1)))
          const group = await toggleDisclosure('button.assistant-process-header[aria-expanded="false"]', "group", true)
          const step = await toggleDisclosure('button.web-tool-row[aria-expanded="false"]', "tool", true)
          if (step) await toggleDisclosure(`button[aria-controls="${step}"]`, "tool")
          if (group) await toggleDisclosure(`button[aria-controls="${group}"]`, "group")
        }
        await writeFile(info.outputPath("interactions.json"), JSON.stringify({ jumps, tools }))
        if (!process.env.STODEX_HISTORY_BASELINE) {
          expect(jumps.every(jump => jump.found && jump.stayed && jump.blankSamples === 0)).toBe(true)
          expect(tools.some(tool => tool.kind === "tool" && tool.open)).toBe(true)
          expect(tools.some(tool => !tool.open)).toBe(true)
          expect(tools.every(tool => tool.drift !== null && Math.abs(tool.drift) <= 4)).toBe(true)
        }
      }
    }
    // Switch back before the previous navigation has settled, as with two quick sidebar clicks.
    await (await historyLink(records[1].id)).click()
    await (await historyLink(records[0].id)).click()
    await expect(await historyLink(records[0].id)).toHaveAttribute("aria-current", "page")
    await expect.poll(() => timeline.evaluate((el, ids) => {
      const viewport = el.querySelector(".scroll-view__viewport")!.getBoundingClientRect()
      return Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]")).some(row => {
        const box = row.getBoundingClientRect()
        return ids.includes(row.dataset.messageId!) && box.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom
      })
    }, promptIDs[0])).toBe(true)
    if (process.env.STODEX_HISTORY_WORKBENCH) {
      const bar = page.locator(".web-workbench-header:visible")
      if (!await bar.count()) await page.locator('button:visible:has([data-header-icon="right-panel"])').click()
      for (const name of ["plus", "expand", "close"]) {
        const svg = bar.locator(`svg[data-activity-icon="${name}"]`)
        await expect(svg).toBeVisible()
        await expect(svg.locator("image,mask")).toHaveCount(0)
      }
      await bar.locator('[data-action="workbench-add"]').click()
      await page.keyboard.press("Escape")
      await bar.locator('button:has([data-activity-icon="close"])').click()
      await expect(bar).toHaveCount(0)
    }
    expect(errors).toEqual([])
    expect(results.every(r => r.body !== undefined)).toBe(true)
    if (!process.env.STODEX_HISTORY_BASELINE) expect(results.map(r => r.blankFrames)).toEqual(results.map(() => 0))
  } finally {
    await app?.close()
    await backend.listener.stop()
  }
})
