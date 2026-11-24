import { For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { WebLoading } from "../web-loading"
import { useWorkbenchText } from "./copy"

export default function MemoryImport(props: { onSelect: (title: string, content: string, source: string) => void }) {
  const sdk = useSDK()()
  const t = useWorkbenchText()
  const language = useLanguage()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [state, set] = createStore({ folder: "", busy: false, error: "" })
  const panel = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "workbench-memory-panel"],
    queryFn: async ({ signal }) => (await sdk.client.webMemory.list({}, { signal, throwOnError: true })).data,
    retry: false,
  }))
  const listing = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "workbench-memory-folder", state.folder],
    enabled: !!state.folder,
    queryFn: async ({ signal }) =>
      (await sdk.client.webMemory.browse({ path: state.folder }, { signal, throwOnError: true })).data,
    retry: false,
  }))
  const open = async (path: string) => {
    if (state.busy) return
    set({ busy: true, error: "" })
    await sdk.client.webMemory.read({ path }, { signal: controller.signal, throwOnError: true }).then(
      (response) => {
        if (controller.signal.aborted) return
        const name =
          response.data.content.match(/^#\s+(.+)$/m)?.[1] ??
          path.split(/[\\/]/).at(-1)?.replace(/\.md$/i, "") ??
          t("newExperience")
        props.onSelect(name, response.data.content, path)
      },
      (error: unknown) => {
        if (!controller.signal.aborted) set("error", formatServerError(error, language.t))
      },
    )
    set("busy", false)
  }
  return (
    <div class="wb-memory-import">
      <p>{t("selectMemory")}</p>
      <Show when={state.error || panel.error || listing.error}>
        <p role="alert">{state.error || formatServerError(panel.error || listing.error, language.t)}</p>
      </Show>
      <Show when={panel.isLoading || listing.isFetching || state.busy}>
        <WebLoading />
      </Show>
      <div class="wb-file-options">
        <Show
          when={state.folder}
          fallback={
            <Show
              when={panel.isSuccess && panel.data.folders.length}
              fallback={<p>{panel.isSuccess ? t("memoryEmpty") : ""}</p>}
            >
              <For each={panel.isSuccess ? panel.data.folders : []}>
                {(folder) => <button onClick={() => set("folder", folder.path)}>{folder.label} →</button>}
              </For>
            </Show>
          }
        >
          <button onClick={() => set("folder", "")}>← {t("back")}</button>
          <For each={listing.isSuccess ? listing.data.entries : []}>
            {(entry) => (
              <button
                disabled={state.busy}
                onClick={() => (entry.type === "directory" ? set("folder", entry.path) : void open(entry.path))}
              >
                {entry.name}
                {entry.type === "directory" ? " →" : ""}
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}
