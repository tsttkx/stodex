import { DisclosurePanel } from "@/components/disclosure-panel"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createMemo, createSignal, createUniqueId, For, lazy, Show, Suspense } from "solid-js"
import type { DynamicWorkflowRunProgress, WorkbenchSummary } from "@stodex-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { getRelativeTime } from "@/utils/time"
import { WebSessionCardIcon } from "../web-session-card-icon"
import { WorkbenchIcon } from "./icon"
import { useWorkbenchText } from "./copy"
import { ongoing, type CanvasActivity } from "./canvas-data"
import { WorkflowRunControls, type WorkflowRunAction } from "./workflow-run-controls"
import "../web-subagents.css"
import "./canvas-activity.css"

const LogDetail = lazy(() => import("./workflow-log-detail").then((module) => ({ default: module.WorkflowLogDetail })))
const states = ["canvasRunning", "canvasDrafting", "canvasPublished", "canvasFinished"] as const
type Run = DynamicWorkflowRunProgress

export type CanvasEntry = {
  id: string
  at: number
  item?: WorkbenchSummary
  draft?: WorkbenchSummary
  run?: Run
}

export function conversationCanvasEntries(activity: CanvasActivity | undefined, sessionID: string | undefined) {
  const entries = new Map<string, CanvasEntry>()
  if (!sessionID || !activity) return entries
  const drafts = new Set(activity.drafts().map((item) => item.id))
  for (const item of activity.items()) {
    if (item.sourceSessionID === sessionID)
      entries.set(item.id, { id: item.id, at: item.createdAt ?? item.updatedAt, item, draft: drafts.has(item.id) ? item : undefined })
  }
  for (const run of activity.runs()) {
    if (!run.canvas || (run.hostSessionID !== sessionID && run.canvas.conversationID !== sessionID)) continue
    const id = run.canvas.itemID
    const at = Number(run.startedAt)
    const entry = entries.get(id) ?? { id, at, item: activity.items().find((item) => item.id === id) }
    const primary = entry.run && (ongoing(entry.run) === ongoing(run)
      ? Number(entry.run.startedAt) >= at
      : ongoing(entry.run)) ? entry.run : run
    entries.set(id, { ...entry, at: Math.min(entry.at, at), run: primary })
  }
  return entries
}

function runLabel(run: Run) {
  if (run.status === "running") return run.paused ? "canvasPaused" : "canvasRunning"
  if (run.status === "completed") return "canvasSucceeded"
  return run.status === "failed" ? "canvasFailed" : "canvasStopped"
}

function runTitle(run: Run, item?: WorkbenchSummary) {
  return run.canvas?.title || item?.title || run.workflowName
}

function progress(run: Run) {
  const traces = new Map((run.nodeTrace ?? []).filter((step) => step.scope === "root").map((step) => [step.node as string, step]))
  const definitions = run.canvas?.steps ?? [...traces].map(([id, step]) => ({ id, title: step.title }))
  const steps = definitions.map((step) => ({ ...step, status: traces.get(step.id)?.status ?? "pending" }))
  const settled = steps.filter((step) => ["completed", "skipped", "failed"].includes(step.status)).length
  const active = steps.find((step) => step.status === "running")
  return { steps, active, position: settled + (active ? 1 : 0), total: run.canvas?.steps?.length }
}

const runGlyphs = {
  running: "circle-play", completed: "circle-check", failed: "circle-alert", killed: "circle-stop",
} as const

function RunStatusIcon(props: { run: Run }) {
  return (
    <InterfaceIcon name={props.run.status === "running" && props.run.paused ? "circle-pause" : runGlyphs[props.run.status as keyof typeof runGlyphs] ?? "circle"} class="canvas-run-icon" />
  )
}

export function CanvasConversationCard(props: {
  entry: CanvasEntry
  expanded: boolean
  setExpanded: (open: boolean) => void
  openCanvas: (id: string) => void
  openRun: (id: string) => void
}) {
  const t = useWorkbenchText()
  const id = createUniqueId()
  const run = () => props.entry.run
  const value = createMemo(() => run() ? progress(run()!) : undefined)
  const title = () => props.entry.item?.title || (run() ? runTitle(run()!) : t("canvasWorkflow"))
  const subtitle = () => props.entry.item?.description || run()?.description
  const status = () => {
    const latest = run()
    if (!latest) return t(props.entry.draft ? "canvasDrafting" : "canvasPublished")
    const state = t(runLabel(latest))
    return props.entry.at < Number(latest.startedAt) ? `${t("canvasLatestRun")} · ${state}` : state
  }
  return (
    <section class="assistant-process canvas-conversation-card" data-canvas-card={props.entry.id} aria-label={title()}>
      <button class="assistant-process-header canvas-card-heading" type="button" aria-expanded={props.expanded} aria-controls={id}
        aria-label={`${title()} · ${status()} · ${t(props.expanded ? "canvasCollapse" : "canvasExpand")}`}
        onClick={() => props.setExpanded(!props.expanded)}>
        <WebSessionCardIcon kind="workflow" />
        <span class="canvas-inline-title">{title()}</span>
        <span class="canvas-inline-status">{status()}<Show when={run()?.status === "running" && value()?.total}> · {value()?.position}/{value()?.total}</Show></span>
        <span class="canvas-card-chevron" aria-hidden="true"><WebSessionCardIcon kind="disclosure" /></span>
      </button>
      <div id={id} class="assistant-process-steps-outer" classList={{ expanded: props.expanded }}
        inert={!props.expanded} aria-hidden={!props.expanded}>
        <div class="canvas-detail-clip">
          <div class="canvas-inline-detail">
            <Show when={subtitle()}>{(description) => <p>{description()}</p>}</Show>
            <Show when={value()?.steps.length}>
              <ol class="canvas-step-list" aria-label={t("canvasRunDetails")}>
                <For each={value()!.steps}>
                  {(step) => <li data-state={step.status}>
                    <span class="canvas-step-mark" aria-hidden="true">
                      <Show when={step.status === "completed"}><WorkbenchIcon name="check" /></Show>
                    </span>
                    <span class="canvas-step-name" title={step.title}>{step.title}</span>
                    <small>{t(step.status === "completed" ? "canvasStepDone" : step.status === "failed" ? "canvasFailed" :
                      step.status === "running" ? run()?.paused ? "canvasPaused" : "canvasRunning" :
                      step.status === "skipped" ? "canvasSkipped" : ongoing(run()!) ? "canvasPending" : "canvasStopped")}</small>
                  </li>}
                </For>
              </ol>
            </Show>
            <div class="canvas-card-actions">
              <Show when={props.entry.item}>
                {(item) => <button type="button" title={`${t("canvasOpen")} · ${item().revision.slice(0, 8)}`}
                  onClick={() => props.openCanvas(item().id)}><WorkbenchIcon name="open" />{t("canvasOpen")}</button>}
              </Show>
              <Show when={run()}>
                {(run) => <button type="button" title={`${t("canvasRunDetails")} · #${run().runId.slice(-8)}`}
                  onClick={() => props.openRun(run().runId)}><WebSessionCardIcon kind="details" />{t("canvasRunDetails")}</button>}
              </Show>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

export function CanvasWorkflowPanel(props: {
  activity: CanvasActivity
  runID?: string
  selectRun: (id?: string) => void
  openCanvas: (id?: string) => void
  openChat: (id?: string) => void
  close?: () => void
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const date = new Intl.DateTimeFormat(language.intl(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
  const stamp = (time: number | string) => Number.isFinite(Number(time)) ? date.format(Number(time)) : "—"
  const selected = () => props.activity.runs().find((run) => run.runId === props.runID)
  const published = createMemo(() => {
    const started = new Set(props.activity.runs().flatMap((run) => run.canvas ? [run.canvas.itemID] : []))
    return props.activity.items().filter((item) => item.revision === item.publishedRevision && !started.has(item.id))
  })
  const rows = createMemo(() => [
    ...props.activity.running().map((run) => ({ status: "canvasRunning" as const, run })),
    ...props.activity.drafts().toSorted((left, right) => right.updatedAt - left.updatedAt).map((item) => ({ status: "canvasDrafting" as const, item })),
    ...props.activity.finished().map((run) => ({ status: "canvasFinished" as const, run })),
    ...published().map((item) => ({ status: "canvasPublished" as const, item })),
  ])
  const duplicates = createMemo(() => {
    const titles = new Set<string>()
    const repeated = new Set<string>()
    for (const row of rows()) {
      const name = "item" in row ? row.item.title : runTitle(row.run)
      if (titles.has(name)) repeated.add(name)
      titles.add(name)
    }
    return repeated
  })
  const byKey = createMemo(() => new Map(rows().map((row) => ["item" in row ? row.item.id : row.run.runId, row] as const)))
  const choose = (run: Run) => {
    setError("")
    props.selectRun(run.runId)
  }
  const control = async (run: Run, action: WorkflowRunAction) => {
    if (busy() || !run.hostSessionID) return
    setBusy(true)
    setError("")
    try {
      const api = props.activity.sdk.client.experimental.dynamicWorkflow
      if (action === "recover" || action === "rerun") {
        const { data } = await api.relaunch({ dynamicWorkflowRelaunchPayload: {
          runId: run.runId, sessionID: run.hostSessionID, mode: action === "recover" ? "resume" : "rerun",
        } }, { throwOnError: true })
        if (!data.ok || !data.runId) throw new Error(data.reason || t("canvasLoadError"))
        props.selectRun(data.runId)
      } else {
        const { data } = await api.control({ dynamicWorkflowControlPayload: {
          runId: run.runId, sessionID: run.hostSessionID, action: action === "stop" ? "kill" : action,
        } }, { throwOnError: true })
        if (!data.ok) throw new Error(data.reason || t("canvasLoadError"))
      }
      props.activity.refresh()
    } catch (failure) {
      setError(formatServerError(failure, language.t))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section class="canvas-panel" aria-label={t("canvasWorkflow")} data-component="canvas-workflow-panel">
      <Show when={selected()?.runId} keyed>
        {(runID) => (
          <Suspense fallback={<p class="canvas-empty" role="status">{t("loading")}</p>}>
            <LogDetail summary={selected()!} onSnapshot={(run) => {
              if (run.runId === runID) props.activity.markRun(run)
            }} stamp={stamp} close={() => props.selectRun()} openChat={props.openChat}
              controls={<WorkflowRunControls run={selected()!} busy={busy()} onAction={action => void control(selected()!, action)} />} busy={busy()}>
              <Show when={error()}><p class="canvas-empty" role="alert">{error()}</p></Show>
            </LogDetail>
          </Suspense>
        )}
      </Show>
      <Show when={!selected()}>
        <div class="web-subagents-list canvas-panel-list">
          <Show when={props.activity.error()}>
            <p class="canvas-empty" role="alert">{t("canvasLoadError")} <button type="button" onClick={props.activity.refresh}>{t("retry")}</button></p>
          </Show>
          <For each={states}>{(state) => {
            const keys = createMemo(() => rows().filter((row) => row.status === state).map((row) => "item" in row ? row.item.id : row.run.runId))
            const [open, setOpen] = createSignal(true)
            const groupID = createUniqueId()
            return <Show when={state !== "canvasPublished" || keys().length}>
              <section data-canvas-group={state}>
                <div class="canvas-group-heading">
                  <h3><button type="button" aria-expanded={open()} aria-controls={groupID} onClick={() => setOpen(!open())}>
                    {t(state)} · {keys().length}</button></h3>
                  <Show when={state === "canvasRunning"}>
                    <button class="canvas-new" type="button" onClick={() => props.openCanvas()}><WorkbenchIcon name="plus" />{t("canvasNew")}</button>
                    <Show when={props.close}><button type="button" class="canvas-close" aria-label={language.t("common.close")} onClick={() => props.close?.()}><WebSessionCardIcon kind="tab-close" /></button></Show>
                  </Show>
                </div>
                <DisclosurePanel id={groupID} open={open()}>
                  <For each={keys()}>{(key) => {
                    const row = () => byKey().get(key)
                    const item = () => { const entry = row(); return entry && "item" in entry ? entry.item : undefined }
                    const run = () => { const entry = row(); return entry && "run" in entry ? entry.run : undefined }
                    const name = () => item()?.title ?? (run() ? runTitle(run()!) : "")
                    const revision = () => item()?.revision ?? run()?.canvas?.revision
                    const at = () => Number(item()?.updatedAt ?? run()?.updatedAt)
                    const iso = () => Number.isFinite(at()) ? new Date(at()).toISOString() : undefined
                    const steps = createMemo(() => run()?.status === "running" ? progress(run()!) : undefined)
                    const detail = () => run()?.paused || run()?.status === "failed" || run()?.status === "killed" ? t(runLabel(run()!)) :
                      steps()?.total ? `${steps()!.position}/${steps()!.total}` : undefined
                    return <button type="button" class="web-subagents-row canvas-panel-item" data-state={run()?.paused ? "paused" : run()?.status ?? "draft"}
                      title={[name(), run() ? t(runLabel(run()!)) : t(state), revision(), stamp(at())].filter(Boolean).join(" · ")} onClick={() => {
                        const draft = item()
                        if (draft) { props.openCanvas(draft.id); return }
                        if (run()) choose(run()!)
                      }}>
                      <span class="canvas-list-icon" aria-hidden="true"><Show when={run()} fallback={<WorkbenchIcon name={state === "canvasPublished" ? "published" : "draft"} />}>{(r) => <RunStatusIcon run={r()} />}</Show></span>
                      <strong>{name()}</strong>
                      <Show when={revision() && duplicates().has(name())}>
                        <span class="web-subagents-state">{revision()?.slice(0, 8)}</span>
                      </Show>
                      <Show when={detail()}><span class="web-subagents-state">{detail()}</span></Show>
                      <Show when={iso()}>{(date) => <time dateTime={date()} title={stamp(at())}>{Date.now() - at() >= 7 * 86_400_000 ? new Date(at()).toLocaleDateString(language.intl()) : getRelativeTime(date(), language.t)}</time>}</Show>
                      <Show when={item() ? props.activity.itemUnread(item()!) : run() && props.activity.runUnread(run()!)}><i class="canvas-unread" role="img" aria-label={t("canvasUnread")} /></Show>
                    </button>
                  }}</For>
                </DisclosurePanel>
              </section>
            </Show>
          }}</For>
          <Show when={!rows().length && !props.activity.error()}><p class="canvas-empty" role="status">{t(props.activity.loading() ? "loading" : "canvasEmpty")}</p></Show>
        </div>
      </Show>
    </section>
  )
}
