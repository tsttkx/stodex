// Browser path boundary for the CLI SkillsPanel source categories.
export function webSkillSource(skill: { name: string; location: string }, configDirectory: string, directory: string) {
  if (skill.location === "<built-in>" || /^[/\\]builtin[/\\]/.test(skill.location)) return "builtin"
  const normalize = (value: string) => {
    const clean = value.replaceAll("\\", "/").replace(/\/+$/, "")
    return /^[a-z]:\//i.test(clean) || clean.startsWith("//") ? clean.toLowerCase() : clean
  }
  const location = normalize(skill.location)
  const config = normalize(configDirectory)
  if (config && (location === config || location.startsWith(`${config}/`))) return "user"
  if (location.includes("/plugins/")) return "plugin"
  const project = normalize(directory)
  if (project && location.startsWith(`${project}/`)) return "project"
  if (skill.name.includes(":") || location.includes("/mcp/")) return "mcp"
  return "external"
}
