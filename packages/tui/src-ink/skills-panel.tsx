import path from "node:path"
import { Box, Dialog, Text } from "@anthropic/ink"
import React, { useMemo } from "react"
import type { SkillInfo } from "./state"
import { formatTokens, getDisplayPath } from "./context/format"

type SkillSource = "policySettings" | "userSettings" | "projectSettings" | "plugin" | "mcp"

export function SkillsPanel({
  skills,
  configDirectory,
  directory,
  onDone,
}: {
  skills: readonly SkillInfo[]
  configDirectory: string
  directory: string
  onDone: () => void
}) {
  const groups = useMemo(() => {
    const result: Record<SkillSource, SkillInfo[]> = {
      policySettings: [],
      userSettings: [],
      projectSettings: [],
      plugin: [],
      mcp: [],
    }
    for (const skill of skills) {
      result[sourceForSkill(skill, configDirectory, directory)].push(skill)
    }
    for (const group of Object.values(result)) group.sort((left, right) => left.name.localeCompare(right.name))
    return result
  }, [configDirectory, directory, skills])

  const visible = (Object.values(groups) as SkillInfo[][]).reduce((count, group) => count + group.length, 0)
  const handleCancel = () => onDone()
  if (visible === 0) {
    return (
      <Dialog title="Skills" subtitle="No skills found" onCancel={handleCancel} hideInputGuide>
        <Text dimColor>Create skills in .stodex/skills/ or ~/.config/stodex/skills/</Text>
      </Dialog>
    )
  }

  return (
    <Dialog title="Skills" subtitle={`${visible} ${visible === 1 ? "skill" : "skills"}`} onCancel={handleCancel} hideInputGuide>
      <Box flexDirection="column" gap={1}>
        {renderGroup("projectSettings", groups.projectSettings, configDirectory)}
        {renderGroup("userSettings", groups.userSettings, configDirectory)}
        {renderGroup("policySettings", groups.policySettings, configDirectory)}
        {renderGroup("plugin", groups.plugin, configDirectory)}
        {renderGroup("mcp", groups.mcp, configDirectory)}
      </Box>
    </Dialog>
  )
}

function renderGroup(source: SkillSource, skills: readonly SkillInfo[], configDirectory: string) {
  if (skills.length === 0) return null
  const title = source === "plugin" ? "Plugin skills" : source === "mcp" ? "MCP skills" : `${sourceTitle(source)} skills`
  const subtitle = source === "mcp"
    ? [...new Set(skills.flatMap((skill) => {
      const separator = skill.name.indexOf(":")
      return separator > 0 ? [skill.name.slice(0, separator)] : []
    }))].join(", ") || undefined
    : getDisplayPath(source === "projectSettings" ? ".stodex/skills" : path.join(configDirectory, "skills"))
  return (
    <Box flexDirection="column" key={source}>
      <Box>
        <Text bold dimColor>{title}</Text>
        {subtitle ? <Text dimColor> ({subtitle})</Text> : null}
      </Box>
      {skills.map((skill) => (
        <Box key={`${skill.name}-${skill.location}`}>
          <Text>{skill.name}</Text>
          <Text dimColor> · ~{formatTokens(estimateSkillTokens(skill))} description tokens</Text>
        </Box>
      ))}
    </Box>
  )
}

function sourceTitle(source: Exclude<SkillSource, "plugin" | "mcp">) {
  if (source === "policySettings") return "Policy"
  if (source === "userSettings") return "User"
  return "Project"
}

function estimateSkillTokens(skill: SkillInfo) {
  return Math.round([skill.name, skill.description].filter(Boolean).join(" ").length / 4)
}

function sourceForSkill(skill: SkillInfo, configDirectory: string, directory: string): SkillSource {
  const location = path.resolve(skill.location)
  const config = path.resolve(configDirectory)
  const project = path.resolve(directory)
  if (location === config || location.startsWith(config + path.sep)) return "userSettings"
  if (location.includes(`${path.sep}.stodex${path.sep}`) && location.startsWith(project + path.sep)) return "projectSettings"
  if (skill.name.includes(":") || location.includes(`${path.sep}mcp${path.sep}`)) return "mcp"
  // Stodex exposes local skill sources through the same filesystem boundary as project skills.
  return "projectSettings"
}
