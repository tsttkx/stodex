import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Component, For, Show } from "solid-js"
import { Icon } from "@stodex-ai/ui/icon"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import type { ImageAttachmentPart } from "@/context/prompt"
import "./image-attachments.css"

type PromptImageAttachmentsProps = {
  attachments: ImageAttachmentPart[]
  onOpen: (attachment: ImageAttachmentPart) => void
  onRemove: (id: string) => void
  removeLabel: string
}

export const PromptImageAttachments: Component<PromptImageAttachmentsProps> = (props) => {
  return (
    <Show when={props.attachments.length > 0}>
      <div class="prompt-attachments" data-component="prompt-attachments">
        <For each={props.attachments}>
          {(attachment) => (
            <Tooltip value={attachment.filename} placement="top" contentClass="break-all">
              <div class="prompt-attachment" data-component="prompt-attachment" data-image={attachment.mime.startsWith("image/")}>
                <Show
                  when={attachment.mime.startsWith("image/")}
                  fallback={
                    <div class="prompt-attachment-preview">
                      <AttachmentDocumentIcon />
                    </div>
                  }
                >
                  <button
                    type="button"
                    class="prompt-attachment-preview prompt-attachment-image"
                    aria-label={attachment.filename}
                    onClick={() => props.onOpen(attachment)}
                  >
                    <img src={attachment.dataUrl} alt={attachment.filename} />
                  </button>
                </Show>
                <button
                  type="button"
                  onClick={() => props.onRemove(attachment.id)}
                  class="prompt-attachment-remove"
                  aria-label={`${props.removeLabel}: ${attachment.filename}`}
                >
                  <Icon name="close" class="size-3 text-text-weak" />
                </button>
                <div class="prompt-attachment-name">
                  <AttachmentDocumentIcon />
                  <span>{attachment.filename}</span>
                </div>
              </div>
            </Tooltip>
          )}
        </For>
      </div>
    </Show>
  )
}

function AttachmentDocumentIcon() {
  return (
    <InterfaceIcon name="file-text" />
  )
}
