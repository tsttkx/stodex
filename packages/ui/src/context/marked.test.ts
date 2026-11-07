import { beforeAll, beforeEach, expect, mock, test } from "bun:test"

const options: { nativeParser?: (markdown: string) => Promise<string> } = {}
let useMarked: typeof import("./marked").useMarked

beforeAll(async () => {
  // Exercise the real parser and highlighter without mounting a Solid provider.
  mock.module("./helper", () => ({
    createSimpleContext: (input: { init: (props: typeof options) => unknown }) => ({
      use: () => input.init(options),
      provider: () => undefined,
    }),
  }))
  const module = await import("./marked")
  useMarked = module.useMarked
})

beforeEach(() => {
  options.nativeParser = undefined
})

test("resource link labels preserve inline code and emphasis", async () => {
  const html = await useMarked().parse("[`题解.md`](./docs/notes.md) and [**打开**](https://example.com)")
  expect(html).toContain('<code>题解.md</code></a>')
  expect(html).toContain('<strong>打开</strong></a>')
})

test.each(["constructor", "__proto__", "toString"])("unknown language %s renders as plain code", async (language) => {
  const result = await useMarked().parse(`\`\`\`${language}\nunchanged code\n\`\`\``)
  expect(result).toContain("unchanged code")
})

test.each(["constructor", "__proto__", "toString"])("native parser handles unknown language %s", async (language) => {
  options.nativeParser = async () => `<pre><code class="language-${language}">unchanged code</code></pre>`
  expect(await useMarked().parse("fixture")).toContain("unchanged code")
})

test("native parser code entities are decoded exactly once", async () => {
  options.nativeParser = async () => "<pre><code>&amp;quot; &amp;#39; &amp;lt; &quot; &#39; &lt;</code></pre>"
  const result = await useMarked().parse("fixture")
  expect(result).toMatch(/(?:&amp;|&#x26;)quot;/)
  expect(result).toMatch(/(?:&amp;|&#x26;)#39;/)
  expect(result).toMatch(/(?:&amp;|&#x26;)lt;/)
})

test("the cold layout preserves nested fences, task lists, references, tables and escaped code", async () => {
  const parser = useMarked()
  const source = [
    "- [x] Read the [guide][ref]\n\n  ```js\n  if (x < 3 && y > 1) run()\n  ```",
    "| Key | Value |\n| :-- | --: |\n| a | 3 |",
    "$$\nx^2\n$$",
    "[ref]: https://example.com/",
  ].join("\n\n")
  const layouts: string[] = []
  const final = await parser.parse(source, (html) => layouts.push(html))
  expect(layouts).toHaveLength(1)
  expect(layouts[0]).toContain("&lt; 3 &amp;&amp; y &gt; 1")
  expect(layouts[0]).toContain("<table>")
  expect(layouts[0]).toContain("katex-display")
  expect(layouts[0]).toContain('href="https://example.com/"')
  expect(final).toBe(await parser.parse(source))
  expect(final).toContain('class="line"')
})

test("renders bracket-delimited display math without interpreting brackets in prose or fenced code", async () => {
  const source = ["\\[\n8-3=5\n\\]", "An ordinary [interval].", "```text\n\\[x\\]\n```"].join("\n\n")
  const html = await useMarked().parse(source)
  expect(html.match(/class="katex-display"/g)).toHaveLength(1)
  expect(html).toContain('encoding="application/x-tex">8-3=5<')
  expect(html).toContain("An ordinary [interval].")
  expect(html).toContain("\\[x\\]")
})
