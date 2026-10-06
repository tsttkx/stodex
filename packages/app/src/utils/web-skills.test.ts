import { describe, expect, test } from "bun:test"
import { formatSkills, isSkillsCommand, skillSource } from "@stodex-ai/schema/skill-command"

const paths = { home: "C:/Users/PC", config: "C:/Users/PC/.config/stodex", worktree: "D:/project" }

describe("CodeBuddy local skills adaptation", () => {
  test("recognizes both exact aliases without swallowing skill arguments", () => {
    expect(isSkillsCommand(" /SKILLS \n")).toBe(true)
    expect(isSkillsCommand("/skill")).toBe(true)
    expect(isSkillsCommand("/skills help")).toBe(false)
    expect(isSkillsCommand("/skill-name")).toBe(false)
  })

  test("classifies real Windows locations with path boundaries", () => {
    expect(skillSource({ name: "x", location: "c:\\users\\pc\\.config\\stodex\\skills\\x\\SKILL.md" }, paths)).toBe(
      "user",
    )
    expect(skillSource({ name: "x", location: "D:/project/.agents/skills/x/SKILL.md" }, paths)).toBe("project")
    expect(skillSource({ name: "x", location: "D:/project-other/.agents/skills/x/SKILL.md" }, paths)).toBe("unknown")
    expect(skillSource({ name: "x", location: "C:/Users/PC/.config/stodex/plugins/x/SKILL.md" }, paths)).toBe("plugin")
    expect(skillSource({ name: "x", location: "<built-in>" }, paths)).toBe("built-in")
    expect(skillSource({ name: "x", location: "/builtin/ultracode.md" }, paths)).toBe("built-in")
  })

  test("ports source order, description token estimates and whitespace formatting", () => {
    const result = formatSkills(
      [
        { name: "local", description: "local\n  description", location: "D:/project/.stodex/skills/local/SKILL.md" },
        { name: "global", description: "user", location: "C:/Users/PC/.config/stodex/skills/global/SKILL.md" },
      ],
      paths,
    )
    expect(result).toContain("**Skills**\n2 skills")
    expect(result.indexOf("User skills")).toBeLessThan(result.indexOf("Project skills"))
    expect(result).toContain("`global` · ~1 description tokens")
    expect(result).toContain("  local description")
  })

  test("truncates long descriptions and keeps the original token estimate", () => {
    const result = formatSkills([{ name: "long", description: "a".repeat(4001), location: "<built-in>" }], paths)
    expect(result).toContain("~1.0k description tokens")
    expect(result).toContain(`${"a".repeat(157)}…`)
    expect(result).not.toContain("a".repeat(158))
  })

  test("shows Stodex's empty skill locations", () => {
    expect(formatSkills([], paths)).toContain("Create skills in `.stodex/skills/` or `~/.config/stodex/skills/`")
  })
})
