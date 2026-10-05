import React, { useMemo, useRef, useState } from "react"
import { Box, Text, useTerminalSize } from "../../ink.js"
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
          const positions: readonly string[] = ["none", "minimal", ...PANEL_POSITIONS]
          const index = positions.indexOf(level)
          return index < 0 ? positions.length : index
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
  const currentEffort = typeof appStateEffort === "string" && levels.includes(appStateEffort) ? appStateEffort : defaultEffort
  const positions = useMemo(() => (levels.length ? [...levels, "ultracode"] : []), [levels])
  const [effort, setEffort] = useState<string | undefined>(
    currentEffort,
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
    <Pane color="suggestion">
      <Box flexDirection="column">
        <Box marginTop={1} marginBottom={1}>
          <Text bold>
            Effort
          </Text>
        </Box>
        <Box marginBottom={2} flexDirection="column">
          {displayEffort ? (
            <EffortScale levels={levels} selected={displayEffort} current={currentEffort} />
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

export function EffortScale({ levels, selected, current }: { levels: readonly string[]; selected: string; current?: string }) {
  const { columns } = useTerminalSize()
  const segment = Math.max(...levels.map(level => level.length + 1), Math.floor((Math.min(64, columns - 4) - 22) / Math.max(1, levels.length)))
  return (
    <Box flexDirection="row" flexWrap="wrap" width={segment * levels.length + 22} maxWidth="100%" alignSelf="center" justifyContent="center">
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
      <Box width={3} flexDirection="column" flexShrink={0}>
        <Text> </Text>
        <Text color="subtle">{" ┊ "}</Text>
      </Box>
      <Box flexDirection="column" width={19} flexShrink={0}>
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
          <Text color="subtle">xhigh + workflows</Text>
        </Box>
      </Box>
    </Box>
  )
}
