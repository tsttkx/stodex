import { describe, expect, test } from "bun:test"
import { webSkillSource } from "./web-skill-source"

describe("Web SkillsPanel source boundary", () => {
  test("retains CLI precedence and Windows path boundaries", () => {
    const source = (location: string, name = "audit") =>
      webSkillSource({ name, location }, "C:\\User\\config", "D:\\project")
    expect(source("<built-in>")).toBe("builtin")
    expect(source("\\builtin\\audit")).toBe("builtin")
    expect(source("c:/user/config/plugins/audit/SKILL.md")).toBe("user")
    expect(source("D:/project/.stodex/plugins/audit/SKILL.md")).toBe("plugin")
    expect(source("d:/PROJECT/.stodex/skills/audit/SKILL.md")).toBe("project")
    expect(source("D:/project-other/audit/SKILL.md")).toBe("external")
    expect(source("D:/external/audit/SKILL.md", "mcp:audit")).toBe("mcp")
  })

  test("preserves case-sensitive POSIX directories and does not classify an empty project as root", () => {
    expect(webSkillSource({ name: "audit", location: "/Project/audit/SKILL.md" }, "/config", "/project")).toBe(
      "external",
    )
    expect(webSkillSource({ name: "audit", location: "/project/audit/SKILL.md" }, "", "")).toBe("external")
    expect(webSkillSource({ name: "audit", location: "/vendor/mcp/audit/SKILL.md" }, "/config", "/project")).toBe("mcp")
  })
})
