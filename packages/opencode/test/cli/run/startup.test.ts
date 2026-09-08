import { describe, expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../../fixture/fixture"
import {
  loadClaudeFlagSettings,
  parseClaudeSettingSources,
  validateClaudeDirectories,
} from "../../../src/cli/claude-run-startup"

describe("Claude run startup flags", () => {
  test("parses the exact Claude setting source vocabulary", () => {
    expect(parseClaudeSettingSources("")).toEqual([])
    expect(parseClaudeSettingSources("user, project,local")).toEqual([
      "userSettings",
      "projectSettings",
      "localSettings",
    ])
    expect(() => parseClaudeSettingSources("project,team")).toThrow(
      "Invalid setting source: team. Valid options are: user, project, local",
    )
  })

  test("uses a content-stable temporary path for inline settings", async () => {
    await using tmp = await tmpdir()
    const value = JSON.stringify({ env: { CLAUDE_TEST_ENV: "active" }, permissions: { additionalDirectories: ["../other"] } })
    const first = await loadClaudeFlagSettings(value, tmp.path)
    const second = await loadClaudeFlagSettings(value, tmp.path)

    expect(first.path).toBe(second.path)
    expect(path.basename(first.path)).toMatch(/^claude-settings-[a-f0-9]{16}\.json$/)
    expect(first.env).toEqual({ CLAUDE_TEST_ENV: "active" })
    expect(first.additionalDirectories).toEqual(["../other"])
    expect(await Bun.file(first.path).text()).toBe(value)
  })

  test("reports missing settings paths and invalid inline JSON like Claude", async () => {
    await using tmp = await tmpdir()
    await expect(loadClaudeFlagSettings("missing.json", tmp.path)).rejects.toThrow(
      `Settings file not found: ${path.join(tmp.path, "missing.json")}`,
    )
    await expect(loadClaudeFlagSettings("{invalid}", tmp.path)).rejects.toThrow(
      "Invalid JSON provided to --settings",
    )
  })

  test("expands, resolves, validates, and skips already accessible directories", async () => {
    await using workspace = await tmpdir()
    await using external = await tmpdir()
    await Bun.write(path.join(workspace.path, "file.txt"), "not a directory")

    const result = await validateClaudeDirectories(
      [workspace.path, external.path, path.join(workspace.path, "file.txt"), path.join(workspace.path, "missing")],
      workspace.path,
    )

    expect(result.directories).toEqual([external.path])
    expect(result.warnings).toEqual([
      `${path.join(workspace.path, "file.txt")} is not a directory. Did you mean to add the parent directory ${workspace.path}?`,
    ])
  })
})
