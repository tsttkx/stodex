import { useLanguage } from "@/context/language"
import { For, Show, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import { downloadWebCopy, webCopyCodeBlocks, webCopyError, webCopyFilename, writeWebClipboard } from "@/utils/web-copy"
import { showToast } from "@/utils/toast"

// CLI ClaudeCopyPanel choices and preference, with browser clipboard/download
// replacing the terminal clipboard and server-local temporary file.
export function DialogWebCopy(props: { text: string; current: () => boolean; savePreference: () => Promise<void> }) {
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const dialog = useDialog()
  const popup = useDialogContext()
  const choices = [
    {
      id: "full",
      title: l("完整回答", "Full response"),
      detail: l(
        `${props.text.length} 字符，${props.text.split("\n").length} 行`,
        `${props.text.length} chars, ${props.text.split("\n").length} lines`,
      ),
      text: props.text,
      filename: "response.md",
    },
    ...webCopyCodeBlocks(props.text).map((block, index) => ({
      id: String(index),
      title: block.code.split("\n")[0] || l("代码块", "Code block"),
      detail: [block.lang, l(`${block.code.split("\n").length} 行`, `${block.code.split("\n").length} lines`)]
        .filter(Boolean)
        .join(", "),
      text: block.code,
      filename: webCopyFilename(block.lang),
    })),
    {
      id: "always",
      title: l("始终复制完整回答", "Always copy full response"),
      detail: l("以后直接复制，可在设置中恢复", "Skip this picker in the future (revert via /config)"),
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
            ? l(`已开始下载：${selected.filename}`, `Download started: ${selected.filename}`)
            : l(
                `已复制（${selected.text.length} 字符，${selected.text.split("\n").length} 行）`,
                `Copied to clipboard (${selected.text.length} characters, ${selected.text.split("\n").length} lines)`,
              ),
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
    <WebCommandDialog title={l("选择复制内容", "Select content to copy")}>
      <div
        data-component="web-copy"
        data-kb-top-layer
        class="flex flex-col gap-4"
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
        <div
          role="radiogroup"
          aria-label={l("要复制的内容", "Content to copy")}
          class="flex max-h-80 flex-col gap-2 overflow-auto"
        >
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
        <p class="text-text-weak">{l("保存为文件会下载所选内容。", "Save to file downloads the selected content.")}</p>
        <div class="flex gap-2">
          <ButtonV2 disabled={state.busy} onClick={() => void execute()}>
            {l("复制", "Copy")}
          </ButtonV2>
          <ButtonV2 variant="outline" disabled={state.busy} onClick={() => void execute(true)}>
            {l("保存为文件", "Save to file")}
          </ButtonV2>
          <ButtonV2 variant="ghost" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </ButtonV2>
        </div>
      </div>
    </WebCommandDialog>
  )
}
