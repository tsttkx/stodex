import { WebLoading } from "@/components/web-loading"
import { lazy, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import WebFilePreview from "./web-file-preview"
import "./web-file-preview.css"

const WebFileEditor = lazy(() => import("./web-file-editor"))

export default function WebMarkdownFile(props: {
  path: string
  active: boolean
  preview?: boolean
  toolbar?: boolean
}) {
  const language = useLanguage()
  const [state, setState] = createStore({ preview: true })
  return (
    <section class="web-markdown-file" data-component="web-markdown-file">
      <Show when={props.toolbar !== false}>
        <div class="web-markdown-modes" role="group" aria-label={props.path}>
          <button type="button" aria-pressed={state.preview} onClick={() => setState("preview", true)}>
            {language.t("web.file.preview")}
          </button>
          <button type="button" aria-pressed={!state.preview} onClick={() => setState("preview", false)}>
            {language.t("web.file.source")}
          </button>
        </div>
      </Show>
      <div class="web-markdown-content">
        <Show
          when={props.preview ?? state.preview}
          fallback={
            <Suspense
              fallback={
                <div>
                  <WebLoading fill />
                </div>
              }
            >
              <WebFileEditor path={props.path} active={props.active} />
            </Suspense>
          }
        >
          <WebFilePreview path={props.path} />
        </Show>
      </div>
    </section>
  )
}
