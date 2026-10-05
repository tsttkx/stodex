import { after, before, test } from "node:test"
import { chromium, expect, type Browser, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"

let browser: Browser
let page: Page
before(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    timeout: 15000,
  })
  page = await browser.newPage()
  await page.route("https://markdown.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><div id='content'></div>" }),
  )
  await page.goto("https://markdown.test/")
  await page.evaluate(
    async (source) => {
      const module = await import(URL.createObjectURL(new Blob([source], { type: "text/javascript" })))
      document.addEventListener("markdown", async (event) => {
        document.getElementById("content")!.innerHTML = await module.renderMarkdown(
          (event as CustomEvent<string>).detail,
        )
        document.dispatchEvent(new Event("rendered"))
      })
    },
    await readFile(process.argv[2]!, "utf8"),
  )
})
after(async () => {
  await browser?.close()
})

async function render(input: string) {
  await page.evaluate(
    (text) =>
      new Promise<void>((resolve, reject) => {
        const done = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => {
          document.removeEventListener("rendered", done)
          reject(new Error("Markdown rendering did not complete"))
        }, 5000)
        document.addEventListener("rendered", done, { once: true })
        document.dispatchEvent(new CustomEvent("markdown", { detail: text }))
      }),
    input,
  )
}

for (const input of [
  '<img src=x onerror="document.body.dataset.executed=1">',
  '<svg onload="document.body.dataset.executed=1"><path d="M0 0"/></svg>',
  "[unsafe](javascript:alert%281%29)",
  '<a href="javascript:alert(1)" target="_blank">unsafe</a>',
  '<script>alert(1)</script><style>body { display: none }</style><iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '[title](https://example.com "x&quot; onclick=&quot;alert(1)")',
])
  test(`shared Markdown removes executable HTML: ${input}`, async () => {
    await render(input)
    expect(
      await page.locator("#content script, #content style, #content iframe, #content object, #content embed").count(),
    ).toBe(0)
    expect(
      await page
        .locator("#content")
        .evaluate(
          (node) =>
            [...node.querySelectorAll("*")]
              .flatMap((element) => [...element.attributes])
              .filter(
                (attribute) =>
                  attribute.name.startsWith("on") ||
                  (["href", "src", "xlink:href"].includes(attribute.name) && /^javascript:/i.test(attribute.value)),
              ).length,
        ),
    ).toBe(0)
    expect(await page.locator("body").getAttribute("data-executed")).toBeNull()
  })

test("shared Markdown preserves formatting, highlighted code and protected external links", async () => {
  await render(
    '# Heading\n\n**bold** [link](https://example.com)\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```js\nconst value = 1\n```\n\n<a target="_blank" href="https://example.org">raw link</a>',
  )
  expect(await page.locator("h1").textContent()).toBe("Heading")
  expect(await page.locator("strong").textContent()).toBe("bold")
  expect(await page.locator("td").count()).toBe(2)
  expect(await page.locator("pre.shiki code").textContent()).toContain("const value = 1")
  expect(await page.locator("pre.shiki span[style]").count()).toBeGreaterThan(0)
  for (const link of await page.locator("#content a").all()) {
    expect(await link.getAttribute("target")).toBe("_blank")
    expect((await link.getAttribute("rel"))?.split(" ")).toContain("noopener")
    expect((await link.getAttribute("rel"))?.split(" ")).toContain("noreferrer")
  }
})

for (const language of ["fixture-unknown-language", "constructor", "__proto__"])
test(`unknown code language ${language} falls back to plain text without dropping the message`, async () => {
  await render(`Before\n\n\`\`\`${language}\nconst value = '<safe>'\n\`\`\`\n\nAfter`)
  expect(await page.locator("#content").textContent()).toContain("Before")
  expect(await page.locator("#content pre code").textContent()).toContain("const value = '<safe>'")
  expect(await page.locator("#content").textContent()).toContain("After")
})
