import { describe, expect, test } from "bun:test"
import { resolve } from "../src-ink/config"

describe("Ink TUI config", () => {
  test("uses stable interactive defaults", () => {
    expect(resolve({}, { terminalSuspend: process.platform !== "win32" })).toMatchObject({
      attention: {
        enabled: false,
        notifications: true,
        sound: true,
        volume: 0.4,
      },
      keybinds: {},
      leader_timeout: 2000,
      mouse: true,
    })
  })

  test("preserves Ink theme, mouse, prompt, and keybinding settings", () => {
    expect(
      resolve(
        {
          theme: "light",
          mouse: false,
          prompt: { max_height: 12, max_width: 80 },
          keybinds: { "app.exit": "ctrl+c" },
        },
        { terminalSuspend: process.platform !== "win32" },
      ),
    ).toMatchObject({
      theme: "light",
      mouse: false,
      prompt: { max_height: 12, max_width: 80 },
      keybinds: { "app.exit": "ctrl+c" },
    })
  })
})
