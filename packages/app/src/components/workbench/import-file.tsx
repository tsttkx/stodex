import { createEffect, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { useSDK } from "@/context/sdk"
import { WebLoading } from "../web-loading"
import { useWorkbenchText } from "./copy"

export default function ImportFile(props: { onSelect: (path: string) => void }) {
  const sdk = useSDK()()
  const t = useWorkbenchText()
  const [state, set] = createStore({ query: "", search: "" })
  let input!: HTMLInputElement
  createEffect(() => {
    const value = state.query.trim()
    const timer = setTimeout(() => set("search", value), 180)
    onCleanup(() => clearTimeout(timer))
  })
  const query = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "workbench-find-file", state.search],
    enabled: state.search.length > 0,
    queryFn: async ({ signal }) =>
      (await sdk.client.find.files({ query: state.search, dirs: "false", limit: 40 }, { signal, throwOnError: true }))
        .data,
    retry: false,
  }))
  onMount(() => input.focus({ preventScroll: true }))
  return (
    <div class="wb-import-file">
      <label>
        {t("path")}
        <input
          ref={input}
          type="search"
          aria-label={t("searchFile")}
          placeholder={t("searchFile")}
          value={state.query}
          onInput={(event) => set("query", event.currentTarget.value)}
        />
      </label>
      <Show when={query.isFetching}>
        <WebLoading />
      </Show>
      <Show when={query.isError}>
        <p role="alert">{t("versionError")}</p>
        <button onClick={() => void query.refetch()}>{t("retry")}</button>
      </Show>
      <div class="wb-file-options">
        <For each={query.isSuccess ? query.data : []}>
          {(path) => <button onClick={() => props.onSelect(path)}>{path}</button>}
        </For>
      </div>
    </div>
  )
}
