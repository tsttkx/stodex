import { createMemo, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"

/** Shared by file previews and already validated tool media attachments. */
export function WebMediaPreview(props: { source: Blob | string; kind: "video" | "audio"; label: string; fallback: () => JSX.Element }) {
  const [state, setState] = createStore({ failed: "" })
  const url = createMemo(() => {
    if (typeof props.source === "string") return props.source
    const source = URL.createObjectURL(props.source)
    onCleanup(() => URL.revokeObjectURL(source))
    return source
  })
  return (
    <Show when={state.failed !== url() && url()} keyed fallback={props.fallback()}>
      {source => (
        <div class="web-file-preview-media" data-kind={props.kind} data-scrollable>
          <Dynamic component={props.kind} src={source} aria-label={props.label} controls preload="metadata"
            onError={() => setState("failed", source)} {...(props.kind === "video" ? { playsinline: true } : {})} />
        </div>
      )}
    </Show>
  )
}
