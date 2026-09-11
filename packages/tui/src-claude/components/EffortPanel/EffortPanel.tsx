import React, { useMemo, useRef, useState } from "react"
import { Box, Text } from "../../ink.js"
import { useKeybindings } from "../../keybindings/useKeybinding.js"
import { Byline } from "../design-system/Byline.js"
import { KeyboardShortcutHint } from "../design-system/KeyboardShortcutHint.js"
import { Pane } from "../design-system/Pane.js"
import { PANEL_POSITIONS, ULTRACODE_HINT } from "./effortPanelState.js"
import { selectModel, useAppActions, useAppState } from "../../../src-ink/state.js"
import { displayedEffort, modelEffortLevels } from "../../../src-ink/effort-display.js"

// Reuse EffortPanel's centered horizontal cells and bounded navigation.
// Stodex supplies model variants; CCB's ultracode position opens command guidance.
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
  const levels = useMemo(
    () =>
      modelEffortLevels(model).sort((left, right) => {
        const order = (level: string) => {
          const index = PANEL_POSITIONS.findIndex((position) => position === level)
          return index < 0 ? PANEL_POSITIONS.length : index
        }
        return order(left) - order(right)
      }),
    [model],
  )
  const modelDefaultEffort = displayedEffort(
    model,
    undefined,
    providers.find((provider) => provider.id === model?.providerID)?.options,
  )
  const defaultEffort = modelDefaultEffort && levels.includes(modelDefaultEffort) ? modelDefaultEffort : levels[0]
  const positions = useMemo(() => (levels.length ? [...levels, "ultracode"] : []), [levels])
  const [effort, setEffort] = useState<string | undefined>(
    typeof appStateEffort === "string" && levels.includes(appStateEffort) ? appStateEffort : defaultEffort,
  )
  const displayEffort = effort && positions.includes(effort) ? effort : defaultEffort
  const displayEffortRef = useRef(displayEffort)
  displayEffortRef.current = displayEffort

  function handleCycleEffort(direction: "left" | "right") {
    if (levels.length === 0) return
    setEffort((current) => {
      const idx = positions.indexOf(current ?? defaultEffort!)
      const currentIndex = idx !== -1 ? idx : positions.indexOf(defaultEffort!)
      return direction === "right"
        ? positions[Math.min(currentIndex + 1, positions.length - 1)]
        : positions[Math.max(currentIndex - 1, 0)]
    })
  }

  const bindings = useMemo(
    () => ({
      "effortPanel:decrease": () => handleCycleEffort("left"),
      "effortPanel:increase": () => handleCycleEffort("right"),
      "effortPanel:home": () => setEffort(levels[0]),
      "effortPanel:end": () => setEffort(positions.at(-1)),
      "effortPanel:confirm": () => {
        const selected = displayEffortRef.current
        if (!selected) return
        if (selected === "ultracode") {
          onDone(ULTRACODE_HINT)
          return
        }
        actions.setVariant(selected)
        onDone(`Set effort level to ${selected}`)
      },
      "effortPanel:cancel": () => onDone("Effort unchanged."),
    }),
    [actions, defaultEffort, levels, onDone, positions],
  )
  useKeybindings(bindings, { context: "EffortPanel" })

  return (
    <Pane color="rgb(35,184,153)">
      <Box flexDirection="column">
        <Box marginTop={1} marginBottom={1}>
          <Text color="rgb(35,184,153)" bold>
            Effort
          </Text>
        </Box>
        <Box marginBottom={2} flexDirection="column">
          {displayEffort ? (
            <EffortScale levels={levels} selected={displayEffort} />
          ) : (
            <Text color="subtle">
              Effort not supported
              {model ? ` for ${model.model.name}` : ""}
            </Text>
          )}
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

export function EffortScale({ levels, selected }: { levels: readonly string[]; selected: string }) {
  const segment = 9
  return (
    <Box flexDirection="row" flexWrap="wrap">
      <Box flexDirection="column" width={segment * levels.length} flexShrink={0}>
        <Text color="subtle">Faster</Text>
        <Text color="subtle">{"─".repeat(segment * levels.length)}</Text>
        <Box flexDirection="row">
          {levels.map((level) => (
            <Box key={`cursor-${level}`} width={segment} justifyContent="center">
              <Text bold>{selected === level ? "▲" : " "}</Text>
            </Box>
          ))}
        </Box>
        <Box flexDirection="row">
          {levels.map((level) => (
            <Box key={`label-${level}`} width={segment} justifyContent="center">
              <Text bold={selected === level} color={selected === level ? undefined : "subtle"}>
                {level}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
      <Box width={3} flexDirection="column" flexShrink={0}>
        <Text> </Text>
        <Text color="subtle">{" | "}</Text>
      </Box>
      <Box flexDirection="column" width={19} flexShrink={0}>
        <Text color="subtle">Smarter</Text>
        <Text color="#b97aef">{"─".repeat(19)}</Text>
        <Box justifyContent="center">
          <Text bold>{selected === "ultracode" ? "▲" : " "}</Text>
        </Box>
        <Box justifyContent="center">
          <Text bold={selected === "ultracode"} color={selected === "ultracode" ? undefined : "subtle"}>
            ultracode
          </Text>
        </Box>
        <Box justifyContent="center">
          <Text color="subtle">xhigh + workflows</Text>
        </Box>
      </Box>
    </Box>
  )
}
