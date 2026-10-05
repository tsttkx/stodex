import { describe, expect, test } from "bun:test"

describe("tui attach", () => {
  test("loads the TUI integration lazily", async () => {
    const source = await Bun.file(new URL("../../../src/cli/cmd/attach.ts", import.meta.url)).text()

    expect(source).toContain('await import("../tui/layer")')
    expect(source).not.toMatch(/^import .* from ["'](?:\.\.\/tui\/layer|@opencode-ai\/tui)["']/m)
    expect(source).not.toContain('import("./app")')
  })
})
