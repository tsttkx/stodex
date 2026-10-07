import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { createVirtualizer, elementScroll } from "@tanstack/solid-virtual"
import { Dialog } from "@stodex-ai/ui/dialog"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { DataProvider } from "@stodex-ai/session-ui/context"
import { Part } from "@stodex-ai/session-ui/message-part"
import type { CoordinatorState, Message, Session, SessionStatus, SessionUsageResponse } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError, isLocalSessionNotFoundError, isSessionNotFoundError } from "@/utils/server-errors"
import { revertedMessageIDs, visibleRevertParts } from "@/utils/session-revert"
import {
  sessionWorkflowRuns,
  workflowItems,
  workflowRuns,
  workflowTokens,
  type MessageBundle,
  type WorkflowAgent,
  type WorkflowItem,
} from "@/utils/web-workflow-data"
import "./dialog-web-workflows.css"

// CCB's Workflow list -> Phases/Agents -> child transcript navigation. Both
// engines retain their existing control APIs and permission boundaries.
export function DialogWebWorkflows(props: { sdk: DirectorySDK; sync: ServerSync; sessionID?: string }) {
  const sdk = props.sdk
  const sync = props.sync
  const sessionID = props.sessionID
  const language = useLanguage()
  const dialog = useDialog()
  const lifetime = { alive: true, reading: false, refresh: false }
  const usageCache = new Map<string, { updatedAt: number; usage: SessionUsageResponse }>()
  const abort = new AbortController()
  const options = { throwOnError: true as const, signal: abort.signal }
  const [state, setState] = createStore({
    items: [] as WorkflowItem[],
    page: "list" as "list" | "phases" | "agent",
    history: false,
    runID: "",
    agentID: "",
    nestedSessionID: "",
    phase: undefined as string | undefined,
    loading: true,
    pending: false,
    error: "",
    detailError: "",
    detailLoading: false,
    confirm: undefined as "stop" | "stopAgent" | "restartAgent" | undefined,
    saving: false,
    name: "",
    scope: "project" as "project" | "personal",
    saved: "",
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
  const visible = createMemo(() => state.items.filter((item) => (state.history ? !active(item) : active(item))))
  const phases = createMemo(() => {
    const selected = run()
    if (!selected) return []
    // CCB mergePhases: declared order, then recorded phases, then agent-only phases.
    return [
      ...new Set([
        ...(selected.declaredPhases ?? []),
        ...(selected.dynamic?.phases.map((item) => item.title) ?? []),
        ...selected.agents.flatMap((item) => (item.phase ? [item.phase] : [])),
      ]),
    ].map((id) => {
      const agents = selected.agents.filter((item) => item.phase === id)
      const actual = selected.dynamic?.phases.find((item) => item.title === id)
      const done = agents.filter((item) => item.status === "completed").length
      return {
        id,
        name: selected.phaseNames?.[id] ?? id,
        done,
        total: agents.length,
        status: agents.some((item) => item.status === "running" || item.status === "permission")
          ? "running"
          : agents.some((item) => item.status === "paused")
            ? "paused"
            : agents.some((item) => item.status === "failed")
              ? "failed"
              : agents.some((item) => item.status === "stopped")
                ? "stopped"
                : actual?.status === "done" || agents.length
                  ? "completed"
                  : actual?.status === "running"
                    ? "running"
                    : "pending",
      }
    })
  })
  const agents = createMemo(
    () => run()?.agents.filter((item) => state.phase === undefined || item.phase === state.phase) ?? [],
  )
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
    if (lifetime.reading || !sessionID) {
      if (!sessionID) setState("loading", false)
      return
    }
    lifetime.reading = true
    await (async () => {
      const [coordinator, dynamic, children, status, permissions] = await Promise.all([
        sdk.client.experimental.coordinator.state({ sessionID, history: "include" }, options),
        sdk.client.experimental.dynamicWorkflow.state({}, options),
        sdk.client.session.children({ sessionID }, options),
        sdk.client.session.status({}, options),
        sdk.client.permission.list({}, options),
      ])
      const sessions = new Map<string, Session>(children.data.map((item) => [item.id, item]))
      const messages = { [sessionID]: bundles(sessionID) }
      const dynamicRuns = sessionWorkflowRuns(
        workflowRuns(dynamic.data.runs),
        sessionID,
        [...sessions.values()],
        messages,
      )
      const snapshots: CoordinatorState = coordinator.data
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
        if (!lifetime.alive) return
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
        { ...sync.session.data.session_status, ...status.data } as Record<string, SessionStatus>,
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
        if (!lifetime.alive) return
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
      if (!lifetime.alive) return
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
      setState("error", "")
    })()
      .catch((error: unknown) => {
        if (lifetime.alive) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        lifetime.reading = false
        if (lifetime.alive) setState("loading", false)
        if (lifetime.alive && lifetime.refresh) {
          lifetime.refresh = false
          void read()
        }
      })
  }
  const showHistory = (history: boolean) => {
    setState("history", history)
    if (lifetime.reading) {
      lifetime.refresh = true
      return
    }
    void read()
  }
  onMount(() => {
    void read()
    const timer = setInterval(() => {
      if (!state.pending) void read()
    }, 3000)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(() => {
    lifetime.alive = false
    abort.abort()
  })
  createEffect(() => {
    state.page
    detailSessionID()
    state.history
    state.saving
    state.confirm
    queueMicrotask(() => {
      if (lifetime.alive)
        (
          content?.querySelector<HTMLElement>("[autofocus]") ??
          content?.querySelector<HTMLElement>("[data-workflow-row]") ??
          content?.querySelector<HTMLElement>("button:not(:disabled)") ??
          content
        )?.focus()
    })
  })
  createEffect(() => {
    const id = detailSessionID()
    if (!id) return
    const selection = { alive: true }
    sync.session.pin(id)
    setState({ detailLoading: true, detailError: "" })
    void sync.session
      .sync(id, { force: true })
      .catch((error: unknown) => {
        if (selection.alive) setState("detailError", formatServerError(error, language.t))
      })
      .finally(() => {
        if (selection.alive) setState("detailLoading", false)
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
    if (state.page === "phases") return setState({ page: "list", runID: "", phase: undefined, saved: "" })
    dialog.close()
  }
  const change = async (
    action: "pause" | "resume" | "stop" | "stopAgent" | "restartAgent" | "save" | "resumeRun" | "rerun",
  ) => {
    const selected = run()
    const child = agent()
    if (!sessionID || !selected || state.pending) return
    setState({ pending: true, error: "", saved: "" })
    await (async () => {
      if (action === "save") {
        const input = { runId: selected.id, sessionID, name: state.name.trim(), scope: state.scope }
        const response =
          selected.kind === "static"
            ? await sdk.client.experimental.coordinator.save({ workflowSavePayload: input }, options)
            : await sdk.client.experimental.dynamicWorkflow.save({ workflowSavePayload: input }, options)
        if (!response.data.ok) throw new Error(response.data.reason ?? "Workflow could not be saved")
        const commands = await sdk.client.command.list({}, options)
        sync.child(sdk.directory)[1]("command", reconcile(commands.data))
        if (lifetime.alive) setState({ saved: response.data.path ?? input.name, saving: false })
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
        if (lifetime.alive && response.data.runId) setState({ runID: response.data.runId, history: false })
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
        if (lifetime.alive) {
          setState("confirm", undefined)
          await read()
        }
      })
      .catch((error: unknown) => {
        if (lifetime.alive) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (lifetime.alive) setState("pending", false)
      })
  }
  const statusText = (status: string) => language.t(`web.workflow.status.${status}` as "web.workflow.status.running")
  const metrics = (item: WorkflowAgent) =>
    `${item.role}${item.attempt ? ` · #${item.attempt}` : ""} · ${item.model ?? "—"} · ${item.tokenCount ?? "—"} tokens · ${item.toolCount ?? "—"} tools`
  return (
    <Dialog title={language.t("web.workflow.title")} size={state.page === "list" ? "normal" : "x-large"}>
      <div
        ref={content}
        tabindex={-1}
        class="web-workflows"
        data-component="web-workflows"
        data-page={state.page}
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
          const rows = [...row.parentElement!.querySelectorAll<HTMLElement>("[data-workflow-row]")]
          const index = rows.indexOf(row) + (event.key === "ArrowUp" ? -1 : 1)
          event.preventDefault()
          rows[Math.max(0, Math.min(index, rows.length - 1))]?.focus()
        }}
      >
        <p class="web-workflow-directory" title={sdk.directory}>
          {sdk.directory}
        </p>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={state.saved}>
          <p role="status">{state.saved}</p>
        </Show>
        <Show when={state.loading}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
        <Show when={state.page === "list"}>
          <div class="web-workflow-actions">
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
                  class="web-workflow-row"
                  onClick={() => setState({ runID: item.id, page: "phases", phase: undefined, error: "" })}
                >
                  <strong title={item.name}>{item.name}</strong>
                  <span>
                    {item.kind === "static" ? "Static Workflow" : "Dynamic Workflow"} · {statusText(item.status)}
                  </span>
                  <span>{item.description}</span>
                  <small>
                    {item.agentDone}/{item.agentTotal} Agents · {item.tokens ?? "—"} tokens ·{" "}
                    {new Date(item.startedAt).toLocaleString()}
                  </small>
                </button>
              )}
            </For>
            <Show when={!state.loading && !visible().length}>
              <p>{language.t(state.history ? "web.workflow.emptyHistory" : "web.workflow.empty")}</p>
            </Show>
          </div>
        </Show>
        <Show when={state.page !== "list" && run()}>
          {(selected) => (
            <>
              <header>
                <strong>{selected().name}</strong>
                <span>
                  {selected().kind === "static" ? "Static Workflow" : "Dynamic Workflow"} ·{" "}
                  {statusText(selected().status)}
                </span>
                <p>{selected().description}</p>
              </header>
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
                <div class="web-workflow-phases">
                  <nav aria-label="Phases">
                    <h3>Phases</h3>
                    <button
                      data-workflow-row
                      aria-pressed={state.phase === undefined}
                      onClick={() => setState("phase", undefined)}
                    >
                      All
                    </button>
                    <For each={phases()}>
                      {(phase) => (
                        <button
                          data-workflow-row
                          aria-pressed={state.phase === phase.id}
                          onClick={() => setState("phase", phase.id)}
                        >
                          <strong>{phase.name}</strong>
                          <span>
                            {statusText(phase.status)} · {phase.done}/{phase.total}
                          </span>
                        </button>
                      )}
                    </For>
                  </nav>
                  <section aria-label="Agents">
                    <h3>Agents</h3>
                    <For each={agents()}>
                      {(item) => (
                        <button
                          data-workflow-row
                          data-agent-id={item.id}
                          class="web-workflow-row"
                          onClick={() => setState({ agentID: item.id, page: "agent" })}
                        >
                          <strong>{item.label}</strong>
                          <span>
                            {statusText(item.status)}
                            {item.scope ? ` · ${item.scope}` : ""}
                          </span>
                          <small>{metrics(item)}</small>
                        </button>
                      )}
                    </For>
                    <Show when={!agents().length}>
                      <p>{language.t("web.workflow.noAgents")}</p>
                    </Show>
                  </section>
                </div>
              </Show>
              <Show when={state.page === "agent" && !state.confirm && agent()}>
                {(child) => (
                  <>
                    <h3>{child().label}</h3>
                    <p>
                      <Show when={!state.nestedSessionID}>{statusText(child().status)} · </Show>
                      {metrics(child())}
                    </p>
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
                    <Show when={state.detailLoading}>
                      <p role="status">{language.t("common.loading")}</p>
                    </Show>
                    <Show when={child().sessionId} keyed fallback={<p>{language.t("web.workflow.noTranscript")}</p>}>
                      {(id) => (
                        <div>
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
                              onLoad={() => setState("detailError", "")}
                              onError={(selectedID, error) => {
                                if (lifetime.alive && detailSessionID() === selectedID)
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
              <button disabled={state.pending} onClick={back}>
                {language.t("common.goBack")}
              </button>
            </>
          )}
        </Show>
        <Show when={state.page !== "list" && !run() && !state.loading}>
          <p>{language.t("web.workflow.missing")}</p>
          <button onClick={back}>{language.t("common.goBack")}</button>
        </Show>
        <Show when={state.pending}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
      </div>
    </Dialog>
  )
}

export function WorkflowTranscript(props: {
  sync: ServerSync
  sessionID: string
  messages: Message[]
  onLoad: () => void
  onError: (sessionID: string, error: unknown) => void
}) {
  const language = useLanguage()
  const lifetime = { alive: true }
  onCleanup(() => {
    lifetime.alive = false
  })
  let content: HTMLDivElement | undefined
  const [state, setState] = createStore({
    viewport: undefined as HTMLDivElement | undefined,
    toolOpen: {} as Record<string, boolean | undefined>,
  })
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLElement>({
    get count() {
      return props.messages.length
    },
    // Template-owned refs have no window. Like FileTree's scroll boundary,
    // wait until mount before the virtualizer binds its resize observer.
    getScrollElement: () => (state.viewport?.isConnected ? state.viewport : null),
    estimateSize: () => 160,
    get getItemKey() {
      const messages = props.messages
      return (index: number) => messages[index]?.id ?? `removed:${index}`
    },
    anchorTo: "start",
    scrollToFn: (offset, options, instance) => {
      // Prepending must expose the new height before restoring the visible row.
      if (content) content.style.height = `${instance.getTotalSize()}px`
      elementScroll(offset, options, instance)
    },
    overscan: 5,
  })
  const pending = {
    current: undefined as { sessionID: string; anchor?: { key: string; offset: number } } | undefined,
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
    if (!viewport || props.sync.session.history.loading(selectedID)) return
    const request: NonNullable<typeof pending.current> = { sessionID: selectedID }
    pending.current = request
    updateAnchor()
    props.onLoad()
    // The load button is disabled now and removed after the final page.
    viewport.focus({ preventScroll: true })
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
  return (
    <>
      <Show when={props.sync.session.history.more(props.sessionID)}>
        <button disabled={props.sync.session.history.loading(props.sessionID)} onClick={() => void loadOlder()}>
          {language.t("web.workflow.older")}
        </button>
      </Show>
      <div
        ref={(element) => setState("viewport", element)}
        class="web-workflow-transcript"
        data-session-id={props.sessionID}
        onScroll={updateAnchor}
        tabindex={0}
      >
        <div ref={content} style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
          <For each={virtualizer.getVirtualItems()}>
            {(row) => (
              <Show when={props.messages[row.index]}>
                {(message) => (
                  <article
                    data-message-id={message().id}
                    data-index={row.index}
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
                      transform: `translateY(${row.start}px)`,
                    }}
                  >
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
                          toolOpen={state.toolOpen[part.id]}
                          onToolOpenChange={(open) => setState("toolOpen", part.id, open)}
                        />
                      )}
                    </For>
                  </article>
                )}
              </Show>
            )}
          </For>
        </div>
      </div>
    </>
  )
}
