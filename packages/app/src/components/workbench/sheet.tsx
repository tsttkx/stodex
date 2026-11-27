import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import type { ParentProps } from "solid-js"
import { Root, Portal, Overlay, Content, Title, Description, CloseButton } from "@kobalte/core/dialog"
import { Show } from "solid-js"
import { useWorkbenchText } from "./copy"

export function WorkbenchSheet(props: ParentProps<{
  title: string
  description?: string
  closeLabel?: string
  returnFocus?: HTMLElement
  onClose: () => void
}>) {
  const t = useWorkbenchText()
  let content!: HTMLDivElement
  return (
    <Root
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <Portal>
        <div class="wb-page wb-sheet-layer">
          <Overlay class="wb-sheet-backdrop" />
          <Content
            class="wb-sheet"
            ref={content}
            onOpenAutoFocus={(event) => {
              const input = content.querySelector<HTMLElement>("[data-autofocus], textarea, input")
              if (!input) return
              event.preventDefault()
              input.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={() => props.returnFocus?.focus({ preventScroll: true })}
          >
            <header>
              <Title as="h2">{props.title}</Title>
              <CloseButton aria-label={props.closeLabel ?? t("cancel")}><InterfaceIcon name="x" size={14} /></CloseButton>
            </header>
            <Show when={props.description}>{(text) => <Description class="wb-sheet-description">{text()}</Description>}</Show>
            {props.children}
          </Content>
        </div>
      </Portal>
    </Root>
  )
}
