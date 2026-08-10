import { getTheme, useTheme } from "@anthropic/ink"
import type { useSelection } from "@anthropic/ink"
import { useEffect, useRef } from "react"

type Selection = ReturnType<typeof useSelection>

export function useCopyOnSelect(selection: Selection, active: boolean) {
  const copied = useRef(false)

  useEffect(() => {
    if (!active) return
    return selection.subscribe(() => {
      if (selection.getState()?.isDragging) {
        copied.current = false
        return
      }
      if (!selection.hasSelection()) {
        copied.current = false
        return
      }
      if (copied.current) return
      copied.current = true
      selection.copySelectionNoClear()
    })
  }, [active, selection])
}

export function useSelectionBgColor(selection: Selection) {
  const [theme] = useTheme()
  useEffect(() => selection.setSelectionBgColor(getTheme(theme).selectionBg), [selection, theme])
}
