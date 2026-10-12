import { describe, expect, test } from "bun:test"
import { webSlashCatalog } from "./web-slash-catalog"

describe("Web slash catalog", () => {
  test("CLI canonical commands and aliases occupy one searchable row", async () => {
    const source = await Bun.file(new URL("../../../tui/src-ink/claude-command-catalog.ts", import.meta.url)).text()
    const catalog = [...source.matchAll(/name:\s*"([^"]+)"(?:,\s*aliases:\s*(\[[^\]]*\]))?/g)].map((match) => ({
      name: match[1],
      aliases: match[2] ? [...match[2].matchAll(/"([^"]+)"/g)].map((alias) => alias[1]) : [],
    }))
    const commands = catalog.flatMap((command) =>
      [command.name, ...(command.aliases ?? [])].map((trigger) => ({ trigger, type: "builtin" as const })),
    )
    const rows = webSlashCatalog(commands)
    for (const name of ["permissions", "plugin", "config", "bg", "tasks", "resume", "rewind", "clear"]) {
      const cli = catalog.find((command) => command.name === name)!
      expect(rows.filter((row) => row.trigger === name)).toHaveLength(1)
      for (const alias of cli.aliases ?? []) {
        expect(rows.some((row) => row.trigger === alias)).toBe(false)
        expect(rows.find((row) => row.trigger === name)?.aliases.split(" ")).toContain(alias)
      }
    }
  })
  test("local handlers win duplicate server registrations without hiding distinct plugins", () => {
    const rows = webSlashCatalog([
      { trigger: "skills", type: "custom", id: "server-skills" },
      { trigger: "skill", type: "custom", id: "web-skill" },
      { trigger: "skills", type: "builtin", id: "skills-manager" },
      { trigger: "plugin:skills", type: "custom", id: "plugin-skills" },
      { trigger: "models", type: "builtin", id: "model-alias" },
      { trigger: "model", type: "builtin", id: "model-picker" },
    ])
    expect(rows.map((row) => row.id)).toEqual(["skills-manager", "model-picker", "plugin-skills"])
    expect(rows.find((row) => row.trigger === "model")?.aliases).toContain("models")
  })
  test("an alias without an available canonical handler is not dropped", () => {
    expect(webSlashCatalog([{ trigger: "new", type: "builtin" }]).map((row) => row.trigger)).toEqual(["new"])
  })
})
