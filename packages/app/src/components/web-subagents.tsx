import { Popover } from "@kobalte/core/popover"
import { createEffect, createMemo, For, lazy, on, onCleanup, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useQuery } from "@tanstack/solid-query"
import { IconButton } from "@stodex-ai/ui/icon-button"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { subagentStatus, type WebSubagent } from "@/utils/web-subagents"
import { getRelativeTime } from "@/utils/time"
import { useTitlebarRightMount } from "./titlebar"
import { visibleWebTeamMember, webTeamMemberName } from "@/utils/web-teams"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebSessionCard } from "./web-session-card"
import { WebSessionCardSection } from "./web-session-card-section"
import { createWebWorkflowQuery, WebWorkflowCard } from "./web-workflow-card"
import { WebSubagentIcon } from "./web-subagent-icon"
import "./web-subagents.css"

const Detail = lazy(() =>
  import("./dialog-web-subagent").then((module) => ({ default: module.WebSubagentConversation })),
)
const Workflows = lazy(() =>
  import("./dialog-web-workflows").then((module) => ({ default: module.DialogWebWorkflows })),
)

type Props = {
  sdk: DirectorySDK
  sync: ServerSync
  sessionID: string
  opened: boolean
  kind?: "subagents" | "workflows"
  panelMount?: HTMLElement
  onKindChange?: (kind: "subagents" | "workflows") => void
  onOpenChange: (open: boolean) => void
  onOpenReview: () => void
  onOpenFile: (path: string) => void
}

export function WebSubagents(props: Props) {
  const owner = () => JSON.stringify([props.sdk.scope, props.sdk.directory, props.sessionID])
  return (
    <Show when={owner()} keyed>
      {(key) => {
        const target = { sdk: props.sdk, sync: props.sync, sessionID: props.sessionID }
        return (
          <Suspense>
            <SessionSubagents
              {...target}
              opened={props.opened}
              kind={props.kind}
              onKindChange={props.onKindChange}
              panelMount={props.panelMount}
              onOpenChange={props.onOpenChange}
              onOpenReview={props.onOpenReview}
              onOpenFile={props.onOpenFile}
              current={() => owner() === key}
            />
          </Suspense>
        )
      }}
    </Show>
  )
}

function SessionSubagents(props: Props & { current: () => boolean }) {
  const language = useLanguage()
  const mount = useTitlebarRightMount("stodex-session-details-toggle")
  const [state, setState] = createStore({
    popup: false,
    keyboard: false,
    selected: undefined as WebSubagent | undefined,
    limit: 10,
    workflow: "",
    kind: "subagents" as "subagents" | "workflows",
    selection: "",
    scroll: 0,
    inlineMount: undefined as HTMLDivElement | undefined,
  })
  const cardVisible = () => state.popup
  const workflows = createWebWorkflowQuery({
    ...props,
    enabled: () => !state.workflow && (cardVisible() || props.opened),
  })
  let panel: HTMLElement | undefined
  let cardToggle: HTMLButtonElement | undefined
  let cardElement: HTMLDivElement | undefined
  createEffect(() => {
    if (!state.popup) return
    // Listen immediately: the popover's deferred outside listener can miss a rapid second click.
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      if (
        cardElement?.contains(event.target) ||
        event.target.closest('[data-action="subagents-menu"], [role="menu"], [role="dialog"]')
      )
        return
      setState("popup", false)
    }
    document.addEventListener("pointerdown", dismiss, true)
    onCleanup(() => document.removeEventListener("pointerdown", dismiss, true))
  })
  const tasks = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-subagents", props.sessionID],
    queryFn: async ({ signal }) => {
      const response = await props.sdk.client.v2.session.agentTasks(
        { sessionID: props.sessionID },
        { signal, throwOnError: true },
      )
      return response.data.data
    },
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.state !== "settled") ||
      ["busy", "retry"].includes(props.sync.session.data.session_status[props.sessionID]?.type ?? "")
        ? 3000
        : 30000,
    retry: false,
  }))
  const teammates = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-subagent-teammates", props.sessionID],
    enabled: cardVisible() || props.opened,
    queryFn: async ({ signal }): Promise<WebSubagent[]> => {
      const result = await props.sdk.client.team.list({}, { signal, throwOnError: true })
      const members = (result.data ?? [])
        .filter((team) => team.leadSessionID === props.sessionID)
        .flatMap((team) => team.members)
        .filter((member) => member.sessionID && member.sessionID !== props.sessionID)
        .filter((member) => visibleWebTeamMember(member, props.sync.session.data.info[member.sessionID!]))
      return Promise.all(
        members.map(async (member) => {
          // Team idleness alone is not completion. Inspect only the latest durable turn.
          const last =
            member.status === "idle" || member.status === "stopped"
              ? await props.sdk.client.v2.session
                  .messages({ sessionID: member.sessionID!, limit: 10, order: "desc" }, { signal, throwOnError: true })
                  .then((response) =>
                    response.data.data.find((message) => message.type === "assistant" || message.type === "user"),
                  )
              : undefined
          const failed = last?.type === "assistant" && last.finish === "error" && last.error
          const completed =
            member.status !== "stopped" && last?.type === "assistant" && !!last.time.completed && last.finish === "stop"
          return {
            taskID: member.agentId,
            childID: member.sessionID!,
            parentID: props.sessionID,
            name: webTeamMemberName(member, props.sync.session.data.info[member.sessionID!]),
            description: member.name,
            agent: member.agentType,
            model: member.model,
            teammateStatus: member.status,
            state: completed || failed || member.status === "stopped" ? "settled" : "running",
            timeCreated: Number(member.joinedAt) || 0,
            timeUpdated:
              (completed || failed) && last?.type === "assistant"
                ? (last.time.completed ?? last.time.created)
                : Number(member.joinedAt) || 0,
            ...(failed
              ? { outcome: { status: "failed" as const, reason: failed.message } }
              : completed
                ? { outcome: { status: "completed" as const, reason: "result", resultMessageID: last.id } }
                : member.status === "stopped"
                  ? { outcome: { status: "cancelled" as const, reason: "" } }
                  : {}),
          }
        }),
      )
    },
    refetchInterval: cardVisible() || props.opened ? 3000 : false,
    retry: false,
  }))
  // Keep a failed snapshot visible while its retry is pending. Removing the
  // error row on each poll changes list height and displaces the reading position.
  const errors = createMemo<unknown[]>((previous) =>
    [tasks, teammates, workflows.query].map((query, index) =>
      query.isSuccess ? undefined : (query.error ?? previous?.[index]),
    ),
  )
  const queryError = () => errors().find(Boolean)
  const all = createMemo(() => [
    // A failed initial query can suspend again on every retry. Keep that request
    // from detaching the open pane and resetting its scroll position and focus.
    ...new Map(
      [...(teammates.isSuccess ? teammates.data : []), ...(tasks.isSuccess ? tasks.data : [])].map((task) => [
        task.childID,
        task,
      ]),
    ).values(),
  ])
  onCleanup(
    props.sdk.event.listen(({ details: event }) => {
      if (
        event.type !== "session.next.agent-task.reserved" &&
        event.type !== "session.next.agent-task.claimed" &&
        event.type !== "session.next.agent-task.settled" &&
        event.type !== "session.next.agent-task.delivery-failed"
      )
        return
      if (
        event.properties.sessionID !== props.sessionID &&
        !tasks.data?.some((task) => task.childID === event.properties.sessionID)
      )
        return
      void tasks.refetch({ cancelRefetch: false })
    }),
  )
  const subagentEntries = createMemo(() => {
    const children = new Set(
      workflows.runs().flatMap((run) => run.agents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : []))),
    )
    return all()
      .filter((task) => !children.has(task.childID))
      .map((task) => ({
        key: `agent:${task.childID}`,
        task,
        workflow: undefined,
        name: task.name,
        updatedAt: task.timeUpdated,
        active: task.state !== "settled",
      }))
      .toSorted((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
  })
  const entries = createMemo(() =>
    (props.kind ?? state.kind) === "workflows"
      ? workflows
          .runs()
          .map((workflow) => ({
            key: `workflow:${workflow.kind}:${workflow.id}`,
            task: undefined,
            workflow,
            name: workflow.name,
            updatedAt: workflow.updatedAt,
            active: ["running", "paused", "permission"].includes(workflow.status),
          }))
          .toSorted((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
      : subagentEntries(),
  )
  createEffect(
    on(
      () => props.kind,
      () => {
        setState({ selected: undefined, workflow: "", selection: "", scroll: 0, limit: 10 })
      },
      { defer: true },
    ),
  )
  const panelTitle = () =>
    language.t((props.kind ?? state.kind) === "workflows" ? "web.workflow.title" : "web.subagents.title")
  const active = createMemo(() => entries().filter((entry) => entry.active))
  const done = createMemo(() => entries().filter((entry) => !entry.active))
  const rows = createMemo(() => new Map(entries().map((entry) => [entry.key, entry])))
  const byID = createMemo(() => new Map(all().map((task) => [task.childID, task])))
  const status = (task: WebSubagent) =>
    subagentStatus(
      task,
      props.sync.session.data.session_status[task.childID],
      !!props.sync.session.data.permission[task.childID]?.length,
      !!props.sync.session.data.question[task.childID]?.length,
    )
  const back = () => {
    const scroll = state.scroll
    setState({ selected: undefined, workflow: "" })
    requestAnimationFrame(() => {
      const list = panel?.querySelector<HTMLElement>(".web-subagents-list")
      if (list) list.scrollTop = scroll
      const row = [...(list?.querySelectorAll<HTMLButtonElement>("[data-entry-key]") ?? [])].find(
        (element) => element.dataset.entryKey === state.selection,
      )
      row?.focus({ preventScroll: true })
    })
  }
  const close = () => {
    props.onOpenChange(false)
    setState({ selected: undefined, workflow: "" })
    queueMicrotask(() => {
      const trigger = cardToggle?.isConnected
        ? cardToggle
        : mount()?.querySelector<HTMLButtonElement>('[data-action="subagents-menu"]')
      trigger?.focus({ preventScroll: true })
    })
  }
  const open = (kind: "subagents" | "workflows" = "subagents") => {
    setState({ popup: false, selected: undefined, workflow: "", kind })
    props.onKindChange?.(kind)
    props.onOpenChange(true)
    queueMicrotask(() => panel?.focus({ preventScroll: true }))
  }
  const card = () => (
    <WebSessionCard
      sdk={props.sdk}
      sync={props.sync}
      sessionID={props.sessionID}
      visible={cardVisible()}
      onDismiss={() => setState("popup", false)}
      onOpenReview={() => {
        setState("popup", false)
        props.onOpenReview()
      }}
      onOpenFile={(path) => {
        setState("popup", false)
        props.onOpenFile(path)
      }}
    >
      <Suspense>
        <WebWorkflowCard workflows={workflows} onOpen={() => open("workflows")} />
      </Suspense>
      <WebSessionCardSection
        name="subagents"
        title={language.t("web.subagents.title")}
        when={subagentEntries().length > 0 || !!queryError()}
      >
        <button ref={cardToggle} type="button" data-action="subagents-toggle" onClick={() => open()}>
          <span class="web-subagents-avatars" aria-hidden="true">
            <For each={subagentEntries().slice(0, 4)}>{(entry) => <WebSubagentIcon seed={entry.key} />}</For>
          </span>
          <span>
            {queryError() && !subagentEntries().length
              ? language.t("web.subagents.title")
              : language.t("web.subagents.count", {
                  active: subagentEntries().filter((entry) => entry.active).length,
                  done: subagentEntries().filter((entry) => !entry.active).length,
                })}
          </span>
        </button>
      </WebSessionCardSection>
    </WebSessionCard>
  )
  const body = () => (
    <aside
      ref={panel}
      tabIndex={-1}
      data-embedded={!!props.panelMount}
      class="web-subagents"
      data-component="web-subagents"
      aria-label={panelTitle()}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.isComposing) return
        const target = event.target instanceof HTMLElement ? event.target : undefined
        const typing = target?.matches("input,textarea,select") || target?.isContentEditable
        if (!typing && !state.selected && !state.workflow) {
          if (event.key.toLowerCase() === "h") {
            event.preventDefault()
            const group = target?.closest('[data-subagents-group="done"]') ? "active" : "done"
            panel?.querySelector<HTMLButtonElement>(`[data-subagents-group="${group}"] .web-subagents-row`)?.focus()
            return
          }
          const row = target?.closest<HTMLButtonElement>(".web-subagents-row")
          if (row && event.key === "ArrowRight") {
            event.preventDefault()
            row.click()
            return
          }
          if (row && ["ArrowUp", "ArrowDown"].includes(event.key)) {
            event.preventDefault()
            const rows = [...(panel?.querySelectorAll<HTMLButtonElement>(".web-subagents-row") ?? [])]
            rows[
              Math.max(0, Math.min(rows.length - 1, rows.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1)))
            ]?.focus()
            return
          }
        }
        if (event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        if (state.selected || state.workflow) return back()
        close()
      }}
    >
      <Show when={!props.panelMount}>
        <header class="web-subagents-heading">
          <div class="web-subagents-tab">
            <span class="web-subagents-tab-icon" aria-hidden="true">
              <WebSessionCardIcon kind={(props.kind ?? state.kind) === "workflows" ? "workflow" : "subagents"} />
            </span>
            <strong>{panelTitle()}</strong>
            <IconButton
              icon="close"
              variant="ghost"
              data-action="subagents-close"
              aria-label={language.t("common.close")}
              onClick={close}
            />
          </div>
        </header>
      </Show>
      <Show when={state.workflow}>
        <Suspense fallback={<p role="status">{language.t("common.loading")}</p>}>
          <Workflows
            sdk={props.sdk}
            sync={props.sync}
            sessionID={props.sessionID}
            current={() => props.current() && !!state.workflow}
            initialRunID={state.workflow}
            onBack={back}
            onClose={close}
          />
        </Suspense>
      </Show>
      <Show when={!state.workflow}>
        <Show
          when={state.selected}
          fallback={
            <div
              class="web-subagents-list"
              ref={(element) =>
                queueMicrotask(() => {
                  element.scrollTop = state.scroll
                })
              }
              onScroll={(event) => {
                if (!state.selected && !state.workflow && event.currentTarget.isConnected)
                  setState("scroll", event.currentTarget.scrollTop)
              }}
            >
              <Show when={queryError()}>
                <div class="web-subagents-error" role="alert">
                  {formatServerError(queryError(), language.t)}
                  <button
                    type="button"
                    data-action="subagents-retry"
                    disabled={tasks.isFetching || teammates.isFetching || workflows.query.isFetching}
                    onClick={() => {
                      void tasks.refetch()
                      void teammates.refetch()
                      void workflows.query.refetch()
                    }}
                  >
                    {language.t("web.settings.retry")}
                  </button>
                </div>
              </Show>
              <For each={["active", "done"] as const}>
                {(group) => (
                  <section data-subagents-group={group} data-workflows-group={group}>
                    <h3>
                      {language.t(`web.subagents.${group}`)} · {group === "active" ? active().length : done().length}
                    </h3>
                    <For
                      each={(group === "active" ? active() : done().slice(0, state.limit)).map((entry) => entry.key)}
                    >
                      {(key) => (
                        <Show when={rows().get(key)}>
                          {(entry) => {
                            const rowStatus = () => (entry().task ? status(entry().task!) : entry().workflow!.status)
                            const label = () =>
                              entry().task
                                ? language.t(`web.subagents.status.${status(entry().task!)}`)
                                : language.t(`web.workflow.status.${entry().workflow!.status}`)
                            return (
                              <button
                                type="button"
                                class="web-subagents-row"
                                data-entry-key={key}
                                data-subagent-session-id={entry().task?.childID}
                                data-subagent-state={entry().task?.state}
                                data-subagent-status={rowStatus()}
                                data-workflow-row={entry().workflow ? "" : undefined}
                                data-run-id={entry().workflow?.id}
                                data-status={entry().workflow?.status}
                                title={`${entry().task?.description ?? entry().workflow?.description ?? entry().name}\n${label()}`}
                                onClick={(event) =>
                                  setState({
                                    scroll:
                                      event.currentTarget.closest(".web-subagents-list")?.scrollTop ?? state.scroll,
                                    selected: entry().task,
                                    workflow: entry().workflow?.id ?? "",
                                    selection: key,
                                  })
                                }
                              >
                                <WebSubagentIcon seed={key} />
                                <strong>{entry().name}</strong>
                                <Show when={rowStatus() !== "completed"}>
                                  <span class="web-subagents-state">{label()}</span>
                                </Show>
                                <time
                                  dateTime={new Date(entry().updatedAt).toISOString()}
                                  title={new Date(entry().updatedAt).toLocaleString()}
                                >
                                  {getRelativeTime(
                                    new Date(entry().updatedAt).toISOString(),
                                    language.t,
                                    Math.max(tasks.dataUpdatedAt, workflows.query.dataUpdatedAt),
                                  )}
                                </time>
                              </button>
                            )
                          }}
                        </Show>
                      )}
                    </For>
                    <Show when={!(group === "active" ? active() : done()).length}>
                      <p class="web-subagents-empty" role="status">
                        {tasks.isLoading || teammates.isLoading || workflows.query.isLoading
                          ? language.t("common.loading")
                          : language.t(group === "active" ? "web.background.emptyActive" : "web.background.emptyDone")}
                      </p>
                    </Show>
                    <Show when={group === "done" && done().length > state.limit}>
                      <button
                        type="button"
                        class="web-subagents-more"
                        data-action="subagents-more"
                        onClick={() => setState("limit", (value) => value + 10)}
                      >
                        {language.t("web.subagents.showMore", { count: Math.min(10, done().length - state.limit) })}
                      </button>
                    </Show>
                  </section>
                )}
              </For>
            </div>
          }
        >
          {(selected) => (
            <Suspense fallback={<p role="status">{language.t("common.loading")}</p>}>
              <Detail
                sdk={props.sdk}
                sync={props.sync}
                task={() => byID().get(selected().childID) ?? selected()}
                tasks={all}
                current={() => props.current() && props.opened}
                onBack={back}
              />
            </Suspense>
          )}
        </Show>
      </Show>
    </aside>
  )
  return (
    <>
      <Show when={mount()}>
        <Portal mount={mount()!}>
          <Popover
            open={state.popup}
            onOpenChange={(open) => setState("popup", open)}
            placement="bottom-end"
            gutter={10}
          >
            <Popover.Trigger
              onPointerDown={() => setState("keyboard", false)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") setState("keyboard", true)
              }}
              class="web-header-button web-session-card-toggle"
              data-action="subagents-menu"
              aria-label={language.t("web.sessionCard.title")}
              aria-expanded={cardVisible()}
            >
              <WebSessionCardIcon kind="details" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                ref={cardElement}
                class="web-subagents-popover web-session-card-popup"
                onOpenAutoFocus={(event) => {
                  if (!state.keyboard) event.preventDefault()
                }}
                aria-label={language.t("web.sessionCard.title")}
              >
                {card()}
              </Popover.Content>
            </Popover.Portal>
          </Popover>
        </Portal>
      </Show>
      <div class="web-subagents-inline" ref={(element) => setState("inlineMount", element)} />
      <Show when={state.inlineMount}>
        {/* Keep the transcript owner alive while its desktop/mobile mount changes. */}
        <Portal mount={props.panelMount ?? state.inlineMount}>
          <Show when={props.opened || props.panelMount}>{body()}</Show>
        </Portal>
      </Show>
    </>
  )
}
