import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { formatServerError } from "@/utils/server-errors"
import { downloadWebFile } from "../web-file-actions"
import { useWorkflowText } from "./workflow-copy"
import { WorkflowIcon } from "./workflow-nodes"
import { downloadWorkflowMedia, requestWorkflowMedia, workflowPreviewURL, type mediaResults, type WorkflowMedia } from "./workflow-media"
import "./workflow-media-gallery.css"

export function WorkflowMediaGallery(props: { result: ReturnType<typeof mediaResults>; directory: string }) {
  const w = useWorkflowText()
  return <>
    <div class="wb-media-results"><For each={[...props.result.files.keys()]}>{path =>
      <MediaPreview asset={props.result.files.get(path)!} directory={props.directory} />
    }</For></div>
    <For each={props.result.failures}>{error => <p class="wb-minimax-error" role="status">{w("imageField")} {error.index + 1} · {error.message}</p>}</For>
  </>
}

function MediaPreview(props: { asset: WorkflowMedia; directory: string }) {
  const server = useServerSDK()
  const w = useWorkflowText()
  const language = useLanguage()
  const [source, setSource] = createSignal("")
  const [error, setError] = createSignal("")
  const [attempt, retry] = createSignal(0)
  const [download, setDownload] = createStore({ busy: false, error: "" })
  let mediaSignal: AbortSignal | undefined
  const previewKey = createMemo(() => JSON.stringify([server().scope, server().url, props.directory, props.asset.path, props.asset.name, attempt()]))
  createEffect(on(previewKey, () => {
    const controller = new AbortController()
    mediaSignal = controller.signal
    onCleanup(() => controller.abort())
    const http = server().server.http
    setSource("")
    setError("")
    setDownload({ busy: false, error: "" })
    void requestWorkflowMedia(http, props.directory, props.asset, controller.signal).then(data => {
      if (controller.signal.aborted) return
      const url = workflowPreviewURL(http.url, data)
      if (!url) throw new Error(w("invalidMedia"))
      setSource(url)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(formatServerError(cause, language.t))
    })
  }))
  async function save() {
    const signal = mediaSignal
    if (!signal || signal.aborted || download.busy) return
    const asset = props.asset
    setDownload({ busy: true, error: "" })
    try {
      const blob = await downloadWorkflowMedia(server().server.http, props.directory, asset, signal)
      if (!signal.aborted) downloadWebFile(blob, asset.name)
    } catch (cause) {
      if (!signal.aborted) setDownload("error", formatServerError(cause, language.t))
    } finally {
      if (!signal.aborted) setDownload("busy", false)
    }
  }
  return <figure class="wb-media-preview" data-media={props.asset.kind}>
    <div class="wb-media-stage">
      <Show when={source() && !error()} fallback={<div class="wb-media-preview-status">
        <p role="status">{error() || w("loadingMedia")}</p>
        <Show when={error()}><button type="button" onClick={() => retry(n => n + 1)}>{w("retryMedia")}</button></Show>
      </div>}>
        <Show when={props.asset.kind === "image"} fallback={
          <Show when={props.asset.kind === "audio"} fallback={<video src={source()} controls preload="metadata" playsinline aria-label={props.asset.name} onError={() => setError(w("previewFailed"))} />}>
            <audio src={source()} controls preload="metadata" aria-label={props.asset.name} onError={() => setError(w("previewFailed"))} />
          </Show>
        }>
          <img src={source()} alt={props.asset.name} loading="lazy" onError={() => setError(w("previewFailed"))} />
        </Show>
      </Show>
    </div>
    <figcaption>
      <WorkflowIcon name={props.asset.kind === "image" ? "image-generation" : "video-generation"} />
      <span title={props.asset.path}>{props.asset.name}</span>
      <button type="button" aria-label={w("downloadMedia") + " · " + props.asset.name} title={w("downloadMedia")}
        disabled={download.busy} aria-busy={download.busy} onClick={() => void save()}><WorkflowIcon name="download" /></button>
    </figcaption>
    <Show when={download.error}><p class="wb-media-preview-status" role="alert">{download.error}</p></Show>
  </figure>
}
