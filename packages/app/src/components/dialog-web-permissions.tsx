import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { ConfigPermissionSourceGetResponse, PermissionActionConfig, PermissionSavedInfo } from "@stodex-ai/sdk/v2"
import { useDialogContext } from "@kobalte/core/dialog"
import { DialogV2, DialogHeader, DialogTitleGroup, DialogBody } from "@stodex-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { TextInputV2 } from "@stodex-ai/ui/v2/text-input-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "./directory-picker-native"
import {
  editWebPermission,
  parseWebPermission,
  permissionSources,
  webPermissionRules,
  webPermissionText,
  webSavedPermissionRules,
  workspacePermissionPattern,
  type WebPermissionRule,
  type WebPermissionSource,
} from "@/utils/web-permission-rules"
import "./management-dialog.css"
import "./dialog-web-permissions.css"

type Tab = PermissionActionConfig | "workspace"
type Data = {
  sources: Record<WebPermissionSource, ConfigPermissionSourceGetResponse>
  saved: PermissionSavedInfo[]
  projectID: string
}

// CCB PermissionRuleList/PermissionRuleInput/AddPermissionRules navigation, with exact Stodex source APIs.
export function DialogWebPermissions(props: { sdk: DirectorySDK; server: ServerSDK; current: () => boolean }) {
  const sdk = props.sdk
  const server = props.server
  const language = useLanguage()
  const dialog = useDialog()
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
    data: undefined as Data | undefined,
    loading: true,
    saving: false,
    picking: false,
    error: "",
    tab: "allow" as Tab,
    page: "list" as "list" | "input" | "source" | "detail",
    query: "",
    input: "",
    selected: undefined as WebPermissionRule | undefined,
    draft: undefined as Pick<WebPermissionRule, "tool" | "pattern" | "action"> | undefined,
  })
  let content: HTMLDivElement | undefined
  createEffect(() => {
    state.page
    state.loading
    queueMicrotask(() => {
      if (!current()) return
      const target = content?.querySelector<HTMLElement>("[autofocus], input, button:not(:disabled):not([role=tab])")
      ;(target ?? content)?.focus()
    })
  })
  const sourceLabel = (source: WebPermissionRule["source"]) => language.t(`web.permissions.source.${source}`)
  const read = async () => {
    if (!current()) return
    const [local, project, user, projectInfo] = await Promise.all([
      sdk.client.config.permissionSource.get({ source: "localSettings" }, options),
      sdk.client.config.permissionSource.get({ source: "projectSettings" }, options),
      sdk.client.config.permissionSource.get({ source: "userSettings" }, options),
      sdk.client.project.current({}, options),
    ])
    if (!current()) return
    const saved = await sdk.client.v2.permission.saved.list({ projectID: projectInfo.data.id }, options)
    if (current())
      setState(
        "data",
        reconcile({
          sources: { localSettings: local.data, projectSettings: project.data, userSettings: user.data },
          saved: saved.data.data,
          projectID: projectInfo.data.id,
        }),
      )
  }
  const reload = async () => {
    if (!current() || state.saving) return
    setState({ loading: true, error: "" })
    await read()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      })
      .finally(() => {
        if (current()) setState("loading", false)
      })
  }
  onMount(() => void reload())
  const rules = createMemo(() => {
    const data = state.data
    if (!data) return []
    return [
      ...permissionSources.flatMap((source) => webPermissionRules(data.sources[source].permission, source)),
      ...webSavedPermissionRules(data.saved, data.projectID),
    ]
  })
  const displayed = createMemo(() =>
    rules()
      .filter((rule) =>
        state.tab === "workspace"
          ? rule.tool === "external_directory" && rule.action === "allow"
          : rule.action === state.tab && !(rule.tool === "external_directory" && rule.action === "allow"),
      )
      .filter((rule) =>
        `${webPermissionText(rule)} ${sourceLabel(rule.source)}`
          .toLocaleLowerCase()
          .includes(state.query.trim().toLocaleLowerCase()),
      )
      .toSorted((a, b) => webPermissionText(a).localeCompare(webPermissionText(b)) || a.source.localeCompare(b.source)),
  )
  const go = (page: typeof state.page) => setState({ page, error: "" })
  const back = () => {
    if (state.saving || state.picking) return
    if (state.page === "list") return modal.close()
    if (state.page === "source" && state.tab !== "workspace") return go("input")
    go("list")
  }
  const save = async (source: WebPermissionSource, remove?: WebPermissionRule) => {
    const rule = remove ?? state.draft
    if (!current() || !rule || state.saving || !state.data) return
    setState({ saving: true, error: "" })
    await (async () => {
      // Re-read only the chosen source immediately before applying the delta. Preserve its current mode.
      const sourceData = await sdk.client.config.permissionSource.get({ source }, options)
      if (!current()) return
      await sdk.client.config.permissionSource.update(
        {
          source,
          permission: editWebPermission(sourceData.data.permission, rule, !!remove),
          ...(sourceData.data.permissionMode ? { permissionMode: sourceData.data.permissionMode } : {}),
        },
        options,
      )
      await read()
      if (current()) go("list")
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      })
      .finally(() => {
        if (current()) setState("saving", false)
      })
  }
  const remove = async () => {
    const rule = state.selected
    if (!current() || !rule || state.saving) return
    if (rule.source !== "saved") return save(rule.source, rule)
    if (!rule.id || !state.data?.saved.some((item) => item.id === rule.id && item.projectID === state.data?.projectID))
      return
    setState({ saving: true, error: "" })
    await sdk.client.v2.permission.saved
      .remove({ id: rule.id }, options)
      .then(read)
      .then(() => {
        if (current()) go("list")
      })
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      })
      .finally(() => {
        if (current()) setState("saving", false)
      })
  }
  const acceptDirectory = (value: string | string[] | null) => {
    if (!current() || typeof value !== "string" || !value) return
    setState("draft", { tool: "external_directory", pattern: workspacePermissionPattern(value), action: "allow" })
    go("source")
  }
  const chooseDirectory = async () => {
    if (!current() || state.picking || state.saving) return
    setState({ picking: true, error: "" })
    await (async () => {
      const selected = localWebDirectoryPicker(server.server, window.location.href)
        ? await pickNativeWebDirectory(server.client, {
            title: language.t("web.permissions.addDirectory"),
            start: sdk.directory,
          })
        : undefined
      if (!current()) return
      if (selected !== undefined) {
        acceptDirectory(selected?.[0] ?? null)
        return
      }
      const { DialogSelectDirectoryV2 } = await import("@/components/dialog-select-directory-v2")
      if (current())
        dialog.push(() => (
          <DialogSelectDirectoryV2
            current={props.current}
            title={language.t("web.permissions.addDirectory")}
            server={server.server}
            start={sdk.directory}
            onSelect={acceptDirectory}
          />
        ))
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      })
      .finally(() => {
        if (current()) setState("picking", false)
      })
  }
  const submitRule = () => {
    const rule = parseWebPermission(state.input)
    if (!rule || state.tab === "workspace") return setState("error", language.t("web.permissions.invalid"))
    setState("draft", { ...rule, action: state.tab })
    go("source")
  }
  return (
    <DialogV2 class="management-dialog-v2 web-permissions-dialog">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitleGroup title={language.t("web.permissions.title")} description={undefined} />
      </DialogHeader>
      <DialogBody>
      <div
        ref={content}
        tabindex={-1}
        class="web-permissions"
        data-component="web-permissions"
        data-kb-top-layer
        onKeyDown={(event) => {
          if (event.isComposing) return
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            back()
            return
          }
          if (event.target instanceof HTMLInputElement || event.ctrlKey || event.metaKey || event.altKey) return
          if (event.key === "/" && state.page === "list") {
            event.preventDefault()
            content?.querySelector<HTMLInputElement>("input")?.focus()
            return
          }
          if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.target instanceof HTMLButtonElement) {
            const buttons = Array.from(
              content?.querySelectorAll<HTMLButtonElement>("button:not(:disabled):not([role=tab])") ?? [],
            )
            const index = buttons.indexOf(event.target)
            if (index < 0 || !buttons.length) return
            event.preventDefault()
            buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus()
          }
          if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && state.page === "list") {
            event.preventDefault()
            const tabs = ["allow", "ask", "deny", "workspace"] as const
            setState(
              "tab",
              tabs[(tabs.indexOf(state.tab) + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]!,
            )
          }
        }}
      >
        <p class="web-permissions-directory" title={sdk.directory}>{sdk.directory}</p>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={!state.loading && !state.data}>
          <ButtonV2 variant="ghost" onClick={() => void reload()}>{language.t("common.refresh")}</ButtonV2>
        </Show>
        <Show when={state.data && !state.loading}>
          <Show when={state.page === "list"}>
            <div class="web-permissions-tabs" role="tablist">
              <For each={["allow", "ask", "deny", "workspace"] as const}>
                {(tab) => (
                  <ButtonV2 variant="ghost"
                    role="tab"
                    aria-selected={state.tab === tab}
                    onClick={() => setState({ tab, query: "", error: "" })}
                  >
                    {language.t(`web.permissions.${tab}`)}
                  </ButtonV2>
                )}
              </For>
            </div>
            <p>{language.t(`web.permissions.description.${state.tab}`)}</p>
            <div class="web-permissions-search">
              <TextInputV2 appearance="large"
                aria-label={language.t("web.permissions.search")}
                placeholder={language.t("web.permissions.search")}
                value={state.query}
                onInput={(event) => setState("query", event.currentTarget.value)}
              />
              <Show when={state.tab !== "workspace"}>
                <ButtonV2 variant="outline"
                  data-action="permission-add"
                  onClick={() => {
                    setState("input", "")
                    go("input")
                  }}
                >
                  {language.t("web.permissions.add")}
                </ButtonV2>
              </Show>
            </div>
            <div class="web-permissions-list" role="tabpanel">
              <Show when={state.tab === "workspace"}>
                <p>{sdk.directory} · {language.t("web.permissions.originalDirectory")}</p>
              </Show>
              <For each={displayed()}>
                {(rule) => (
                  <ButtonV2 variant="ghost"
                    data-permission-source={rule.source}
                    data-permission-tool={rule.tool}
                    data-permission-pattern={rule.pattern}
                    onClick={() => {
                      setState("selected", rule)
                      go("detail")
                    }}
                  >
                    <span>
                      {state.tab === "workspace" ? rule.pattern.replace(/([\\/])\*$/, "$1") : webPermissionText(rule)}
                    </span>
                    <span class="web-permissions-source">{sourceLabel(rule.source)}</span>
                  </ButtonV2>
                )}
              </For>
              <Show when={!displayed().length}>
                <p>{language.t("web.permissions.empty")}</p>
              </Show>
              <Show when={state.tab === "workspace"}>
                <ButtonV2 variant="ghost" disabled={state.picking} onClick={() => void chooseDirectory()}>
                  {language.t("web.permissions.addDirectory")}
                </ButtonV2>
              </Show>
            </div>
          </Show>
          <Show when={state.page === "input"}>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                submitRule()
              }}
            >
              <label for="web-permission-input">{language.t("web.permissions.rule")}</label>
              <p>{language.t("web.permissions.syntax")}</p>
              <TextInputV2 appearance="large"
                id="web-permission-input"
                value={state.input}
                onInput={(event) => setState("input", event.currentTarget.value)}
                placeholder="Bash(git:*)"
              />
              <ButtonV2 variant="ghost" type="submit">{language.t("web.permissions.continue")}</ButtonV2>
            </form>
          </Show>
          <Show when={state.page === "source" && state.draft}>
            {(draft) => (
              <>
                <p>
                  <strong>{webPermissionText(draft())}</strong> · {draft().action}
                </p>
                <p>{language.t("web.permissions.saveWhere")}</p>
                <For each={permissionSources}>
                  {(source) => (
                    <ButtonV2 variant="ghost" data-save-source={source} disabled={state.saving} onClick={() => void save(source)}>
                      {sourceLabel(source)}
                    </ButtonV2>
                  )}
                </For>
              </>
            )}
          </Show>
          <Show when={state.page === "detail" && state.selected}>
            {(rule) => (
              <>
                <p>
                  <strong>{webPermissionText(rule())}</strong> · {rule().action}
                </p>
                <p>{sourceLabel(rule().source)}</p>
                <p>{language.t("web.permissions.confirmDelete")}</p>
                <ButtonV2 variant="ghost" data-action="permission-delete-confirm" disabled={state.saving} onClick={() => void remove()}>
                  {language.t("web.permissions.yes")}
                </ButtonV2>
                <ButtonV2 variant="ghost" disabled={state.saving} onClick={() => go("list")}>
                  {language.t("web.permissions.no")}
                </ButtonV2>
              </>
            )}
          </Show>
        </Show>
        <Show when={state.saving}>
          <p role="status">{language.t("web.permissions.saving")}</p>
        </Show>
        <Show when={state.page !== "list"}>
          <ButtonV2 variant="ghost" disabled={state.saving || state.picking} onClick={back}>
            {language.t("web.permissions.back")}
          </ButtonV2>
        </Show>
      </div>
      </DialogBody>
    </DialogV2>
  )
}
