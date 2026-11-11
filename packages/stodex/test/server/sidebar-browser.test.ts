import { expect, test } from "bun:test"
import type { BrowserNotice } from "@stodex-ai/schema/sidebar-browser"
import { openSidebarBrowser } from "@/server/sidebar-browser"

test("sidebar browsing retains cross-origin links, form submissions and script popups", async () => {
  const visits: string[] = []
  const page = (title: string, html: string) =>
    new Response(
      `<title>${title}</title><style>*{margin:0}a,input,button{display:block;width:240px;height:50px}</style>${html}`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY" } },
    )
  const destination = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      visits.push(url.pathname + url.search)
      return page("Result", "<button onclick=\"window.open('/more')\">More</button>")
    },
  })
  const start = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      page(
        "Search",
        `<a target="_blank" href="${destination.url}article">Article</a><form target="_blank" action="${destination.url}find"><input name="q"><button>Search</button></form><a href="/other">Other</a>`,
      ),
  })
  const notices: BrowserNotice[] = []
  let frames = 0
  const browser = await openSidebarBrowser((data) => {
    if (data instanceof Uint8Array) frames++
    else notices.push(data)
  })
  const arrived = async (url: string) => {
    const last = () => notices.findLast((n) => n.type === "location")?.url
    const deadline = Date.now() + 8000
    while (last() !== url && Date.now() < deadline) await Bun.sleep(25)
    expect(last()).toBe(url)
  }
  const click = async (y: number) => {
    await browser.input({ type: "down", button: "left", clicks: 1, x: 25, y })
    await browser.input({ type: "up", button: "left", clicks: 1, x: 25, y })
  }
  try {
    await browser.input({ type: "navigate", url: start.url.href })
    await arrived(start.url.href)
    await click(20)
    await arrived(destination.url + "article")
    await click(20)
    await arrived(destination.url + "more")
    await browser.input({ type: "back" })
    await arrived(destination.url + "article")
    await browser.input({ type: "back" })
    await arrived(start.url.href)
    await browser.input({ type: "forward" })
    await arrived(destination.url + "article")
    await browser.input({ type: "back" })
    await arrived(start.url.href)
    await click(75)
    await browser.input({ type: "text", text: "你好" })
    await click(120)
    await arrived(destination.url + "find?q=" + encodeURIComponent("你好"))
    await browser.input({ type: "back" })
    await arrived(start.url.href)
    await browser.input({ type: "navigate", url: start.url + "fresh" })
    await arrived(start.url + "fresh")
    expect(notices.findLast((n) => n.type === "location")?.forward).toBe(false)
    await click(20)
    await arrived(destination.url + "article")
    await browser.input({ type: "back" })
    await arrived(start.url + "fresh")
    await click(180)
    await arrived(start.url + "other")
    expect(notices.findLast((n) => n.type === "location")?.forward).toBe(false)
    expect(visits).toContain("/article")
    expect(frames).toBeGreaterThan(0)
  } finally {
    await browser.close()
    start.stop(true)
    destination.stop(true)
  }
}, 60000)
