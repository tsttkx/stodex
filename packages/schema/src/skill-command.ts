export type WebSkill = {
  name: string
  description?: string
  location: string
}

export function isSkillsCommand(text: string) {
  const value = text.trim().toLowerCase()
  return value === "/skills" || value === "/skill"
}

export function skillSource(skill: WebSkill, paths: { home: string; config: string; worktree: string }) {
  if (skill.location === "<built-in>" || skill.location.startsWith("/builtin/")) return "built-in"
  const location = skill.location.replaceAll("\\", "/")
  const normalized = /^[a-z]:\//i.test(location) ? location.toLowerCase() : location
  const contains = (directory: string) => {
    const value = directory.replaceAll("\\", "/").replace(/\/+$/, "")
    const prefix = /^[a-z]:\//i.test(value) ? value.toLowerCase() : value
    return prefix.length > 0 && normalized.startsWith(`${prefix}/`)
  }
  if (/(?:^|\/)plugins\//.test(normalized)) return "plugin"
  if (contains(paths.config)) return "user"
  if (contains(paths.worktree)) return "project"
  if (contains(paths.home)) return "user"
  return "unknown"
}

// Ported from CodeBuddy Web's local /skills formatter. Only paths and sources
// are adapted to Stodex's real Skill.Info and directory-scoped /path response.
export function formatSkills(skills: WebSkill[], paths: { home: string; config: string; worktree: string }) {
  const lines = ["**Skills**"]
  if (skills.length === 0) {
    lines.push("No skills found", "", "Create skills in `.stodex/skills/` or `~/.config/stodex/skills/`")
    return lines.join("\n")
  }
  lines.push(`${skills.length} skill${skills.length === 1 ? "" : "s"}`, "")
  const groups = new Map<string, WebSkill[]>()
  for (const skill of skills) {
    const source = skillSource(skill, paths)
    const group = groups.get(source) ?? []
    group.push(skill)
    groups.set(source, group)
  }
  const ordered = ["user", "project", "plugin"]
  const sources = [
    ...ordered.filter((source) => groups.has(source)),
    ...[...groups.keys()].filter((source) => !ordered.includes(source)).sort(),
  ]
  for (const source of sources) {
    const label = source === "unknown" ? "Other skills" : `${source.charAt(0).toUpperCase()}${source.slice(1)} skills`
    const location = source === "user" ? "~/.config/stodex/skills" : source === "project" ? ".stodex/skills" : undefined
    lines.push(location ? `**${label}** (${location})` : `**${label}**`)
    for (const skill of groups.get(source) ?? []) {
      const tokens = Math.ceil((skill.description ?? "").length / 4)
      const estimate = tokens < 1000 ? `~${tokens}` : `~${(tokens / 1000).toFixed(1)}k`
      lines.push(`- \`${skill.name}\` · ${estimate} description tokens`)
      const description = (skill.description ?? "").replace(/\s+/g, " ").trim()
      if (description) lines.push(`  ${description.length > 160 ? `${description.slice(0, 157)}…` : description}`)
    }
    lines.push("")
  }
  return lines.join("\n").trimEnd()
}
