import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { DataProvider } from "@stodex-ai/session-ui/context"
import type { Session } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { revertedMessageIDs } from "@/utils/session-revert"
import { webSessionRuntime } from "@/utils/web-session-runtime"
import { visibleWebTeamMember, webTeamMemberName, webTeamName, type WebTeam } from "@/utils/web-teams"
import { WorkflowTranscript } from "./dialog-web-workflows"
import { WebCommandDialog } from "./web-command-dialog"
import "./dialog-web-workflows.css"

export function DialogTeams(props: { sdk: DirectorySDK; sync: ServerSync; sessionID: string; current: () => boolean }) {
  const language = useLanguage()
  const modal = useDialogContext()
  const abort = new AbortController()
  const lifetime = { alive: true, reading: false }
  let content: HTMLDivElement | undefined
  const [state, setState] = createStore({
    teams: [] as WebTeam[],
    team: "",
    path: [] as string[],
    loading: true,
    error: "",
    detailError: "",
    detailLoading: false,
    retry: 0,
    stopping: "",
  })
  const current = () => lifetime.alive && props.current() && modal.isOpen()
  const team = createMemo(() => state.teams.find((item) => item.name === state.team))
  const members = createMemo(
    () =>
      team()?.members.filter(
        (member) =>
          member.sessionID !== props.sessionID &&
          visibleWebTeamMember(member, member.sessionID ? props.sync.session.data.info[member.sessionID] : undefined),
      ) ?? [],
  )
  const childID = createMemo(() => state.path.at(-1))
  createEffect(() => {
    state.team
    childID()
    state.teams.length
    queueMicrotask(() => {
      if (current()) (content?.querySelector<HTMLButtonElement>("[data-team-row]") ?? content)?.focus()
    })
  })
  const back = () => {
    if (state.path.length) return setState("path", (path) => path.slice(0, -1))
    if (state.team) return setState("team", "")
    modal.close()
  }
  const read = async () => {
    if (!current() || lifetime.reading) return
    lifetime.reading = true
    await props.sdk.client.team
      .list({}, { throwOnError: true, signal: abort.signal })
      .then((result) => {
        if (!current()) return
        setState(
          "teams",
          reconcile(
            (result.data ?? [])
              .filter((item) => item.leadSessionID === props.sessionID)
              .toSorted(
                (left, right) =>
                  Number(left.createdAt) - Number(right.createdAt) || left.name.localeCompare(right.name),
              )
              .map((item) => ({
                ...item,
                members: item.members.toSorted((left, right) => left.name.localeCompare(right.name)),
              })),
            { key: "name" },
          ),
        )
        setState("error", "")
      })
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        lifetime.reading = false
        if (current()) setState("loading", false)
      })
  }
  onMount(() => {
    void read()
    const timer = setInterval(() => void read(), 3000)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(() => {
    lifetime.alive = false
    abort.abort()
  })
  createEffect(() => {
    if (!props.current()) {
      abort.abort()
      modal.close()
    }
  })
  createEffect(() => {
    const id = childID()
    state.retry
    if (!id || !current()) return
    const selection = { alive: true }
    props.sync.session.pin(id)
    setState({ detailLoading: true, detailError: "" })
    void props.sync.session
      .sync(id, { force: true })
      .catch((error: unknown) => {
        if (selection.alive && current()) setState("detailError", formatServerError(error, language.t))
      })
      .finally(() => {
        if (selection.alive && current()) setState("detailLoading", false)
      })
    onCleanup(() => {
      selection.alive = false
      props.sync.session.unpin(id)
    })
  })
  const messages = createMemo(() => {
    const id = childID()
    if (!id) return []
    const items = props.sync.session.data.message[id] ?? []
    const hidden = revertedMessageIDs(items, props.sync.session.data.info[id]?.revert)
    return items
      .filter((item) => !hidden.has(item.id))
      .toSorted((left, right) => left.time.created - right.time.created)
  })
  const stop = async (id: string) => {
    if (!current() || state.stopping || !members().some((member) => member.sessionID === id)) return
    setState({ stopping: id, error: "" })
    await webSessionRuntime(props.sdk.client, props.sdk.scope)
      .interrupt(id)
      .then(() => read())
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("stopping", "")
      })
  }
  return (
    <WebCommandDialog
      title={team() ? webTeamName(team()!, props.sync.session.data.info) : language.t("web.teams.title")}
      size={childID() ? "x-large" : "large"}
    >
      <div
        ref={content}
        tabindex={-1}
        class="web-workflows"
        style={{ padding: "0", color: "inherit", "line-height": "inherit" }}
        data-component="web-teams"
        data-kb-top-layer={state.team || state.path.length ? "" : undefined}
        onKeyDown={(event) => {
          if (event.isComposing || event.defaultPrevented) return
          if ((event.key === "Escape" || event.key === "ArrowLeft") && (state.team || state.path.length)) {
            event.preventDefault()
            event.stopPropagation()
            back()
            return
          }
          if (childID()) return
          const rows = Array.from(content?.querySelectorAll<HTMLButtonElement>("[data-team-row]") ?? [])
          const selected = rows.indexOf(document.activeElement as HTMLButtonElement)
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault()
            rows[Math.max(0, Math.min(rows.length - 1, selected + (event.key === "ArrowUp" ? -1 : 1)))]?.focus()
          }
          if (event.key === "ArrowRight") {
            event.preventDefault()
            rows[selected]?.click()
          }
        }}
      >
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <ButtonV2 onClick={() => void read()}>{language.t("web.settings.retry")}</ButtonV2>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show
          when={!childID()}
          fallback={
            <>
              <Show when={state.detailError}>
                <p role="alert">{state.detailError}</p>
                <ButtonV2 onClick={() => setState("retry", (value) => value + 1)}>
                  {language.t("web.settings.retry")}
                </ButtonV2>
              </Show>
              <Show when={state.detailLoading}>
                <p>
                  <WebLoading fill />
                </p>
              </Show>
              <DataProvider
                directory={props.sdk.directory}
                onSessionHref={() => ""}
                onNavigateToSession={(id) => {
                  if (current() && id !== childID()) setState("path", (path) => [...path, id])
                }}
                data={{
                  ...props.sync.session.data,
                  session: Object.values(props.sync.session.data.info).filter((item): item is Session => !!item),
                }}
              >
                <Show when={childID()} keyed>
                  {(id) => (
                    <WorkflowTranscript
                      sync={props.sync}
                      sessionID={id}
                      messages={messages()}
                      onLoad={() => setState("detailError", "")}
                      onError={(target, error) => {
                        if (current() && childID() === target)
                          setState("detailError", formatServerError(error, language.t))
                      }}
                    />
                  )}
                </Show>
              </DataProvider>
            </>
          }
        >
          <Show
            when={team()}
            fallback={
              <div class="web-workflow-list">
                <Show when={!state.loading && !state.teams.length}>
                  <p>{language.t("web.teams.empty")}</p>
                </Show>
                <For each={state.teams}>
                  {(item) => (
                    <button
                      class="web-workflow-row"
                      data-team-row
                      data-team-name={item.name}
                      onClick={() => setState("team", item.name)}
                    >
                      <strong>{webTeamName(item, props.sync.session.data.info)}</strong>
                      <span>{item.description}</span>
                    </button>
                  )}
                </For>
              </div>
            }
          >
            <div class="web-workflow-list">
              <Show when={!members().length}>
                <p>{language.t("web.teams.noMembers")}</p>
              </Show>
              <For each={members()}>
                {(member) => (
                  <div data-team-member={member.agentId}>
                    <button
                      class="web-workflow-row"
                      data-team-row
                      onClick={() => {
                        if (!member.sessionID) return setState("error", language.t("web.teams.noSession"))
                        setState("path", [member.sessionID])
                      }}
                    >
                      <strong>
                        {webTeamMemberName(
                          member,
                          member.sessionID ? props.sync.session.data.info[member.sessionID] : undefined,
                        )}
                      </strong>
                      <span>
                        {language.t(`web.teams.${member.status}`)}
                        {member.model ? ` · ${member.model}` : ""}
                      </span>
                    </button>
                    <Show when={member.sessionID && member.status !== "stopped"}>
                      <ButtonV2
                        data-action="team-member-stop"
                        disabled={!!state.stopping}
                        onClick={() => void stop(member.sessionID!)}
                      >
                        {language.t(state.stopping === member.sessionID ? "web.teams.stopping" : "web.teams.stop")}
                      </ButtonV2>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </Show>
        <ButtonV2 data-action="teams-back" onClick={back}>
          {language.t("common.goBack")}
        </ButtonV2>
      </div>
    </WebCommandDialog>
  )
}
