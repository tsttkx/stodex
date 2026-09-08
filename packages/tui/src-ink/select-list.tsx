import { Box, ListItem, Text, useInput } from "@anthropic/ink"
import React, { useEffect, useState } from "react"

export type SelectListItem<T extends string> = {
  value: T
  label: string
  description?: string
  prefix?: string
}

export function SelectList<T extends string>({
  items,
  onSelect,
  onCancel,
  defaultValue,
  numbered = true,
  descriptionLayout = "inline",
}: {
  items: SelectListItem<T>[]
  onSelect: (value: T) => void
  onCancel: () => void
  defaultValue?: T
  numbered?: boolean
  descriptionLayout?: "inline" | "below"
}) {
  const [focusedIndex, setFocusedIndex] = useState(0)
  useEffect(() => setFocusedIndex((index) => Math.min(index, Math.max(0, items.length - 1))), [items.length])
  useEffect(() => {
    if (defaultValue === undefined) return
    const index = items.findIndex((item) => item.value === defaultValue)
    if (index >= 0) setFocusedIndex(index)
  }, [defaultValue])
  useInput((_input, key, event) => {
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setFocusedIndex((index) => index <= 0 ? items.length - 1 : index - 1)
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setFocusedIndex((index) => index >= items.length - 1 ? 0 : index + 1)
      return
    }
    if (key.return) {
      event.stopImmediatePropagation()
      const item = items[focusedIndex]
      if (item) onSelect(item.value)
      return
    }
    if (key.escape) {
      event.stopImmediatePropagation()
      onCancel()
    }
  })

  const maxIndexWidth = items.length.toString().length
  const maxPrefixWidth = Math.max(0, ...items.map((item) => item.prefix?.length ?? 0))
  return (
    <Box flexDirection="column">
      {items.map((item, index) => {
        const focused = index === focusedIndex
        if (descriptionLayout === "below") {
          const labelIndent = (numbered ? maxIndexWidth + 2 : 0) + (item.prefix ? maxPrefixWidth + 1 : 0)
          return (
            <ListItem key={item.value} isFocused={focused} styled={false}>
              <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                <Box flexDirection="row" flexShrink={1}>
                  {numbered ? <Text dimColor>{`${index + 1}.`.padEnd(maxIndexWidth + 2)}</Text> : null}
                  {item.prefix ? (
                    <Text color={focused ? "suggestion" : undefined}>
                      {`${item.prefix.padEnd(maxPrefixWidth)} `}
                    </Text>
                  ) : null}
                  <Box flexGrow={1} flexShrink={1}>
                    <Text color={focused ? "suggestion" : undefined}>{item.label}</Text>
                  </Box>
                </Box>
                {item.description ? (
                  <Box paddingLeft={labelIndent}>
                    <Text dimColor color={focused ? "suggestion" : undefined}>{item.description}</Text>
                  </Box>
                ) : null}
              </Box>
            </ListItem>
          )
        }
        return (
          <ListItem key={item.value} isFocused={focused} styled={false}>
            <Box flexDirection="row" flexShrink={0}>
              {numbered ? <Text dimColor>{`${index + 1}.`.padEnd(maxIndexWidth + 2)}</Text> : null}
              <Text color={focused ? "suggestion" : undefined}>
                {item.label}{item.description ? <Text dimColor> {item.description}</Text> : null}
              </Text>
            </Box>
          </ListItem>
        )
      })}
    </Box>
  )
}
