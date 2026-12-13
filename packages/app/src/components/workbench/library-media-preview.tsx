import { createResource, Match, Show, Switch } from "solid-js"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { previewMediaMime } from "@/utils/web-file-link"
import { WebLoading } from "../web-loading"
import { WebMediaPreview } from "../web-media-preview"
import { useWorkbenchText } from "./copy"
import { workflowPreviewURL } from "./workflow-media"
import "../web-file-preview.css"

export function createLibraryMediaPreview(path: () => string) {
  const sdk = useSDK()
  // Media stays on the byte-range route instead of entering the full-file content cache.
  const [data, { refetch }] = createResource(() => previewMediaMime(path()) ? [sdk().scope, sdk().directory, path()] as const : false,
    async ([, , path]) => {
      const { data } = await sdk().client.workbench.libraryPreview({ path }, { throwOnError: true })
      const url = workflowPreviewURL(sdk().url, data)
      if (!url) throw new Error("Invalid library preview URL")
      return { url, bytes: data.bytes }
    })
  return { data, reload: refetch }
}

export function LibraryMediaPreview(props: {
  preview: ReturnType<typeof createLibraryMediaPreview>
  path: string
  title: string
  onDownload: () => void
  onOpen?: () => void
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const unavailable = () => (
    <div class="web-file-preview-notice" role="alert">
      <p>{props.preview.data.error ? t("libraryPreviewRequestFailed") : t("libraryMediaUnavailable")}</p>
      <button type="button" onClick={() => void props.preview.reload()}>{t("retry")}</button>
      <Show when={props.onOpen}><button type="button" onClick={() => props.onOpen?.()}>{language.t("web.fileCard.openWith")}</button></Show>
      <button type="button" onClick={props.onDownload}>{language.t("web.fileCard.download")}</button>
    </div>
  )
  return (
    <div class="web-file-preview">
      <Switch fallback={<WebLoading fill />}>
        <Match when={props.preview.data.loading}><WebLoading fill /></Match>
        <Match when={props.preview.data.error}>{unavailable()}</Match>
        <Match when={props.preview.data.state === "ready"}>
          <WebMediaPreview source={props.preview.data()!.url} kind={previewMediaMime(props.path)?.startsWith("video/") ? "video" : "audio"}
            label={props.title} fallback={unavailable} />
        </Match>
      </Switch>
    </div>
  )
}
