import { describe, expect, test } from "bun:test"
import { webHookContent, webHookEvents, type WebHook } from "./web-hooks"

describe("Web hooks presentation", () => {
  test("displays all four persisted hook types without executing their content", () => {
    const configs: WebHook["config"][] = [
      { type: "command", command: "echo check", timeout: 10 },
      { type: "http", url: "https://hooks.example.test/check" },
      { type: "prompt", prompt: "Inspect input" },
      { type: "agent", prompt: "Verify completion", model: "luna" },
    ]
    expect(
      configs.map((config) =>
        webHookContent({ event: "PreToolUse", matcher: "read", source: "file", path: "/project/stodex.json", config }),
      ),
    ).toEqual(["echo check", "https://hooks.example.test/check", "Inspect input", "Verify completion"])
  })
  test("preserves CCB matchless event navigation", () => {
    expect(webHookEvents.Stop).toBe(false)
    expect(webHookEvents.PreToolUse).toBe(true)
    expect(webHookEvents.FileChanged).toBe(false)
    expect(webHookEvents.InstructionsLoaded).toBe(true)
  })
})
