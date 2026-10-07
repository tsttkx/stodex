import { createEffect, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"

export function DialogWebInsights(props: { sdk: DirectorySDK; sessionID: string; current: () => boolean }) {
  const dialog = useDialog()
  const modal = useDialogContext()
  const language = useLanguage()
  const [state, setState] = createStore({
    busy: true,
    error: "",
    id: "",
    html: "",
    downloading: false,
    failed: "generate",
  })
  const frame = { current: undefined as HTMLIFrameElement | undefined }
  const channel = crypto.randomUUID()
  const controller = new AbortController()
  const options = { signal: controller.signal, throwOnError: true as const }
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (!props.current()) dialog.close()
    if (!modal.isOpen()) controller.abort()
  })
  const current = () => !controller.signal.aborted && modal.isOpen() && props.current()
  const fail = (error: unknown) => {
    if (current())
      setState(
        "error",
        typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
          ? error.message
          : formatServerError(error, language.t),
      )
  }
  const generate = async () => {
    if (!current()) return
    setState({ busy: true, error: "", failed: "generate" })
    await props.sdk.client.webInsights
      .generate({ sessionID: props.sessionID }, options)
      .then((result) => {
        if (current()) setState({ id: result.data.id, html: result.data.html })
      }, fail)
      .finally(() => {
        if (current()) setState("busy", false)
      })
  }
  const download = async () => {
    if (!current() || !state.id || state.downloading) return
    setState({ downloading: true, error: "", failed: "download" })
    await props.sdk.client.webInsights
      .report({ sessionID: props.sessionID, reportID: state.id }, options)
      .then((result) => {
        if (!current()) return
        const url = URL.createObjectURL(new Blob([result.data.html], { type: "text/html;charset=utf-8" }))
        const link = document.createElement("a")
        link.href = url
        link.download = `stodex-insights-${result.data.id}.html`
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 0)
      }, fail)
      .finally(() => {
        if (current()) setState("downloading", false)
      })
  }
  const copy = (event: MessageEvent) => {
    if (!current() || event.source !== frame.current?.contentWindow) return
    const data: unknown = event.data
    if (
      !data ||
      typeof data !== "object" ||
      !("channel" in data) ||
      data.channel !== channel ||
      !("type" in data) ||
      data.type !== "stodex-insights-copy" ||
      !("text" in data) ||
      typeof data.text !== "string" ||
      !("id" in data) ||
      typeof data.id !== "number"
    )
      return
    const target = frame.current?.contentWindow
    void navigator.clipboard.writeText(data.text).then(
      () => {
        if (current()) target?.postMessage({ channel, id: data.id, type: "stodex-insights-copied" }, "*")
      },
      (error: unknown) => {
        if (current()) {
          setState("failed", "copy")
          fail(error)
          target?.postMessage({ channel, id: data.id, type: "stodex-insights-copied", error: "Copy failed" }, "*")
        }
      },
    )
  }
  // Only the embedded report gets this bridge; downloaded HTML keeps its original clipboard behavior.
  const embedded = () => {
    const bridge = `<script>(()=>{const channel=${JSON.stringify(channel)};let id=0;const pending=new Map();window.stodexInsightsCopy=text=>new Promise((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});parent.postMessage({type:"stodex-insights-copy",channel,id:key,text},"*")});addEventListener("message",event=>{if(event.source!==parent||event.data?.channel!==channel||event.data?.type!=="stodex-insights-copied")return;const request=pending.get(event.data.id);if(!request)return;pending.delete(event.data.id);event.data.error?request.reject(new Error(event.data.error)):request.resolve()})})();</script>`
    return state.html
      .replace(/<head(?:\s[^>]*)?>/i, (head) => head + bridge)
      .replaceAll("navigator.clipboard.writeText(", "window.stodexInsightsCopy(")
  }
  onMount(() => window.addEventListener("message", copy))
  onCleanup(() => window.removeEventListener("message", copy))
  onMount(() => void generate())
  return (
    <Dialog title="Stodex Insights" size="large">
      <div data-component="web-insights" class="flex min-h-0 flex-1 flex-col gap-3 px-5 pb-5">
        <Show when={state.busy}>
          <p role="status">Analyzing your sessions...</p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <Show when={state.failed !== "copy"}>
            <Button
              disabled={state.busy || state.downloading}
              onClick={() => void (state.failed === "download" ? download() : generate())}
            >
              {state.failed === "download" ? "Retry download" : "Retry"}
            </Button>
          </Show>
        </Show>
        <Show when={state.html}>
          <p>Your shareable insights report is ready.</p>
          <iframe
            ref={(element) => {
              frame.current = element
            }}
            title="Stodex session insights report"
            sandbox="allow-scripts"
            srcdoc={embedded()}
            class="h-[60vh] w-full border-0"
          />
          <Button disabled={state.downloading} onClick={() => void download()}>
            Download report
          </Button>
        </Show>
      </div>
    </Dialog>
  )
}
