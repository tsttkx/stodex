import React, { useMemo, useRef, useState } from "react"
import { Box, Text, useTerminalSize } from "../../ink.js"
import { useKeybindings } from "../../keybindings/useKeybinding.js"
import { Byline } from "../design-system/Byline.js"
import { KeyboardShortcutHint } from "../design-system/KeyboardShortcutHint.js"
import { Pane } from "../design-system/Pane.js"
import { computeConfirmOutcome } from "./effortPanelState.js"
import { selectModel, useAppActions, useAppState } from "../../../src-ink/state.js"
import { displayedEffort, effortCapabilityMessage, panelEffortLevels, ultracodeEffort } from "../../../src-ink/effort-display.js"

// Reuse EffortPanel's centered horizontal cells and bounded navigation.
// The workflow shortcut uses an actual variant supported by the current model.
export function EffortPanel({
  appStateEffort,
  onDone,
}: {
  appStateEffort: string | number | undefined
  onDone: (message: string) => void
}): React.ReactNode {
  const actions = useAppActions()
  const model = useAppState(selectModel)
  const providers = useAppState((state) => state.providers)
  const levels = useMemo(() => panelEffortLevels(model), [model])
  const workingEffort = ultracodeEffort(levels)
  const modelDefaultEffort = displayedEffort(
    model,
    undefined,
    providers.find((provider) => provider.id === model?.providerID)?.options,
  )
  const defaultEffort = modelDefaultEffort && levels.includes(modelDefaultEffort) ? modelDefaultEffort : levels[0]
  const currentEffort = displayedEffort(
    model,
    typeof appStateEffort === "string" ? appStateEffort : undefined,
    providers.find((provider) => provider.id === model?.providerID)?.options,
  )
  const positions = useMemo(() => workingEffort ? [...levels, "ultracode"] : levels, [levels, workingEffort])
  const [effort, setEffort] = useState<string | undefined>()
  const displayEffort = effort ?? currentEffort
  const unavailable = displayEffort !== undefined && !positions.includes(displayEffort)
  const capabilityMessage = effortCapabilityMessage(model)
  // Navigation and Enter can arrive together, before React paints the new cursor.
  const pending = useRef<string | undefined>(undefined)
  function select(level: string | undefined) {
    pending.current = level
    setEffort(level)
  }

  function handleCycleEffort(direction: "left" | "right") {
    if (!defaultEffort) return
    const idx = positions.indexOf(pending.current ?? currentEffort ?? defaultEffort)
    const currentIndex = idx !== -1 ? idx : positions.indexOf(defaultEffort)
    select(direction === "right"
      ? positions[Math.min(currentIndex + 1, positions.length - 1)]
      : positions[Math.max(currentIndex - 1, 0)])
  }

  const bindings = useMemo(
    () => ({
      "effortPanel:decrease": () => handleCycleEffort("left"),
      "effortPanel:increase": () => handleCycleEffort("right"),
      "effortPanel:home": () => select(levels[0]),
      "effortPanel:end": () => select(positions.at(-1)),
      "effortPanel:confirm": () => {
        const selected = pending.current ?? currentEffort
        if (!selected || !positions.includes(selected)) return
        const result = computeConfirmOutcome(selected, level => {
          actions.setVariant(level)
          return { message: `Set effort level to ${level}` }
        }, levels)
        onDone(result.message)
      },
      "effortPanel:cancel": () => onDone("Effort unchanged."),
    }),
    [actions, currentEffort, defaultEffort, levels, onDone, positions],
  )
  useKeybindings(bindings, { context: "EffortPanel" })

  return (
    <Pane color="suggestion">
      <Box flexDirection="column">
        <Box marginTop={1} marginBottom={1}>
          <Text bold>
            Effort
          </Text>
        </Box>
        <Box marginBottom={2} flexDirection="column">
          {unavailable ? (
            <Text color="error">
              {displayEffort} effort is unavailable for this model.{" "}
              {levels.length ? "Use ← → to select a supported effort." : "Use /effort auto to clear the saved choice."}
            </Text>
          ) : null}
          {levels.length > 0 && displayEffort ? (
            <EffortScale levels={levels} selected={displayEffort} current={currentEffort} />
          ) : null}
          {capabilityMessage ? (
            <Text color="subtle">
              {capabilityMessage}
              {model && levels.length === 0 ? ` for ${model.model.name}` : ""}
            </Text>
          ) : null}
        </Box>
        <Text color="subtle">
          <Byline>
            <KeyboardShortcutHint shortcut="←/→" action="adjust" />
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <KeyboardShortcutHint shortcut="Esc" action="cancel" />
          </Byline>
        </Text>
      </Box>
    </Pane>
  )
}

export function EffortScale({ levels, selected, current }: { levels: readonly string[]; selected: string; current?: string }) {
  const { columns } = useTerminalSize()
  const workingEffort = ultracodeEffort(levels)
  const shortcutWidth = workingEffort ? 22 : 0
  const segment = Math.max(...levels.map(level => level.length + 1), Math.floor((Math.min(64, columns - 4) - shortcutWidth) / Math.max(1, levels.length)))
  return (
    <Box flexDirection="row" flexWrap="wrap" width={segment * levels.length + shortcutWidth} maxWidth="100%" alignSelf="center" justifyContent="center">
      <Box flexDirection="column" width={segment * levels.length} flexShrink={0}>
        <Text color="subtle">Faster</Text>
        <Box flexDirection="row">
          {levels.map((level) => (
            <Box key={`cursor-${level}`} width={segment}>
              <Text color="subtle">{"─".repeat(Math.floor(segment / 2))}</Text>
              <Text color={selected === level ? undefined : "subtle"}>{selected === level ? "▲" : "─"}</Text>
              <Text color="subtle">{"─".repeat(segment - Math.floor(segment / 2) - 1)}</Text>
            </Box>
          ))}
        </Box>
        <Box flexDirection="row">
          {levels.map((level) => (
            <Box key={`label-${level}`} width={segment} justifyContent="center">
              <Text bold={selected === level} color={selected === level ? current === level ? "success" : "suggestion" : "subtle"}>
                {level}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
      {workingEffort && <Box width={3} flexDirection="column" flexShrink={0}>
        <Text> </Text>
        <Text color="subtle">{" ┊ "}</Text>
      </Box>}
      {workingEffort && <Box flexDirection="column" width={19} flexShrink={0}>
        <Box justifyContent="flex-end"><Text color="subtle">Smarter</Text></Box>
        <Box>
          <Text color="rgb(147,51,234)">{"─".repeat(9)}</Text>
          <Text color={selected === "ultracode" ? undefined : "rgb(147,51,234)"}>{selected === "ultracode" ? "▲" : "─"}</Text>
          <Text color="rgb(147,51,234)">{"─".repeat(9)}</Text>
        </Box>
        <Box justifyContent="center">
          <Text bold={selected === "ultracode"} color="rgb(147,51,234)">
            ultracode
          </Text>
        </Box>
        <Box justifyContent="center">
          <Text color="subtle">{workingEffort} + workflows</Text>
        </Box>
      </Box>}
    </Box>
  )
}
