import path from "node:path"
import { Box, Divider, Text, useInput, useIsInsideModal, useTerminalSize } from "@anthropic/ink"
import React, { useEffect, useMemo, useRef, useState } from "react"
import type { SkillInfo } from "./state"
import { formatTokens } from "./context/format"
import { ClaudeSearchBox } from "./claude-search-box"
import { truncateToWidth } from "./claude/truncate"
import { useModalOrTerminalSize } from "../src-claude/context/modalContext"

type Mode = NonNullable<SkillInfo["mode"]>
const MODES = ["on", "name-only", "user-only", "off"] as const
const STYLES = {
  on: { icon: "✔", color: "success" },
  "name-only": { icon: "●", color: "subtle" },
  "user-only": { icon: "○", color: "warning" },
  off: { icon: "✘", color: "error" },
} as const

export function SkillsPanel({ skills, configDirectory, directory, onModeChange, onDone }: {
  skills: readonly SkillInfo[]
  configDirectory: string
  directory: string
  onModeChange: (name: string, mode: Mode) => Promise<void>
  onDone: () => void
}) {
  const insideModal = useIsInsideModal()
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())
  const [query, setQuery] = useState("")
  const [cursor, setCursor] = useState(0)
  const [searching, setSearching] = useState(false)
  const [sort, setSort] = useState<"name" | "tokens">("name")
  const [selected, setSelected] = useState<string>()
  const [pending, setPending] = useState<Record<string, { mode: Mode; revision: number }>>({})
  const [error, setError] = useState<string>()
  const writes = useRef(Promise.resolve())
  const revision = useRef(0)
  const items = useMemo(() => skills.map((skill) => ({
    skill,
    source: sourceForSkill(skill, configDirectory, directory),
    tokens: Math.round([skill.name, skill.description].filter(Boolean).join(" ").length / 4),
  })), [skills, configDirectory, directory])
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    return items.filter((item) => `${item.skill.name} ${item.skill.description ?? ""} ${item.source}`.toLocaleLowerCase().includes(normalized))
      .toSorted((a, b) => (sort === "tokens" ? b.tokens - a.tokens : 0) || a.skill.name.localeCompare(b.skill.name))
  }, [items, query, sort])
  const index = Math.max(0, filtered.findIndex((item) => item.skill.name === selected))
  const visibleCount = Math.max(1, rows - (insideModal ? 8 : 10) - (error ? 1 : 0))
  const start = Math.max(0, Math.min(index - Math.floor(visibleCount / 2), filtered.length - visibleCount))

  useEffect(() => {
    setSelected(filtered[index]?.skill.name)
  }, [filtered, index])

  const cycle = () => {
    const skill = filtered[index]?.skill
    if (!skill) return
    const current = pending[skill.name]?.mode ?? skill.mode ?? "on"
    const next = MODES[(MODES.indexOf(current) + 1) % MODES.length]!
    const id = ++revision.current
    setError(undefined)
    setPending((values) => ({ ...values, [skill.name]: { mode: next, revision: id } }))
    // Serialize saves while allowing selection/search and the next keypress to render immediately.
    writes.current = writes.current.then(() => onModeChange(skill.name, next)).then(
      () => settle(),
      (failure: unknown) => {
        setError(failure instanceof Error ? failure.message : `Could not save ${skill.name}`)
        settle()
      },
    )
    function settle() {
      setPending((values) => {
        if (values[skill.name]?.revision !== id) return values
        return Object.fromEntries(Object.entries(values).filter(([name]) => name !== skill.name))
      })
    }
  }

  // Search focus follows the existing Claude-style resume panel. List shortcuts
  // are consumed here, so Enter cycles a mode instead of invoking the skill.
  useInput((input, key, event) => {
    if (key.escape) {
      event.stopImmediatePropagation()
      if (searching) {
        setSearching(false)
        return
      }
      onDone()
      return
    }
    if (key.ctrl || key.meta) return
    event.stopImmediatePropagation()
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
      const step = key.pageUp || key.pageDown ? visibleCount : 1
      const next = Math.max(0, Math.min(filtered.length - 1, index + (key.upArrow || key.pageUp ? -step : step)))
      setSelected(filtered[next]?.skill.name)
      setSearching(false)
      return
    }
    if (searching) {
      if (key.return) {
        setSearching(false)
        return
      }
      if (key.leftArrow || key.rightArrow) {
        setCursor(Math.max(0, Math.min(query.length, cursor + (key.leftArrow ? -1 : 1))))
        return
      }
      if (key.backspace || key.delete) {
        if (cursor === 0) return
        setQuery(query.slice(0, cursor - 1) + query.slice(cursor))
        setCursor(cursor - 1)
        return
      }
      if (input && !key.tab) {
        const text = input.replace(/[\r\n]/g, " ")
        setQuery(query.slice(0, cursor) + text + query.slice(cursor))
        setCursor(cursor + text.length)
      }
      return
    }
    if (input === "/") {
      setSearching(true)
      return
    }
    if (input === "t") {
      setSort((value) => value === "name" ? "tokens" : "name")
      return
    }
    if (key.return || input === " ") cycle()
  })

  return (
    <Box flexDirection="column">
      {!insideModal && <Divider color="suggestion" />}
      <Box paddingX={2} paddingTop={1} flexDirection="column">
        <Text bold color="suggestion">Skills</Text>
        <Text dimColor wrap="truncate-end">
          {query ? `${filtered.length}/${skills.length}` : skills.length} {skills.length === 1 ? "skill" : "skills"}
          {" · enter/space to cycle, / to search, t to sort, Esc to close"}
          {sort === "tokens" ? " · tokens ↓" : ""}
        </Text>
        <Box marginTop={1} flexShrink={0} flexDirection="column">
          <ClaudeSearchBox query={query} placeholder="Search skills…" isFocused={searching} cursorOffset={cursor} />
        </Box>
        {filtered.slice(start, start + visibleCount).map(({ skill, source, tokens }) => {
          const mode = pending[skill.name]?.mode ?? skill.mode ?? "on"
          const style = STYLES[mode]
          const focused = skill.name === filtered[index]?.skill.name
          const label = truncateToWidth(`${skill.name} · ${source} · ~${formatTokens(tokens)} tok`, Math.max(1, columns - 21))
          const name = label.slice(0, Math.min(skill.name.length, label.length))
          return (
            <Box key={skill.name} flexShrink={0}>
              <Text color="suggestion">{focused ? "❯ " : "  "}</Text>
              <Box width={13} flexShrink={0}>
                <Text color={style.color}>{style.icon} {mode}</Text>
              </Box>
              <Text wrap="truncate-end">
                <Text color={focused ? "suggestion" : undefined}>{name}</Text>
                <Text dimColor>{label.slice(name.length)}</Text>
              </Text>
            </Box>
          )
        })}
        {filtered.length === 0 && <Text dimColor>{skills.length ? "No matching skills found." : "No skills found. Create skills in .stodex/skills/ or ~/.config/stodex/skills/"}</Text>}
        {error && <Text color="error" wrap="truncate-end">{error}</Text>}
      </Box>
    </Box>
  )
}

function sourceForSkill(skill: SkillInfo, configDirectory: string, directory: string) {
  if (skill.location === "<built-in>" || /^[/\\]builtin[/\\]/.test(skill.location)) return "builtin"
  const location = path.resolve(skill.location)
  const config = path.resolve(configDirectory)
  if (location === config || location.startsWith(config + path.sep)) return "user"
  if (location.includes(`${path.sep}plugins${path.sep}`)) return "plugin"
  if (location.startsWith(path.resolve(directory) + path.sep)) return "project"
  if (skill.name.includes(":") || location.includes(`${path.sep}mcp${path.sep}`)) return "mcp"
  return "external"
}
