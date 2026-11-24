import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { useWorkbenchText } from "./workbench/copy"
import { WebLoading } from "./web-loading"

export function WebApplicationLoading(props: { library?: boolean }) {
  const language = useLanguage()
  const t = useWorkbenchText()
  return (
    <div class="web-application-loading" data-component="web-application-loading" aria-busy="true">
      <Show when={props.library}>
        <aside class="web-application-loading-sidebar">
          <h2>{t("library")}</h2>
        </aside>
      </Show>
      <div class="web-application-loading-status">
        <WebLoading />
        <span aria-hidden="true">{language.t("common.loading")}…</span>
      </div>
    </div>
  )
}
