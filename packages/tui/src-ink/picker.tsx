import { Box, FuzzyPicker, Text } from "@anthropic/ink"
import React, { useMemo, useState } from "react"

export type PickerItem<T extends string = string> = {
  id: T
  label: string
  description?: string
  keywords?: string
}

export function Picker<T extends string>({
  title,
  placeholder,
  items,
  initialQuery,
  emptyMessage,
  onSelect,
  onCancel,
  onQuery,
  onTab,
}: {
  title: string
  placeholder?: string
  items: readonly PickerItem<T>[]
  initialQuery?: string
  emptyMessage?: string
  onSelect: (item: PickerItem<T>, query: string) => void
  onCancel: () => void
  onQuery?: (query: string) => void
  onTab?: (item: PickerItem<T>, query: string) => void
}) {
  const [query, setQuery] = useState(initialQuery ?? "")
  const filtered = useMemo(() => {
    const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) return items
    return items.filter((item) => {
      const value = `${item.label} ${item.description ?? ""} ${item.keywords ?? ""}`.toLocaleLowerCase()
      return words.every((word) => value.includes(word))
    })
  }, [items, query])

  return (
    <FuzzyPicker
      title={title}
      placeholder={placeholder}
      initialQuery={initialQuery}
      items={filtered}
      getKey={(item) => item.id}
      onQueryChange={(value) => {
        setQuery(value)
        onQuery?.(value)
      }}
      onSelect={(item) => onSelect(item, query)}
      onTab={onTab ? { action: "toggle", handler: (item) => onTab(item, query) } : undefined}
      onCancel={onCancel}
      emptyMessage={emptyMessage}
      visibleCount={8}
      renderItem={(item, focused) => (
        <Box flexDirection="row" flexGrow={1}>
          <Text color={focused ? "suggestion" : undefined} bold={focused}>{item.label}</Text>
          {item.description ? <Text dimColor> {item.description}</Text> : null}
        </Box>
      )}
    />
  )
}
