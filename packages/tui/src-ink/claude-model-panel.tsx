import { Box, Byline, KeyboardShortcutHint, Pane, Text, useInput } from "@anthropic/ink"
import capitalize from "lodash-es/capitalize.js"
import React, { useMemo, useState } from "react"
import type { ModelChoice } from "./state"
import { Select } from "./claude/CustomSelect"
import { displayedEffort, effortCapabilityMessage, modelEffortLevels, switchedEffort } from "./effort-display"

type EffortLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export function ClaudeModelPanel({
  models,
  current,
  variant,
  providers,
  onSelect,
  onCancel,
}: {
  models: readonly ModelChoice[]
  current?: ModelChoice
  variant?: string
  providers?: readonly { id: string; options?: Record<string, unknown> }[]
  onSelect: (model: ModelChoice, variant?: string) => void
  onCancel: () => void
}) {
  const options = useMemo(
    () =>
      models.map((model) => ({
        value: `${model.providerID}/${model.modelID}`,
        label: model.model.name,
        description: model.providerName,
      })),
    [models],
  )
  const initialValue = current ? `${current.providerID}/${current.modelID}` : options[0]?.value
  const [focusedValue, setFocusedValue] = useState(initialValue)
  const [effort, setEffort] = useState<EffortLevel | undefined>()
  const [hasToggledEffort, setHasToggledEffort] = useState(false)
  const focusedModel = models.find((model) => `${model.providerID}/${model.modelID}` === focusedValue)
  const supportedEfforts = modelEffortLevels(focusedModel)
  const capabilityMessage = effortCapabilityMessage(focusedModel)
  const effortLevels = (["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const).filter((level) =>
    supportedEfforts.includes(level),
  )
  const providerOptions = providers?.find((provider) => provider.id === focusedModel?.providerID)?.options
  const modelDefaultEffort = displayedEffort(focusedModel, undefined, providerOptions)
  const focusedDefaultEffort =
    isEffortLevel(modelDefaultEffort) && effortLevels.includes(modelDefaultEffort)
      ? modelDefaultEffort
      : effortLevels.includes("high")
        ? "high"
        : effortLevels[0]
  const currentEffort =
    focusedModel && focusedValue !== initialValue
      ? switchedEffort(
          focusedModel,
          displayedEffort(
            current,
            variant,
            providers?.find((provider) => provider.id === current?.providerID)?.options,
          ),
        )
      : displayedEffort(focusedModel, variant, providerOptions)
  const displayEffort = effort ?? (isEffortLevel(currentEffort) ? currentEffort : focusedDefaultEffort)
  const effortLabel = hasToggledEffort ? displayEffort : currentEffort
  const unavailable = effortLabel !== undefined && !supportedEfforts.includes(effortLabel)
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
        <Text color="remember" bold>
          Select model
        </Text>
        <Text dimColor>
          Switch between Claude models. Applies to this session and future Stodex sessions. For other/previous model
          names, specify with --model.
        </Text>
      </Box>

      <Box flexDirection="column" marginBottom={1}>
        <Select
          defaultValue={initialValue}
          defaultFocusValue={initialValue}
          options={options}
          onChange={(value) => {
            const model = models.find((candidate) => `${candidate.providerID}/${candidate.modelID}` === value)
            if (!model) return
            // Focus and Enter can arrive in the same render batch. Resolve the
            // chosen row before applying an effort staged on the previous row.
            const selectedEffort = value === focusedValue
              ? effortLabel
              : value === initialValue
                ? displayedEffort(model, variant, providers?.find(provider => provider.id === model.providerID)?.options)
                : switchedEffort(model, displayedEffort(current, variant,
                    providers?.find(provider => provider.id === current?.providerID)?.options))
            if (selectedEffort !== undefined && !modelEffortLevels(model).includes(selectedEffort)) return
            onSelect(model, selectedEffort)
          }}
          onFocus={(value) => {
            setFocusedValue(value)
            setEffort(undefined)
            setHasToggledEffort(false)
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
        {unavailable ? (
          <Text color="error">
            {capitalize(effortLabel)} effort is unavailable for this model.{" "}
            {effortLevels.length ? "Use ← → to select a supported effort." : "Use /effort auto to clear the saved choice."}
          </Text>
        ) : effortLevels.length > 0 && effortLabel ? (
          <Text dimColor>
            <Text color="claude">{isEffortLevel(effortLabel) ? effortSymbol(effortLabel) : "○"}</Text>{" "}
            {capitalize(effortLabel)} effort
            {effortLabel === modelDefaultEffort ? " (default)" : ""} <Text color="subtle">← → to adjust</Text>
          </Text>
        ) : (
          <Text color="subtle">
            <Text color="subtle">○</Text> {capabilityMessage}
            {focusedModel ? ` for ${focusedModel.model.name}` : ""}
          </Text>
        )}
        {capabilityMessage && (unavailable || effortLevels.length > 0) ? (
          <Text color="subtle">{capabilityMessage}</Text>
        ) : null}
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

function isEffortLevel(value?: string): value is EffortLevel {
  return value !== undefined && ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value)
}

function effortSymbol(level: EffortLevel) {
  if (level === "low") return "○"
  if (level === "medium") return "◐"
  if (level === "max") return "◉"
  return "●"
}
