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
