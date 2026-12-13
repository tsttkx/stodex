import { DisclosurePanel } from "@/components/disclosure-panel"
import { useSearchParams } from "@solidjs/router"
import { createEffect, createMemo, createSignal, createUniqueId, For, Index, Match, on, onCleanup, onMount, Show, Switch, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import type { DynamicWorkflowRunProgress } from "@stodex-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { formatServerError } from "@/utils/server-errors"
import { writeWebClipboard } from "@/utils/web-copy"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import { WorkflowIcon } from "./workflow-nodes"
import { mediaResults } from "./workflow-media"
import { WorkflowMediaGallery } from "./workflow-media-gallery"
import { workflowTokenBudget } from "./workflow-run-error"
import "./workflow-log-detail.css"

const tabs = ["logInput", "logResult", "logDetails", "logTrace"] as const

export function WorkflowLogLoadError(props: { error: unknown; fetching: boolean; retry: () => void }) {
  const language = useLanguage()
  const t = useWorkbenchText()
  return <div class="wb-studio-notice wb-log-load-error" role="alert">
    <span>{formatServerError(props.error, language.t)}</span>
    <button type="button" class="wb-secondary" disabled={props.fetching} onClick={props.retry}>{t("retry")}</button>
  </div>
}

function currentDetail(run: DynamicWorkflowRunProgress | null | undefined, summary: DynamicWorkflowRunProgress) {
  if (!run || run.runId !== summary.runId) return
  if (Number(run.startedAt) < Number(summary.startedAt)) return
  if (run.startedAt === summary.startedAt && Number(run.updatedAt) < Number(summary.updatedAt)) return
  return run
}

export function runDuration(ms: number) {
  return ms < 1000 ? Math.max(0, ms) + " ms" : Number((ms / 1000).toFixed(3)) + " s"
}

export function runTokens(run: DynamicWorkflowRunProgress) {
  const measured = run.agents.flatMap((agent) => typeof agent.tokenCount === "number" ? [agent.tokenCount] : [])
  return measured.length || (run.status !== "running" && !run.agents.length) ? measured.reduce((sum, n) => sum + n, 0) : undefined
}

function WorkflowError(props: { message: string }) {
  const w = useWorkflowText()
  const language = useLanguage()
  const budget = () => workflowTokenBudget(props.message)
  return <Show when={budget()} fallback={<p class="wb-studio-notice">{props.message}</p>}>{limit =>
    <section class="wb-studio-notice wb-log-budget-error" role="status">
      <strong>{w("tokenBudgetExhausted")}（{limit().toLocaleString(language.intl())} tokens）</strong>
      <p>{w("tokenBudgetExplanation")}</p>
      <p>{w("tokenBudgetRecovery")}</p>
      <details><summary>{w("originalError")}</summary><p>{props.message}</p></details>
    </section>
  }</Show>
}

function MediaOutput(props: { value?: unknown; text?: string; size?: number; title: string; empty: string; directory: string }) {
  const w = useWorkflowText()
  const batch = createMemo(() => mediaResults(props.value))
  const data = () => <JsonBlock title={props.title} value={props.text} size={props.size} empty={props.empty} />
  return <Show when={batch().files.size} fallback={data()}>
    <WorkflowMediaGallery result={batch()} directory={props.directory} />
    <details class="wb-media-data"><summary>{w("outputData")}</summary>{data()}</details>
  </Show>
}

function JsonBlock(props: { title: string; value?: string; size?: number; empty: string }) {
  const w = useWorkflowText()
  const platform = usePlatform()
  const [feedback, setFeedback] = createSignal("")
  let dialog!: HTMLDialogElement
  let reset: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(reset))
  async function copy() {
    if (props.value === undefined) return
    const ok = await (platform.writeClipboardText ? platform.writeClipboardText(props.value) : writeWebClipboard(props.value)).then(() => true, () => false)
    setFeedback(w(ok ? "copied" : "logCopyError"))
    clearTimeout(reset)
    reset = setTimeout(() => setFeedback(""), 1800)
  }
  const [expanded, setExpanded] = createSignal(false)
  const lines = createMemo(() => props.value?.split("\n") ?? [])
  const source = () => (
    <div class="wb-log-source" tabindex="0" aria-label={props.title}>
      <For each={lines()}>{(line, index) => <div class="wb-log-line">
        <span aria-hidden="true">{index() + 1}</span>
        <code><For each={line.match(/"(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|[^"]+|"/g) ?? [line]}>{(part) =>
          <span data-syntax={part.startsWith('"') ? part.endsWith(":") ? "key" : "string" : "literal"}>{part}</span>
        }</For></code>
      </div>}</For>
    </div>
  )
  return <section class="wb-log-json" aria-label={props.title}>
    <header><strong>{props.title}</strong>
      <Show when={props.value !== undefined}>
        <span role="status">{feedback()}</span>
        <button type="button" title={w("logCopy")} aria-label={w("logCopy")} onClick={() => void copy()}><WorkflowIcon name="copy" /></button>
        <button type="button" title={w("logExpand")} aria-label={w("logExpand")} onClick={() => { setExpanded(true); dialog.showModal() }}><WorkflowIcon name="fit" /></button>
      </Show>
    </header>
    <Show when={props.value !== undefined} fallback={<p class="wb-log-empty">{props.empty}</p>}>{source()}</Show>
    <Show when={(props.size ?? 0) > (props.value?.length ?? 0)}><small>{w("logPreview")} · {props.value?.length ?? 0} / {props.size}</small></Show>
    <dialog class="wb-log-enlarged" ref={dialog} aria-label={props.title} onClose={() => setExpanded(false)}
      on:keydown={(event) => {
        if (event.key !== "Escape") return
        event.preventDefault()
        event.stopPropagation()
        dialog.close()
      }}>
      <header><strong>{props.title}</strong><span role="status">{feedback()}</span>
        <button type="button" aria-label={w("logCopy")} onClick={() => void copy()}><WorkflowIcon name="copy" /></button>
        <button type="button" aria-label={w("logClose")} onClick={() => dialog.close()}><WorkflowIcon name="close" /></button>
      </header>
      <Show when={expanded()}>{source()}</Show>
      <Show when={(props.size ?? 0) > (props.value?.length ?? 0)}><small>{w("logPreview")} · {props.value?.length} / {props.size}</small></Show>
    </dialog>
  </section>
}

export function WorkflowLogDetail(props: {
  directory?: string
  summary: DynamicWorkflowRunProgress
  onSnapshot: (run: DynamicWorkflowRunProgress) => void
  stamp: (at: number | string, date?: boolean) => string
  close: () => void
  openChat: (id?: string) => void
  controls?: JSX.Element
  busy: boolean
  title?: string
  children: JSX.Element
}) {
  const host = useSDK()
  const [, setSearchParams] = useSearchParams()
  const server = useServerSDK()
  const sdk = createMemo(() => props.directory ? server().ensureDirSdkContext(props.directory) : host())
  const language = useLanguage()
  const w = useWorkflowText()
  const id = createUniqueId()
  const [state, set] = createStore({ tab: "logResult" as typeof tabs[number], open: {} as Record<string, boolean> })
  const visibleTabs = () => props.title ? tabs : tabs.slice(1)
  const query = useQuery(() => ({
    queryKey: [sdk().scope, sdk().directory, "studio-log-detail", props.summary.runId, props.summary.startedAt],
    queryFn: async ({ signal }) => {
      const result = await sdk().client.workbench.runs({ id: props.summary.canvas?.itemID, runId: props.summary.runId }, { signal, throwOnError: true })
      const run = result.data.runs[0]
      return run ?? null
    },
    refetchInterval: (q) => props.summary.status === "running" || q.state.data?.status === "running" ? 1000 : false,
    staleTime: q => currentDetail(q.state.data, props.summary) && q.state.data?.status !== "running" ? Infinity : 0,
    refetchOnMount: true,
    retry: false,
    gcTime: 30_000,
  }))
  const snapshot = createMemo(() => currentDetail(query.isSuccess || query.isRefetchError ? query.data : undefined, props.summary))
  // The parent merges this detail into its summary. Notify only when the detail
  // changes, not when that merge replaces the parent summary object.
  createEffect(on(snapshot, run => { if (run) props.onSnapshot(run) }))
  // Resume can reuse the run ID. A terminal detail cache must not mask a newer
  // summary, or stop polling while that same run is executing again.
  const revision = createMemo(() => [props.summary.updatedAt, props.summary.status, props.summary.paused,
    props.summary.archive?.status, props.summary.archive?.count].join(":"))
  createEffect(on(revision, () => { void query.refetch() }, { defer: true }))
  createEffect(() => {
    const target = sdk()
    const statePath = `${target.directory}/.stodex/workflow-runs/${props.summary.runId}/state.json`.replaceAll("\\", "/").toLowerCase()
    const stop = server().event.listen(event => {
      if (event.details.type !== "file.watcher.updated") return
      if (event.details.properties.file.replaceAll("\\", "/").toLowerCase() !== statePath) return
      // Archival finishes after the run itself; refresh only this run, retaining
      // unrelated image/video elements and playback state.
      void query.refetch()
    })
    onCleanup(stop)
  })
  const run = () => snapshot() ?? props.summary
  const started = () => run().nodeTrace?.find((step) => step.kind === "start" && step.scope === "root")
  const output = createMemo(() => run().returnValue === undefined ? undefined : JSON.stringify(run().returnValue, null, 2))
  const empty = () => w(run().status === "running" ? "logPending" : "logNone")
  const duration = () => runDuration(Number(run().updatedAt) - Number(run().startedAt))
  const status = () => run().paused && run().status === "running" ? "paused" : run().status
  const selectTab = (event: KeyboardEvent) => {
    const available = visibleTabs()
    const index = available.indexOf(state.tab)
    const next = event.key === "ArrowRight" ? (index + 1) % available.length :
      event.key === "ArrowLeft" ? (index + available.length - 1) % available.length :
      event.key === "Home" ? 0 : event.key === "End" ? available.length - 1 : -1
    if (next < 0) return
    event.preventDefault()
    set("tab", available[next])
    document.getElementById(id + available[next])?.focus()
  }
  let first!: HTMLButtonElement
  onMount(() => first?.focus({ preventScroll: true }))
  return <aside class="wb-run-detail wb-log-drawer" aria-label={w("logDetail")} on:keydown={(event) => {
    if (event.key === "Escape" && !(event.target instanceof Element && event.target.closest("dialog"))) {
      event.preventDefault()
      event.stopPropagation()
      props.close()
    }
  }}>
    <header class="wb-log-heading"><h2>{props.title ?? w("logDetail")}<Show when={status() === "paused"}> · {w("paused")}</Show></h2>
      {props.controls}
      <button type="button" aria-label={w("logClose")} title={w("logClose")} onClick={props.close}><WorkflowIcon name="close" /></button>
    </header>
    <div role="tablist" aria-label={w("logDetail")} class="wb-log-tabs" onKeyDown={selectTab}>
      <For each={visibleTabs()}>{(tab) => <button ref={(el) => { if (tab === "logResult") first = el }}
        id={id + tab} role="tab" type="button" tabindex={state.tab === tab ? 0 : -1} aria-selected={state.tab === tab}
        aria-controls={id + "panel"} onClick={() => set("tab", tab)}>{w(tab)}</button>}</For>
    </div>
    {props.children}
    <Show when={query.isError}>
      <WorkflowLogLoadError error={query.error} fetching={query.isFetching} retry={() => void query.refetch()} />
    </Show>
    <div class="wb-log-body" data-tab={state.tab} id={id + "panel"} role="tabpanel" aria-labelledby={id + state.tab}>
      <Switch>
        <Match when={state.tab === "logInput"}>
          <JsonBlock title={w("logInput")} value={(started() ?? run().nodeTrace?.[0])?.input}
            size={(started() ?? run().nodeTrace?.[0])?.inputSize} empty={empty()} />
        </Match>
        <Match when={state.tab === "logResult"}>
          <Show when={run().error}>{message => <WorkflowError message={message()} />}</Show>
          <Show when={run().archive}>{archive => <div class="wb-studio-notice wb-archive-notice" role="status" data-state={archive().status}>
            <strong><i class="wb-log-status" aria-hidden="true"><Show when={archive().status === "completed"} fallback="!"><WorkflowIcon name="check" /></Show></i>{w(archive().status === "completed" ? "archiveCompleted" : archive().status === "partial" ? "archivePartial" : "archiveFailed")} · {archive().count}</strong>
            <p>{archive().directory}</p><For each={archive().errors}>{error => <p>{error}</p>}</For>
            <Show when={archive().folderID}><button type="button" onClick={() => setSearchParams({ activity: "library", workbenchItem: archive().folderID, workbenchDirectory: undefined, canvasRun: undefined }, { scroll: false })}>{w("openArchivedOutputs")}</button></Show>
          </div>}</Show>
          <MediaOutput value={run().returnValue} text={output()} title={w("logOutput")} empty={empty()} directory={sdk().directory} />
        </Match>
        <Match when={state.tab === "logDetails"}>
          <dl class="wb-log-summary" data-state={status()}>
            <div><dt>{w("runProject")}</dt><dd title={sdk().directory}>{sdk().directory}</dd></div>
            <div><dt>{w("statusFilter")}</dt><dd><i />{w(status())}</dd></div>
            <div><dt>{w("duration")}</dt><dd>{duration()}</dd></div>
            <div title={w("tokenUsageHelp")}><dt>{w("totalTokens")}</dt><dd>{runTokens(run())?.toLocaleString(language.intl()) ?? "—"}</dd></div>
          </dl>
          <JsonBlock title={w("logInput")} value={started()?.input} size={started()?.inputSize} empty={empty()} />
          <JsonBlock title={w("logOutput")} value={output()} empty={empty()} />
          <h3>{w("logMetadata")}</h3>
          <dl class="wb-log-meta">
            <dt>{w("statusFilter")}</dt><dd>{w(status())}</dd>
            <dt>{w("logStart")}</dt><dd>{props.stamp(run().startedAt, true)}</dd>
            <dt>{w("duration")}</dt><dd>{duration()}</dd>
            <dt>{w("logID")}</dt><dd>{run().runId}</dd>
            <Show when={run().hostSessionID}><dt>{w("sessionID")}</dt><dd><button type="button" onClick={() => props.openChat(run().hostSessionID)}>{run().hostSessionID}</button></dd></Show>
          </dl>
        </Match>
        <Match when={state.tab === "logTrace"}>
          <Show when={run().nodeTrace?.length} fallback={<p class="wb-log-empty">{query.isPending ? "…" : w("logNoTrace")}</p>}>
            <ol class="wb-log-steps"><Index each={run().nodeTrace}>{(entry, index) => {
              const key = () => entry().address ?? String(index)
              const nodeStatus = () => {
                if (entry().status !== "running") return entry().status
                if (status() === "paused") return "paused"
                return ["failed", "killed"].includes(run().status) ? "killed" : entry().status
              }
              const tokens = () => entry().tokenCount
              const elapsed = () => entry().startedAt === undefined || entry().status === "running"
                ? undefined : runDuration(Number(entry().time) - Number(entry().startedAt))
              const visit = () => entry().address?.split("/").filter(part => /^\d+$/.test(part)).map(part => Number(part) + 1).join(".")
              const stepEmpty = () => query.isPending ? "…" : w(entry().status === "skipped" ? "logSkipped" : nodeStatus() === "running" ? "logPending" : "logNone")
              return <li><button class="wb-log-step" type="button" aria-expanded={!!state.open[key()]} aria-controls={id + "step" + index}
                onClick={() => set("open", key(), !state.open[key()])}>
                <i class="wb-log-chevron"><WorkflowIcon name="chevron" /></i>
                <i class="wb-log-kind" data-kind={entry().kind}><WorkflowIcon name={entry().kind ?? "layout"} /></i>
                <strong>{entry().title}<Show when={visit()}><small class="wb-log-visit">#{visit()}</small></Show></strong>
                <span class="wb-log-step-metrics">
                  <Show when={typeof tokens() === "number"}><span class="wb-trace-tokens" title={tokens()!.toLocaleString(language.intl()) + " tokens · " + w("tokenUsageHelp")}>
                    {w("tokenTotalPrefix")} {tokens()! < 1000 ? tokens() : (tokens()! / 1000) + "K"} tokens
                  </span></Show>
                  <Show when={typeof tokens() === "number" && elapsed()}><span aria-hidden="true">·</span></Show>
                  <Show when={elapsed()}>{duration => <span>{duration()}</span>}</Show>
                </span>
                <i class="wb-log-status" data-state={nodeStatus()} aria-label={w(nodeStatus())} title={w(nodeStatus())}>
                  <Show when={nodeStatus() === "completed"} fallback={<span>{nodeStatus() === "failed" ? "!" : nodeStatus() === "paused" ? "Ⅱ" : nodeStatus() === "running" ? "·" : "–"}</span>}><WorkflowIcon name="check" /></Show>
                </i>
              </button>
              <DisclosurePanel open={!!state.open[key()]} id={id + "step" + index}><div class="wb-log-step-values">
                <Show when={entry().detail}>{message => <WorkflowError message={message()} />}</Show>
                <JsonBlock title={w("logInput")} value={entry().input} size={entry().inputSize} empty={stepEmpty()} />
                <MediaOutput title={w("logOutput")} value={entry().output} text={entry().output} size={entry().outputSize}
                  empty={stepEmpty()} directory={sdk().directory} />
              </div></DisclosurePanel></li>
            }}</Index></ol>
          </Show>
        </Match>
      </Switch>
    </div>
  </aside>
}
