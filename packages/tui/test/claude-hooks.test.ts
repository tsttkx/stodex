import { describe, expect, test } from "bun:test"
import { createHooksSettingsBoundary } from "../src-ink/claude-hooks-panel"

describe("Claude hooks data boundary", () => {
  test("maps active global and local hooks to Claude setting sources", () => {
    const globalHook = { matcher: "Bash", hooks: [{ type: "command", command: "git status" }] }
    const localHook = { matcher: "manual", hooks: [{ type: "prompt", prompt: "summarize" }] }
    const boundary = createHooksSettingsBoundary({
      global: { hooks: { PreToolUse: [globalHook] } },
      project: {
        hooks: {
          PreToolUse: [globalHook, localHook],
          UserPromptSubmit: [{ hooks: [{ type: "agent", prompt: "review" }] }],
        },
      },
    }, "D:\\workspace", "C:\\Users\\test\\.config\\stodex")

    expect(boundary.getSettingsForSource("userSettings")?.hooks).toEqual({
      PreToolUse: [globalHook],
    })
    expect(boundary.getSettingsForSource("localSettings")?.hooks).toEqual({
      PreToolUse: [localHook],
      UserPromptSubmit: [{ hooks: [{ type: "agent", prompt: "review" }] }],
    })
    expect(boundary.getSettingsForSource("projectSettings")).toBeNull()
    expect(boundary.getSettingsFilePathForSource("localSettings")).toBe("D:\\workspace\\.stodex\\stodex.json")
    expect(boundary.getSettingsFilePathForSource("userSettings")).toBe("C:\\Users\\test\\.config\\stodex\\stodex.json")
    expect(boundary.getSettingsSourceDescription("userSettings")).toBe("User settings (~/.config/stodex/stodex.json)")
    expect(boundary.getInitialSettings().hooks).toEqual({
      PreToolUse: [globalHook, localHook],
      UserPromptSubmit: [{ hooks: [{ type: "agent", prompt: "review" }] }],
    })
  })

  test("treats a non-prefix effective event as a local override", () => {
    const localHook = { hooks: [{ type: "http", url: "https://example.test/hook" }] }
    const boundary = createHooksSettingsBoundary({
      global: {
        hooks: { Stop: [{ hooks: [{ type: "command", command: "global" }] }] },
      },
      project: {
        hooks: { Stop: [localHook] },
      },
    }, "D:\\workspace", "C:\\Users\\test\\.config\\stodex")

    expect(boundary.getSettingsForSource("userSettings")?.hooks).toBeUndefined()
    expect(boundary.getSettingsForSource("localSettings")?.hooks).toEqual({ Stop: [localHook] })
  })
})
