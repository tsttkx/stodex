import { Box, Byline, getTheme, stringWidth, Text, useAfterPaint, useAnimationFrame } from "@anthropic/ink"
import type { RGBColor } from "@anthropic/ink"
import figures from "figures"
import React, { useEffect, useMemo, useRef } from "react"
import { formatDuration, formatNumber } from "../../src-claude/utils/format"
import { GlimmerMessage } from "../glimmer-message"
import { SpinnerGlyph } from "../spinner-glyph"
import type { SpinnerMode } from "../state"
import type { LocalAgentTask } from "../tasks/types"
import { useStalledAnimation } from "../use-stalled-animation"

const SEP_WIDTH = stringWidth(" · ")
const THINKING_BARE_WIDTH = stringWidth("thinking")
const SHOW_TOKENS_AFTER_MS = 30_000
const THINKING_INACTIVE = { r: 153, g: 153, b: 153 }
const THINKING_INACTIVE_SHIMMER = { r: 185, g: 185, b: 185 }
const THINKING_DELAY_MS = 3_000
const THINKING_GLOW_PERIOD_S = 2
type Theme = ReturnType<typeof getTheme>

export function SpinnerAnimationRow({
  mode,
  hasActiveTools,
  responseLengthRef,
  message,
  loadingStartTimeRef,
  verbose,
  columns,
  hasRunningTeammates,
  teammateTokens,
  foregroundedTeammate,
  earliestTeammateStart,
  leaderIsIdle,
  thinkingStatus,
  reducedMotion = false,
  overrideColor,
  overrideShimmerColor,
  compactProgressActive = false,
  compactComplete = false,
  onCompactComplete,
  isCompacting = compactProgressActive || compactComplete,
}: {
  mode: SpinnerMode
  hasActiveTools: boolean
  responseLengthRef: React.RefObject<number>
  message: string
  loadingStartTimeRef: React.RefObject<number>
  verbose: boolean
  columns: number
  hasRunningTeammates: boolean
  teammateTokens: number
  foregroundedTeammate?: LocalAgentTask
  earliestTeammateStart?: number
  leaderIsIdle: boolean
  thinkingStatus: "thinking" | number | null
  reducedMotion?: boolean
  overrideColor?: keyof Theme
  overrideShimmerColor?: keyof Theme
  compactProgressActive?: boolean
  compactComplete?: boolean
  onCompactComplete?: () => void
  isCompacting?: boolean
}) {
  const [viewportRef, time] = useAnimationFrame(reducedMotion ? null : 50)
  const now = Date.now()
  const leaderStart = finiteTime(loadingStartTimeRef.current) ?? now
  const leaderElapsed = Math.max(0, now - leaderStart)
  const teammateElapsed = earliestTeammateStart === undefined ? 0 : Math.max(0, now - earliestTeammateStart)
  const effectiveElapsed = hasRunningTeammates ? Math.max(leaderElapsed, teammateElapsed) : leaderElapsed
  const currentResponseLength = responseLengthRef.current
  const { isStalled, stalledIntensity } = useStalledAnimation(
    time,
    currentResponseLength,
    hasActiveTools || leaderIsIdle,
    reducedMotion,
  )
  const frame = reducedMotion ? 0 : Math.floor(time / 120)
  const messageWidth = useMemo(() => stringWidth(message), [message])
  const cycleLength = messageWidth + 20
  const cyclePosition = Math.floor(time / (isCompacting ? 100 : mode === "requesting" ? 50 : 200))
  const glimmerIndex = reducedMotion
    ? -100
    : isStalled && !isCompacting
      ? -100
      : isCompacting || mode === "requesting"
        ? cyclePosition % cycleLength - 10
        : messageWidth + 10 - cyclePosition % cycleLength
  const flashOpacity = reducedMotion || mode !== "tool-use"
    ? 0
    : (Math.sin((time / 1_000) * Math.PI) + 1) / 2

  const tokenCounterRef = useRef(currentResponseLength)
  const previousResponseRef = useRef(responseLengthRef)
  if (reducedMotion || previousResponseRef.current !== responseLengthRef || currentResponseLength < tokenCounterRef.current) {
    tokenCounterRef.current = currentResponseLength
  }
  previousResponseRef.current = responseLengthRef
  if (!reducedMotion && tokenCounterRef.current < currentResponseLength) {
    const gap = currentResponseLength - tokenCounterRef.current
    const increment = gap < 70 ? 3 : gap < 200 ? Math.max(8, Math.ceil(gap * 0.15)) : 50
    tokenCounterRef.current = Math.min(tokenCounterRef.current + increment, currentResponseLength)
  }
  const totalTokens = foregroundedTeammate
    ? foregroundedTeammate.tokenCount ?? 0
    : Math.round(tokenCounterRef.current / 4) + teammateTokens
  const timerText = formatDuration(effectiveElapsed)
  const tokenCount = formatNumber(totalTokens)
  const tokensText = hasRunningTeammates ? `${tokenCount} tokens` : `${figures.arrowDown} ${tokenCount} tokens`

  const effortSuffix = ""
  const fullThinkingText = thinkingStatus === "thinking"
    ? `thinking${effortSuffix}`
    : typeof thinkingStatus === "number"
      ? `thought for ${Math.max(1, Math.round(thinkingStatus / 1_000))}s`
      : undefined
  const availableSpace = columns - messageWidth - 7
  const fullThinkingWidth = fullThinkingText ? stringWidth(fullThinkingText) : 0
  const showFullThinking = fullThinkingText !== undefined && availableSpace > fullThinkingWidth
  const thinkingText = showFullThinking
    ? fullThinkingText
    : thinkingStatus === "thinking" && availableSpace > THINKING_BARE_WIDTH
      ? "thinking"
      : undefined
  const thinkingWidth = thinkingText ? stringWidth(thinkingText) : 0
  const usedAfterThinking = thinkingText ? thinkingWidth + SEP_WIDTH : 0
  const wantsTimerAndTokens = isCompacting || verbose || hasRunningTeammates || effectiveElapsed > SHOW_TOKENS_AFTER_MS
  const showTimer = wantsTimerAndTokens && availableSpace > usedAfterThinking + stringWidth(timerText)
  const usedAfterTimer = usedAfterThinking + (showTimer ? stringWidth(timerText) + SEP_WIDTH : 0)
  const showTokens = wantsTimerAndTokens && totalTokens > 0 && availableSpace > usedAfterTimer + stringWidth(tokensText)
  const thinkingOnly = thinkingStatus === "thinking" && thinkingText !== undefined && !showTimer && !showTokens
  const thinkingElapsed = (time - THINKING_DELAY_MS) / 1_000
  const thinkingOpacity = time < THINKING_DELAY_MS
    ? 0
    : (Math.sin((thinkingElapsed * Math.PI * 2) / THINKING_GLOW_PERIOD_S) + 1) / 2
  const thinkingColor = toRGBColor(interpolateColor(THINKING_INACTIVE, THINKING_INACTIVE_SHIMMER, thinkingOpacity))
  const parts = [
    ...(showTimer ? [<Text dimColor key="elapsed">{timerText}</Text>] : []),
    ...(showTokens ? [
      <Box flexDirection="row" key="tokens">
        {!hasRunningTeammates ? <SpinnerModeGlyph mode={mode} /> : null}
        <Text dimColor>{tokenCount} tokens</Text>
      </Box>,
    ] : []),
    ...(thinkingText ? [
      thinkingStatus === "thinking" && !reducedMotion
        ? <Text color={thinkingColor as RGBColor} key="thinking">{thinkingOnly ? `(${thinkingText})` : thinkingText}</Text>
        : <Text dimColor key="thinking">{thinkingText}</Text>,
    ] : []),
  ]
  const status = foregroundedTeammate ? (
    <>
      <Text dimColor>(esc to interrupt </Text>
      <Text color="cyan_FOR_SUBAGENTS_ONLY">{foregroundedTeammate.name ?? "agent"}</Text>
      <Text dimColor>)</Text>
    </>
  ) : parts.length > 0 ? (
    thinkingOnly
      ? <Byline>{parts}</Byline>
      : <><Text dimColor>(</Text><Byline>{parts}</Byline><Text dimColor>)</Text></>
  ) : null

  // Only real output advances the estimate. Animate the ratio over elapsed time
  // so a large chunk takes the same time to catch up as a small one.
  const compactActive = compactProgressActive || compactComplete
  const compactTarget = compactComplete ? 1 : compactProgressActive
    ? Math.min(0.99, 1 - Math.exp(-Math.round(currentResponseLength / 4) / 1200)) : 0
  const completionDisplay = useMemo(() => ({
    paintedAt: undefined as number | undefined,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }), [compactComplete, responseLengthRef])
  const currentCompletionDisplay = useRef(completionDisplay)
  currentCompletionDisplay.current = completionDisplay
  useEffect(() => () => {
    clearTimeout(completionDisplay.timer)
    completionDisplay.timer = undefined
    completionDisplay.paintedAt = undefined
  }, [completionDisplay])
  const compactTransition = useRef({
    source: responseLengthRef, length: currentResponseLength, active: false, complete: false,
    from: 0, target: 0, startedAt: time,
  })
  const previous = compactTransition.current
  const resetCompact = previous.source !== responseLengthRef || currentResponseLength < previous.length ||
    (compactActive && !previous.active) || (previous.complete && !compactComplete)
  // Completion cannot spend its animation time in a paused renderer or a
  // buffered stdout write. Normal progress still follows actual output only.
  const elapsed = previous.complete
    ? completionDisplay.paintedAt === undefined ? 0 : performance.now() - completionDisplay.paintedAt
    : time - previous.startedAt
  const fraction = Math.min(1, Math.max(0, elapsed) / (previous.complete ? 650 : 450))
  const compactRatio = reducedMotion ? compactTarget : resetCompact ? 0
    : previous.from + (previous.target - previous.from) * (1 - (1 - fraction) ** 3)
  const targetChanged = resetCompact || previous.target !== compactTarget
  compactTransition.current = {
    source: responseLengthRef, length: currentResponseLength, active: compactActive, complete: compactComplete,
    from: targetChanged ? compactRatio : previous.from,
    target: compactTarget,
    startedAt: targetChanged ? time : previous.startedAt,
  }
  const compactBarWidth = Math.max(1, Math.min(40, columns - 10))
  const compactFilledWidth = Math.min(compactComplete ? compactBarWidth : compactBarWidth - 1, Math.round(compactRatio * compactBarWidth))
  const compactPaintRef = useAfterPaint(() => {
    if (!compactComplete || currentCompletionDisplay.current !== completionDisplay) return
    completionDisplay.paintedAt ??= performance.now()
    if (compactRatio < 1 || completionDisplay.timer !== undefined) return
    // Keep the completion visible for 900ms from its first paint, including
    // at least 250ms after the full bar was actually written. This never
    // delays the backend or admission of the next user input.
    completionDisplay.timer = setTimeout(() => onCompactComplete?.(),
      Math.max(250, 900 - (performance.now() - completionDisplay.paintedAt)))
  })
  const spinnerRow = (
    <Box ref={viewportRef} flexDirection="row" flexShrink={0} flexWrap="wrap" marginTop={1} width="100%">
      <SpinnerGlyph
        frame={frame}
        messageColor={overrideColor ?? "claude"}
        stalledIntensity={overrideColor ? 0 : stalledIntensity}
        reducedMotion={reducedMotion}
        time={time}
      />
      <Text italic={isCompacting}>
        <GlimmerMessage
          message={message}
          mode={isCompacting ? "requesting" : mode}
          messageColor={overrideColor ?? "claude"}
          shimmerColor={overrideShimmerColor ?? "claudeShimmer"}
          glimmerIndex={glimmerIndex}
          flashOpacity={flashOpacity}
          stalledIntensity={overrideColor ? 0 : stalledIntensity}
        />
      </Text>
      {compactComplete ? null : status}
    </Box>
  )

  if (!compactActive) return spinnerRow

  const waiting = !compactComplete && currentResponseLength === 0
  const waitLabel = columns >= 32 ? "Waiting for summary…" : "Waiting…"
  const track = Math.min(40, Math.max(0, columns - stringWidth(waitLabel) - 3))
  const pulse = Math.min(4, track)
  const travel = track - pulse
  const offset = reducedMotion || travel === 0 ? 0 : travel - Math.abs(Math.floor(time / 110) % (2 * travel) - travel)
  return (
    <Box flexDirection="column" flexShrink={0} width="100%">
      {spinnerRow}
      <Box ref={compactPaintRef} flexDirection="row" flexShrink={0} height={1} marginLeft={2}>
        {waiting ? <Text wrap="truncate-end" dimColor>
          {track > 0 && !reducedMotion ? <>{'▱'.repeat(offset)}<Text color="text">{'▰'.repeat(pulse)}</Text>{'▱'.repeat(travel - offset)} </> : null}
          {waitLabel}
        </Text> : <>
        <Text color="text">{"▰".repeat(compactFilledWidth)}</Text>
        <Text color="inactive">{"▱".repeat(compactBarWidth - compactFilledWidth)}</Text>
        <Text dimColor> {Math.round(compactRatio * 100)}%</Text>
        </>}
      </Box>
    </Box>
  )
}

function SpinnerModeGlyph({ mode }: { mode: SpinnerMode }) {
  return (
    <Box width={2}>
      <Text dimColor>{mode === "requesting" ? figures.arrowUp : figures.arrowDown}</Text>
    </Box>
  )
}

function finiteTime(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

function interpolateColor(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }, t: number) {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  }
}

function toRGBColor(value: { r: number; g: number; b: number }) {
  return `rgb(${value.r},${value.g},${value.b})`
}
