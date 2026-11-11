const { chromium } = require(process.argv[1] === __filename ? "playwright-core" : process.argv[1])
const { createInterface } = require("node:readline")

let engine
let clients = 0
async function launch() {
  for (const channel of [undefined, "chrome", "msedge"]) {
    const browser = await chromium
      .launch({ channel, headless: true, chromiumSandbox: true, timeout: 10000 })
      .catch(() => undefined)
    if (browser) return browser
  }
  throw new Error("Chrome / Edge / Chromium could not be started.")
}

// One private browsing context per sidebar tab. The debugging connection stays
// inside this process; the Web client only receives pixels and navigation state.
async function openSidebarBrowser(send) {
  if (clients >= 16) throw new Error("Too many browser tabs are open.")
  clients++
  const release = async () => {
    if (--clients !== 0) return
    const last = engine
    engine = undefined
    await last?.then((browser) => browser.close()).catch(() => {})
  }
  const browser = await (engine ??= launch()).catch(async (error) => {
    await release()
    throw error
  })
  const context = await browser
    .newContext({ acceptDownloads: false, viewport: { width: 900, height: 680 } })
    .catch(async (error) => {
      await release()
      throw error
    })
  const pages = []
  const histories = new WeakMap()
  const discardForwardPages = (page) => {
    const index = pages.indexOf(page)
    if (index < 0) return
    for (const unused of pages.splice(index + 1)) void unused.close().catch(() => {})
  }
  let current
  let session
  let closed = false
  let size = { width: 900, height: 680 }
  let generation = 0
  const fail = (error) => {
    if (!closed) send({ type: "error", text: error instanceof Error ? error.message.split("\n")[0] : String(error) })
  }
  const publish = async () => {
    const page = current
    const client = session
    if (!page || !client || closed) return
    const [history, title] = await Promise.all([client.send("Page.getNavigationHistory"), page.title().catch(() => "")])
    if (client !== session || closed) return
    const previous = histories.get(page)
    const entry = history.entries[history.currentIndex]
    if (entry && previous && !previous.some((item) => item.id === entry.id)) discardForwardPages(page)
    histories.set(page, history.entries)
    const index = pages.indexOf(page)
    send({
      type: "location",
      url: page.url(),
      title,
      back: index > 0 || history.entries.slice(0, history.currentIndex).some((e) => e.url !== "about:blank"),
      forward: index < pages.length - 1 || history.currentIndex < history.entries.length - 1,
    })
  }
  const activate = async (page) => {
    const token = ++generation
    const old = session
    session = undefined
    current = page
    await old?.detach().catch(() => {})
    if (closed || token !== generation) return
    await page.bringToFront()
    await page.setViewportSize(size)
    const client = await context.newCDPSession(page)
    if (closed || token !== generation) return client.detach().catch(() => {})
    session = client
    client.on("Page.screencastFrame", (frame) => {
      if (session !== client || closed) return
      send(Buffer.from(frame.data, "base64"))
      void client.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {})
    })
    await client.send("Page.startScreencast", { format: "jpeg", quality: 87 })
    await publish()
  }
  const observe = (page) => {
    pages.push(page)
    const update = () => {
      if (current === page) void publish().catch(() => {})
    }
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) update()
    })
    page.on("domcontentloaded", update)
    page.on("load", update)
    page.on("close", () => {
      const index = pages.indexOf(page)
      if (index >= 0) pages.splice(index, 1)
      if (!closed && current === page) {
        const previous = pages.at(-1)
        if (previous) void activate(previous).catch(fail)
        else void context.newPage().catch(fail)
      }
    })
  }
  const close = async () => {
    if (closed) return
    closed = true
    await context.close().catch(() => {})
    await release()
  }
  try {
    const first = await context.newPage()
    observe(first)
    await activate(first)
    context.on("page", (page) => {
      if (closed) return
      if (current) discardForwardPages(current)
      observe(page)
      void activate(page).catch(fail)
    })
  } catch (error) {
    await close()
    throw error
  }
  return {
    close,
    async input(action) {
      const page = current
      if (!page || closed) return
      switch (action.type) {
        case "navigate": {
          const url = new URL(action.url)
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
            throw new Error("Invalid HTTP address.")
          void page.goto(url.href, { waitUntil: "commit", timeout: 30000 }).catch((error) => {
            if (!page.isClosed() && !String(error).includes("ERR_ABORTED")) fail(error)
          })
          return
        }
        case "resize":
          size = { width: action.width, height: action.height }
          return page.setViewportSize(size)
        case "back":
        case "forward": {
          if (!session) return
          const h = await session.send("Page.getNavigationHistory")
          const step = action.type === "back" ? -1 : 1
          const target = h.entries[h.currentIndex + step]
          if (target && target.url !== "about:blank")
            return session.send("Page.navigateToHistoryEntry", { entryId: target.id })
          const other = pages[pages.indexOf(page) + step]
          if (other) await activate(other)
          return
        }
        case "reload":
          void page.reload({ waitUntil: "commit" }).catch(fail)
          return
        case "move":
          return page.mouse.move(action.x, action.y)
        case "down":
        case "up":
          await page.mouse.move(action.x, action.y)
          return page.mouse[action.type]({ button: action.button, clickCount: action.clicks })
        case "wheel":
          await page.mouse.move(action.x, action.y)
          return page.mouse.wheel(action.dx, action.dy)
        case "keydown":
          return page.keyboard.down(action.key)
        case "keyup":
          return page.keyboard.up(action.key)
        case "text":
          return page.keyboard.insertText(action.text)
        case "copy":
          send({ type: "copy", text: await page.evaluate(() => window.getSelection()?.toString() ?? "") })
          return
      }
    },
  }
}

const tabs = new Map()
const reply = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const lines = createInterface({ input: process.stdin })
lines.on("line", async (line) => {
  const { id, tab, action } = JSON.parse(line)
  try {
    if (action.type === "open") {
      const opening = openSidebarBrowser((data) => {
        if (data instanceof Uint8Array && !process.stdout.writableNeedDrain)
          reply({ tab, frame: data.toString("base64") })
        if (!(data instanceof Uint8Array)) reply({ tab, notice: data })
      })
      tabs.set(tab, opening)
      await opening
    } else {
      const browser = await tabs.get(tab)
      if (!browser) throw new Error("The browser tab is closed.")
      if (action.type === "close") {
        tabs.delete(tab)
        await browser.close()
      } else await browser.input(action)
    }
    reply({ id })
  } catch (error) {
    if (action.type === "open") tabs.delete(tab)
    reply({ id, error: String(error.message || error) })
  }
})
lines.on("close", async () => {
  await Promise.allSettled(Array.from(tabs.values(), async (tab) => (await tab).close()))
  process.exit()
})
