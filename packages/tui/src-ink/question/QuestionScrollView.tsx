import React, { useCallback, useContext, useEffect, useRef } from "react"
import {
  Box,
  ScrollBox,
  useDeclaredCursor,
  useIsInsideModal,
  useTerminalSize,
  type DOMElement,
  type ScrollBoxHandle,
} from "@anthropic/ink"
import CursorDeclarationContext, {
  type CursorDeclaration,
  type CursorDeclarationSetter,
} from "../../../ink/src/components/CursorDeclarationContext"
import { useModalOrTerminalSize } from "../../src-claude/context/modalContext"
import { ScrollKeybindingHandler } from "../../src-claude/components/ScrollKeybindingHandler"

/** Keep the existing select/input cursor contract while revealing its row in a short modal. */
export function QuestionScrollView({ children }: { children: React.ReactNode }) {
  const insideModal = useIsInsideModal()
  const size = useModalOrTerminalSize(useTerminalSize())
  const scroll = useRef<ScrollBoxHandle | null>(null)
  const content = useRef<DOMElement | null>(null)
  const active = useRef<CursorDeclaration | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const forward = useContext(CursorDeclarationContext)
  const reveal = useCallback(() => {
    const viewport = scroll.current
    if (!viewport || !content.current) return
    if (!active.current) {
      viewport.scrollToBottom()
      return
    }
    let node: DOMElement | undefined = active.current.node
    let top = active.current.relativeY
    while (node && node !== content.current) {
      top += node.yogaNode?.getComputedTop() ?? 0
      node = node.parentNode
    }
    if (!node) return
    const height = viewport.getViewportHeight()
    if (height <= 0) return
    const end =
      top +
      Math.min(height, Math.max(1, (active.current.node.yogaNode?.getComputedHeight() ?? 1) - active.current.relativeY))
    const start = viewport.getScrollTop()
    if (top < start) viewport.scrollTo(top)
    if (end > start + height) viewport.scrollTo(end - height)
  }, [])
  const schedule = useCallback(() => {
    clearTimeout(timer.current)
    // Selects declare the cursor during commit; measure after the resulting layout is rendered.
    timer.current = setTimeout(reveal, 0)
  }, [reveal])
  const declare = useCallback<CursorDeclarationSetter>(
    (next, clearIfNode) => {
      forward(next, clearIfNode)
      if (next === null && clearIfNode !== undefined && active.current?.node !== clearIfNode) return
      const changed = active.current?.node !== next?.node || active.current?.relativeY !== next?.relativeY
      active.current = next
      if (changed) schedule()
    },
    [forward, schedule],
  )
  useEffect(() => {
    if (active.current) schedule()
  }, [size.columns, size.rows, schedule])
  useEffect(() => () => clearTimeout(timer.current), [])
  if (!insideModal) return children
  return (
    <CursorDeclarationContext value={declare}>
      <ScrollKeybindingHandler scrollRef={scroll} isActive />
      <ScrollBox ref={scroll} maxHeight={Math.max(1, size.rows)} flexDirection="column">
        <Box ref={content} flexDirection="column">
          {children}
        </Box>
      </ScrollBox>
    </CursorDeclarationContext>
  )
}

export function QuestionFocusTarget({ active, children }: { active: boolean; children: React.ReactNode }) {
  const ref = useDeclaredCursor({ active, line: 0, column: 0 })
  return (
    <Box ref={ref} flexDirection="column">
      {children}
    </Box>
  )
}
