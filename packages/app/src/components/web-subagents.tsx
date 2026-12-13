import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useQuery } from "@tanstack/solid-query"
import { IconButton } from "@stodex-ai/ui/icon-button"
import type { Part } from "@stodex-ai/sdk/v2/client"
import { ordinaryAgentMessage } from "@stodex-ai/schema/agent-message-display"
import { adaptSessionMessages } from "@/context/session-v2-messages"
import { webAgentActivity } from "@/utils/web-activity"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { showToast } from "@/utils/toast"
import { subagentStatus, type WebSubagent } from "@/utils/web-subagents"
import { getRelativeTime } from "@/utils/time"
import { visibleWebTeamMember, webTeamMemberName } from "@/utils/web-teams"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebSessionCard } from "./web-session-card"
import { WebSessionCardSection } from "./web-session-card-section"
import { createWebWorkflowQuery, WebWorkflowCard } from "./web-workflow-card"
import { WebSubagentIcon } from "./web-subagent-icon"
import { WebSubagentHeading, WebSubagentLoading } from "./web-subagent-heading"
import "./web-subagents.css"

const Detail = lazy(() =>
  import("./dialog-web-subagent").then((module) => ({ default: module.WebSubagentConversation })),
)
const Workflows = lazy(() =>
  import("./dialog-web-workflows").then((module) => ({ default: module.DialogWebWorkflows })),
)

function elapsedLabel(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const remainder = seconds % 60
  return [hours && `${hours}h`, minutes && `${minutes}m`, remainder && `${remainder}s`].filter(Boolean).join(" ") || "0s"
}

type Props = {
  cardMount?: HTMLElement
  cardOpen: boolean
  closeCard: () => void
  focusCard: () => void
  requestedAgent?: { id: string }
  onAgentRequestHandled?: () => void
  sdk: DirectorySDK
  sync: ServerSync
  sessionID: string
  opened: boolean
  kind?: "subagents" | "workflows"
  panelMount?: HTMLElement
  onKindChange?: (kind: "subagents" | "workflows") => void
  onOpenChange: (open: boolean) => void
  onOpenSources: () => void
  onOpenCanvas?: () => void
  canvasLabel?: string
  canvasCount?: number
  canvasUnread?: boolean
  onOpenReview: () => void
  onChangesVisible: (visible: boolean) => void
  changes: () => readonly { additions: number; deletions: number }[]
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
              cardMount={props.cardMount}
              cardOpen={props.cardOpen}
              closeCard={props.closeCard}
              focusCard={props.focusCard}
              requestedAgent={props.requestedAgent}
              onAgentRequestHandled={props.onAgentRequestHandled}
              {...target}
              opened={props.opened}
              kind={props.kind}
              onKindChange={props.onKindChange}
              panelMount={props.panelMount}
              onOpenChange={props.onOpenChange}
              onOpenSources={props.onOpenSources}
              onOpenCanvas={props.onOpenCanvas}
              canvasLabel={props.canvasLabel}
              canvasCount={props.canvasCount}
              canvasUnread={props.canvasUnread}
              onOpenReview={props.onOpenReview}
              changes={props.changes}
              onChangesVisible={props.onChangesVisible}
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
  const [state, setState] = createStore({
    changesExpanded: true,
    selected: undefined as WebSubagent | undefined,
    limit: 10,
    workflow: "",
    kind: "subagents" as "subagents" | "workflows",
    selection: "",
    scroll: 0,
    inlineMount: undefined as HTMLDivElement | undefined,
  })
  const cardVisible = () => props.cardOpen
  createEffect(() => props.onChangesVisible(cardVisible() && state.changesExpanded))
  onCleanup(() => props.onChangesVisible(false))
  const workflows = createWebWorkflowQuery({
    ...props,
    enabled: () => !state.workflow && (cardVisible() || props.opened),
  })
  let panel: HTMLElement | undefined
  let cardToggle: HTMLButtonElement | undefined
  const tasks = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-subagents", props.sessionID],
    enabled: cardVisible() || props.opened || !!props.requestedAgent,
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
  const showingWorkflows = () => (props.kind ?? state.kind) === "workflows"
  const queryError = () => showingWorkflows() ? errors()[2] : errors()[0] ?? errors()[1]
  const pending = () => showingWorkflows() ? workflows.query.isFetching : tasks.isFetching || teammates.isFetching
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
      if (!cardVisible() && !props.opened && !props.requestedAgent) return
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
  const countLabel = createMemo(() => {
    const entries = subagentEntries()
    const active = entries.filter((entry) => entry.active).length
    const done = entries.length - active
    if (!done) return active + " " + language.t("web.subagents.active")
    if (!active && entries.every((entry) => entry.task.outcome?.status === "completed"))
      return language.t("web.subagents.completedCount", { count: done })
    if (!active) return done + " " + language.t("web.subagents.done")
    return language.t("web.subagents.count", { active, done })
  })
  const entries = createMemo(() =>
    showingWorkflows()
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
  const [now, setNow] = createSignal(Date.now())
  const clockRate = createMemo(() => {
    if (!props.opened || (props.kind ?? state.kind) !== "subagents" || state.selected || !subagentEntries().length) return 0
    return subagentEntries().some((entry) => entry.active) ? 1_000 : 30_000
  })
  createEffect(() => {
    const rate = clockRate()
    if (!rate) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), rate)
    onCleanup(() => clearInterval(timer))
  })
  const byID = createMemo(() => new Map(all().map((task) => [task.childID, task])))
  const selectTask = (task: WebSubagent) => {
    if (task.state !== "preparing") void props.sync.session.sync(task.childID).catch(() => {})
    setState({ selected: task, workflow: "", selection: `agent:${task.childID}` })
  }
  // A resumed child receives a new task ID. Older completion receipts only
  // carry the previous ID, which the current roster no longer lists.
  const historicalChildren = new Map<string, string>()
  const remember = (parts: readonly Part[]) => {
    for (const part of parts) {
      const agent = part.type === "text" ? ordinaryAgentMessage(part) : webAgentActivity(part)
      if (agent?.childID) historicalChildren.set(agent.id, agent.childID)
    }
  }
  async function resolveTask(id: string, signal: AbortSignal) {
    const match = (task: WebSubagent) =>
      task.taskID === id || task.childID === id || task.childID === historicalChildren.get(id)
    const current = all().find(match)
    if (current) return current
    for (const message of props.sync.session.data.message[props.sessionID] ?? [])
      remember(props.sync.session.parts(message.id))
    const loaded = all().find(match)
    if (loaded) return loaded
    const roster = (await tasks.refetch({ cancelRefetch: false })).data ?? []
    const fresh = roster.find(match)
    if (fresh || !roster.length || !id.startsWith("task_")) return fresh
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      signal.throwIfAborted()
      const page = await props.sdk.client.v2.session.messages(
        { sessionID: props.sessionID, limit: 64, ...(cursor ? { cursor } : { order: "desc" as const }) },
        { signal, throwOnError: true },
      )
      const candidates = page.data.data.filter((message) =>
        message.type === "user"
          ? message.metadata?.ordinaryTaskProgress === true
          : message.type === "assistant" &&
            message.content.some((block) => block.type === "tool" && /^(agent|task)$/i.test(block.name)),
      )
      for (const item of adaptSessionMessages(candidates, undefined)) remember(item.parts)
      const found = roster.find(match)
      if (found) return found
      cursor = page.data.cursor?.next
      if (cursor && cursors.has(cursor)) return
      if (cursor) cursors.add(cursor)
    } while (cursor)
  }
  createEffect(
    on(
      () => (props.opened ? props.requestedAgent : undefined),
      (request) => {
        if (!request) return
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        const active = () =>
          !controller.signal.aborted && props.requestedAgent === request && props.current() && props.opened
        void resolveTask(request.id, controller.signal).then(
          (task) => {
            if (!active()) return
            if (task) selectTask(task)
            else showToast({ title: language.t("web.subagents.unavailable") })
            props.onAgentRequestHandled?.()
          },
          (error) => {
            if (!active()) return
            showToast({ title: formatServerError(error, language.t) })
            props.onAgentRequestHandled?.()
          },
        )
      },
    ),
  )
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
      if (cardToggle?.isConnected) cardToggle.focus({ preventScroll: true })
      else props.focusCard()
    })
  }
  const open = (kind: "subagents" | "workflows" = "subagents") => {
    if (kind === "subagents" && subagentEntries().length) void Detail.preload().catch(() => {})
    setState({ selected: undefined, workflow: "", kind })
    props.onKindChange?.(kind)
    props.onOpenChange(true)
    if (!window.matchMedia("(min-width: 768px)").matches) props.closeCard()
    queueMicrotask(() => panel?.focus({ preventScroll: true }))
  }
  const card = () => (
    <WebSessionCard
      sdk={props.sdk}
      sync={props.sync}
      sessionID={props.sessionID}
      visible={cardVisible()}
      changesExpanded={state.changesExpanded}
      onToggleChanges={() => setState("changesExpanded", (value) => !value)}
      changes={props.changes}
      onOpenSources={() => {
        props.onOpenSources()
        if (!window.matchMedia("(min-width: 768px)").matches) props.closeCard()
      }}
      onOpenReview={() => {
        props.onOpenReview()
        if (!window.matchMedia("(min-width: 768px)").matches) props.closeCard()
      }}
      onOpenFile={(path) => {
        props.onOpenFile(path)
        if (!window.matchMedia("(min-width: 768px)").matches) props.closeCard()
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
            <For each={subagentEntries().slice(0, 4)}>{(entry) => <WebSubagentIcon seed={entry.name} />}</For>
          </span>
          <span>{queryError() && !subagentEntries().length ? language.t("web.subagents.title") : countLabel()}</span>
        </button>
      </WebSessionCardSection>
      <Show when={props.onOpenCanvas}>
        <button type="button" class="web-session-card-row canvas-overview-row" data-action="session-card-canvas"
            onClick={() => { props.closeCard(); props.onOpenCanvas?.() }}>
          <WebSessionCardIcon kind="workflow" />
          <span>{props.canvasLabel}</span>
          <Show when={props.canvasCount}><small>{props.canvasCount}</small></Show>
          <Show when={props.canvasUnread}><i class="canvas-unread" aria-hidden="true" /></Show>
          <WebSessionCardIcon kind="disclosure" />
        </button>
      </Show>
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
        <Suspense
          fallback={
            <p>
              <WebLoading fill />
            </p>
          }
        >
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
          when={state.selected?.childID}
          keyed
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
                    disabled={pending()}
                    onClick={() => {
                      if (showingWorkflows()) return void workflows.query.refetch()
                      void tasks.refetch()
                      void teammates.refetch()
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
                            const start = () => entry().task?.timeCreated || undefined
                            const elapsed = () => Math.max(0, Math.floor((now() - (start() || now())) / 1000))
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
                                onPointerEnter={() => {
                                  if (entry().task) void Detail.preload().catch(() => {})
                                }}
                                onFocus={() => {
                                  if (entry().task) void Detail.preload().catch(() => {})
                                }}
                                onClick={(event) => {
                                  const task = entry().task
                                  // Start the selected transcript while its lazy view is loading.
                                  // The view joins this read and owns errors and stale-cache refreshes.
                                  if (task) {
                                    setState(
                                      "scroll",
                                      event.currentTarget.closest(".web-subagents-list")?.scrollTop ?? state.scroll,
                                    )
                                    return selectTask(task)
                                  }
                                  setState({
                                    scroll:
                                      event.currentTarget.closest(".web-subagents-list")?.scrollTop ?? state.scroll,
                                    selected: entry().task,
                                    workflow: entry().workflow?.id ?? "",
                                    selection: key,
                                  })
                                }}
                              >
                                <WebSubagentIcon seed={entry().name} />
                                <strong>{entry().name}</strong>
                                <Show when={rowStatus() !== "completed"}>
                                  <span class="web-subagents-state">{label()}</span>
                                </Show>
                                <Show when={entry().active && entry().task} fallback={
                                  <time
                                    data-subagent-timing={entry().task ? "finished" : undefined}
                                    dateTime={new Date(entry().updatedAt).toISOString()}
                                    title={new Date(entry().updatedAt).toLocaleString(entry().task ? language.intl() : undefined)}
                                  >
                                    {getRelativeTime(
                                      new Date(entry().updatedAt).toISOString(),
                                      language.t,
                                      entry().task ? now() : Math.max(tasks.dataUpdatedAt, workflows.query.dataUpdatedAt),
                                    )}
                                  </time>
                                }>
                                  <time data-subagent-timing="elapsed" dateTime={start() ? `PT${elapsed()}S` : undefined}
                                    title={start() ? new Date(start()!).toLocaleString(language.intl()) : undefined}>
                                    {start() ? elapsedLabel(elapsed()) : "—"}
                                  </time>
                                </Show>
                              </button>
                            )
                          }}
                        </Show>
                      )}
                    </For>
                    <Show when={!(group === "active" ? active() : done()).length}>
                      <p class="web-subagents-empty" role="status">
                        {(showingWorkflows() ? workflows.query.isLoading : tasks.isLoading || teammates.isLoading) ? (
                          <WebLoading />
                        ) : (
                          language.t(group === "active" ? "web.background.emptyActive" : "web.background.emptyDone")
                        )}
                      </p>
                    </Show>
                    <Show when={group === "done" && done().length > 10}>
                      <button
                        type="button"
                        class="web-subagents-more"
                        data-action="subagents-more"
                        aria-expanded={state.limit > 10}
                        onClick={() => setState("limit", (value) => (value < done().length ? value + 10 : 10))}
                      >
                        {state.limit < done().length
                          ? language.t("web.subagents.showMore", { count: Math.min(10, done().length - state.limit) })
                          : language.t("web.sessionCard.showLess")}
                      </button>
                    </Show>
                  </section>
                )}
              </For>
            </div>
          }
        >
          {(childID) => {
            const selected = state.selected!
            return (
              <Suspense
                fallback={
                  <div class="web-subagent-detail">
                    <WebSubagentHeading
                      seed={selected.name}
                      name={selected.name}
                      description={selected.description}
                      model={props.sync.session.data.info[childID]?.model?.id || selected.model || selected.agent}
                      variant={props.sync.session.data.info[childID]?.model?.variant}
                      onBack={back}
                    />
                    <WebSubagentLoading />
                  </div>
                }
              >
                <Detail
                  sdk={props.sdk}
                  sync={props.sync}
                  task={() => byID().get(childID) ?? selected}
                  tasks={all}
                  current={() => props.current() && props.opened}
                  onBack={back}
                />
              </Suspense>
            )
          }}
        </Show>
      </Show>
    </aside>
  )
  return (
    <>
      <Show when={props.cardMount}>
        {(mount) => <Portal mount={mount()}>{card()}</Portal>}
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
