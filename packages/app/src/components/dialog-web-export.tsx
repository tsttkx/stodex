import { WebLoading } from "@/components/web-loading"
import { createEffect, createResource, onCleanup, Show } from "solid-js"
import { useDialogContext } from "@kobalte/core/dialog"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { webExportFilename } from "@/utils/web-session-export"

export function DialogWebExport(props: { load: () => Promise<string>; filename: string; current: () => boolean }) {
  const language = useLanguage()
  const modal = useDialogContext()
  createEffect(() => {
    if (!props.current()) modal.close()
  })
  const [content] = createResource(props.load)
  const [state, setState] = createStore({ filename: webExportFilename(props.filename), copied: false, error: "" })
  const urls = new Set<string>()
  const lifetime = { active: true }
  onCleanup(() => {
    lifetime.active = false
    urls.forEach((url) => URL.revokeObjectURL(url))
  })
  const download = () => {
    const text = content()
    if (!props.current() || !text || content.error) return
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }))
    urls.add(url)
    const link = document.createElement("a")
    link.href = url
    link.download = webExportFilename(state.filename)
    link.click()
    setTimeout(() => {
      URL.revokeObjectURL(url)
      urls.delete(url)
    }, 30_000)
  }
  return (
    <Dialog title={language.t("web.export.title")}>
      <div data-component="web-export" class="flex min-h-0 flex-col gap-4 px-5 pb-5">
        <p class="text-text-weak">{language.t("web.export.description")}</p>
        <Show when={content.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error || content.error}>
          <p role="alert">{state.error || formatServerError(content.error, language.t)}</p>
        </Show>
        <label class="flex flex-col gap-2">
          {language.t("web.export.filename")}
          <input
            class="rounded-md border border-border-base px-3 py-2"
            value={state.filename}
            onInput={(event) => setState("filename", event.currentTarget.value)}
          />
        </label>
        <Show when={!content.loading && !content.error}>
          <pre
            data-scrollable
            tabIndex={0}
            class="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-surface-inset-base p-3 text-12-regular"
          >
            {content()}
          </pre>
        </Show>
        <div class="flex gap-2">
          <Button disabled={content.loading || !!content.error || !content()} onClick={download}>
            {language.t("web.export.download")}
          </Button>
          <Button
            variant="secondary"
            disabled={content.loading || !!content.error || !content()}
            onClick={() => {
              if (!props.current()) return
              setState("error", "")
              void navigator.clipboard.writeText(content() ?? "").then(
                () => {
                  if (lifetime.active) setState("copied", true)
                },
                (error: unknown) => {
                  if (lifetime.active) setState("error", formatServerError(error, language.t))
                },
              )
            }}
          >
            {language.t(state.copied ? "web.export.copied" : "web.export.copy")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
