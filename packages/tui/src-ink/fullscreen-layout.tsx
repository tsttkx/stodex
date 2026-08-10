import { Box, ModalContext, ScrollBox, Text, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import React from "react"
import type { ReactNode, RefObject } from "react"
import { isFullscreenEnvEnabled } from "./fullscreen"

const MODAL_TRANSCRIPT_PEEK = 2

export function FullscreenLayout(props: {
  scrollRef: RefObject<ScrollBoxHandle | null>
  modalScrollRef?: RefObject<ScrollBoxHandle | null>
  scrollable: ReactNode
  bottom: ReactNode
  overlay?: ReactNode
  modal?: ReactNode
}) {
  const { rows, columns } = useTerminalSize()
  if (!isFullscreenEnvEnabled()) {
    return (
      <>
        {props.scrollable}
        {props.bottom}
        {props.overlay}
        {props.modal}
      </>
    )
  }
  return (
    <>
      <Box flexDirection="row" flexGrow={1} overflow="hidden" width="100%">
        <Box flexDirection="column" flexGrow={1} width={columns} overflow="hidden">
          <Box flexGrow={1} flexDirection="column" overflow="hidden">
            <ScrollBox ref={props.scrollRef} flexGrow={1} flexDirection="column" paddingTop={1} stickyScroll>
              {props.scrollable}
              {props.overlay}
            </ScrollBox>
          </Box>
          <Box flexDirection="column" flexShrink={0} width="100%" maxHeight="50%">
            <Box flexDirection="column" width="100%" flexGrow={1} overflowY="hidden">
              {props.bottom}
            </Box>
          </Box>
        </Box>
      </Box>
      {props.modal != null ? (
        <ModalContext
          value={{
            rows: rows - MODAL_TRANSCRIPT_PEEK - 1,
            columns: columns - 4,
            scrollRef: props.modalScrollRef ?? null,
          }}
        >
          <Box
            position="absolute"
            bottom={0}
            left={0}
            right={0}
            maxHeight={rows - MODAL_TRANSCRIPT_PEEK}
            flexDirection="column"
            overflow="hidden"
            opaque
          >
            <Box flexShrink={0}>
              <Text color="permission">{"\u2594".repeat(columns)}</Text>
            </Box>
            <Box flexDirection="column" paddingX={2} flexShrink={0} overflow="hidden">
              {props.modal}
            </Box>
          </Box>
        </ModalContext>
      ) : null}
    </>
  )
}
