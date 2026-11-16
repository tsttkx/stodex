import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { useDialogContext } from "@kobalte/core/dialog"
import { createStore } from "solid-js/store"
import type { StodexClient } from "@stodex-ai/sdk/v2/client"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useMcpToggle } from "@/context/mcp"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useQueryClient } from "@tanstack/solid-query"
import { Dialog } from "@stodex-ai/ui/dialog"
import { List } from "@stodex-ai/ui/list"
import { Switch } from "@stodex-ai/ui/switch"
import { useLanguage } from "@/context/language"
import {
  parseWebMcpArgs,
  readWebMcpState,
  runWebMcpAction,
  webMcpError,
  type WebMcpAction,
  type WebMcpState,
} from "@/utils/web-mcp-command"

const statusLabels = {
  connected: "mcp.status.connected",
  failed: "mcp.status.failed",
  needs_auth: "mcp.status.needs_auth",
  needs_client_registration: "mcp.status.needs_client_registration",
  disabled: "mcp.status.disabled",
} as const

export function DialogSelectMcp(props: {
  args?: string
  action?: WebMcpAction
  client?: StodexClient
  current?: () => boolean
  onChanged?: () => void | Promise<unknown>
}) {
  const web = isWebInterface(usePlatform())
  const legacy = web ? undefined : { sync: useSync(), toggle: useMcpToggle() }
  const sdk = props.client ? undefined : useSDK()()
  const client = props.client ?? sdk!.client
  const query = useQueryClient()
  const language = useLanguage()
  const lifetime = { active: true }
  const modal = useDialogContext()
  const controller = new AbortController()
  const current = () =>
    lifetime.active && (!props.current || (props.current() && modal.isOpen() && !controller.signal.aborted))
  const owner = props.current ? { current, signal: controller.signal } : undefined
  createEffect(() => {
    if (!props.current) return
    if (!props.current() || !modal.isOpen()) controller.abort()
    if (!props.current() && modal.isOpen()) modal.close()
  })
  onCleanup(() => {
    lifetime.active = false
    controller.abort()
  })
  const [state, setState] = createStore<WebMcpState & { loading: boolean; pending?: WebMcpAction }>({
    project: { pending: [], errors: [] },
    statuses: {},
    loading: web,
    pending: props.action ?? parseWebMcpArgs(props.args),
  })
  const apply = (next: WebMcpState) => {
    if (current()) setState({ ...next, message: next.message, error: next.error })
  }
  const run = async (action?: WebMcpAction) => {
    if (!current()) return
    setState({ loading: true, error: undefined, message: undefined })
    await (action ? runWebMcpAction(client, action, owner) : readWebMcpState(client, owner?.signal))
      .then((next) => {
        if (!current()) return
        apply(next)
        setState("pending", next.project.pending.length || next.project.errors.length ? action : undefined)
      })
      .catch((error: unknown) => {
        if (current()) setState("error", webMcpError(error))
      })
      .finally(async () => {
        if (!current()) return
        setState("loading", false)
        await Promise.resolve()
          .then(() => current() && props.onChanged?.())
          .catch((error: unknown) => {
            if (current()) setState("error", webMcpError(error))
          })
        if (current() && sdk)
          await Promise.all(
            ["mcp", "mcpResources"].map((key) =>
              query.invalidateQueries({ queryKey: [sdk.scope, sdk.directory, key] }),
            ),
          )
      })
  }
  onMount(() => {
    if (web) void run(state.pending)
  })
  const approve = async (name: string, choice: "yes" | "yes_all" | "no") => {
    if (!current() || state.loading) return
    setState({ loading: true, error: undefined })
    // A rejection must never be reversed by a pending `/mcp enable all` command.
    if (choice === "no") setState("pending", undefined)
    await client.mcp
      .approveProject({ name, choice }, { throwOnError: true, signal: owner?.signal })
      .then(() => run(state.pending))
      .catch((error: unknown) => {
        if (current()) setState({ loading: false, error: webMcpError(error) })
      })
  }

  const statuses = () => (legacy ? legacy.sync().data.mcp : state.statuses)
  const pending = () => state.loading || legacy?.toggle.isPending
  const items = createMemo(() =>
    Object.entries(statuses())
      .map(([name, status]) => ({ name, status: status.status }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  )

  const toggle = (name: string) => {
    if (!current() || pending()) return
    if (legacy) return legacy.toggle.mutate(name)
    const status = state.statuses[name]?.status
    if (!status) return
    void run({
      target: name,
      action:
        status === "connected"
          ? "disable"
          : status === "needs_auth"
            ? "authenticate"
            : status === "disabled"
              ? "enable"
              : "reconnect",
    })
  }

  const enabledCount = createMemo(() => items().filter((i) => i.status === "connected").length)
  const totalCount = createMemo(() => items().length)

  return (
    <Dialog
      title={language.t("dialog.mcp.title")}
      description={
        web && !totalCount() && (state.loading || state.error)
          ? undefined
          : language.t("dialog.mcp.description", { enabled: enabledCount(), total: totalCount() })
      }
    >
      <Show when={web}>
        <div class="px-5 py-2" data-component="web-mcp-command">
          <Show when={web}>
            <button type="button" disabled={state.loading} onClick={() => void run(state.pending)}>
              {language.t("common.refresh")}
            </button>
          </Show>
          <Show when={state.loading}>
            <p class="flex items-center gap-2 py-3">
              <WebLoading fill />
            </p>
          </Show>
          <Show when={state.error}>
            <p role="alert">{state.error}</p>
          </Show>
          <Show when={state.message}>
            <p role="status">{state.message}</p>
          </Show>
          <For each={state.project.errors}>
            {(error) => (
              <p role="alert">
                {error.path}: {error.message}
              </p>
            )}
          </For>
          <Show when={state.project.pending[0]}>
            {(approval) => (
              <section data-component="mcp-project-approval">
                <h3>New MCP server found in .mcp.json: {approval().name}</h3>
                <p>{approval().configPath}</p>
                <p>
                  MCP servers may execute code or access system resources. Tool calls follow your session permissions.
                </p>
                <div class="flex flex-col items-start gap-2 py-3">
                  <button
                    type="button"
                    disabled={state.loading}
                    onClick={() => void approve(approval().name, "yes_all")}
                  >
                    Use this and all future MCP servers in this project
                  </button>
                  <button type="button" disabled={state.loading} onClick={() => void approve(approval().name, "yes")}>
                    Use this MCP server
                  </button>
                  <button type="button" disabled={state.loading} onClick={() => void approve(approval().name, "no")}>
                    Continue without using this MCP server
                  </button>
                </div>
              </section>
            )}
          </Show>
        </div>
      </Show>
      <Show
        when={
          !state.project.pending.length &&
          !state.project.errors.length &&
          (!web || items().length > 0 || (!state.loading && !state.error))
        }
      >
        <List
          loadingMessage={<WebLoading />}
          class="px-3"
          search={{ placeholder: language.t("common.search.placeholder"), autofocus: true }}
          emptyMessage={language.t("dialog.mcp.empty")}
          key={(x) => x?.name ?? ""}
          items={items}
          filterKeys={["name", "status"]}
          sortBy={(a, b) => a.name.localeCompare(b.name)}
          onSelect={(x) => {
            if (!x || pending()) return
            toggle(x.name)
          }}
        >
          {(i) => {
            const mcpStatus = () => statuses()[i.name]
            const status = () => mcpStatus()?.status
            const statusLabel = () => {
              const key = status() ? statusLabels[status() as keyof typeof statusLabels] : undefined
              if (!key) return
              return language.t(key)
            }
            const error = () => {
              const s = mcpStatus()
              if (s?.status === "failed" || s?.status === "needs_client_registration") return s.error
            }
            const enabled = () => status() === "connected"
            return (
              <div class="w-full flex items-center justify-between gap-x-3">
                <div class="flex flex-col gap-0.5 min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="truncate">{i.name}</span>
                    <Show when={statusLabel()}>
                      <span class="text-11-regular text-text-weaker">{statusLabel()}</span>
                    </Show>
                  </div>
                  <Show when={error()}>
                    <span class="text-11-regular text-text-weaker truncate">{error()}</span>
                  </Show>
                </div>
                <div onClick={(e) => e.stopPropagation()}>
                  <Switch
                    hideLabel
                    checked={enabled()}
                    disabled={pending()}
                    onChange={() => {
                      if (pending()) return
                      toggle(i.name)
                    }}
                  >
                    {i.name}
                  </Switch>
                </div>
              </div>
            )
          }}
        </List>
      </Show>
    </Dialog>
  )
}
