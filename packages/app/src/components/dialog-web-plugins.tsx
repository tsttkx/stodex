import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"
import { formatServerError } from "@/utils/server-errors"
import "./dialog-web-plugins.css"

type PluginData = NonNullable<Awaited<ReturnType<DirectorySDK["client"]["plugin"]["list"]>>["data"]>
type PluginEntry = PluginData["entries"][number]
type Tab = "discover" | "installed" | "marketplaces" | "errors"

// CCB PluginSettings tabs and Installed -> detail navigation, adapted to the
// existing Stodex installer/config origins.
export function DialogWebPlugins(props: {
  sdk: DirectorySDK
  sync: ServerSync
  initialTab?: Tab
  current: () => boolean
}) {
  const sdk = props.sdk
  const sync = props.sync
  const language = useLanguage()
  const command = useCommand()
  const modal = useDialogContext()
  const controller = new AbortController()
  const options = { throwOnError: true as const, signal: controller.signal }
  const current = () => !controller.signal.aborted && props.current() && modal.isOpen()
  createEffect(() => {
    if (!props.current() || !modal.isOpen()) controller.abort()
    if (!props.current() && modal.isOpen()) modal.close()
  })
  onCleanup(() => {
    controller.abort()
  })
  const [state, setState] = createStore({
    data: undefined as PluginData | undefined,
    tab: props.initialTab ?? ("discover" as Tab),
    page: "list" as "list" | "detail" | "install",
    selected: undefined as PluginEntry | undefined,
    loading: true,
    pending: false,
    error: "",
    result: "",
    query: "",
    spec: "",
    scope: "project" as "project" | "global",
    force: false,
  })
  let content: HTMLDivElement | undefined
  createEffect(() => {
    state.page
    state.tab
    queueMicrotask(() => {
      if (current())
        (
          content?.querySelector<HTMLElement>("[autofocus], input, button:not(:disabled):not([role=tab])") ?? content
        )?.focus()
    })
  })
  const errorText = (error: unknown) =>
    error && typeof error === "object" && "message" in error && typeof error.message === "string"
      ? error.message
      : formatServerError(error)
  const read = async () => {
    if (!current()) return
    const response = await sdk.client.plugin.list({}, options)
    if (current()) setState("data", reconcile(response.data))
  }
  const reload = async () => {
    if (!current() || (state.loading && state.data) || state.pending) return
    setState({ loading: true, error: "" })
    await read()
      .catch((error: unknown) => {
        if (current()) setState("error", errorText(error))
      })
      .finally(() => {
        if (current()) setState("loading", false)
      })
  }
  onMount(() => void reload())
  const displayed = createMemo(() =>
    (state.data?.entries ?? []).filter((entry) =>
      `${entry.spec} ${entry.source} ${entry.scope} ${entry.kind}`
        .toLocaleLowerCase()
        .includes(state.query.trim().toLocaleLowerCase()),
    ),
  )
  const back = () => {
    if (state.page === "list") return modal.close()
    setState({ page: "list", selected: undefined, error: "" })
  }
  const change = async (action: "install" | "uninstall" | "reload") => {
    if (!current() || state.pending) return
    const selected = state.selected
    const input = { spec: state.spec.trim(), scope: state.scope, force: state.force }
    if ((action === "install" && !input.spec) || (action === "uninstall" && !selected?.editable)) return
    setState({ pending: true, error: "", result: "" })
    await (async () => {
      if (action === "install") {
        const response = await sdk.client.plugin.install(input, options)
        if (current()) setState("result", response.data.items.map((item) => `${item.mode}: ${item.file}`).join("\n"))
      }
      if (action === "uninstall" && selected)
        await sdk.client.plugin.uninstall({ spec: selected.spec, source: selected.source }, options)
      if (action === "reload") {
        await sdk.client.config.reloadPlugins({}, options)
        if (!current()) return
        const [commands, agents] = await Promise.all([
          sdk.client.command.list({}, options),
          sdk.client.app.agents({}, options),
        ])
        if (!current()) return
        const [, setDirectory] = sync.child(sdk.directory)
        setDirectory("command", reconcile(commands.data))
        setDirectory("agent", reconcile(agents.data))
      }
      await read()
      if (current()) setState({ page: "list", selected: undefined, tab: action === "reload" ? state.tab : "installed" })
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", errorText(error))
      })
      .finally(() => {
        if (current()) setState("pending", false)
      })
  }
  return (
    <Dialog title={language.t("web.plugins.title")}>
      <div
        ref={content}
        tabindex={-1}
        class="web-plugins"
        data-component="web-plugins"
        data-kb-top-layer
        onKeyDown={(event) => {
          if (event.isComposing) return
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            back()
          }
        }}
      >
        <p class="web-plugins-directory" title={sdk.directory}>
          {sdk.directory}
        </p>
        <div role="tablist" aria-label={language.t("web.plugins.title")}>
          <For each={["discover", "installed", "marketplaces", "errors"] as const}>
            {(tab) => (
              <button
                role="tab"
                aria-selected={state.tab === tab}
                disabled={state.pending}
                onClick={() => setState({ tab, page: "list", selected: undefined, query: "", error: "", result: "" })}
              >
                {language.t(`web.plugins.${tab}`)}
                <Show when={tab === "errors" && state.data?.errors.length}> ({state.data?.errors.length})</Show>
              </button>
            )}
          </For>
        </div>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={state.result}>
          <pre role="status">{state.result}</pre>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.page === "list"}>
          <Show when={state.tab === "discover" || state.tab === "marketplaces"}>
            <button type="button" onClick={() => { modal.close(); command.trigger("web.activity.plugins") }}>
              {language.t("web.market.title")}
            </button>
          </Show>
          <Show when={state.tab === "installed"}>
            <input
              aria-label={language.t("web.plugins.search")}
              placeholder={language.t("web.plugins.search")}
              value={state.query}
              onInput={(event) => setState("query", event.currentTarget.value)}
            />
            <div class="web-plugins-list">
              <For each={displayed()}>
                {(entry) => (
                  <button
                    class="web-plugin-row"
                    data-plugin-spec={entry.spec}
                    data-plugin-source={entry.source}
                    onClick={() => setState({ page: "detail", selected: entry, error: "", result: "" })}
                  >
                    <strong>{entry.spec}</strong>
                    <span>
                      {language.t(`web.plugins.${entry.scope}`)} · {entry.kind}
                    </span>
                    <span class="web-plugin-source">{entry.source}</span>
                  </button>
                )}
              </For>
              <Show when={!state.loading && !displayed().length}>
                <p>{language.t("web.plugins.empty")}</p>
              </Show>
            </div>
          </Show>
          <Show when={state.tab === "errors"}>
            <For each={state.data?.errors}>{(error) => <pre>{error}</pre>}</For>
            <Show when={!state.loading && !state.data?.errors.length}>
              <p>{language.t("web.plugins.noErrors")}</p>
            </Show>
          </Show>
          <div class="web-plugins-actions">
            <Show when={state.tab === "discover" || state.tab === "installed"}>
              <button disabled={state.pending} onClick={() => setState({ page: "install", error: "", result: "" })}>
                {language.t("web.plugins.install")}
              </button>
            </Show>
            <button disabled={state.loading || state.pending} onClick={() => void reload()}>
              {language.t("common.refresh")}
            </button>
            <button disabled={state.loading || state.pending} onClick={() => void change("reload")}>
              {language.t("web.plugins.reload")}
            </button>
          </div>
        </Show>
        <Show when={state.page === "detail" && state.selected}>
          {(entry) => (
            <div class="web-plugins-detail">
              <strong>{entry().spec}</strong>
              <p>
                {language.t(`web.plugins.${entry().scope}`)} · {entry().kind}
              </p>
              <p class="web-plugin-source">{entry().source}</p>
              <Show when={entry().options}>
                <pre>{JSON.stringify(entry().options, null, 2)}</pre>
              </Show>
              <p>{language.t("web.plugins.noToggle")}</p>
              <Show when={!entry().editable}>
                <p>{language.t("web.plugins.readonly")}</p>
              </Show>
              <Show when={entry().editable}>
                <button
                  disabled={state.pending}
                  data-action="plugin-uninstall"
                  onClick={() => void change("uninstall")}
                >
                  {language.t("web.plugins.uninstall")}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={state.page === "install"}>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void change("install")
            }}
          >
            <label for="web-plugin-spec">{language.t("web.plugins.spec")}</label>
            <input
              id="web-plugin-spec"
              required
              disabled={state.pending}
              value={state.spec}
              onInput={(event) => setState("spec", event.currentTarget.value)}
            />
            <label for="web-plugin-scope">{language.t("web.plugins.scope")}</label>
            <select
              id="web-plugin-scope"
              disabled={state.pending}
              value={state.scope}
              onChange={(event) => setState("scope", event.currentTarget.value as "project" | "global")}
            >
              <option value="project">{language.t("web.plugins.project")}</option>
              <option value="global">{language.t("web.plugins.global")}</option>
            </select>
            <label class="web-plugins-checkbox">
              <input
                type="checkbox"
                disabled={state.pending}
                checked={state.force}
                onChange={(event) => setState("force", event.currentTarget.checked)}
              />
              {language.t("web.plugins.force")}
            </label>
            <button type="submit" disabled={state.pending || !state.spec.trim()}>
              {language.t("web.plugins.install")}
            </button>
          </form>
        </Show>
        <Show when={state.pending}>
          <p role="status">{language.t("web.plugins.working")}</p>
        </Show>
        <Show when={state.page !== "list"}>
          <button onClick={back}>{language.t("web.permissions.back")}</button>
        </Show>
      </div>
    </Dialog>
  )
}
