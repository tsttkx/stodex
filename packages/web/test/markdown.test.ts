import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("shared Markdown security and formatting in Chromium", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-markdown-test-"))
  try {
    const bundle = await Bun.build({
      entrypoints: [fileURLToPath(new URL("../src/components/share/markdown.ts", import.meta.url))],
      target: "browser",
      minify: true,
    })
    if (!bundle.success) throw new AggregateError(bundle.logs, "Markdown test bundle failed")
    await Bun.write(join(directory, "markdown.js"), bundle.outputs[0]!)
    // Playwright's Windows pipe transport requires Node; Bun still builds the real browser module.
    const child = Bun.spawn(
      ["node", fileURLToPath(new URL("./markdown-browser.ts", import.meta.url)), join(directory, "markdown.js")],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr: code ? stderr : "", stdout: code ? stdout : "" }).toEqual({
      code: 0,
      stderr: "",
      stdout: "",
    })
    expect(stdout).toContain("pass 10")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60000)
