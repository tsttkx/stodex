import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, createResource, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useSearchParams } from "@solidjs/router"
import type { SkillMode } from "@stodex-ai/sdk/v2"
import type { StodexClient } from "@stodex-ai/sdk/v2/client"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { Switch } from "@stodex-ai/ui/v2/switch-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync, type ServerSync } from "@/context/server-sync"
import { useTabs } from "@/context/tabs"
import { useLanguage } from "@/context/language"
import { runWebMcpAction, type WebMcpAction } from "@/utils/web-mcp-command"
import { showToast } from "@/utils/toast"
import { SettingsRowV2 } from "./parts/row"
import { SettingsListV2 } from "./parts/list"
import { SettingsSkills } from "./skills"

export type WebCapabilityScope = { directory: string; client: StodexClient; sync: ServerSync; scope?: "project" | "global"; current?: () => boolean }

export function SettingsCapabilities(props: {
  kind: "skills" | "mcp" | "computer-control"
  sessionID?: string
  projectDirectory?: string
  capabilityScope?: WebCapabilityScope
  onClose?: () => void
}) {
  const sdk = useServerSDK()
  const sync = useServerSync()
  const tabs = useTabs()
  const language = useLanguage()
  const dialog = useDialog()
  const modal = useDialogContext()
  const [search] = useSearchParams<{ draftId?: string }>()
  const [state, setState] = createStore({ pending: [] as string[], requestedDesktop: undefined as boolean | undefined })
  const lifetime = { alive: true }
  const controller = new AbortController()
  const options = { signal: controller.signal }
  const current = () =>
    lifetime.alive &&
    !controller.signal.aborted &&
    props.capabilityScope?.current?.() !== false &&
    (!props.capabilityScope?.current || modal.isOpen())
  createEffect(() => {
    if (props.capabilityScope?.current && (!props.capabilityScope.current() || !modal.isOpen())) controller.abort()
  })
  onCleanup(() => {
    lifetime.alive = false
    controller.abort()
  })
  const directory = createMemo(() => {
    if (props.capabilityScope) return props.capabilityScope.directory
    if (props.projectDirectory) return props.projectDirectory
    if (props.sessionID) return sync().session.get(props.sessionID)?.directory
    const draft = tabs.store.find((tab) => tab.type === "draft" && tab.draftID === search.draftId)
    return draft?.type === "draft" ? draft.directory : undefined
  })
  const client = createMemo(() =>
    props.capabilityScope
      ? props.capabilityScope.client
      : sdk().createClient({ directory: directory(), throwOnError: true }),
  )
  createEffect(() => {
    client()
    setState({ pending: [], requestedDesktop: undefined })
  })
  const capabilityScope = createMemo<WebCapabilityScope | undefined>(() => {
    const current = directory()
    if (props.kind !== "skills" || !current) return
    return props.capabilityScope ?? { client: client(), directory: current, sync: sync() }
  })
  const [skills, skillActions] = createResource(capabilityScope, async (current) => {
    const [skills, paths] = await Promise.all([
      current.client.v2.skill.list({ location: { directory: current.directory } }, options),
      current.client.path.get({}, options),
    ])
    if (!paths.data) throw new Error(language.t("common.requestFailed"))
    return { items: skills.data?.data ?? [], paths: paths.data }
  })
  const setSkillMode = async (name: string, mode: SkillMode) => {
    if (!current()) return
    const owner = capabilityScope()
    if (!owner) throw new Error(language.t("web.skills.chooseDirectory"))
    const response = await owner.client.v2.skill.updateMode(
      { location: { directory: owner.directory }, name, mode, scope: owner.scope ?? "project" },
      options,
    )
    if (!current() || capabilityScope() !== owner) return
    const confirmed = response.data
    if (!confirmed) throw new Error(language.t("common.requestFailed"))
    // The backend returns effective modes, including skill-frontmatter restrictions.
    skillActions.mutate((current) => current && { ...current, items: confirmed.data })
    const commands = await owner.client.command.list({}, options)
    if (!current() || capabilityScope() !== owner) return
    owner.sync.child(owner.directory)[1]("command", commands.data ?? [])
  }
  const [mcp, mcpActions] = createResource(
    () => props.kind !== "skills" && (props.kind === "mcp" || !!directory()) && client(),
    async (current) => {
      const response = await current.mcp.status({}, options)
      return response.data ?? {}
    },
  )
  const resource = () => (props.kind === "skills" ? skills : mcp)
  const refresh = () => (props.kind === "skills" ? skillActions.refetch() : mcpActions.refetch())
  const toggle = async (name: string, requested?: "enable" | "disable") => {
    const status = mcp()?.[name]
    if (!current() || !directory() || !status || state.pending.includes(name)) return
    const owner = client()
    const action: WebMcpAction = {
      action: requested ?? (
        status.status === "connected"
          ? "disable"
          : status.status === "needs_auth"
            ? "authenticate"
            : status.status === "disabled"
              ? "enable"
              : "reconnect"),
      target: name,
    }
    const refreshOwner = async () => {
      if (current() && client() === owner) await mcpActions.refetch()
    }
    setState("pending", (items) => [...items, name])
    if (props.kind === "computer-control") setState("requestedDesktop", requested === "enable")
    await runWebMcpAction(owner, action, props.capabilityScope?.current ? { ...options, current } : undefined)
      .then(async (result) => {
        if (!current() || client() !== owner) return
        if (result.project.pending.length || result.project.errors.length) {
          const { DialogSelectMcp } = await import("@/components/dialog-select-mcp")
          if (current() && client() === owner)
            dialog.show(() => (
              <DialogSelectMcp
                client={owner}
                current={props.capabilityScope?.current}
                action={action}
                onChanged={refreshOwner}
              />
            ))
          return
        }
        if (props.kind === "computer-control") mcpActions.mutate(result.statuses)
        else await refreshOwner()
        if (result.error) throw new Error(result.error)
      })
      .catch((error: unknown) => {
        if (current() && client() === owner)
          showToast({
            title: language.t("common.requestFailed"),
            description: error instanceof Error ? error.message : String(error),
            variant: "error",
          })
      })
      .finally(() => {
        if (current() && client() === owner)
          setState((state) => ({ pending: state.pending.filter((item) => item !== name), requestedDesktop: undefined }))
      })
  }
  const statusLabel = (status: string) => {
    if (status === "connected") return language.t("mcp.status.connected")
    if (status === "disabled") return language.t("mcp.status.disabled")
    if (status === "failed") return language.t("mcp.status.failed")
    if (status === "needs_auth") return language.t("mcp.status.needs_auth")
    return status
  }

  if (props.kind === "computer-control") {
    // Read only resolved data so opening this tab never suspends the settings dialog.
    const desktop = () => (mcp.state === "ready" || mcp.state === "refreshing") ? mcp.latest?.["computer-control"] : undefined
    const loading = () => !!directory() && mcp.state === "pending"
    return (
      <>
        <div class="settings-v2-tab-header"><h2 class="settings-v2-tab-title">{language.t("settings.computer.title")}</h2></div>
        <div class="settings-v2-tab-body computer-settings" data-component="settings-computer-control">
          <section class="computer-control-panel">
            <SettingsRowV2 title={language.t("settings.computer.enable")} description={language.t("settings.computer.scope")}>
              <Show when={!loading()} fallback={<span class="computer-switch-space" aria-hidden="true" />}>
                <Switch hideLabel checked={state.requestedDesktop ?? (!!desktop() && desktop()?.status !== "disabled")}
                  disabled={!directory() || !desktop()} readOnly={state.requestedDesktop !== undefined}
                  onChange={(checked) => void toggle("computer-control", checked ? "enable" : "disable")}>{language.t("settings.computer.enable")}</Switch>
              </Show>
            </SettingsRowV2>
            <p class="computer-connection" role="status" data-connected={desktop()?.status === "connected"}>
              <span aria-hidden="true" />
              {!directory() ? language.t("web.skills.chooseDirectory")
                : loading() ? language.t("common.loading") : mcp.error ? language.t("common.requestFailed")
                : state.requestedDesktop !== undefined ? language.t("common.saving")
                : desktop() ? statusLabel(desktop()!.status) : language.t("settings.computer.unavailable")}
            </p>
          </section>
          <section class="computer-capability"><h3>{language.t("settings.computer.windows")}</h3>
            <p>{language.t("settings.computer.windows.description")}</p></section>
          <section class="computer-capability"><h3>{language.t("settings.computer.controls")}</h3>
            <p>{language.t("settings.computer.controls.description")}</p></section>
          <section class="computer-capability"><h3>{language.t("settings.computer.skill")}</h3>
            <code>computer-control</code><p>{language.t("settings.computer.skill.description")}</p></section>
          <p class="computer-permissions">{language.t("settings.computer.macPermissions")}</p>
        </div>
      </>
    )
  }
  return (
    <>
      <div class="settings-v2-tab-header flex items-center justify-between gap-4">
        <h2 class="settings-v2-tab-title">{props.kind === "skills" ? language.t("web.skills.title") : "MCP"}</h2>
        <ButtonV2
          size="small"
          variant="ghost"
          disabled={resource().loading || (props.kind === "skills" && !capabilityScope())}
          onClick={() => void refresh()}
        >
          {language.t("common.refresh")}
        </ButtonV2>
      </div>
      <div class="settings-v2-tab-body" data-component={`settings-${props.kind}`}>
        <Show when={props.kind === "mcp" && !directory()}>
          <p>{language.t("web.skills.chooseDirectory")}</p>
        </Show>
        <Show
          when={!resource().loading}
          fallback={
            <div>
              <WebLoading fill />
            </div>
          }
        >
          <Show
            when={!resource().error}
            fallback={
              <div role="alert">
                {language.t("common.requestFailed")}: {String(resource().error)}
              </div>
            }
          >
            <Show
              when={props.kind === "skills"}
              fallback={
                <Show when={Object.keys(mcp() ?? {}).length} fallback={<div>{language.t("dialog.mcp.empty")}</div>}>
                  <SettingsListV2>
                    <For each={Object.entries(mcp() ?? {}).sort(([a], [b]) => a.localeCompare(b))}>
                      {([name, status]) => (
                        <SettingsRowV2
                          title={name}
                          description={
                            <>
                              <span>{statusLabel(status.status)}</span>
                              <Show when={"error" in status && status.error}>
                                <p>{language.t("web.mcp.failedHint")}</p>
                                <details class="web-mcp-error-details">
                                  <summary>{language.t("web.mcp.errorDetails")}</summary>
                                  <p>{"error" in status ? status.error : ""}</p>
                                </details>
                              </Show>
                            </>
                          }
                        >
                          <Show
                            when={status.status === "failed" || status.status === "needs_client_registration"}
                            fallback={
                              <Switch
                                hideLabel
                                checked={status.status === "connected"}
                                disabled={!directory() || state.pending.includes(name)}
                                onChange={() => void toggle(name)}
                              >
                                {name}
                              </Switch>
                            }
                          >
                            <ButtonV2
                              variant="neutral"
                              disabled={!directory() || state.pending.includes(name)}
                              onClick={() => void toggle(name)}
                            >
                              {language.t("web.settings.retry")}
                            </ButtonV2>
                          </Show>
                        </SettingsRowV2>
                      )}
                    </For>
                  </SettingsListV2>
                </Show>
              }
            >
              <Show when={capabilityScope()} keyed fallback={<div>{language.t("web.skills.chooseDirectory")}</div>}>
                {(owner) => (
                  <SettingsSkills
                    skills={skills()?.items ?? []}
                    configDirectory={skills()?.paths.config ?? ""}
                    directory={owner.directory}
                    onModeChange={setSkillMode}
                    onClose={props.onClose}
                  />
                )}
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
    </>
  )
}
