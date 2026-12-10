import { For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { DialogV2, DialogHeader, DialogTitle, DialogBody, DialogFooter } from "@stodex-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import "./dialog-release-notes.css"

export type Highlight = {
  title: string
  description: string
  media?: {
    type: "image" | "video"
    src: string
    alt?: string
  }
}

export function DialogReleaseNotes(props: { highlights: Highlight[] }) {
  const dialog = useDialog()
  const language = useLanguage()
  const settings = useSettings()
  const [state, setState] = createStore({ index: 0 })
  const index = () => state.index
  const setIndex = (value: number) => setState("index", value)

  const total = () => props.highlights.length
  const last = () => Math.max(0, total() - 1)
  const feature = () => props.highlights[index()] ?? props.highlights[last()]
  const isFirst = () => index() === 0
  const isLast = () => index() >= last()
  const paged = () => total() > 1

  function handleNext() {
    if (isLast()) return
    setIndex(index() + 1)
  }

  function handleClose() {
    dialog.close()
  }

  function handleDisable() {
    settings.general.setReleaseNotes(false)
    handleClose()
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault()
      handleClose()
      return
    }

    if (!paged()) return
    if (e.key === "ArrowLeft" && !isFirst()) {
      e.preventDefault()
      setIndex(index() - 1)
    }
    if (e.key === "ArrowRight" && !isLast()) {
      e.preventDefault()
      setIndex(index() + 1)
    }
  }

  return (
    <DialogV2 size="large" class="release-notes-v2">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{language.t("settings.general.row.releaseNotes.title")}</DialogTitle>
      </DialogHeader>
      <div class="release-notes-content" tabIndex={0} autofocus onKeyDown={handleKeyDown}>
        <DialogBody>
          <div class="release-notes-feature">
            <div class="release-notes-copy" aria-live="polite">
              <h2>{feature()?.title ?? ""}</h2>
              <p>{feature()?.description ?? ""}</p>
            </div>
            <Show when={feature()?.media} keyed>
              {(media) => (
                <div class="release-notes-media">
                  <Show
                    when={media.type === "image"}
                    fallback={<video src={media.src} autoplay loop muted playsinline />}
                  >
                    <img
                      src={media.src}
                      alt={media.alt ?? feature()?.title ?? language.t("dialog.releaseNotes.media.alt")}
                    />
                  </Show>
                </div>
              )}
            </Show>
          </div>
        </DialogBody>
        <DialogFooter>
          <Show when={paged()}>
            <div class="release-notes-pages" aria-label={language.t("settings.general.row.releaseNotes.title")}>
              <For each={props.highlights}>
                {(item, i) => (
                  <ButtonV2
                    size="small"
                    variant={i() === index() ? "neutral" : "ghost"}
                    aria-label={item.title}
                    aria-current={i() === index() ? "step" : undefined}
                    onClick={() => setIndex(i())}
                  >
                    {i() + 1}
                  </ButtonV2>
                )}
              </For>
            </div>
          </Show>
          <ButtonV2 variant="ghost" onClick={handleDisable}>
            {language.t("dialog.releaseNotes.action.hideFuture")}
          </ButtonV2>
          <ButtonV2 onClick={isLast() ? handleClose : handleNext}>
            {language.t(isLast() ? "dialog.releaseNotes.action.getStarted" : "dialog.releaseNotes.action.next")}
          </ButtonV2>
        </DialogFooter>
      </div>
    </DialogV2>
  )
}
