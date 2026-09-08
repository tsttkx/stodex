import { Box, Byline, KeyboardShortcutHint, Pane, Text, useInput } from "@anthropic/ink"
import capitalize from "lodash-es/capitalize.js"
import React, { useMemo, useState } from "react"
import type { ModelChoice } from "./state"
import { Select } from "./claude/CustomSelect"

type EffortLevel = "low" | "medium" | "high" | "max"

export function ClaudeModelPanel({
  models,
  current,
  variant,
  onSelect,
  onCancel,
}: {
  models: readonly ModelChoice[]
  current?: ModelChoice
  variant?: string
  onSelect: (model: ModelChoice, variant?: string) => void
  onCancel: () => void
}) {
  const options = useMemo(
    () => models.map((model) => ({
      value: `${model.providerID}/${model.modelID}`,
      label: model.model.name,
      description: model.providerName,
    })),
    [models],
  )
  const initialValue = current ? `${current.providerID}/${current.modelID}` : options[0]?.value
  const [focusedValue, setFocusedValue] = useState(initialValue)
  const [effort, setEffort] = useState<EffortLevel | undefined>(isEffortLevel(variant) ? variant : undefined)
  const [hasToggledEffort, setHasToggledEffort] = useState(false)
  const focusedModel = models.find((model) => `${model.providerID}/${model.modelID}` === focusedValue)
  const effortLevels = modelEffortLevels(focusedModel)
  const focusedDefaultEffort = effortLevels.includes("high") ? "high" : effortLevels[0]
  const displayEffort = effortLevels.includes(effort ?? focusedDefaultEffort ?? "low")
    ? effort ?? focusedDefaultEffort
    : focusedDefaultEffort
  const visibleCount = Math.min(10, options.length)
  const hiddenCount = Math.max(0, options.length - visibleCount)

  useInput((_input, key) => {
    if ((!key.leftArrow && !key.rightArrow) || effortLevels.length === 0) return
    const index = Math.max(0, effortLevels.indexOf(displayEffort ?? effortLevels[0]!))
    const offset = key.rightArrow ? 1 : -1
    setEffort(effortLevels[(index + effortLevels.length + offset) % effortLevels.length])
    setHasToggledEffort(true)
  })

  const content = (
    <Box flexDirection="column">
      <Box marginBottom={1} flexDirection="column">
        <Text color="remember" bold>Select model</Text>
        <Text dimColor>
          Switch between Claude models. Applies to this session and future Claude Code sessions. For other/previous model names, specify with --model.
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Select
          defaultValue={initialValue}
          defaultFocusValue={initialValue}
          options={options}
          onChange={(value) => {
            const model = models.find((candidate) => `${candidate.providerID}/${candidate.modelID}` === value)
            if (model) onSelect(model, hasToggledEffort ? effort : undefined)
          }}
          onFocus={(value) => {
            setFocusedValue(value)
            if (!hasToggledEffort) setEffort(undefined)
          }}
          onCancel={onCancel}
          visibleOptionCount={visibleCount}
        />
        {hiddenCount > 0 ? (
          <Box paddingLeft={3}>
            <Text dimColor>and {hiddenCount} more…</Text>
          </Box>
        ) : null}
      </Box>

      <Box marginBottom={1} flexDirection="column">
        {effortLevels.length > 0 && displayEffort ? (
          <Text dimColor>
            <Text color="claude">{effortSymbol(displayEffort)}</Text> {capitalize(displayEffort)} effort
            {displayEffort === focusedDefaultEffort ? " (default)" : ""}{" "}
            <Text color="subtle">← → to adjust</Text>
          </Text>
        ) : (
          <Text color="subtle">
            <Text color="subtle">○</Text> Effort not supported
            {focusedModel ? ` for ${focusedModel.model.name}` : ""}
          </Text>
        )}
      </Box>

      <Text dimColor italic>
        <Byline>
          <KeyboardShortcutHint shortcut="Enter" action="confirm" />
          <KeyboardShortcutHint shortcut="Esc" action="exit" />
        </Byline>
      </Text>
    </Box>
  )

  return <Pane color="permission">{content}</Pane>
}

function modelEffortLevels(model?: ModelChoice): EffortLevel[] {
  if (!model) return []
  const variants = model.model.variants ?? {}
  return (["low", "medium", "high", "max"] as const).filter((level) => {
    const options = variants[level]
    return options !== undefined && (!("disabled" in options) || options.disabled !== true)
  })
}

function isEffortLevel(value?: string): value is EffortLevel {
  return value === "low" || value === "medium" || value === "high" || value === "max"
}

function effortSymbol(level: EffortLevel) {
  if (level === "low") return "○"
  if (level === "medium") return "◐"
  if (level === "max") return "◉"
  return "●"
}
