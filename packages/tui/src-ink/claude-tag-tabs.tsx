import { Box, Text, stringWidth } from "@anthropic/ink"
import React from "react"
import { truncateToWidth } from "./claude/truncate"

const TAB_PADDING = 2
const HASH_PREFIX_LENGTH = 1
const LEFT_ARROW_PREFIX = "← "
const RIGHT_HINT_SUFFIX = " (tab to cycle)"
const RIGHT_HINT_NO_COUNT = "(tab to cycle)"
const MAX_OVERFLOW_DIGITS = 2
const LEFT_ARROW_WIDTH = LEFT_ARROW_PREFIX.length + MAX_OVERFLOW_DIGITS + 1
const RIGHT_HINT_WIDTH_WITH_COUNT = 1 + MAX_OVERFLOW_DIGITS + RIGHT_HINT_SUFFIX.length

export function ClaudeTagTabs({
  tabs,
  selectedIndex,
  availableWidth,
}: {
  tabs: string[]
  selectedIndex: number
  availableWidth: number
}) {
  const resumeLabel = "Resume"
  const rightHintWidth = Math.max(RIGHT_HINT_WIDTH_WITH_COUNT, RIGHT_HINT_NO_COUNT.length)
  const maxTabsWidth = availableWidth - resumeLabel.length - 1 - rightHintWidth - 2
  const safeSelectedIndex = Math.max(0, Math.min(selectedIndex, tabs.length - 1))
  const maxSingleTabWidth = Math.max(20, Math.floor(maxTabsWidth / 2))
  const tabWidths = tabs.map((tab) => {
    if (tab === "All") return tab.length + TAB_PADDING
    return (
      Math.max(0, Math.min(stringWidth(tab), maxSingleTabWidth - TAB_PADDING - HASH_PREFIX_LENGTH)) +
      TAB_PADDING +
      HASH_PREFIX_LENGTH
    )
  })
  const totalTabsWidth = tabWidths.reduce(
    (sum, width, index) => sum + width + (index < tabWidths.length - 1 ? 1 : 0),
    0,
  )
  let startIndex = 0
  let endIndex = tabs.length
  if (totalTabsWidth > maxTabsWidth) {
    const effectiveMaxWidth = maxTabsWidth - LEFT_ARROW_WIDTH
    let windowWidth = tabWidths[safeSelectedIndex] ?? 0
    startIndex = safeSelectedIndex
    endIndex = safeSelectedIndex + 1
    while (startIndex > 0 || endIndex < tabs.length) {
      const leftWidth = startIndex > 0 ? (tabWidths[startIndex - 1] ?? 0) + 1 : undefined
      if (leftWidth !== undefined && windowWidth + leftWidth <= effectiveMaxWidth) {
        startIndex--
        windowWidth += leftWidth
        continue
      }
      const rightWidth = endIndex < tabs.length ? (tabWidths[endIndex] ?? 0) + 1 : undefined
      if (rightWidth !== undefined && windowWidth + rightWidth <= effectiveMaxWidth) {
        endIndex++
        windowWidth += rightWidth
        continue
      }
      break
    }
  }
  const hiddenLeft = startIndex
  const hiddenRight = tabs.length - endIndex
  return (
    <Box flexDirection="row" gap={1}>
      <Text color="suggestion">{resumeLabel}</Text>
      {hiddenLeft > 0 ? (
        <Text dimColor>
          {LEFT_ARROW_PREFIX}
          {hiddenLeft}
        </Text>
      ) : null}
      {tabs.slice(startIndex, endIndex).map((tab, index) => {
        const actualIndex = startIndex + index
        const selected = actualIndex === safeSelectedIndex
        const available = maxSingleTabWidth - TAB_PADDING - HASH_PREFIX_LENGTH
        const display =
          tab === "All" ? tab : `#${stringWidth(tab) <= available ? tab : truncateToWidth(tab, available)}`
        return (
          <Text
            key={tab}
            backgroundColor={selected ? "suggestion" : undefined}
            color={selected ? "inverseText" : undefined}
            bold={selected}
          >
            {" "}
            {display}{" "}
          </Text>
        )
      })}
      {hiddenRight > 0 ? (
        <Text dimColor>
          →{hiddenRight}
          {RIGHT_HINT_SUFFIX}
        </Text>
      ) : (
        <Text dimColor>{RIGHT_HINT_NO_COUNT}</Text>
      )}
    </Box>
  )
}
