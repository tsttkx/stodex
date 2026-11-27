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
  expect(html).toContain("<code>题解.md</code></a>")
  expect(html).toContain("<strong>打开</strong></a>")
})

test("CJK bold handles adjacent punctuation and marker-edge spaces", async () => {
  const source = [
    "1. **双边会晤是否有具体后续。**有没有明确的磋商机制。",
    "2. **贸易和投资政策是否变化。 **包括市场准入。",
    "但**“举办 APEC”本身不足以推出某个行业会立刻爆发。**",
  ].join("\n\n")
  const html = await useMarked().parse(source)
  expect(html).toContain("<strong>双边会晤是否有具体后续。</strong>有没有")
  expect(html).toContain("<strong>贸易和投资政策是否变化。</strong>包括")
  expect(html).toContain("<strong>“举办 APEC”本身不足以推出某个行业会立刻爆发。</strong>")
  expect(html).not.toContain("**")
})

test("CJK emphasis preserves escaped stars, code spans and nested emphasis", async () => {
  const html = await useMarked().parse("`**中文代码。**`\n\n\\*\\*原样\\*\\*\n\n***加粗斜体***")
  expect(html).toContain("<code>**中文代码。**</code>")
  expect(html).toContain("<p>**原样**</p>")
  expect(html).toContain("<em><strong>加粗斜体</strong></em>")
  const block = await useMarked().parse("```text\n**中文代码。**\n```")
  expect(block).not.toContain("<strong>")
  expect(block).toContain("**中文代码。**")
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

test("a cold prose reply can mount its final table before the parse promise settles", async () => {
  const layouts: { html: string; complete: boolean }[] = []
  const parsed = useMarked().parse("| A | B |\n|---|---|\n| 1 | 2 |", (html, complete) => layouts.push({ html, complete }))
  expect(layouts).toHaveLength(1)
  expect(layouts[0].complete).toBe(true)
  expect(layouts[0].html).toContain("<table>")
  expect(await parsed).toBe(layouts[0].html)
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

test.each([
  [String.raw`行内$x^2 + y^2 = z^2$公式`, "x^2 + y^2 = z^2", false],
  [String.raw`分式：\(\frac{a+b}{c}\)`, String.raw`\frac{a+b}{c}`, false],
  [String.raw`$$\sum_{i=1}^{n}i=\frac{n(n+1)}{2}$$`, String.raw`\sum_{i=1}^{n}i=\frac{n(n+1)}{2}`, true],
  [
    "$$\n" + String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}` + "\n$$",
    String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}`,
    true,
  ],
])("renders common LaTeX delimiters: %s", async (source, formula, display) => {
  const html = await useMarked().parse(source)
  expect(html).toContain('class="katex"')
  expect(html).toContain(`encoding="application/x-tex">${formula.replaceAll("&", "&amp;")}</annotation>`)
  expect(html.includes('class="katex-display"')).toBe(display)
  expect(html).not.toContain('class="katex-error"')
})

test("math delimiters preserve prices, escapes, code and unfinished formulas", async () => {
  const html = await useMarked().parse(
    [String.raw`Prices $5 and $10. Escaped \$x\$. Code:`, "`$x^2$`.", "Unfinished: $x^2"].join(" "),
  )
  expect(html).not.toContain('class="katex"')
  expect(html).toContain("Prices $5 and $10.")
  expect(html).toContain("Escaped $x$.")
  expect(html).toContain("<code>$x^2$</code>")
})
