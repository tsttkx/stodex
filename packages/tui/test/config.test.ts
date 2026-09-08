import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolve } from "../src-ink/config"
import { resolveBindings } from "../src-ink/index"

describe("Ink TUI config", () => {
  test("uses stable interactive defaults", () => {
    expect(resolve({}, { terminalSuspend: process.platform !== "win32" })).toMatchObject({
      attention: {
        enabled: true,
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
          syntax_highlighting_disabled: true,
          mouse: false,
          prompt: { max_height: 12, max_width: 80 },
          keybinds: { "app.exit": "ctrl+c" },
        },
        { terminalSuspend: process.platform !== "win32" },
      ),
    ).toMatchObject({
      theme: "light",
      syntax_highlighting_disabled: true,
      mouse: false,
      prompt: { max_height: 12, max_width: 80 },
      keybinds: { "app.exit": "ctrl+c" },
    })
  })

  test("applies action-based keybinding overrides without changing default contexts", () => {
    const blocks = resolveBindings({ "app.exit": "ctrl+x", "history:search": null })
    const global = blocks.find((block) => block.context === "Global")
    expect(global?.bindings["ctrl+x"]).toBe("app:exit")
    expect(global?.bindings["ctrl+d"]).toBeUndefined()
    expect(global?.bindings["ctrl+r"]).toBeUndefined()
  })

  test("enables Claude config before source config consumers", async () => {
    const configDirectory = await mkdtemp(join(tmpdir(), "stodex-tui-config-"))
    try {
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `
            const config = await import("./src-claude/utils/config.ts")
            config.enableConfigs()
            config.getGlobalConfig()
            process.exit(0)
          `,
        ],
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          NODE_ENV: "production",
          STODEX_CONFIG_DIR: configDirectory,
          CLAUDE_CONFIG_DIR: configDirectory,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [exitCode, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      if (exitCode !== 0) throw new Error(stderr)
      expect(exitCode).toBe(0)
    } finally {
      await rm(configDirectory, { recursive: true, force: true })
    }
  })
})
