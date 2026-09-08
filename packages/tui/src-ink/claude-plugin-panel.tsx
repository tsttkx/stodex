import { Box, Byline, KeyboardShortcutHint, Pane, Tab, Tabs, Text, useInput } from "@anthropic/ink"
import React, { useMemo, useState } from "react"
import { Select } from "./claude/CustomSelect"

type Scope = "project" | "global"
type PluginEntry = { id: string; scope: Scope; value: string | [string, Record<string, unknown>] }

export function ClaudePluginPanel({
  config,
  onUpdate,
  onRefresh,
  onDone,
}: {
  config: { project: Record<string, unknown>; global: Record<string, unknown> }
  onUpdate: (scope: Scope, patch: Record<string, unknown>) => Promise<void>
  onRefresh: () => Promise<{ project: Record<string, unknown>; global: Record<string, unknown> }>
  onDone: () => void
}) {
  const [current, setCurrent] = useState(config)
  const [selected, setSelected] = useState<PluginEntry>()
  const [activeTab, setActiveTab] = useState("discover")
  const entries = useMemo(() => normalizePlugins(current), [current])

  useInput((_input, key, event) => {
    if (!key.escape) return
    event.stopImmediatePropagation()
    if (selected) {
      setSelected(undefined)
      return
    }
    onDone()
  })

  return (
    <Pane color="suggestion">
      <Tabs
        title="Plugins"
        selectedTab={activeTab}
        onTabChange={(tab) => {
          setActiveTab(tab)
          setSelected(undefined)
        }}
        color="suggestion"
      >
        <Tab id="discover" title="Discover">
          <Box flexDirection="column">
            <Text dimColor>No plugins available.</Text>
            <Text dimColor>Add a marketplace first using the Marketplaces tab.</Text>
          </Box>
        </Tab>
        <Tab id="installed" title="Installed">
          {selected ? (
            <PluginDetail
              entry={selected}
              onRemove={async () => {
                await onUpdate(selected.scope, removePlugin(current[selected.scope], selected.id))
                setCurrent(await onRefresh())
                setSelected(undefined)
              }}
            />
          ) : entries.length === 0 ? (
            <Box flexDirection="column">
              <Box marginBottom={1}><Text bold>Manage plugins</Text></Box>
              <Text>No plugins or MCP servers installed.</Text>
              <Box marginTop={1}><Text dimColor>Esc to go back</Text></Box>
            </Box>
          ) : (
            <Box flexDirection="column">
              <Select
                options={entries.map((entry) => ({
                  value: `${entry.scope}:${entry.id}`,
                  label: entry.id,
                  description: entry.scope === "global" ? "User" : "Project",
                }))}
                onChange={(value) => {
                  const entry = entries.find((candidate) => `${candidate.scope}:${candidate.id}` === value)
                  if (entry) setSelected(entry)
                }}
                onCancel={onDone}
              />
              <Box marginTop={1} marginLeft={1}>
                <Text dimColor italic>
                  <Byline>
                    <KeyboardShortcutHint shortcut="Enter" action="details" />
                    <KeyboardShortcutHint shortcut="Esc" action="back" />
                  </Byline>
                </Text>
              </Box>
            </Box>
          )}
        </Tab>
        <Tab id="marketplaces" title="Marketplaces">
          <Text dimColor>No marketplaces configured.</Text>
        </Tab>
        <Tab id="errors" title="Errors">
          <Box flexDirection="column">
            <Box marginLeft={1}><Text dimColor>No plugin errors</Text></Box>
            <Box marginTop={1}><Text dimColor italic><KeyboardShortcutHint shortcut="Esc" action="back" /></Text></Box>
          </Box>
        </Tab>
      </Tabs>
    </Pane>
  )
}

function PluginDetail({ entry, onRemove }: { entry: PluginEntry; onRemove: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const options = Array.isArray(entry.value) ? entry.value[1] : undefined
  return (
    <Box flexDirection="column">
      <Text bold>{entry.id}</Text>
      <Text dimColor>Scope: {entry.scope === "global" ? "User" : "Project"}</Text>
      {options ? <Text>Options: {JSON.stringify(options)}</Text> : null}
      <Box marginTop={1}>
        <Select
          options={[{ value: "remove", label: busy ? "Removing…" : "Uninstall" }]}
          onChange={() => {
            if (busy) return
            setBusy(true)
            void onRemove().catch(() => undefined).finally(() => setBusy(false))
          }}
        />
      </Box>
      <Text dimColor>Esc to go back</Text>
    </Box>
  )
}

export function normalizePlugins(config: { project: Record<string, unknown>; global: Record<string, unknown> }): PluginEntry[] {
  return (["global", "project"] as const).flatMap((scope) => {
    const plugin = config[scope].plugin
    if (!Array.isArray(plugin)) return []
    return plugin.flatMap<PluginEntry>((value): PluginEntry[] => {
      if (typeof value === "string" && value.trim()) return [{ id: value, scope, value } satisfies PluginEntry]
      if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim() && value[1] && typeof value[1] === "object") {
        return [{ id: value[0], scope, value: [value[0], value[1] as Record<string, unknown>] } satisfies PluginEntry]
      }
      return []
    })
  })
}

export function removePlugin(config: Record<string, unknown>, id: string): Record<string, unknown> {
  const plugin = Array.isArray(config.plugin)
    ? config.plugin.filter((value) => typeof value === "string" ? value !== id : !(Array.isArray(value) && value[0] === id))
    : []
  return { plugin }
}
