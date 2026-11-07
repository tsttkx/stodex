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
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
      <path d="M13 3H7a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V10l-7-7Z" />
      <path d="M13 3v5a2 2 0 0 0 2 2h5" />
    </svg>
  )
}
