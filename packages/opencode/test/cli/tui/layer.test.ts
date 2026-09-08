import { expect, test } from "bun:test"
import { run } from "../../../src/cli/tui/layer"

test("binds Claude UI storage to the Stodex config directory before loading the TUI", () => {
  const stodex = process.env.STODEX_CONFIG_DIR
  const claude = process.env.CLAUDE_CONFIG_DIR
  try {
    process.env.STODEX_CONFIG_DIR = "C:\\Users\\test\\.config\\stale"
    process.env.CLAUDE_CONFIG_DIR = "C:\\Users\\test\\.claude"
    void run({ configDirectory: "C:\\Users\\test\\.config\\stodex" } as never)
    expect<string | undefined>(process.env.STODEX_CONFIG_DIR).toBe("C:\\Users\\test\\.config\\stodex")
    expect<string | undefined>(process.env.CLAUDE_CONFIG_DIR).toBe("C:\\Users\\test\\.config\\stodex")
  } finally {
    if (stodex === undefined) delete process.env.STODEX_CONFIG_DIR
    else process.env.STODEX_CONFIG_DIR = stodex
    if (claude === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = claude
  }
})

test("uses the Stodex config override when the caller omits a directory", () => {
  const stodex = process.env.STODEX_CONFIG_DIR
  const claude = process.env.CLAUDE_CONFIG_DIR
  const legacy = process.env.OPENCODE_CONFIG_DIR
  try {
    process.env.STODEX_CONFIG_DIR = "C:\\Users\\test\\.config\\stodex-primary"
    process.env.OPENCODE_CONFIG_DIR = "C:\\Users\\test\\.config\\opencode-legacy"
    void run({} as never)
    expect<string | undefined>(process.env.CLAUDE_CONFIG_DIR).toBe("C:\\Users\\test\\.config\\stodex-primary")
  } finally {
    if (stodex === undefined) delete process.env.STODEX_CONFIG_DIR
    else process.env.STODEX_CONFIG_DIR = stodex
    if (claude === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = claude
    if (legacy === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = legacy
  }
})
