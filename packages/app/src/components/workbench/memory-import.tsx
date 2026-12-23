import { For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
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
  const [state, set] = createStore({ folders: [] as string[], busy: false, error: "" })
  const folder = () => state.folders.at(-1) ?? ""
  const enter = (path: string) => set({ folders: [...state.folders, path], error: "" })
  const panel = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "workbench-memory-panel"],
    queryFn: async ({ signal }) => (await sdk.client.webMemory.list({}, { signal, throwOnError: true })).data,
    retry: false,
  }))
  const listing = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "workbench-memory-folder", folder()],
    enabled: !!folder(),
    queryFn: async ({ signal }) =>
      (await sdk.client.webMemory.browse({ path: folder() }, { signal, throwOnError: true })).data,
    retry: false,
  }))
  const open = async (path: string) => {
    if (state.busy) return
    set({ busy: true, error: "" })
    await sdk.client.webMemory.read({ path }, { signal: controller.signal, throwOnError: true }).then(
      (response) => {
        if (controller.signal.aborted) return
        const content = response.data.content
        const heading = content.match(/^\uFEFF?#[ \t]+([^\r\n]+)(?:\r?\n|$)/)
        const name =
          heading?.[1].trim() ?? content.match(/^#[ \t]+(.+)$/m)?.[1] ??
          path.split(/[\\/]/).at(-1)?.replace(/\.md$/i, "") ??
          t("newExperience")
        const body = heading ? content.slice(heading[0].length).replace(/^(?:\r?\n)+/, "") : content
        props.onSelect(name, body, path)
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
          when={folder()}
          fallback={
            <Show
              when={panel.isSuccess && panel.data.folders.length}
              fallback={<p>{panel.isSuccess ? t("memoryEmpty") : ""}</p>}
            >
              <For each={panel.isSuccess ? panel.data.folders : []}>
                {(entry) => <button type="button" title={entry.path} onClick={() => enter(entry.path)}>
                  <InterfaceIcon name="folder" />{entry.label}<InterfaceIcon name="chevron-right" size={14} />
                </button>}
              </For>
            </Show>
          }
        >
          <button type="button" disabled={state.busy} title={folder()} onClick={() => set({ folders: state.folders.slice(0, -1), error: "" })}>
            <InterfaceIcon name="chevron-left" />{t("back")}
          </button>
          <Show when={listing.isSuccess && !listing.data.entries.length}><p role="status">{t("empty")}</p></Show>
          <For each={listing.isSuccess ? listing.data.entries : []}>
            {(entry) => (
              <button
                type="button"
                title={entry.path}
                disabled={state.busy}
                onClick={() => (entry.type === "directory" ? enter(entry.path) : void open(entry.path))}
              >
                <InterfaceIcon name={entry.type === "directory" ? "folder" : "file-text"} />
                {entry.name}
                <Show when={entry.type === "directory"}><InterfaceIcon name="chevron-right" size={14} /></Show>
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}
