import { WebLoading } from "@/components/web-loading"
import { createEffect, For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"

type Section = { title: string; rows: { label: string; value: string }[]; loading: boolean; error?: string }

// CCB Status properties backed by the captured directory/server, never the global server selector.
export function DialogWebStatus(props: {
  sdk: DirectorySDK
  sessionID?: string
  selectedModel?: string
  current: () => boolean
}) {
  const sdk = props.sdk
  const language = useLanguage()
  const t = language.t
  const controller = new AbortController()
  const modal = useDialogContext()
  const current = () => !controller.signal.aborted && props.current() && modal.isOpen()
  createEffect(() => {
    if (!props.current() || !modal.isOpen()) controller.abort()
    if (!props.current() && modal.isOpen()) modal.close()
  })
  onCleanup(() => controller.abort())
  const [sections, setSections] = createStore<Section[]>([
    { title: t("web.status.server"), rows: [], loading: true },
    { title: t("web.status.session"), rows: [], loading: true },
    { title: t("web.status.providers"), rows: [], loading: true },
    { title: "MCP", rows: [], loading: true },
    { title: "LSP", rows: [], loading: true },
    { title: t("status.popover.tab.plugins"), rows: [], loading: true },
    { title: t("web.status.diagnostics"), rows: [], loading: true },
  ])
  const options = { signal: controller.signal, throwOnError: true as const }
  const row = (label: string, value: string) => ({ label, value })
  const none = () => [row("", t("web.status.none"))]
  const read = async (index: number, request: () => Promise<Section["rows"]>) => {
    if (!current()) return
    await request().then(
      (rows) => {
        if (current()) setSections(index, { rows, loading: false })
      },
      (error: unknown) => {
        if (current())
          setSections(index, {
            loading: false,
            error: error instanceof Error ? error.message : t("common.requestFailed"),
          })
      },
    )
  }
  onMount(() => {
    void Promise.allSettled([
      read(0, async () => {
        const result = await sdk.client.global.health(options)
        return [
          row(t("web.status.version"), result.data.version),
          row(t("web.status.health"), result.data.healthy ? t("web.status.healthy") : t("web.status.unhealthy")),
        ]
      }),
      read(1, async () => {
        if (!props.sessionID)
          return [row("cwd", sdk.directory), row(t("web.status.session"), t("web.status.newSession"))]
        const result = await sdk.client.v2.session.get({ sessionID: props.sessionID }, options)
        const session = result.data.data
        return [
          row(t("web.status.sessionName"), session.title),
          row("Session ID", session.id),
          row("cwd", session.location.directory),
          row(
            t("web.status.sessionModel"),
            session.model ? `${session.model.providerID}/${session.model.id}` : t("web.status.notSelected"),
          ),
        ]
      }),
      read(2, async () => {
        const result = await sdk.client.provider.list({}, options)
        return result.data.connected.length
          ? result.data.connected.map((id) =>
              row(result.data.all.find((provider) => provider.id === id)?.name ?? id, t("web.status.configured")),
            )
          : none()
      }),
      read(3, async () => {
        const result = await sdk.client.mcp.status({}, options)
        return Object.keys(result.data).length
          ? Object.entries(result.data).map(([name, status]) => row(name, status.status))
          : none()
      }),
      read(4, async () => {
        const result = await sdk.client.lsp.status({}, options)
        return result.data.length ? result.data.map((item) => row(item.name || item.id, item.status)) : none()
      }),
      read(5, async () => {
        const result = await sdk.client.config.get({}, options)
        return result.data.plugin?.length
          ? result.data.plugin.map((item) => row(typeof item === "string" ? item : item[0], t("web.status.configured")))
          : none()
      }),
      read(6, async () => {
        const result = await sdk.client.config.doctor({}, options)
        return [
          row(t("web.status.installation"), `${result.data.installationType}: ${result.data.installationPath}`),
          row("Ripgrep", result.data.ripgrepStatus.working ? t("web.status.healthy") : t("web.status.unhealthy")),
          ...result.data.warnings.map((item) => row(item.issue, item.fix)),
          ...result.data.pluginErrors.map((error) => row(t("status.popover.tab.plugins"), error)),
          ...result.data.agentParseErrors.map((item) => row(item.path, item.error)),
        ]
      }),
    ])
  })
  return (
    <Dialog title={t("web.status.title")}>
      <div class="max-h-[70vh] overflow-y-auto p-5 space-y-5 text-14-regular" data-component="web-status">
        <Show when={props.selectedModel}>
          <p>
            {t("web.status.selectedModel")}: {props.selectedModel}
          </p>
        </Show>
        <For each={sections}>
          {(section) => (
            <section>
              <h3 class="font-medium mb-2">{section.title}</h3>
              <Show when={section.loading}>
                <p>
                  <WebLoading fill />
                </p>
              </Show>
              <Show when={section.error}>
                <p role="alert">{section.error}</p>
              </Show>
              <dl class="space-y-1">
                <For each={section.rows}>
                  {(item) => (
                    <div class="flex flex-wrap gap-x-2 break-words">
                      <Show when={item.label}>
                        <dt class="font-medium">{item.label}:</dt>
                      </Show>
                      <dd class="min-w-0 whitespace-pre-wrap">{item.value}</dd>
                    </div>
                  )}
                </For>
              </dl>
            </section>
          )}
        </For>
        <p class="text-text-weak">{t("web.status.accountUnavailable")}</p>
      </div>
    </Dialog>
  )
}
