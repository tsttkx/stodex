import { useCommand } from "@/context/command"
import { createMemo, For, Show, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { ImagePreview } from "@stodex-ai/ui/image-preview"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { FilePart } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebSessionOutputs } from "./web-session-outputs"
import { WebSessionCardSection } from "./web-session-card-section"
import { formatServerError } from "@/utils/server-errors"

export function WebSessionCard(
  props: ParentProps<{
    sdk: DirectorySDK
    sync: ServerSync
    sessionID: string
    visible: boolean
    onDismiss: () => void
    onOpenReview: () => void
    onOpenFile: (path: string) => void
  }>,
) {
  const language = useLanguage()
  const command = useCommand()
  const dialog = useDialog()
  const [state, setState] = createStore({ sources: false, preview: false, shell: "", stopping: "", error: "" })
  const shells = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-session-shells", props.sessionID],
    enabled: props.visible,
    queryFn: async ({ signal }) =>
      (await props.sdk.client.v2.session.shells({ sessionID: props.sessionID }, { signal, throwOnError: true })).data
        .data,
    refetchInterval: props.visible ? 3000 : false,
    retry: false,
  }))
  const output = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-shell-output", props.sessionID, state.shell],
    enabled: props.visible && !!state.shell,
    queryFn: async ({ signal }) =>
      (
        await props.sdk.client.v2.session.shellOutput(
          { sessionID: props.sessionID, taskID: state.shell },
          { signal, throwOnError: true },
        )
      ).data.content,
    refetchInterval:
      props.visible && shells.data?.some((item) => item.id === state.shell && item.status === "running") ? 3000 : false,
    retry: false,
  }))
  const archiveSources = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-session-sources", props.sessionID],
    enabled: props.visible && (state.sources || props.sync.session.history.more(props.sessionID)),
    placeholderData: [] as { url: string; mime: string; filename?: string }[],
    queryFn: async ({ signal }) => {
      const sources: { url: string; mime: string; filename?: string }[] = []
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await props.sdk.client.v2.session.messages(
          { sessionID: props.sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" as const }) },
          { signal, throwOnError: true },
        )
        sources.push(
          ...page.data.data.flatMap((message) =>
            message.type === "user"
              ? (message.files ?? []).map((file) => ({ url: file.uri, mime: file.mime, filename: file.name }))
              : [],
          ),
        )
        cursor = page.data.cursor.next
        if (cursor && cursors.has(cursor)) break
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return sources
    },
    staleTime: 30000,
    retry: false,
  }))
  const sources = createMemo(() => [
    ...new Map(
      [
        ...(props.sync.session.data.message[props.sessionID] ?? [])
          .filter((message) => message.role === "user")
          .flatMap((message) => props.sync.session.parts(message.id))
          .filter((part): part is FilePart => part.type === "file"),
        ...(archiveSources.data ?? []),
      ].map((part) => [part.url, part] as const),
    ).values(),
  ])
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
      <header>
        <button
          class="web-session-card-project"
          title={props.sdk.directory}
          aria-label={language.t("session.files.all")}
          onClick={() => {
            props.onDismiss()
            command.trigger("web.files.all")
          }}
        >
          {props.sdk.directory
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .at(-1)}
          <Icon name="chevron-right" size="small" />
        </button>
        <DropdownMenu>
          <DropdownMenu.Trigger
            class="web-session-card-directory-menu"
            aria-label={language.t("web.sessionCard.directoryActions")}
          >
            <span aria-hidden="true">···</span>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content>
              <DropdownMenu.Item
                onSelect={() => {
                  props.onDismiss()
                  command.trigger("web.files.all")
                }}
              >
                {language.t("session.files.all")}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => {
                  props.onDismiss()
                  command.trigger("file.open")
                }}
              >
                {language.t("command.file.open")}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() => {
                  props.onDismiss()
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
      <Show
        when={
          (props.sync.session.data.session_diff[props.sessionID]?.length ??
            props.sync.session.get(props.sessionID)?.summary?.files ??
            0) > 0
        }
      >
        <button class="web-session-card-row" data-action="session-card-review" onClick={props.onOpenReview}>
          <WebSessionCardIcon kind="changes" />
          <span>{language.t("web.sessionCard.changes")}</span>
          <Show when={props.sync.session.data.session_status[props.sessionID]?.type === "busy"}>
            <span class="web-running-ring" aria-label={language.t("web.workflow.status.running")} />
          </Show>
        </button>
      </Show>
      <WebSessionOutputs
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
        when={shells.isSuccess && shells.data.length > 0}
      >
        <For each={shells.data ?? []}>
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
        <Show when={state.shell}>
          <pre class="web-session-card-output" data-scrollable>
            {output.isPending ? language.t("common.loading") : output.data || language.t("web.sessionCard.noOutput")}
          </pre>
        </Show>
      </WebSessionCardSection>
      <WebSessionCardSection
        name="sources"
        title={language.t("web.sessionCard.sources")}
        when={sources().length > 0}
        actions={
          <IconButton
            icon="plus-small"
            variant="ghost"
            aria-label={language.t("web.sessionCard.addSource")}
            onClick={() => document.querySelector<HTMLInputElement>('[data-action="prompt-attach-file"]')?.click()}
          />
        }
      >
        <For each={state.sources ? sources() : sources().slice(0, 3)}>
          {(source) => (
            <Show
              when={source.mime.startsWith("image/")}
              fallback={
                <Show
                  when={source.url.startsWith("file://")}
                  fallback={
                    <a
                      class="web-session-card-row"
                      href={/^(https?:|data:|blob:)/i.test(source.url) ? source.url : undefined}
                      download={source.filename}
                      title={source.filename}
                    >
                      <Icon name="code-lines" size="small" />
                      <span>{source.filename || language.t("common.attachment")}</span>
                    </a>
                  }
                >
                  <button
                    class="web-session-card-row"
                    title={source.filename}
                    onClick={() => {
                      const path = decodeURIComponent(new URL(source.url).pathname).replace(/^\/([A-Za-z]:)/, "$1")
                      props.onOpenFile(path)
                    }}
                  >
                    <Icon name="code-lines" size="small" />
                    <span>{source.filename || language.t("common.attachment")}</span>
                  </button>
                </Show>
              }
            >
              <button
                class="web-session-card-row"
                title={source.filename}
                onClick={() => {
                  dialog.show(() => <ImagePreview src={source.url} alt={source.filename} />)
                }}
              >
                <img src={source.url} alt="" />
                <span>{source.filename || language.t("common.attachment")}</span>
              </button>
            </Show>
          )}
        </For>
        <Show when={sources().length > 3 || props.sync.session.history.more(props.sessionID) || state.sources}>
          <button
            class="web-session-card-row web-session-card-all"
            disabled={
              archiveSources.isFetching || (!sources().length && !props.sync.session.history.more(props.sessionID))
            }
            data-action="session-card-sources"
            aria-expanded={state.sources}
            onClick={() => setState("sources", (value) => !value)}
          >
            <Icon name="link" size="small" />
            <span>
              {language.t(
                archiveSources.isFetching
                  ? "common.loading"
                  : state.sources
                    ? "web.sessionCard.showLess"
                    : "web.sessionCard.showAll",
              )}
            </span>
          </button>
        </Show>
      </WebSessionCardSection>
      <Show when={shells.error || output.error || archiveSources.error || state.error}>
        <div role="alert">
          {state.error || formatServerError(shells.error || output.error || archiveSources.error, language.t)}
          <button
            onClick={() => {
              setState("error", "")
              void shells.refetch()
              if (state.shell) void output.refetch()
              if (state.sources) void archiveSources.refetch()
            }}
          >
            {language.t("web.settings.retry")}
          </button>
        </div>
      </Show>
    </div>
  )
}
