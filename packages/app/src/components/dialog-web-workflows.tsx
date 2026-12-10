import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { createVirtualizer, elementScroll } from "@tanstack/solid-virtual"
import { DialogV2, DialogBody, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { useDialogContext } from "@kobalte/core/dialog"
import { DataProvider } from "@stodex-ai/session-ui/context"
import { Part } from "@stodex-ai/session-ui/message-part"
import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import type { Message, Session, SessionUsageResponse } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import { SessionPermissionDock } from "@/pages/session/composer/session-permission-dock"
import { WebSubagentIcon } from "./web-subagent-icon"
import { WebSubagentMessage, WebSubagentTurnState } from "./web-subagent-message"
import { scrollWheelOwner } from "@stodex-ai/ui/scroll-view"
import { WebJumpToLatest } from "./web-turn-state"
import { childProcessGroups } from "@/pages/session/timeline/child-process"
import { childImageGroups } from "@/pages/session/timeline/web-tool-files"
import { getRelativeTime } from "@/utils/time"
import { formatContextTokens } from "@/utils/web-context-format"
import { formatServerError, isLocalSessionNotFoundError, isSessionNotFoundError } from "@/utils/server-errors"
import { revertedMessageIDs, visibleRevertParts } from "@/utils/session-revert"
import {
  loadWebWorkflowSnapshot,
  sessionWorkflowRuns,
  workflowItems,
  workflowPhases,
  workflowRuns,
  workflowTokens,
  type MessageBundle,
  type WorkflowAgent,
  type WorkflowItem,
} from "@/utils/web-workflow-data"
import "./dialog-web-workflows.css"

// CCB's Workflow list -> Phases/Agents -> child transcript navigation. Both
// engines retain their existing control APIs and permission boundaries.
export function DialogWebWorkflows(props: {
  sdk: DirectorySDK
  sync: ServerSync
  sessionID?: string
  current: () => boolean
  onClose?: () => void
  initialRunID?: string
  onBack?: () => void
}) {
  const sdk = props.sdk
  const sync = props.sync
  const sessionID = props.sessionID
  const language = useLanguage()
  const permission = usePermission()
  const modal = props.onClose ? { isOpen: () => true, close: props.onClose } : useDialogContext()
  const lifetime = { alive: true, reading: false, refresh: false }
  const usageCache = new Map<string, { updatedAt: number; usage: SessionUsageResponse }>()
  const abort = new AbortController()
  const options = { throwOnError: true as const, signal: abort.signal }
  const current = () => lifetime.alive && !abort.signal.aborted && props.current() && modal.isOpen()
  createEffect(() => {
    if (!props.current() || !modal.isOpen()) abort.abort()
    if (!props.current() && modal.isOpen()) modal.close()
  })
  const [state, setState] = createStore({
    items: [] as WorkflowItem[],
    page: (props.initialRunID ? "phases" : "list") as "list" | "phases" | "agent",
    history: false,
    limit: 10,
    listScroll: 0,
    listSelection: "",
    collections: {} as Record<string, { scroll: number; selection: string; limit: number }>,
    updatedAt: Date.now(),
    runID: props.initialRunID ?? "",
    agentID: "",
    nestedSessionID: "",
    phase: undefined as string | undefined,
    loading: true,
    pending: false,
    responding: "",
    error: "",
    detailError: "",
    detailLoading: false,
    confirm: undefined as "stop" | "stopAgent" | "restartAgent" | undefined,
    saving: false,
    name: "",
    scope: "project" as "project" | "personal",
    saved: "",
    process: {} as Record<string, boolean>,
    tools: {} as Record<string, boolean>,
  })
  let content: HTMLDivElement | undefined
  const active = (run: WorkflowItem) => ["running", "paused", "permission"].includes(run.status)
  const run = createMemo(() => state.items.find((item) => item.id === state.runID))
  const agent = createMemo<WorkflowAgent | undefined>(() => {
    if (!state.nestedSessionID) return run()?.agents.find((item) => item.id === state.agentID)
    const info = sync.session.data.info[state.nestedSessionID]
    const status = sync.session.data.session_status[state.nestedSessionID]
    return {
      id: state.nestedSessionID,
      sessionId: state.nestedSessionID,
      label: info?.title ?? "Agent",
      role: info?.agent ?? "—",
      model: info?.model?.id,
      status: status?.type === "busy" || status?.type === "retry" ? "running" : "completed",
      state: status?.type ?? "idle",
    }
  })
  const detailSessionID = createMemo(() => (state.page === "agent" ? agent()?.sessionId : undefined))
  const permissionRequest = createMemo(() => {
    const selected = run()
    return Object.values(sync.session.data.permission)
      .flat()
      .find(
        (request) =>
          !permission.autoResponds(request, sdk.directory) &&
          request.metadata.workflowKind !== "canvas" &&
          ((request.sessionID === sessionID && request.permission === "workflow.start") ||
            (selected &&
              (request.metadata.workflowID === selected.id ||
                selected.agents.some((child) => child.sessionId === request.sessionID)))),
      )
  })
  const decide = (response: "once" | "always" | "reject") => {
    const request = permissionRequest()
    if (!current() || !request || state.responding) return
    setState({ responding: request.id, error: "" })
    void sync.session.requests
      .permission(request.sessionID, request.id, response)
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("responding", "")
      })
  }
  const visible = createMemo(() => state.items.filter((item) => (state.history ? !active(item) : active(item))))
  const phases = createMemo(() => {
    const selected = run()
    if (!selected) return []
    const ungrouped = selected.agents.filter((item) => !item.phase)
    return [
      ...workflowPhases(selected),
      ...(ungrouped.length
        ? [
            {
              id: "",
              name: language.t("web.subagents.title"),
              done: ungrouped.filter((item) => item.status === "completed").length,
              total: ungrouped.length,
              status:
                ["permission", "running", "paused", "pending", "failed", "stopped"].find((status) =>
                  ungrouped.some((item) => item.status === status),
                ) ?? "completed",
            },
          ]
        : []),
    ]
  })
  const agents = createMemo(
    () => run()?.agents.filter((item) => state.phase === undefined || (item.phase ?? "") === state.phase) ?? [],
  )
  const collectionKey = () => JSON.stringify([state.runID, state.phase ?? null])
  const collection = () => state.collections[collectionKey()] ?? { scroll: 0, selection: "", limit: 10 }
  const remember = (value: Partial<ReturnType<typeof collection>>) =>
    setState("collections", collectionKey(), { ...collection(), ...value })
  const entries = createMemo(() =>
    state.phase === undefined
      ? phases().map((phase) => ({
          id: phase.id,
          label: phase.name,
          status: phase.status,
          time: Math.max(
            0,
            ...(run()
              ?.agents.filter((item) => (item.phase ?? "") === phase.id)
              .map((item) => item.finishedAt ?? item.updatedAt ?? item.startedAt ?? item.createdAt ?? 0) ?? []),
          ),
          count: `${phase.done}/${phase.total}`,
          detail: "",
        }))
      : agents().map((item) => ({
          id: item.id,
          label: item.label,
          status: item.status,
          time: item.finishedAt ?? item.updatedAt ?? item.startedAt ?? item.createdAt ?? 0,
          count: "",
          detail: `${item.role}${item.attempt ? ` · #${item.attempt}` : ""}`,
        })),
  )
  const entryByID = createMemo(() => new Map(entries().map((item) => [item.id, item])))
  const transcript = createMemo(() => {
    const id = detailSessionID()
    if (!id) return []
    const messages = sync.session.data.message[id] ?? []
    const hidden = revertedMessageIDs(messages, sync.session.data.info[id]?.revert)
    return messages
      .filter((item) => !hidden.has(item.id))
      .toSorted((left, right) => left.time.created - right.time.created)
  })
  const bundles = (id: string): MessageBundle[] =>
    (sync.session.data.message[id] ?? []).map((info) => ({ info, parts: sync.session.parts(info.id) }))
  const read = async () => {
    if (!current()) return
    if (lifetime.reading || !sessionID) {
      if (!sessionID) setState("loading", false)
      return
    }
    lifetime.reading = true
    await (async () => {
      const [snapshot, status, permissions] = await Promise.all([
        loadWebWorkflowSnapshot(sdk.client, sessionID, abort.signal),
        sdk.client.session.status({}, options),
        sdk.client.permission.list({}, options),
      ])
      if (!current()) return
      const sessions = new Map<string, Session>(snapshot.children.map((item) => [item.id, item]))
      const messages = { [sessionID]: bundles(sessionID) }
      const dynamicRuns = sessionWorkflowRuns(
        workflowRuns(snapshot.dynamic),
        sessionID,
        [...sessions.values()],
        messages,
      )
      const snapshots = snapshot.coordinator
      const ids = [
        ...new Set([
          ...(snapshots.executions?.length
            ? snapshots.executions
            : snapshots.execution
              ? [{ jobs: snapshots.jobs }]
              : []
          ).flatMap((item) => item.jobs.map((job) => job.id)),
          ...dynamicRuns.flatMap((item) => item.agents.flatMap((child) => (child.sessionId ? [child.sessionId] : []))),
        ]),
      ]
      // Metadata/usage only for list rows; full histories are loaded when an Agent opens.
      const missing = ids.filter((id) => !sessions.has(id))
      for (let offset = 0; offset < missing.length; offset += 8) {
        if (!current()) return
        await Promise.all(
          missing.slice(offset, offset + 8).map(async (id) => {
            const info = await sync.session.resolve(id).catch((error: unknown) => {
              if (isLocalSessionNotFoundError(error, id) || isSessionNotFoundError(error, id)) return
              throw error
            })
            if (info) sessions.set(id, info)
          }),
        )
      }
      const items = workflowItems(
        snapshots,
        dynamicRuns,
        new Set(
          permissions.data.flatMap((item) =>
            typeof item.metadata.workflowID === "string" ? [item.metadata.workflowID] : [],
          ),
        ),
        new Set(permissions.data.map((item) => item.sessionID)),
        [...sessions.values()],
        messages,
        // This endpoint returns the full active set: absent entries are idle, not cached busy sessions.
        status.data,
        state.runID,
      )
      const usage: SessionUsageResponse = {}
      const measure = items.filter(
        (item) =>
          active(item) ||
          item.id === state.runID ||
          (state.history && usageCache.get(item.id)?.updatedAt !== item.updatedAt),
      )
      const usageIDs = [
        ...new Set(
          measure.flatMap((item) => item.agents.flatMap((child) => (child.sessionId ? [child.sessionId] : []))),
        ),
      ]
      for (let offset = 0; offset < usageIDs.length; offset += 100) {
        if (!current()) return
        Object.assign(
          usage,
          (
            await sdk.client.session.usage(
              { sessionIDs: usageIDs.slice(offset, offset + 100), mode: "context" },
              options,
            )
          ).data,
        )
      }
      if (!current()) return
      measure.forEach((item) =>
        usageCache.set(item.id, {
          updatedAt: item.updatedAt,
          usage: Object.fromEntries(
            item.agents.flatMap((child) =>
              child.sessionId && usage[child.sessionId] ? [[child.sessionId, usage[child.sessionId]]] : [],
            ),
          ),
        }),
      )
      setState(
        "items",
        reconcile(
          items
            .map((item) => {
              const agents = item.agents.map((child) => {
                const measured = child.sessionId ? usageCache.get(item.id)?.usage[child.sessionId] : undefined
                return measured
                  ? {
                      ...child,
                      tokenCount: measured.tokenCount,
                      toolCount: Math.max(measured.toolCount, child.toolCount ?? 0),
                    }
                  : child
              })
              return { ...item, agents, tokens: workflowTokens(agents, item.agentTotal) }
            })
            .toSorted((left, right) => right.updatedAt - left.updatedAt),
          { key: "id" },
        ),
      )
      setState({ error: "", updatedAt: Date.now() })
    })()
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        lifetime.reading = false
        if (current()) setState("loading", false)
        if (current() && lifetime.refresh) {
          lifetime.refresh = false
          void read()
        }
      })
  }
  const showHistory = (history: boolean) => {
    setState({ history, listSelection: "" })
    if (lifetime.reading) {
      lifetime.refresh = true
      return
    }
    void read()
  }
  onMount(() => {
    void read()
    const timer = setInterval(() => {
      if (!state.pending) return void read()
      // Relaunch waits for permission. Keep its existing prompt reachable inside the modal.
      void sync.session.requests.load(sdk.directory).catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
    }, 3000)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(() => {
    lifetime.alive = false
    abort.abort()
  })
  createEffect(() => {
    state.page
    state.phase
    run()?.id
    detailSessionID()
    state.history
    state.saving
    state.confirm
    queueMicrotask(() => {
      if (current())
        (
          content?.querySelector<HTMLElement>("[autofocus]") ??
          (state.page === "phases"
            ? [...(content?.querySelectorAll<HTMLElement>("[data-collection-row]") ?? [])].find(
                (element) => element.dataset.collectionRow === collection().selection,
              )
            : undefined) ??
          (props.onClose && state.page === "list" && state.listSelection
            ? [...(content?.querySelectorAll<HTMLElement>("[data-run-id]") ?? [])].find(
                (element) => element.dataset.runId === state.listSelection,
              )
            : undefined) ??
          (props.onClose && state.page === "list"
            ? content?.querySelector<HTMLElement>(
                `[data-workflows-group="${state.history ? "done" : "active"}"] [data-workflow-row]`,
              )
            : undefined) ??
          content?.querySelector<HTMLElement>("[data-workflow-row]") ??
          content?.querySelector<HTMLElement>("button:not(:disabled)") ??
          content
        )?.focus({ preventScroll: true })
    })
  })
  createEffect(() => {
    const id = detailSessionID()
    if (!current() || !id) return
    const selection = { alive: true }
    sync.session.pin(id)
    setState({ detailLoading: true, detailError: "" })
    void sync.session
      .sync(id, { force: true })
      .catch((error: unknown) => {
        if (selection.alive && current()) setState("detailError", formatServerError(error, language.t))
      })
      .finally(() => {
        if (selection.alive && current()) setState("detailLoading", false)
      })
    onCleanup(() => {
      selection.alive = false
      sync.session.unpin(id)
    })
  })
  const back = () => {
    if (state.pending) return
    if (state.confirm) return setState("confirm", undefined)
    if (state.saving) return setState("saving", false)
    if (state.page === "agent") return setState({ page: "phases", agentID: "", nestedSessionID: "" })
    if (state.page === "phases" && state.phase !== undefined) return setState("phase", undefined)
    if (state.page === "phases" && props.onBack) return props.onBack()
    if (state.page === "phases") return setState({ page: "list", runID: "", phase: undefined, saved: "" })
    modal.close()
  }
  const change = async (
    action: "pause" | "resume" | "stop" | "stopAgent" | "restartAgent" | "save" | "resumeRun" | "rerun",
  ) => {
    const selected = run()
    const child = agent()
    if (!current() || !sessionID || !selected || state.pending) return
    setState({ pending: true, error: "", saved: "" })
    await (async () => {
      if (action === "save") {
        const input = { runId: selected.id, sessionID, name: state.name.trim(), scope: state.scope }
        const response =
          selected.kind === "static"
            ? await sdk.client.experimental.coordinator.save({ workflowSavePayload: input }, options)
            : await sdk.client.experimental.dynamicWorkflow.save({ workflowSavePayload: input }, options)
        if (!current()) return
        if (!response.data.ok) throw new Error(response.data.reason ?? "Workflow could not be saved")
        const commands = await sdk.client.command.list({}, options)
        if (!current()) return
        sync.child(sdk.directory)[1]("command", reconcile(commands.data))
        if (current()) setState({ saved: response.data.path ?? input.name, saving: false })
        return
      }
      if (action === "resumeRun" || action === "rerun") {
        const response = await sdk.client.experimental.dynamicWorkflow.relaunch(
          {
            dynamicWorkflowRelaunchPayload: {
              runId: selected.id,
              sessionID,
              mode: action === "rerun" ? "rerun" : "resume",
            },
          },
          options,
        )
        if (!response.data.ok) throw new Error(response.data.reason ?? "Workflow could not be launched")
        if (current() && response.data.runId) setState({ runID: response.data.runId, history: false })
        return
      }
      const agentAction = action === "stopAgent" || action === "restartAgent"
      if (agentAction && !child) throw new Error("Agent is no longer available")
      if (selected.kind === "static") {
        if (agentAction && !child?.taskID) throw new Error("This Static Agent has no controllable task")
        const response = await sdk.client.experimental.coordinator.control(
          {
            coordinatorControlPayload: {
              sessionID,
              executionID: selected.id,
              action:
                action === "stop"
                  ? "cancel_execution"
                  : action === "stopAgent"
                    ? "cancel_task"
                    : action === "restartAgent"
                      ? "retry_task"
                      : action,
              ...(agentAction ? { taskID: child?.taskID, expectedJobID: child?.sessionId } : {}),
              allowUnchanged: true,
              reason: `${action} from Workflow panel`,
            },
          },
          options,
        )
        if (!response.data.ok) throw new Error(response.data.reason ?? "Workflow control failed")
        return
      }
      const agentId =
        child && /^\d+$/.test(child.id) && Number.isSafeInteger(Number(child.id)) ? Number(child.id) : undefined
      if (agentAction && agentId === undefined) {
        if (action === "stopAgent" && child?.sessionId) {
          await sdk.client.session.abort({ sessionID: child.sessionId }, options)
          return
        }
        throw new Error("This Dynamic Agent has no restartable identity")
      }
      const response = await sdk.client.experimental.dynamicWorkflow.control(
        {
          dynamicWorkflowControlPayload: {
            sessionID,
            runId: selected.id,
            agentId,
            action:
              action === "stop"
                ? "kill"
                : action === "stopAgent"
                  ? "kill_agent"
                  : action === "restartAgent"
                    ? "restart_agent"
                    : action,
          },
        },
        options,
      )
      if (!response.data.ok) throw new Error(response.data.reason ?? "Workflow control failed")
    })()
      .then(async () => {
        if (current()) {
          setState("confirm", undefined)
          await read()
        }
      })
      .catch((error: unknown) => {
        if (current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (current()) setState("pending", false)
      })
  }
  const statusText = (status: string) => language.t(`web.workflow.status.${status}` as "web.workflow.status.running")
  const metrics = (item: WorkflowAgent) =>
    `${item.role}${item.attempt ? ` · #${item.attempt}` : ""} · ${item.model ?? "—"} · ${formatContextTokens(item.tokenCount)} tokens · ${item.toolCount ?? "—"} tools`
  const body = (
    <div
      ref={content}
      tabindex={-1}
      class="web-workflows"
      data-component="web-workflows"
      data-page={state.page === "phases" && state.phase !== undefined ? "members" : state.page}
      data-embedded={!!props.onClose}
      data-kb-top-layer
      onKeyDown={(event) => {
        if (event.isComposing || event.defaultPrevented) return
        const typing =
          event.target instanceof HTMLElement &&
          (event.target.matches("input,textarea,select") || event.target.isContentEditable)
        if (event.key === "Escape" || (!typing && event.key === "ArrowLeft")) {
          event.preventDefault()
          event.stopPropagation()
          back()
          return
        }
        if (typing || state.pending || state.saving || state.confirm) return
        if (state.page === "list" && event.key.toLowerCase() === "h") {
          event.preventDefault()
          showHistory(!state.history)
          return
        }
        const row =
          event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-workflow-row]") : undefined
        if (!row) return
        if (event.key === "ArrowRight") {
          event.preventDefault()
          row.click()
          return
        }
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
        const rows = [
          ...(row.closest("[data-collection]") ?? row.parentElement!).querySelectorAll<HTMLElement>(
            "[data-workflow-row]",
          ),
        ]
        const index = rows.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1)
        event.preventDefault()
        rows[Math.max(0, Math.min(index, rows.length - 1))]?.focus()
      }}
    >
      <Show when={!props.onClose}>
        <p class="web-workflow-directory" title={sdk.directory}>
          {sdk.directory}
        </p>
      </Show>
      <Show when={state.error}>
        <p role="alert">{state.error}</p>
      </Show>
      <Show when={state.saved}>
        <p role="status">{state.saved}</p>
      </Show>
      <Show when={state.loading}>
        <p>
          <WebLoading fill />
        </p>
      </Show>
      <Show when={state.page === "list"}>
        <Show
          when={props.onClose}
          fallback={
            <>
              <div class="web-workflow-actions web-workflow-tabs">
                <button aria-pressed={!state.history} onClick={() => showHistory(false)}>
                  {language.t("web.workflow.active")}
                </button>
                <button aria-pressed={state.history} onClick={() => showHistory(true)}>
                  {language.t("web.workflow.history")} (h)
                </button>
                <button disabled={state.loading} onClick={() => void read()}>
                  {language.t("common.refresh")}
                </button>
              </div>
              <div class="web-workflow-list">
                <For each={visible()}>
                  {(item) => (
                    <button
                      data-workflow-row
                      data-run-id={item.id}
                      data-status={item.status}
                      class="web-workflow-row"
                      onClick={() => setState({ runID: item.id, page: "phases", phase: undefined, error: "" })}
                    >
                      <span class="web-workflow-row-heading">
                        <strong title={item.name}>{item.name}</strong>
                        <span class="web-workflow-status" data-status={item.status}>
                          {statusText(item.status)}
                        </span>
                      </span>
                      <span class="web-workflow-kind">
                        {item.kind === "static" ? "Static Workflow" : "Dynamic Workflow"}
                      </span>
                      <Show when={item.description}>
                        <span class="web-workflow-description">{item.description}</span>
                      </Show>
                      <small>
                        {item.agentDone}/{item.agentTotal} Agents · {formatContextTokens(item.tokens)} tokens ·{" "}
                        {new Date(item.startedAt).toLocaleString()}
                      </small>
                    </button>
                  )}
                </For>
                <Show when={!state.loading && !visible().length}>
                  <p>{language.t(state.history ? "web.workflow.emptyHistory" : "web.workflow.empty")}</p>
                </Show>
              </div>
            </>
          }
        >
          <div
            class="web-subagents-list web-workflow-groups"
            ref={(element) => queueMicrotask(() => (element.scrollTop = state.listScroll))}
            onScroll={(event) => setState("listScroll", event.currentTarget.scrollTop)}
          >
            <For each={["active", "done"] as const}>
              {(group) => {
                const items = () => state.items.filter((item) => (group === "active" ? active(item) : !active(item)))
                return (
                  <section data-workflows-group={group}>
                    <h3>
                      {language.t(`web.subagents.${group}`)} · {items().length}
                    </h3>
                    <For each={(group === "active" ? items() : items().slice(0, state.limit)).map((item) => item.id)}>
                      {(id, index) => (
                        <Show when={state.items.find((item) => item.id === id)}>
                          {(item) => (
                            <button
                              type="button"
                              data-workflow-row
                              data-run-id={item().id}
                              data-status={item().status}
                              data-subagent-status={item().status}
                              class="web-subagents-row"
                              title={`${item().kind === "static" ? "Static Workflow" : "Dynamic Workflow"} · ${statusText(item().status)}${item().description ? `\n${item().description}` : ""}`}
                              onClick={(event) => {
                                setState({
                                  runID: item().id,
                                  listScroll:
                                    event.currentTarget.closest(".web-workflow-groups")?.scrollTop ?? state.listScroll,
                                  listSelection: item().id,
                                  page: "phases",
                                  phase: undefined,
                                  error: "",
                                })
                                void read()
                              }}
                            >
                              <span class="web-subagents-avatar" data-color={index() % 4} aria-hidden="true">
                                ✿
                              </span>
                              <strong>{item().name}</strong>
                              <Show when={item().status !== "completed"}>
                                <span class="web-subagents-state">{statusText(item().status)}</span>
                              </Show>
                              <time
                                dateTime={new Date(item().updatedAt).toISOString()}
                                title={new Date(item().updatedAt).toLocaleString()}
                              >
                                {getRelativeTime(new Date(item().updatedAt).toISOString(), language.t, state.updatedAt)}
                              </time>
                            </button>
                          )}
                        </Show>
                      )}
                    </For>
                    <Show when={!state.loading && !items().length}>
                      <p class="web-subagents-empty">
                        {language.t(group === "active" ? "web.workflow.empty" : "web.workflow.emptyHistory")}
                      </p>
                    </Show>
                    <Show when={group === "done" && items().length > state.limit}>
                      <button
                        type="button"
                        class="web-subagents-more"
                        data-action="workflows-more"
                        onClick={() => setState("limit", (value) => value + 10)}
                      >
                        {language.t("web.subagents.showMore", { count: Math.min(10, items().length - state.limit) })}
                      </button>
                    </Show>
                  </section>
                )
              }}
            </For>
          </div>
        </Show>
      </Show>
      <Show when={state.page !== "list" && run()}>
        {(selected) => (
          <>
            <Show when={state.page !== "agent"}>
              <header class="web-workflow-header">
                <span class="web-workflow-row-heading">
                  <span class="web-workflow-location">
                    <IconButton
                      icon="arrow-left"
                      variant="ghost"
                      aria-label={language.t("common.goBack")}
                      disabled={state.pending}
                      onClick={back}
                    />
                    <strong>
                      {state.phase === undefined
                        ? selected().name
                        : phases().find((item) => item.id === state.phase)?.name}
                    </strong>
                  </span>
                  <span class="web-workflow-status" data-status={selected().status}>
                    {statusText(selected().status)}
                  </span>
                </span>
                <span class="web-workflow-kind">
                  {selected().kind === "static" ? "Static Workflow" : "Dynamic Workflow"}
                </span>
                <Show when={selected().description}>
                  <p class="web-workflow-description">{selected().description}</p>
                </Show>
              </header>
            </Show>
            <Show when={selected().waiting}>
              <p role="status">{selected().waiting}</p>
            </Show>
            <Show when={selected().dynamic?.error}>
              <pre role="alert">{selected().dynamic?.error}</pre>
            </Show>
            <Show when={state.page === "phases" && !state.saving && !state.confirm}>
              <div class="web-workflow-actions">
                <Show when={active(selected())}>
                  <button
                    disabled={state.pending}
                    onClick={() => void change(selected().status === "paused" ? "resume" : "pause")}
                  >
                    {language.t(selected().status === "paused" ? "web.workflow.resume" : "web.workflow.pause")}
                  </button>
                  <button disabled={state.pending} onClick={() => setState("confirm", "stop")}>
                    {language.t("web.workflow.stop")}
                  </button>
                </Show>
                <Show when={!active(selected()) && selected().kind === "dynamic"}>
                  <button disabled={state.pending} onClick={() => void change("resumeRun")}>
                    {language.t("web.workflow.resume")}
                  </button>
                  <button disabled={state.pending} onClick={() => void change("rerun")}>
                    {language.t("web.workflow.rerun")}
                  </button>
                </Show>
                <button
                  disabled={state.pending}
                  onClick={() => setState({ saving: true, name: selected().name, saved: "" })}
                >
                  {language.t("web.workflow.save")}
                </button>
              </div>
              <Show when={collectionKey()} keyed>
                {(key) => (
                  <div
                    class="web-subagents-list web-workflow-collection"
                    data-collection-key={key}
                    data-collection={state.phase === undefined ? "phases" : "members"}
                    role="navigation"
                    aria-label={state.phase === undefined ? "Phases" : "Agents"}
                    ref={(element) =>
                      queueMicrotask(() => {
                        element.scrollTop = collection().scroll
                      })
                    }
                    onScroll={(event) => {
                      if (
                        event.currentTarget.dataset.collectionKey === collectionKey() &&
                        event.currentTarget.isConnected
                      )
                        remember({ scroll: event.currentTarget.scrollTop })
                    }}
                  >
                    <For each={["active", "done"] as const}>
                      {(group) => {
                        const items = () =>
                          entries().filter(
                            (item) =>
                              ["running", "paused", "permission", "pending"].includes(item.status) ===
                              (group === "active"),
                          )
                        return (
                          <section data-collection-group={group}>
                            <h3>
                              {language.t(group === "active" ? "web.subagents.active" : "web.subagents.done")} ·{" "}
                              {items().length}
                            </h3>
                            <For
                              each={(group === "done" ? items().slice(0, collection().limit) : items()).map(
                                (item) => item.id,
                              )}
                            >
                              {(id) => (
                                <Show when={entryByID().get(id)}>
                                  {(item) => (
                                    <button
                                      type="button"
                                      class="web-subagents-row"
                                      data-workflow-row
                                      data-collection-row={item().id}
                                      data-phase-id={state.phase === undefined ? item().id : undefined}
                                      data-agent-id={state.phase !== undefined ? item().id : undefined}
                                      data-status={item().status}
                                      data-subagent-status={item().status}
                                      onClick={(event) => {
                                        remember({
                                          selection: item().id,
                                          scroll:
                                            event.currentTarget.closest("[data-collection]")?.scrollTop ??
                                            collection().scroll,
                                        })
                                        if (state.phase === undefined) return setState("phase", item().id)
                                        setState({ agentID: item().id, page: "agent" })
                                      }}
                                    >
                                      <WebSubagentIcon
                                        seed={`${selected().id}:${state.phase ?? "phases"}:${item().id}`}
                                      />
                                      <span class="web-workflow-agent-label">
                                        <strong title={item().label}>{item().label}</strong>
                                        <Show when={item().detail}>
                                          <span>{item().detail}</span>
                                        </Show>
                                      </span>
                                      <Show when={item().count}>
                                        <span class="web-subagents-state">{item().count}</span>
                                      </Show>
                                      <Show when={item().status !== "completed"}>
                                        <span class="web-subagents-state">{statusText(item().status)}</span>
                                      </Show>
                                      <Show when={item().time > 0}>
                                        <time
                                          dateTime={new Date(item().time).toISOString()}
                                          title={new Date(item().time).toLocaleString()}
                                        >
                                          {getRelativeTime(
                                            new Date(item().time).toISOString(),
                                            language.t,
                                            state.updatedAt,
                                          )}
                                        </time>
                                      </Show>
                                    </button>
                                  )}
                                </Show>
                              )}
                            </For>
                            <Show when={!items().length}>
                              <p class="web-subagents-empty">
                                {language.t(
                                  state.phase === undefined
                                    ? group === "active"
                                      ? "web.workflow.emptyPhasesActive"
                                      : "web.workflow.emptyPhasesDone"
                                    : group === "active"
                                      ? "web.subagents.emptyActive"
                                      : "web.subagents.emptyDone",
                                )}
                              </p>
                            </Show>
                            <Show when={group === "done" && items().length > collection().limit}>
                              <button
                                type="button"
                                class="web-subagents-more"
                                onClick={() => remember({ limit: collection().limit + 10 })}
                              >
                                {language.t("web.subagents.showMore", {
                                  count: Math.min(10, items().length - collection().limit),
                                })}
                              </button>
                            </Show>
                          </section>
                        )
                      }}
                    </For>
                  </div>
                )}
              </Show>
            </Show>
            <Show when={state.page === "agent" && !state.confirm && agent()}>
              {(child) => (
                <>
                  <header class="web-workflow-header">
                    <span class="web-workflow-row-heading">
                      <Show when={props.onClose}>
                        <IconButton
                          icon="arrow-left"
                          variant="ghost"
                          aria-label={language.t("common.goBack")}
                          disabled={state.pending}
                          onClick={back}
                        />
                      </Show>
                      <h3>{child().label}</h3>
                      <Show when={!state.nestedSessionID}>
                        <span class="web-workflow-status" data-status={child().status}>
                          {statusText(child().status)}
                        </span>
                      </Show>
                    </span>
                    <p class="web-workflow-metrics">{metrics(child())}</p>
                  </header>
                  <Show when={child().error}>
                    <pre role="alert">{child().error}</pre>
                  </Show>
                  <Show
                    when={
                      !state.nestedSessionID &&
                      active(selected()) &&
                      ["running", "paused", "permission"].includes(child().status) &&
                      (selected().kind === "dynamic" || child().taskID)
                    }
                  >
                    <div class="web-workflow-actions">
                      <button disabled={state.pending} onClick={() => setState("confirm", "stopAgent")}>
                        {language.t("web.workflow.stopAgent")}
                      </button>
                      <Show
                        when={
                          child().status === "running" && (selected().kind === "static" || /^\d+$/.test(child().id))
                        }
                      >
                        <button disabled={state.pending} onClick={() => setState("confirm", "restartAgent")}>
                          {language.t("web.workflow.restartAgent")}
                        </button>
                      </Show>
                    </div>
                  </Show>
                  <Show when={state.detailError}>
                    <p role="alert">{state.detailError}</p>
                  </Show>
                  <Show when={state.detailLoading && (!props.onClose || !transcript().length)}>
                    <Show when={props.onClose} fallback={<WebLoading />}>
                      <div class="web-subagent-loading" role="status" aria-label={language.t("common.loading")}>
                        <span class="web-loading-ring" aria-hidden="true" />
                      </div>
                    </Show>
                  </Show>
                  <Show when={child().sessionId} keyed fallback={<p>{language.t("web.workflow.noTranscript")}</p>}>
                    {(id) => (
                      <div
                        class="web-workflow-transcript-container"
                        classList={{ "web-subagent-detail": !!props.onClose }}
                      >
                        <DataProvider
                          directory={sdk.directory}
                          onNavigateToSession={(target) => {
                            const known = run()?.agents.find((item) => item.sessionId === target)
                            setState(known ? { agentID: known.id, nestedSessionID: "" } : { nestedSessionID: target })
                          }}
                          onSessionHref={() => ""}
                          data={{
                            ...sync.session.data,
                            session: Object.values(sync.session.data.info).filter((item): item is Session => !!item),
                          }}
                        >
                          <WorkflowTranscript
                            sync={sync}
                            sessionID={id}
                            messages={transcript()}
                            scrollHistory={!!props.onClose}
                            renderMessage={
                              props.onClose
                                ? (message, imageGroups, processGroups) => {
                                    const key = `${id}:${message.role === "assistant" ? message.parentID : message.id}`
                                    return (
                                      <WebSubagentMessage
                                        imageGroups={imageGroups()}
                                        processGroups={processGroups()}
                                        message={message}
                                        messages={transcript()}
                                        sync={sync}
                                        sessionID={id}
                                        processOpen={!!state.process[key]}
                                        toolState={state.tools}
                                        onToolChange={(id, open) => setState("tools", id, open)}
                                        onProcessChange={(open) => setState("process", key, open)}
                                      />
                                    )
                                  }
                                : undefined
                            }
                            onLoad={() => setState("detailError", "")}
                            onError={(selectedID, error) => {
                              if (current() && detailSessionID() === selectedID)
                                setState("detailError", formatServerError(error, language.t))
                            }}
                          />
                        </DataProvider>
                      </div>
                    )}
                  </Show>
                </>
              )}
            </Show>
            <Show when={state.saving}>
              <form
                class="web-workflow-save"
                onSubmit={(event) => {
                  event.preventDefault()
                  void change("save")
                }}
              >
                <label for="workflow-name">{language.t("web.workflow.name")}</label>
                <input
                  autofocus
                  id="workflow-name"
                  required
                  pattern="[a-z0-9]+(-[a-z0-9]+)*"
                  value={state.name}
                  disabled={state.pending}
                  onInput={(event) => setState("name", event.currentTarget.value)}
                />
                <label for="workflow-scope">{language.t("web.workflow.scope")}</label>
                <select
                  id="workflow-scope"
                  value={state.scope}
                  disabled={state.pending}
                  onChange={(event) => setState("scope", event.currentTarget.value as "project" | "personal")}
                >
                  <option value="project">{language.t("web.workflow.project")}</option>
                  <option value="personal">{language.t("web.workflow.personal")}</option>
                </select>
                <button type="submit" disabled={state.pending}>
                  {language.t("web.workflow.save")}
                </button>
              </form>
            </Show>
            <Show when={state.confirm}>
              {(action) => (
                <div role="group" aria-label={language.t("web.workflow.confirm")}>
                  <p>
                    {language.t("web.workflow.confirm")} {action() === "stop" ? selected().name : agent()?.label}
                  </p>
                  <button autofocus disabled={state.pending} onClick={() => void change(action())}>
                    {language.t(`web.workflow.${action()}`)}
                  </button>
                </div>
              )}
            </Show>
            <Show when={!props.onClose || state.confirm || state.saving}>
              <button disabled={state.pending} onClick={back}>
                {language.t("common.goBack")}
              </button>
            </Show>
          </>
        )}
      </Show>
      <Show when={state.page !== "list" && !run() && !state.loading}>
        <p>{language.t("web.workflow.missing")}</p>
        <button onClick={back}>{language.t("common.goBack")}</button>
      </Show>
      <Show when={permissionRequest()} keyed>
        {(request) => (
          <div data-workflow-permission={request.id}>
            <SessionPermissionDock request={request} responding={state.responding === request.id} onDecide={decide} />
          </div>
        )}
      </Show>
      <Show when={state.pending && !permissionRequest()}>
        <p>
          <WebLoading fill />
        </p>
      </Show>
    </div>
  )
  if (props.onClose) return body
  return (
    <DialogV2
      size={state.page === "list" ? "normal" : "x-large"}
      class="web-workflow-dialog"
      classList={{
        "web-workflow-agent-dialog":
          state.page === "agent" &&
          !!agent()?.sessionId &&
          !state.confirm &&
          !state.error &&
          !state.detailError &&
          !agent()?.error &&
          !run()?.dynamic?.error,
      }}
    >
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{language.t("web.workflow.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody>{body}</DialogBody>
    </DialogV2>
  )
}

export function WorkflowTranscript(props: {
  sync: ServerSync
  sessionID: string
  messages: Message[]
  scrollHistory?: boolean
  onLoad: () => void
  onError: (sessionID: string, error: unknown) => void
  renderMessage?: (message: Message, imageGroups: () => ReturnType<typeof childImageGroups>, processGroups: () => ReturnType<typeof childProcessGroups>) => JSX.Element
}) {
  const language = useLanguage()
  const visibleParts = (message: Message) => visibleRevertParts(
    props.sync.session.parts(message.id), message.id, props.sync.session.data.info[props.sessionID]?.revert,
  )
  const processGroups = createMemo(() => childProcessGroups(
    props.renderMessage ? props.messages : [], visibleParts, props.sync.session.data.part_text_accum_delta,
  ))
  const imageGroups = createMemo(() => childImageGroups(
    props.renderMessage ? props.messages.filter(message => message.role === "user") : [],
    visibleParts, props.sync.session.data.part_text_accum_delta,
  ))
  const lifetime = { alive: true }
  onCleanup(() => {
    lifetime.alive = false
  })
  let content: HTMLDivElement | undefined
  const [state, setState] = createStore({
    viewport: undefined as HTMLDivElement | undefined,
    toolOpen: {} as Record<string, boolean | undefined>,
    jump: false,
    following: false,
  })
  let scrollFrame: number | undefined
  const scheduleScrollState = () => {
    if (scrollFrame !== undefined) return
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined
      const viewport = state.viewport
      if (!viewport?.isConnected) return
      const distance = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
      setState("jump", distance > 300)
      if (downward && distance <= 1) setState("following", true)
    })
  }
  onCleanup(() => {
    if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
  })
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLElement>({
    get count() {
      return props.messages.length
    },
    // Template-owned refs have no window. Like FileTree's scroll boundary,
    // wait until mount before the virtualizer binds its resize observer.
    getScrollElement: () => (state.viewport?.isConnected ? state.viewport : null),
    estimateSize: () => 160,
    onChange: scheduleScrollState,
    get getItemKey() {
      const messages = props.messages
      return (index: number) => messages[index]?.id ?? `removed:${index}`
    },
    get anchorTo() {
      return state.following || props.scrollHistory && props.sync.session.history.loading(props.sessionID) ? "end" : "start"
    },
    get followOnAppend() {
      return state.following
    },
    scrollToFn: (offset, options, instance) => {
      // Prepending must expose the new height before restoring the visible row.
      if (content) content.style.height = `${instance.getTotalSize()}px`
      elementScroll(offset, options, instance)
    },
    overscan: 5,
  })
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, list) => {
    // A long visible reply can start above the viewport while streaming below
    // it. Only preceding rows may move the reading anchor as their sizes change.
    const anchor = list.getVirtualItemForOffset(list.getLogicalScrollOffset())?.index
    return anchor !== undefined && item.index < anchor
  }
  // Virtual item objects change on measurement; a visible message must keep
  // its DOM and Markdown layout while preceding rows acquire their real height.
  const rows = createMemo(() => new Map(virtualizer.getVirtualItems().map((item) => [item.key, item] as const)))
  type PrependRequest = { sessionID: string; anchor?: { key: string; offset: number } }
  const pending = {
    current: undefined as PrependRequest | undefined,
  }
  const updateAnchor = () => {
    const viewport = state.viewport
    const request = pending.current
    if (!viewport || !request || request.sessionID !== props.sessionID) return
    const item = virtualizer.getVirtualItemForOffset(viewport.scrollTop)
    if (item) request.anchor = { key: String(item.key), offset: viewport.scrollTop - item.start }
  }
  const loadOlder = async () => {
    const selectedID = props.sessionID
    const viewport = state.viewport
    if (
      !viewport ||
      pending.current ||
      props.sync.session.history.loading(selectedID) ||
      !props.sync.session.history.more(selectedID)
    )
      return
    const request: PrependRequest = { sessionID: selectedID }
    pending.current = request
    props.onLoad()
    updateAnchor()
    if (!props.scrollHistory) {
      viewport.focus({ preventScroll: true })
    }
    await props.sync.session.history
      .loadMore(selectedID)
      .then(() => {
        if (!lifetime.alive || props.sessionID !== selectedID || pending.current !== request) return
        pending.current = undefined
        const anchor = request.anchor
        if (!anchor) return
        const index = props.messages.findIndex((message) => message.id === anchor.key)
        if (index < 0) return
        const position = virtualizer.getOffsetForIndex(index, "start")
        if (position) virtualizer.scrollToOffset(position[0] + anchor.offset)
      })
      .catch((error: unknown) => {
        if (lifetime.alive) props.onError(selectedID, error)
      })
      .finally(() => {
        if (pending.current === request) pending.current = undefined
      })
  }
  let previousTop = 0
  let scrollIntent = false
  let downward = false
  let touchY = 0
  const nearTop = () => {
    if (props.scrollHistory && scrollIntent && state.viewport && state.viewport.scrollTop <= 64) {
      scrollIntent = false
      void loadOlder()
    }
  }
  onMount(() => {
    const viewport = state.viewport
    if (!viewport) return
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || scrollWheelOwner(viewport, event.target, event.deltaY) !== viewport) return
      scrollIntent = !!props.scrollHistory && event.deltaY < 0
      downward = event.deltaY > 0
      if (event.deltaY < 0) setState("following", false)
      nearTop()
    }
    const start = (event: TouchEvent) => {
      downward = false
      setState("following", false)
      touchY = event.touches[0]?.clientY ?? 0
    }
    const move = (event: TouchEvent) => {
      const next = event.touches[0]?.clientY ?? touchY
      if (scrollWheelOwner(viewport, event.target, touchY - next) !== viewport) return
      scrollIntent = next > touchY
      downward = next < touchY
      if (scrollIntent) setState("following", false)
      touchY = next
      nearTop()
    }
    viewport.addEventListener("wheel", wheel, { passive: true })
    viewport.addEventListener("touchstart", start, { passive: true })
    viewport.addEventListener("touchmove", move, { passive: true })
    onCleanup(() => {
      viewport.removeEventListener("wheel", wheel)
      viewport.removeEventListener("touchstart", start)
      viewport.removeEventListener("touchmove", move)
    })
  })
  return (
    <>
      <Show when={!props.scrollHistory && props.sync.session.history.more(props.sessionID)}>
        <button disabled={props.sync.session.history.loading(props.sessionID)} onClick={() => void loadOlder()}>
          {language.t("web.workflow.older")}
        </button>
      </Show>
      {/* Cached history also revalidates in the background; only a user-requested
          prepend belongs to the loading indicator above the conversation. */}
      <Show when={props.scrollHistory && props.sync.session.history.loading(props.sessionID) && pending.current}>
        <div
          class="web-subagent-history-loading"
          role="status"
          aria-label={language.t("session.messages.loadingEarlier")}
        >
          <span class="web-loading-ring" aria-hidden="true" />
        </div>
      </Show>
      <div
        ref={(element) => setState("viewport", element)}
        class="web-workflow-transcript"
        data-session-id={props.sessionID}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          downward = ["End", "ArrowDown", "PageDown", " "].includes(event.key)
          setState("following", event.key === "End")
          scrollIntent = ["Home", "ArrowUp", "PageUp"].includes(event.key)
          nearTop()
        }}
        onPointerDown={(event) => {
          downward = false
          setState("following", false)
          if (event.target === event.currentTarget) scrollIntent = true
        }}
        onScroll={(event) => {
          scheduleScrollState()
          updateAnchor()
          if (!props.scrollHistory) return
          const top = event.currentTarget.scrollTop
          if (top < previousTop) nearTop()
          previousTop = top
        }}
        tabindex={0}
      >
        <div ref={content} style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
          <For each={[...rows().keys()]}>
            {(key) => {
              const initial = rows().get(key)!
              const row = () => rows().get(key) ?? initial
              return (
                <Show when={props.messages[row().index]}>
                  {(message) => (
                    <article
                      data-message-id={message().id}
                      data-message-role={message().role}
                      data-index={row().index}
                      ref={(element) =>
                        queueMicrotask(() => {
                          if (element.isConnected) virtualizer.measureElement(element)
                        })
                      }
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${row().start}px)`,
                      }}
                    >
                      <Show
                        when={props.renderMessage}
                        fallback={
                          <>
                            <strong>{message().role === "user" ? "Prompt" : "Agent"}</strong>
                            <For
                              each={visibleRevertParts(
                                props.sync.session.parts(message().id),
                                message().id,
                                props.sync.session.data.info[props.sessionID]?.revert,
                              )}
                            >
                              {(part) => (
                                <Part
                                  part={part}
                                  message={message()}
                                  virtualizeDiff
                                  toolOpen={state.toolOpen[partTextKey(part)]}
                                  onToolOpenChange={(open) => setState("toolOpen", partTextKey(part), open)}
                                />
                              )}
                            </For>
                          </>
                        }
                      >
                        {(render) => render()(message(), imageGroups, processGroups)}
                      </Show>
                    </article>
                  )}
                </Show>
              )
            }}
          </For>
        </div>
        <Show when={props.renderMessage && !props.messages.length}>
          <WebSubagentTurnState sync={props.sync} sessionID={props.sessionID} messages={props.messages} />
        </Show>
      </div>
      <Show when={props.renderMessage && state.jump}>
        <div class="web-subagent-latest" data-slot="subagent-jump-to-latest">
          <WebJumpToLatest onClick={() => {
            setState("following", true)
            virtualizer.scrollToEnd()
          }} />
        </div>
      </Show>
    </>
  )
}
