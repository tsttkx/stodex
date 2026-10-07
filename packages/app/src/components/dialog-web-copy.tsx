import { For, Show, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import { downloadWebCopy, webCopyCodeBlocks, webCopyError, webCopyFilename, writeWebClipboard } from "@/utils/web-copy"
import { showToast } from "@/utils/toast"

// CLI ClaudeCopyPanel choices and preference, with browser clipboard/download
// replacing the terminal clipboard and server-local temporary file.
export function DialogWebCopy(props: { text: string; current: () => boolean; savePreference: () => Promise<void> }) {
  const dialog = useDialog()
  const popup = useDialogContext()
  const choices = [
    {
      id: "full",
      title: "Full response",
      detail: `${props.text.length} chars, ${props.text.split("\n").length} lines`,
      text: props.text,
      filename: "response.md",
    },
    ...webCopyCodeBlocks(props.text).map((block, index) => ({
      id: String(index),
      title: block.code.split("\n")[0] || "Code block",
      detail: [block.lang, `${block.code.split("\n").length} lines`].filter(Boolean).join(", "),
      text: block.code,
      filename: webCopyFilename(block.lang),
    })),
    {
      id: "always",
      title: "Always copy full response",
      detail: "Skip this picker in the future (revert via /config)",
      text: props.text,
      filename: "response.md",
    },
  ]
  const [state, setState] = createStore({ selected: "full", busy: false, error: "" })
  const lifetime = { alive: true }
  onCleanup(() => {
    lifetime.alive = false
  })
  // DialogProvider retains the component during its exit animation. Closing
  // must revoke clipboard/download effects before the eventual cleanup runs.
  const current = () => lifetime.alive && popup.isOpen() && props.current()
  const execute = async (download = false) => {
    const selected = choices.find((choice) => choice.id === state.selected)
    if (!selected || state.busy || !current()) return
    setState({ busy: true, error: "" })
    await Promise.resolve()
      .then(async () => {
        if (selected.id === "always" && !download) await props.savePreference()
        if (!current()) return
        if (download) downloadWebCopy(selected.text, selected.filename)
        if (!download) await writeWebClipboard(selected.text, current)
        if (!current()) return
        showToast({
          title: download
            ? `Download started: ${selected.filename}`
            : `Copied to clipboard (${selected.text.length} characters, ${selected.text.split("\n").length} lines)`,
        })
        dialog.close()
      })
      .catch((error: unknown) => {
        if (current()) setState("error", webCopyError(error))
      })
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  return (
    <Dialog title="Select content to copy">
      <div
        data-component="web-copy"
        data-kb-top-layer
        class="flex flex-col gap-4 px-5 pb-5"
        onKeyDown={(event) => {
          if (event.isComposing || state.busy) return
          if (event.key === "w" && !event.ctrlKey && !event.metaKey) {
            event.preventDefault()
            void execute(true)
          }
          if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
            event.preventDefault()
            void execute()
          }
        }}
      >
        <div role="radiogroup" aria-label="Content to copy" class="flex max-h-80 flex-col gap-2 overflow-auto">
          <For each={choices}>
            {(choice) => (
              <label class="flex min-w-0 cursor-pointer items-start gap-3 rounded-md border border-border-base p-3">
                <input
                  type="radio"
                  name="copy-content"
                  value={choice.id}
                  checked={state.selected === choice.id}
                  disabled={state.busy}
                  ref={(element) => {
                    if (choice.id === "full")
                      queueMicrotask(() => {
                        if (current() && element.isConnected) element.focus()
                      })
                  }}
                  onChange={() => setState("selected", choice.id)}
                />
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate" title={choice.title}>
                    {choice.title}
                  </span>
                  <span class="text-text-weak">{choice.detail}</span>
                </span>
              </label>
            )}
          </For>
        </div>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <p class="text-text-weak">Write to file downloads the selected content to this browser.</p>
        <div class="flex gap-2">
          <Button disabled={state.busy} onClick={() => void execute()}>
            Copy
          </Button>
          <Button variant="secondary" disabled={state.busy} onClick={() => void execute(true)}>
            Write to file
          </Button>
          <Button variant="ghost" onClick={() => dialog.close()}>
            Cancel
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
