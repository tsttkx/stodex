import { DisclosurePanel } from "@/components/disclosure-panel"
import { WebLoading } from "@/components/web-loading"
import { useCommand } from "@/context/command"
import { createMemo, createUniqueId, For, Show, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebSessionOutputs } from "./web-session-outputs"
import { WebSessionCardSection } from "./web-session-card-section"
import { formatServerError } from "@/utils/server-errors"

import { createWebSources, WebSourceRow } from "./web-session-sources"

export function WebSessionCard(
  props: ParentProps<{
    sdk: DirectorySDK
    sync: ServerSync
    sessionID: string
    visible: boolean
    changesExpanded: boolean
    onToggleChanges: () => void
    changes: () => readonly { additions: number; deletions: number }[]
    onOpenSources: () => void
    onOpenReview: () => void
    onOpenFile: (path: string) => void
  }>,
) {
  const language = useLanguage()
  const command = useCommand()
  const changesID = createUniqueId()
  const project = () =>
    props.sdk.directory
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || props.sdk.directory
  const numbers = createMemo(() => new Intl.NumberFormat(language.intl()))
  const changes = createMemo<{ additions: number; deletions: number } | undefined>((previous) => {
    if (!props.visible || !props.changesExpanded) return previous
    const files = props.changes()
    if (!files.length) return
    return files.reduce(
      (totals, file) => ({
        additions: totals.additions + file.additions,
        deletions: totals.deletions + file.deletions,
      }),
      { additions: 0, deletions: 0 },
    )
  })
  const [state, setState] = createStore({ preview: false, shell: "", stopping: "", error: "" })
  const shells = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-session-shells", props.sessionID],
    enabled: props.visible,
    queryFn: async ({ signal }) =>
      (await props.sdk.client.v2.session.shells({ sessionID: props.sessionID }, { signal, throwOnError: true })).data
        .data,
    refetchInterval: props.visible ? 3000 : false,
    retry: false,
  }))
  const runningShells = createMemo(() => shells.data?.filter((shell) => shell.status === "running") ?? [])
  const selectedShell = () => runningShells().find((shell) => shell.id === state.shell)
  const output = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-shell-output", props.sessionID, state.shell],
    enabled: props.visible && !!selectedShell(),
    queryFn: async ({ signal }) =>
      (
        await props.sdk.client.v2.session.shellOutput(
          { sessionID: props.sessionID, taskID: state.shell },
          { signal, throwOnError: true },
        )
      ).data.content,
    refetchInterval: props.visible && selectedShell() ? 3000 : false,
    retry: false,
  }))
  const {
    files: sources,
    deliverables,
    archive: archiveSources,
  } = createWebSources(
    props,
    () => false,
    () => props.visible,
  )
  const stop = async (taskID: string) => {
    if (state.stopping) return
    setState({ stopping: taskID, error: "" })
    await props.sdk.client.v2.session
      .stopShell({ sessionID: props.sessionID, taskID }, { throwOnError: true })
      .then(() => shells.refetch())
      .catch((error: unknown) => setState("error", formatServerError(error, language.t)))
      .finally(() => setState("stopping", ""))
  }
  return (
    <div class="web-session-card" data-component="web-session-card">
      <Show
        when={
          !deliverables().files.length ||
          changes() ||
          !props.changesExpanded ||
          (props.sync.session.history.more(props.sessionID) && !archiveSources.isSuccess)
        }
      >
        <header>
          <button
            type="button"
            class="web-session-card-project"
            title={props.sdk.directory}
            aria-label={`${project()} · ${language.t("web.sessionCard.changes")}`}
            aria-expanded={props.changesExpanded}
            aria-controls={changesID}
            onClick={props.onToggleChanges}
          >
            <span>{project()}</span>
            <WebSessionCardIcon kind="disclosure" />
          </button>
          <DropdownMenu>
            <DropdownMenu.Trigger
              class="web-session-card-directory-menu"
              aria-label={language.t("web.sessionCard.directoryActions")}
            >
              <WebSessionCardIcon kind="more" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content>
                <DropdownMenu.Item
                  onSelect={() => {
                    command.trigger("web.files.all")
                  }}
                >
                  {language.t("session.files.all")}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={() => {
                    command.trigger("file.open")
                  }}
                >
                  {language.t("command.file.open")}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={() => {
                    command.trigger("terminal.toggle")
                  }}
                >
                  {language.t("command.terminal.toggle")}
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item onSelect={() => setState("preview", true)}>
                  {language.t("web.sessionCard.addPreview")}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={() =>
                    void navigator.clipboard
                      .writeText(props.sdk.directory)
                      .catch((error: unknown) => setState("error", formatServerError(error, language.t)))
                  }
                >
                  {language.t("web.sessionCard.copyDirectory")}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </header>
        <DisclosurePanel id={changesID} open={!!props.changesExpanded}>
          <button
            type="button"
            class="web-session-card-row"
            data-action="session-card-review"
            onClick={props.onOpenReview}
          >
            <WebSessionCardIcon kind="changes" />
            <span>{language.t("web.sessionCard.changes")}</span>
            <Show when={props.sync.session.data.session_status[props.sessionID]?.type === "busy"}>
              <span class="web-running-ring" aria-label={language.t("web.workflow.status.running")} />
            </Show>
            <Show when={changes()}>
              {(totals) => (
                <span class="web-session-card-diff" dir="ltr">
                  <span>+{numbers().format(totals().additions)}</span>
                  <span>-{numbers().format(totals().deletions)}</span>
                </span>
              )}
            </Show>
          </button>
        </DisclosurePanel>
      </Show>
      <WebSessionOutputs
        files={deliverables().files}
        onOpenFile={props.onOpenFile}
        sdk={props.sdk}
        sessionID={props.sessionID}
        visible={props.visible}
        shells={shells.isSuccess ? shells.data : []}
        adding={state.preview}
        onAddingChange={(value) => setState("preview", value)}
      />
      {props.children}
      <WebSessionCardSection
        name="processes"
        title={language.t("web.sessionCard.processes")}
        when={runningShells().length > 0}
      >
        <For each={runningShells()}>
          {(shell) => (
            <div class="web-session-card-process">
              <button
                class="web-session-card-row"
                title={shell.command}
                data-shell-id={shell.id}
                aria-expanded={state.shell === shell.id}
                onClick={() => setState("shell", state.shell === shell.id ? "" : shell.id)}
              >
                <WebSessionCardIcon kind="terminal" />
                <span>{shell.command}</span>
                <Show when={shell.status !== "running"}>
                  <small>{language.t(`web.sessionCard.shell.${shell.status}`)}</small>
                </Show>
              </button>
              <Show when={shell.status === "running"}>
                <IconButton
                  icon="stop"
                  variant="ghost"
                  aria-label={language.t("web.sessionCard.stopProcess", { name: shell.description || shell.command })}
                  disabled={!!state.stopping}
                  onClick={() => void stop(shell.id)}
                />
              </Show>
            </div>
          )}
        </For>
        <DisclosurePanel open={!!selectedShell()}>
          <pre class="web-session-card-output" data-scrollable>
            {output.isPending ? <WebLoading /> : output.data || language.t("web.sessionCard.noOutput")}
          </pre>
        </DisclosurePanel>
      </WebSessionCardSection>
      <WebSessionCardSection
        name="sources"
        title={language.t("web.sessionCard.sources")}
        when={
          sources().length > 0 ||
          deliverables().tools.length > 0 ||
          (props.sync.session.history.more(props.sessionID) && !archiveSources.isFetched)
        }
        actions={
          <button
            type="button"
            class="web-session-add-source"
            aria-label={language.t("web.sessionCard.addSource")}
            onClick={() => document.querySelector<HTMLInputElement>('[data-action="prompt-attach-file"]')?.click()}
          >
            <WebSessionCardIcon kind="plus" />
          </button>
        }
      >
        <For each={sources().slice(0, 3)}>
          {(source) => <WebSourceRow item={source} onOpenFile={props.onOpenFile} />}
        </For>
        <For each={deliverables().tools.slice(0, Math.max(0, 3 - sources().length))}>
          {(tool) => (
            <div class="web-session-card-row web-source-tool">
              <WebSessionCardIcon kind={tool === "websearch" ? "preview" : "activity"} />
              <span>{tool === "websearch" ? language.t("settings.permissions.tool.websearch.title") : tool}</span>
            </div>
          )}
        </For>
        <button
          type="button"
          class="web-session-card-row web-session-card-all"
          data-action="session-card-sources"
          onClick={props.onOpenSources}
        >
          <WebSessionCardIcon kind="sources" />
          <span>{language.t("web.sessionCard.showAll")}</span>
        </button>
      </WebSessionCardSection>
      <Show when={shells.error || selectedShell() && output.error || state.error}>
        <div role="alert">
          {state.error || formatServerError(shells.error || selectedShell() && output.error, language.t)}
          <button
            onClick={() => {
              setState("error", "")
              void shells.refetch()
              if (state.shell) void output.refetch()
            }}
          >
            {language.t("web.settings.retry")}
          </button>
        </div>
      </Show>
    </div>
  )
}
