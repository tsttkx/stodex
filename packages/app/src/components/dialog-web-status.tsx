import { WebLoading } from "@/components/web-loading"
import { createEffect, For, Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { WebCommandDialog } from "./web-command-dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import "./dialog-web-status.css"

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
  const zh = () => language.locale().startsWith("zh")
  const directory = () => zh() ? "工作目录" : "cwd"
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
          return [row(directory(), sdk.directory), row(t("web.status.session"), t("web.status.newSession"))]
        const result = await sdk.client.v2.session.get({ sessionID: props.sessionID }, options)
        const session = result.data.data
        return [
          row(t("web.status.sessionName"), session.title),
          row(zh() ? "会话 ID" : "Session ID", session.id),
          row(directory(), session.location.directory),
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
          ? Object.entries(result.data).map(([name, status]) => row(name, zh() ? t(`mcp.status.${status.status}`) : status.status))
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
        const type = result.data.installationType
        const prefix = type === "unknown" ? "" : zh() && type === "desktop" ? "桌面端" : type
        return [
          row(t("web.status.installation"), [prefix, result.data.installationPath].filter(Boolean).join(" · ")),
          row("Ripgrep", result.data.ripgrepStatus.working ? t("web.status.healthy") : t("web.status.unhealthy")),
          ...result.data.warnings.map((item) => zh() && item.issue === "Installation method detection did not finish within 5 seconds."
            ? row("未能确认安装来源", "检测安装方式超时，可检查系统路径中的包管理器。其他检测结果仍可查看。")
            : row(item.issue, item.fix)),
          ...result.data.pluginErrors.map((error) => row(t("status.popover.tab.plugins"), error)),
          ...result.data.agentParseErrors.map((item) => row(item.path, item.error)),
        ]
      }),
    ])
  })
  return (
    <WebCommandDialog title={t("web.status.title")} size="large">
      <div data-component="web-status">
        <Show when={props.selectedModel}>
          <dl data-slot="status-summary">
            <div data-slot="status-row">
              <dt>{t("web.status.selectedModel")}</dt>
              <dd>{props.selectedModel}</dd>
            </div>
          </dl>
        </Show>
        <For each={sections}>
          {(section) => (
            <section>
              <h3>{section.title}</h3>
              <Show when={section.loading}>
                <p>
                  <WebLoading fill />
                </p>
              </Show>
              <Show when={section.error}>
                <p role="alert">{section.error}</p>
              </Show>
              <dl>
                <For each={section.rows}>
                  {(item) => (
                    <div data-slot="status-row" data-long-label={item.label.length > 48 || undefined}>
                      <Show when={item.label}>
                        <dt>{item.label}</dt>
                      </Show>
                      <dd>{item.value}</dd>
                    </div>
                  )}
                </For>
              </dl>
            </section>
          )}
        </For>
        <p data-slot="status-note">{t("web.status.accountUnavailable")}</p>
      </div>
    </WebCommandDialog>
  )
}
