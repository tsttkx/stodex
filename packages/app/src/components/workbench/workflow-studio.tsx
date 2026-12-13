import { createEffect, createMemo, createUniqueId, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { Popover } from "@kobalte/core/popover"
import { Hash, Schema } from "effect"
import type { Agent, DynamicWorkflowRunProgress, WorkbenchPublication } from "@stodex-ai/sdk/v2"
import { Workbench } from "@stodex-ai/schema/workbench"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { usePermission } from "@/context/permission"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { historyDirectoryKey } from "@/utils/path-key"
import { uuid } from "@/utils/uuid"
import { SessionPermissionDock } from "@/pages/session/composer/session-permission-dock"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { WorkbenchIcon } from "./icon"
import { WorkbenchSheet } from "./sheet"
import { useWorkbenchText } from "./copy"
import { useWorkflowText } from "./workflow-copy"
import WorkflowEditor from "./workflow-editor"
import { WorkflowPanelResize } from "./workflow-panel-resize"
import { WorkflowIcon } from "./workflow-nodes"
import { workflowShortcutAria, workflowShortcutText, type WorkflowShortcut } from "./workflow-shortcuts"
import { WorkflowLogDetail, WorkflowLogLoadError, runDuration, runTokens } from "./workflow-log-detail"
import { WorkflowRunControls, type WorkflowRunAction } from "./workflow-run-controls"
import { useCanvasActivity } from "./canvas-data"
import { acceptsMedia, isWorkflowMedia, requestWorkflowMedia } from "./workflow-media"
import "./workflow-studio.css"

const sections = [
  { id: "editor", icon: "cursor" },
  { id: "api", icon: "api" },
  { id: "logs", icon: "clock" },
  { id: "monitor", icon: "monitor" },
] as const

type View = (typeof sections)[number]["id"]
type Sheet = "run" | "variables" | "features" | "history" | "check" | "publish"
type Snapshot = Pick<Workbench.Save, "title" | "description"> & { data: Workbench.Workflow; at: number }

export default function WorkflowStudio(props: {
  active?: boolean
  requestedRunID?: string
  value: Workbench.Save
  runDirectory: string
  dirty: boolean
  busy: boolean
  saving: boolean
  savedAt?: number
  sessionID?: string
  agents: Agent[]
  onChange: (value: Partial<Workbench.Save>) => void
  onSave: () => Promise<Workbench.Item | undefined>
  onCheck: () => Promise<string[]>
  onChat: (instructions: string) => void
  onUse: () => void
  onOpenConversation: (sessionID: string | undefined) => void
  onBack: () => void
  onDelete: (trigger: HTMLElement) => void
}) {
  const sdk = useSDK()()
  const server = useServerSDK()
  const runtime = createMemo(() => {
    const target = server().ensureDirSdkContext(props.runDirectory)
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return { target, signal: controller.signal }
  })
  const cache = useQueryClient()
  const sync = useServerSync()()
  const permissions = usePermission()
  const dialog = useDialog()
  const language = useLanguage()
  const t = useWorkbenchText()
  const w = useWorkflowText()
  const canvasActivity = useCanvasActivity()
  const notificationRuns = createMemo(() => new Map(canvasActivity()?.runs().map(run => [run.runId, run])))
  const notificationActivity = (runID: string, directory = props.runDirectory) => {
    const activity = canvasActivity()
    return activity?.sdk.scope === runtime().target.scope && historyDirectoryKey(activity.sdk.directory) === historyDirectoryKey(directory)
      && notificationRuns().has(runID)
      ? activity : undefined
  }
  const runInputID = createUniqueId()
  const id = () => props.value.id
  const graph = () => props.value.data as Workbench.Workflow
  const [state, set] = createStore({
    view: "editor" as View, collapsed: false, canvasFocus: false, sheet: undefined as Sheet | undefined,
    before: [] as Snapshot[], after: [] as Snapshot[], group: "", groupAt: 0,
    issues: undefined as string[] | undefined, action: "", error: "", copied: false,
    input: "", rawInput: false, fieldValues: {} as Record<string, string | undefined>, step: undefined as Workbench.Node | undefined,
    stepInput: "", useNewHost: false, host: "", runID: "", testRunID: "", reviewing: false, runHistory: false,
    filter: "", search: "", responding: "", inspectingNode: false,
    environment: "{}", concurrency: 3, archiveOutputs: false,
    readRuns: {} as Record<string, Pick<DynamicWorkflowRunProgress, "runId" | "startedAt" | "status" | "runDirectory">>,
  })
  const controller = new AbortController()
  createEffect(on(runtime, () => {
    set({ host: "", runID: "", testRunID: "", reviewing: false, runHistory: false, responding: "", action: "", input: "", fieldValues: {} })
    set("readRuns", reconcile({}))
  }, { defer: true }))
  createEffect(on(() => props.requestedRunID, runID => {
    if (runID) set({ view: "editor", sheet: undefined, reviewing: true, testRunID: runID, inspectingNode: false, runHistory: false })
  }))
  onCleanup(() => controller.abort())
  const options = { signal: controller.signal, throwOnError: true as const }
  const working = () => props.busy || !!state.action
  const publication = useQuery(() => ({
    queryKey: [sdk.scope, "studio-publication", id()],
    enabled: !!id(), retry: false, staleTime: 3000,
    queryFn: async ({ signal }) => (await sdk.client.workbench.publication({ id: id()! }, { signal, throwOnError: true })).data,
  }))
  const published = () => publication.isSuccess ? publication.data : undefined
  const activityKey = () => [server().scope, "studio-workflow-history", id()]
  const activity = useQuery<DynamicWorkflowRunProgress[]>(() => ({
    queryKey: activityKey(),
    enabled: !!id() && (state.view !== "api" || !!state.host || state.runHistory || !!state.testRunID),
    retry: false,
    staleTime: 1000,
    // A run may recover while this editor is closed; the global query default
    // disables mount refetches, so its cached terminal history needs revalidation.
    refetchOnMount: "always",
    refetchInterval: (query) => ["run", "recover", "rerun"].includes(state.action) ||
      query.state.data?.some((run) => run.status === "running") ||
      (!!state.testRunID && !query.state.error && !query.state.data?.some((run) => run.runId === state.testRunID))
      ? 1200 : false,
    queryFn: async ({ signal }) => {
      const response = await runtime().target.client.workbench.runs({ id: id()!, scope: "workflow" }, { signal, throwOnError: true })
      return response.data.runs
    },
  }))
  const runs = () => activity.isSuccess || activity.isRefetchError ? activity.data ?? [] : []
  const historyError = () => <WorkflowLogLoadError error={activity.error} fetching={activity.isFetching}
    retry={() => void activity.refetch()} />
  const runIndex = createMemo(() => new Map(runs().map(run => [run.runId, run])))
  const selection = (getID: () => string) => createMemo<DynamicWorkflowRunProgress | undefined>(previous => {
    const key = getID()
    const run = runIndex().get(key) ?? (key && previous?.runId === key ? previous : undefined)
    const activity = notificationActivity(key)
    const current = activity ? notificationRuns().get(key) : undefined
    if (!activity || !current || current.canvas?.itemID !== id()) return run
    if (!run) return current
    if (historyDirectoryKey(run.runDirectory ?? props.runDirectory) !== historyDirectoryKey(current.runDirectory ?? activity.sdk.directory))
      return props.requestedRunID === key ? current : run
    // Use an observed new attempt immediately instead of opening its previous
    // attempt's permanently fresh detail while shared history revalidates.
    const attempt = Number(current.startedAt) - Number(run.startedAt)
    return attempt > 0 || (attempt === 0 && Number(current.updatedAt) > Number(run.updatedAt)) ? current : run
  })
  const selected = selection(() => state.runID)
  const selectedTest = selection(() => state.testRunID)
  const reachedNodes = createMemo(() => new Set(selectedTest()?.nodeTrace
    ?.filter(step => step.status !== "skipped").map(step => step.node)))
  const runTitles = createMemo(() => {
    const counts = { draft: 0, published: 0 }
    return new Map([...runs()].reverse().map(run => {
      const mode = run.canvas?.mode === "published" ? "published" : "draft"
      const label = mode === "published" ? "publishedRun" : run.canvas?.execution === "node" ? "nodeTestRun" :
        run.canvas?.execution === "graph" ? "graphTestRun" : "testing"
      return [run.runId, `${w(label)} #${++counts[mode]}`] as const
    }))
  })
  const runTitle = (runId: string) => runTitles().get(runId) ?? w("testing")
  const directoryOf = (run?: DynamicWorkflowRunProgress) => run?.runDirectory ?? props.runDirectory
  const projectName = (run: DynamicWorkflowRunProgress) => directoryOf(run).split(/[\\/]/).filter(Boolean).at(-1) || directoryOf(run)
  const historical = () => state.view === "editor" && state.reviewing && !!state.testRunID
  const activeRuns = createMemo(() => runs().filter(run => run.status === "running" && run.hostSessionID &&
    historyDirectoryKey(directoryOf(run)) === historyDirectoryKey(props.runDirectory)))
  const toolbarRun = () => showRunPanel() ? undefined : selectedTest()?.status === "running" ? selectedTest()
    : !historical() && activeRuns().length === 1 ? activeRuns()[0] : undefined
  const runPanelLabel = () => state.sheet === "run" ? w("runInputPanel") : state.testRunID ? w("runResultPanel") : undefined
  const showRunPanel = () => !!runPanelLabel() && !state.inspectingNode
  createEffect(() => {
    if (props.active === false) return
    const runID = state.view === "editor" && showRunPanel() ? state.testRunID : state.view === "logs" ? state.runID : ""
    const run = state.readRuns[runID]
    // Loading or selecting a row is not evidence that its result was displayed.
    if (run) notificationActivity(runID, run.runDirectory)?.markRun(run)
  })
  createEffect(on([() => state.testRunID, () => state.sheet === "run"], () => set("inspectingNode", false)))
  const archivedGraph = useQuery(() => ({
    queryKey: [server().scope, directoryOf(selectedTest()), "studio-run-graph", id(), state.testRunID],
    enabled: !!id() && historical() && !!selectedTest(),
    retry: false,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const result = await server().ensureDirSdkContext(directoryOf(selectedTest())).client.workbench.runs({
        id: id(), runId: state.testRunID, snapshot: "true",
      }, { signal, throwOnError: true })
      const graph = Schema.decodeUnknownOption(Workbench.Workflow)(result.data.snapshot)
      return graph._tag === "Some" ? graph.value : null
    },
  }))
  const permissionRequest = createMemo(() => {
    const run = state.view === "editor" ? selectedTest() : selected()
    if (!run && (!state.host || !["run", "recover", "rerun"].includes(state.action))) return
    return Object.values(sync.session.data.permission).flat().find((request) => {
      if (permissions.autoResponds(request, directoryOf(run))) return false
      if (request.metadata.workflowKind === "dynamic") return false
      if (["run", "recover", "rerun"].includes(state.action) && request.sessionID === state.host && request.permission === "workflow.start") {
        if (state.action !== "run") return true
        const name = request.metadata.workflowName ?? request.metadata.name
        return typeof name !== "string" || name === `studio-${graph().name}-${id()?.slice(-8)}`
      }
      return run?.status === "running" && (request.metadata.workflowID === run.runId ||
        run.agents.some((child) => child.sessionId === request.sessionID))
    })
  })
  const decide = (answer: "once" | "always" | "reject") => {
    const request = permissionRequest()
    if (!request || state.responding) return
    set({ responding: request.id, error: "" })
    void sync.session.requests.permission(request.sessionID, request.id, answer)
      .catch((error: unknown) => fail(error))
      .finally(() => set("responding", ""))
  }
  const fail = (error: unknown) => {
    if (!options.signal.aborted) set("error", formatServerError(error, language.t))
  }
  const stamp = (at: number | string, date = false) => {
    if (!Number.isFinite(Number(at))) return "—"
    return new Intl.DateTimeFormat(language.intl(), { ...(date ? { year: "numeric", month: "2-digit", day: "2-digit" } : {}),
      hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(Number(at))
  }
  const status = (run: DynamicWorkflowRunProgress) => run.status === "running" && run.paused ? w("paused") : w(run.status)
  const duration = (ms: number) => ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toLocaleString(language.intl(), { maximumFractionDigits: 1 })} s`
  const elapsed = (run: DynamicWorkflowRunProgress) => Math.max(0, Number(run.updatedAt) - Number(run.startedAt))
  const snapshot = (): Snapshot => ({ title: props.value.title, description: props.value.description,
    data: structuredClone(unwrap(graph())), at: Date.now() })
  const revise = (change: Partial<Workbench.Save>, group = "") => {
    if (working()) return
    const now = Date.now()
    if (!group || group !== state.group || now - state.groupAt > 700) set("before", [...state.before.slice(-59), snapshot()])
    set({ group, groupAt: now, after: [] })
    props.onChange(change)
  }
  const apply = (checkpoint: Snapshot) => props.onChange({ title: checkpoint.title, description: checkpoint.description, data: checkpoint.data })
  const undo = () => {
    const next = state.before.at(-1)
    if (!next || working()) return
    set({ before: state.before.slice(0, -1), after: [...state.after, snapshot()], group: "" })
    apply(next)
  }
  const redo = () => {
    const next = state.after.at(-1)
    if (!next || working()) return
    set({ after: state.after.slice(0, -1), before: [...state.before, snapshot()], group: "" })
    apply(next)
  }
  createEffect(() => {
    graph()
    set("issues", undefined)
  })
  const open = (sheet: Sheet) => {
    set({ sheet, step: undefined, error: "", copied: false })
    if (sheet === "run") set({ view: "editor", testRunID: "", reviewing: false, runHistory: false })
    if (sheet === "variables") set("environment", JSON.stringify(graph().environment ?? {}, null, 2))
    if (sheet === "features") set({ concurrency: graph().settings?.maxConcurrency ?? 3, archiveOutputs: graph().settings?.archiveOutputs ?? false })
  }
  const close = () => {
    if (!state.action) set({ sheet: undefined, error: "" })
  }
  const check = async () => {
    if (working()) return
    open("check")
    set("action", "check")
    await props.onCheck().then((issues) => set("issues", issues)).catch(fail)
    set("action", "")
  }
  const publish = async () => {
    if (working()) return
    set({ action: "publish", error: "" })
    await (async () => {
      const issues = await props.onCheck()
      set("issues", issues)
      if (issues.length) return
      const item = await props.onSave()
      if (!item) return
      await sdk.client.workbench.publish({ id: item.id, expectedRevision: item.revision }, options)
      void publication.refetch()
      set({ sheet: undefined, view: "editor" })
    })().catch(fail)
    set("action", "")
  }
  const startFields = () => graph().nodes.find((node) => node.kind === "start")?.config?.fields ?? []
  const fieldValue = (field: Workbench.Field) => state.fieldValues[field.name] ??
    (typeof field.default === "string" ? field.default : JSON.stringify(field.default) ?? "")
  const formValues = () => Object.fromEntries(startFields().flatMap((field): [string, unknown][] => {
    const value = fieldValue(field)
    if (!value && !(field.type === "string" && field.widget !== "select" && Object.hasOwn(state.fieldValues, field.name))) return []
    if (field.type === "string") return [[field.name, value]]
    return [[field.name, JSON.parse(value)]]
  }))
  const upload = async (field: Workbench.Field, file?: File) => {
    if (!file || working() || (field.type !== "video" && field.type !== "image" && field.type !== "audio")) return
    const project = runtime()
    set({ action: "upload:" + field.name, error: "" })
    try {
      if (!acceptsMedia(field.type, file)) throw new Error(w("invalidMedia"))
      const media = await requestWorkflowMedia(server().server.http, props.runDirectory, file, project.signal)
      if (project.signal.aborted) return
      if (!isWorkflowMedia(media) || media.kind !== field.type) throw new Error(w("invalidMedia"))
      set("fieldValues", field.name, JSON.stringify(media))
    } catch (error) {
      if (!project.signal.aborted) fail(error)
    } finally {
      if (!project.signal.aborted) set("action", "")
    }
  }
  const switchInput = (raw: boolean) => {
    if (state.rawInput === raw) return
    try {
      if (raw) set("input", JSON.stringify(formValues(), null, 2))
      if (!raw) {
        const parsed: unknown = JSON.parse(state.input || "{}")
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(w("invalidJson"))
        const entries = Object.entries(parsed)
        if (entries.some(([key]) => !startFields().some((field) => field.name === key))) throw new Error(w("extraInputFields"))
        for (const field of startFields()) {
          const match = entries.find(([key]) => key === field.name)
          set("fieldValues", field.name, match ? typeof match[1] === "string" ? match[1] : JSON.stringify(match[1]) : undefined)
        }
      }
      set({ rawInput: raw, error: "" })
    } catch (error) { fail(error) }
  }
  const run = async () => {
    if (working()) return
    const project = runtime()
    const hostSession = props.sessionID
    const options = { signal: project.signal, throwOnError: true as const }
    set({ action: "run", error: "", host: "" })
    await (async () => {
      const args = state.step ? JSON.parse(state.stepInput) : startFields().length ? state.rawInput ? JSON.parse(state.input || "{}") : formValues() : state.input.trim()
      if ((state.step || startFields().length) && (!args || typeof args !== "object" || Array.isArray(args))) throw new Error(w("invalidJson"))
      const issues = state.step ? [] : await props.onCheck()
      if (project.signal.aborted) return
      set("issues", issues)
      if (issues.length) return
      const item = await props.onSave()
      if (!item || project.signal.aborted) return
      // Keep a lost launch response tied to its original host, including when a new
      // conversation was requested. Only the input digest is stored in this window.
      const key = JSON.stringify(["canvas-launch", sdk.scope, props.runDirectory, item.id, state.useNewHost ? "new" : hostSession])
      const signature = JSON.stringify([item.revision, state.step?.id, args])
      const fingerprint = globalThis.crypto?.subtle
        ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature))), byte => byte.toString(16).padStart(2, "0")).join("")
        : `${signature.length}-${Hash.string(signature)}`
      const raw = sessionStorage.getItem(key)
      const previous = raw ? Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
        fingerprint: Schema.String, host: Schema.String, requestID: Schema.String,
      })))(raw) : undefined
      const pending = previous?._tag === "Some" && previous.value.fingerprint === fingerprint ? previous.value : undefined
      const host = pending?.host ?? ((!state.useNewHost && hostSession) || (await project.target.client.session.create({
        title: item.title, ...permissions.creation(props.runDirectory),
      }, options)).data.id)
      await permissions.waitForMode(host, props.runDirectory)
      if (project.signal.aborted) return
      const requestID = pending?.requestID ?? uuid()
      sessionStorage.setItem(key, JSON.stringify({ fingerprint, requestID, host }))
      set("host", host)
      const response = await project.target.client.workbench.run({ id: item.id, sessionID: host, args, mode: "draft", expectedRevision: item.revision, nodeID: state.step?.id, requestID }, options)
      sessionStorage.removeItem(key)
      if (project.signal.aborted) return
      set({ sheet: undefined, testRunID: response.data.runId, host: "" })
      void activity.refetch()
    })().catch(error => { if (!project.signal.aborted) fail(error) })
    if (!project.signal.aborted) set({ action: "", host: "" })
  }
  const control = (run: DynamicWorkflowRunProgress, action: WorkflowRunAction = "stop") => {
    if (!run.hostSessionID || working()) return
    set({ action, error: "" })
    const project = runtime()
    const client = server().ensureDirSdkContext(directoryOf(run)).client
    const request = { signal: project.signal, throwOnError: true as const }
    void (async () => {
      if (action === "recover" || action === "rerun") {
        set("host", run.hostSessionID!)
        const { data } = await client.experimental.dynamicWorkflow.relaunch({ dynamicWorkflowRelaunchPayload: {
          runId: run.runId, sessionID: run.hostSessionID!, mode: action === "recover" ? "resume" : "rerun",
        } }, request)
        if (project.signal.aborted) return
        if (!data.ok || !data.runId) throw new Error(data.reason ?? w("failed"))
        set({ testRunID: data.runId, runID: data.runId, view: "editor", reviewing: true, sheet: undefined })
      } else {
        const { data } = await client.experimental.dynamicWorkflow.control({ dynamicWorkflowControlPayload: {
          runId: run.runId, sessionID: run.hostSessionID!, action: action === "stop" ? "kill" : action,
        } }, request)
        if (project.signal.aborted) return
        if (!data.ok) throw new Error(data.reason ?? w("failed"))
      }
      await activity.refetch()
    })().catch(error => { if (!project.signal.aborted) fail(error) }).finally(() => { if (!project.signal.aborted) set({ action: "", host: "" }) })
  }
  const apiRequest = (version: WorkbenchPublication) => {
    const url = new URL("/web/workbench/workflow/run", sdk.url)
    url.username = ""
    url.password = ""
    url.searchParams.set("directory", props.runDirectory)
    return `const requestID = crypto.randomUUID() // Reuse for retries of this launch.\nconst response = await fetch(${JSON.stringify(url.href)}, {\n  method: "POST",\n  headers: { "Content-Type": "application/json" },\n  body: JSON.stringify({\n    id: ${JSON.stringify(id())},\n    sessionID: ${JSON.stringify(props.sessionID || "<session-id>")},\n    requestID,\n    mode: "published",${version.revision ? `\n    expectedRevision: ${JSON.stringify(version.revision)},` : ""}\n    args: ${startFields().length ? "{}" : '"Your task"'},\n  }),\n})\nif (!response.ok) throw new Error(await response.text())\nconst { runId } = await response.json()`
  }
  const issueList = () => (
    <Show when={state.issues?.length}>
      <ul class="wb-studio-issues" role="alert"><For each={state.issues}>{(issue) => <li>{issue}</li>}</For></ul>
    </Show>
  )
  const permissionDock = () => (
    <Show when={permissionRequest()}>{(request) => (
      <SessionPermissionDock request={request()} responding={state.responding === request().id} onDecide={decide} />
    )}</Show>
  )
  let logList: HTMLElement | undefined
  const matchingRuns = createMemo(() => {
    const search = state.search.trim().toLocaleLowerCase()
    return runs().filter((run) => (!state.filter || state.filter === run.status) &&
      (!search || [run.runId, run.hostSessionID, directoryOf(run), stamp(run.startedAt, true)].some((value) => value?.toLocaleLowerCase().includes(search))))
  })
  const closeLog = () => {
    const trigger = logList?.querySelector<HTMLElement>('[aria-pressed="true"]')
    set("runID", "")
    trigger?.focus({ preventScroll: true })
  }
  const closeTest = () => {
    set({ testRunID: "", reviewing: false, error: "" })
    const trigger = testTrigger
    if (trigger?.isConnected) trigger.focus({ preventScroll: true })
  }
  let testTrigger: HTMLButtonElement | undefined
  const logDetail = (run: () => DynamicWorkflowRunProgress, close: () => void, test = false) => (
    <WorkflowLogDetail directory={directoryOf(run())} summary={run()} title={test ? runTitle(run().runId) : undefined}
      onSnapshot={(snapshot) => {
        const directory = snapshot.runDirectory ?? directoryOf(run())
        set("readRuns", snapshot.runId, {
          runId: snapshot.runId, startedAt: snapshot.startedAt, status: snapshot.status,
          runDirectory: directory,
        })
        const previous = cache.getQueryData<DynamicWorkflowRunProgress[]>(activityKey())?.find(item => item.runId === snapshot.runId)
        if (!previous || historyDirectoryKey(previous.runDirectory ?? props.runDirectory) !== historyDirectoryKey(directory) ||
          Number(snapshot.startedAt) < Number(previous.startedAt) ||
          (snapshot.startedAt === previous.startedAt && Number(snapshot.updatedAt) < Number(previous.updatedAt))) return
        if (snapshot.startedAt === previous.startedAt && snapshot.updatedAt === previous.updatedAt &&
          snapshot.status === previous.status && snapshot.paused === previous.paused &&
          snapshot.archive?.status === previous.archive?.status && snapshot.archive?.count === previous.archive?.count) return
        cache.setQueryData<DynamicWorkflowRunProgress[]>(activityKey(), list => {
          return list?.map(item => item === previous
            ? { ...item, status: snapshot.status, startedAt: snapshot.startedAt, updatedAt: snapshot.updatedAt, agents: snapshot.agents, paused: snapshot.paused,
                archive: snapshot.archive,
                nodeTrace: snapshot.nodeTrace?.map(({ input, output, ...metadata }) => metadata) }
            : item)
        })
      }}
      stamp={stamp} openChat={props.onOpenConversation}
      controls={<WorkflowRunControls run={run()} busy={working()} onAction={action => control(run(), action)} />}
      close={close} busy={working()}>
      <Show when={test && state.error}><p class="wb-studio-notice" role="alert">{state.error}</p></Show>
      {permissionDock()}
    </WorkflowLogDetail>
  )
  const runRows = (items: DynamicWorkflowRunProgress[]) => (
    <Show when={items.length} fallback={<p class="wb-studio-empty">{activity.isFetching ? t("loading") : w("noRuns")}</p>}>
      <div class="wb-run-list">
        <For each={items}>{(item) => (
          <button type="button" aria-pressed={state.runID === item.runId} onClick={() => set({ view: "logs", runID: item.runId })}>
            <span data-run-status={item.status}>{status(item)}</span>
            <span title={directoryOf(item)}>{stamp(item.startedAt, true)} · {projectName(item)}</span>
            <span>{duration(elapsed(item))}</span>
            <WorkbenchIcon name="back" />
          </button>
        )}</For>
      </div>
    </Show>
  )
  const runForm = () => <>
    <form onSubmit={(event) => { event.preventDefault(); void run() }}>
      <Show when={state.step} fallback={<>
      <Show when={startFields().length}>
        <div class="wb-run-input-modes" role="group" aria-label={w("inputValues")}>
          <For each={[false, true]}>{(raw) => <button type="button" aria-pressed={state.rawInput === raw}
            disabled={working()} onClick={() => switchInput(raw)}>{w(raw ? "rawInput" : "formInput")}</button>}</For>
        </div>
      </Show>
      <Show when={!startFields().length || state.rawInput} fallback={
        <For each={startFields()}>{(field) => {
          const value = () => fieldValue(field)
          const update = (value: string) => set("fieldValues", field.name, value)
          const selectedFile = () => {
            try {
              const file: unknown = JSON.parse(value())
              return isWorkflowMedia(file) && file.kind === field.type ? file : undefined
            } catch { return undefined }
          }
          if (field.type === "image" || field.type === "video" || field.type === "audio") {
            const choose = () => w(field.type === "image" ? "chooseImage" : field.type === "video" ? "chooseVideo" : "chooseAudio")
            const label = createUniqueId()
            return <div class="wb-media-field">
              <span id={label}>{field.label || field.name}{field.required ? " *" : ""}</span>
              <div class="wb-media-input">
                <label class="wb-media-picker">
                  <i><WorkflowIcon name={field.type === "image" ? "image-generation" : "video-generation"} /></i>
                  <span>{state.action === "upload:" + field.name ? w("uploadingFile") : selectedFile()?.name || choose()}</span>
                  <WorkflowIcon name="upload" />
                  <input type="file" aria-label={choose()} aria-describedby={label} disabled={working()}
                    required={field.required && !selectedFile()}
                    accept={field.type === "image" ? "image/png,image/jpeg,image/webp,image/gif,.heic,.heif" : field.type === "audio" ? "audio/mpeg,audio/wav,.mp3,.wav" : "video/mp4,video/webm,video/quicktime,.mov"}
                    onChange={event => {
                      const input = event.currentTarget
                      const file = input.files?.[0]
                      input.value = ""
                      void upload(field, file)
                    }} />
                </label>
                <Show when={selectedFile()}><button type="button" disabled={working()} aria-label={w("removeFile")} title={w("removeFile")}
                  onClick={() => update("")}><WorkflowIcon name="close" /></button></Show>
              </div>
              <Show when={field.description}><small>{field.description}</small></Show>
            </div>
          }
          return <label>{field.label || field.name}{field.required ? " *" : ""}
            <Switch fallback={<input type={field.type === "number" ? "number" : "text"} step="any"
              value={value()} maxLength={field.maxLength} required={field.required} disabled={working()}
              onInput={(event) => update(event.currentTarget.value)} />}>
              <Match when={field.widget === "select" || field.type === "boolean"}>
                <select value={value()} required={field.required} disabled={working()} onChange={(event) => update(event.currentTarget.value)}>
                  <option value="">—</option>
                  <For each={field.type === "boolean" ? ["true", "false"] : field.options}>{(option) => <option value={option}>{option}</option>}</For>
                </select>
              </Match>
              <Match when={field.widget === "paragraph" || field.type === "array" || field.type === "object"}>
                <textarea rows={3} required={field.required} maxLength={field.maxLength} value={value()} disabled={working()}
                  onInput={(event) => update(event.currentTarget.value)} />
              </Match>
            </Switch>
            <Show when={field.description}><small>{field.description}</small></Show>
          </label>
        }}</For>
      }>
        <label>{w("inputValues")}
        <textarea aria-label={w("inputValues")} disabled={working()} value={state.input} spellcheck={!startFields().length}
          placeholder={startFields().length ? JSON.stringify(Object.fromEntries(startFields().map((field) => [field.name, field.type])), null, 2) : t("taskPlaceholder")}
          onInput={(event) => set("input", event.currentTarget.value)} />
        </label>
      </Show>
      </>}>{(node) => <label>{w("stepInputs")} · {node().title}
        <textarea aria-label={w("upstreamValues")} rows={8} spellcheck={false} value={state.stepInput}
          onInput={(event) => set("stepInput", event.currentTarget.value)} />
      </label>}</Show>
      <Show when={props.sessionID}>
        <label>{t("destination")}<select disabled={working()} value={state.useNewHost ? "new" : "current"}
          onChange={(event) => set("useNewHost", event.currentTarget.value === "new")}>
          <option value="current">{t("currentChat")}</option><option value="new">{t("continueChat")}</option>
        </select></label>
      </Show>
      <div class="wb-studio-sheet-actions">
        <button type="button" class="wb-secondary" disabled={working()} onClick={() => { close(); props.onUse() }}>{t("useChat")}</button>
        <button type="submit" class="wb-primary" disabled={working()}><WorkflowIcon name="play" />{w("testing")}</button>
      </div>
    </form>
    <Show when={state.action === "run"}><p role="status">{state.host ? w("approve") : t("loading")}</p></Show>
    {permissionDock()}
  </>
  const activityMetrics = createMemo(() => {
    const finished = runs().filter((run) => run.status !== "running")
    const completed = finished.filter((run) => run.status === "completed").length
    const tokens = runs().flatMap((run) => run.agents).reduce((sum, agent) => sum + (typeof agent.tokenCount === "number" ? agent.tokenCount : 0), 0)
    return { completed, finished, tokens }
  })

  return (
    <div class="wb-studio" data-canvas-focus={state.view === "editor" && state.canvasFocus}>
      <aside class="wb-studio-nav" data-collapsed={state.collapsed}>
        <button type="button" class="wb-studio-back" onClick={props.onBack} aria-label={t("back")} title={t("back")}>
          <WorkbenchIcon name="back" /><span>{t("workflows")}</span>
        </button>
        <div class="wb-studio-identity">
          <span class="wb-studio-mark"><WorkbenchIcon name="workflows" /></span>
          <input aria-label={t("title")} title={props.value.title} value={props.value.title} disabled={working() || historical()}
            onInput={(event) => revise({ title: event.currentTarget.value }, "title")} />
        </div>
        <nav aria-label={w("workflow")}>
          <For each={sections}>{(item) => (
            <button type="button" aria-current={state.view === item.id ? "page" : undefined} aria-label={w(item.id)} title={w(item.id)}
              disabled={state.action === "run"}
              onClick={() => set({ view: item.id, error: "", copied: false })}>
              <WorkflowIcon name={item.icon} /><span>{w(item.id)}</span>
            </button>
          )}</For>
        </nav>
        <button type="button" class="wb-studio-remove" disabled={working()} aria-label={t("deleteWorkflow")} title={t("deleteWorkflow")}
          onClick={event => props.onDelete(event.currentTarget)}>
          <WorkbenchIcon name="trash" size={16} /><span>{t("deleteWorkflow")}</span>
        </button>
        <button type="button" class="wb-studio-collapse" onClick={() => set("collapsed", !state.collapsed)}
          aria-pressed={state.collapsed} title={w(state.collapsed ? "expandNavigation" : "collapseNavigation")}
          aria-label={w(state.collapsed ? "expandNavigation" : "collapseNavigation")}>
          <WorkflowIcon name="layout" /><span>{w("collapseNavigation")}</span>
        </button>
      </aside>
      <div class="wb-studio-main">
        <header class="wb-studio-toolbar" hidden={state.view !== "editor"}>
          <div class="wb-studio-status">
            <Show when={historical()} fallback={<>
            <span role="status" data-dirty={props.dirty} data-saving={props.saving || undefined}>
              {props.saving ? t("saving") : props.dirty ? t("unsaved") : <>{t("saved")}<Show when={props.savedAt}>{at => <span class="wb-saved-time">· {stamp(at())}</span>}</Show></>}
            </span>
            <Show when={props.savedAt && !props.dirty}><span class="wb-autosave-label">{w("autoSaved")}</span></Show>
            <Show when={!id() || !publication.isPending}>
              <span class="wb-publish-state" data-published={!!published()}>
                {publication.isError ? w("publicationUnknown") : published() ? (published()!.revision === props.value.expectedRevision && !props.dirty ? w("published") : w("draftAhead")) : w("unpublished")}
              </span>
            </Show>
            </>}>
              <span>{runTitle(state.testRunID)}</span><span class="wb-publish-state">{w("readOnlyRun")}</span>
            </Show>
          </div>
          <div class="wb-studio-actions">
            <Show when={!historical()}>
            <button type="button" title={`${t("save")} (${workflowShortcutText("save")})`} aria-keyshortcuts={workflowShortcutAria("save")} class="wb-studio-action" onClick={() => void props.onSave()} disabled={!props.dirty || working() || props.saving}>{t("save")}</button>
            <button type="button" title={w("variables")} aria-label={w("variables")} disabled={working()} onClick={() => open("variables")}><WorkflowIcon name="code" /></button>
            <Show when={!selectedTest()?.paused}>
              <button type="button" class="wb-studio-action" title={`${w("run")} (${workflowShortcutText("run")})`} aria-keyshortcuts={workflowShortcutAria("run")} disabled={working()} onClick={() => open("run")}><WorkflowIcon name="play" />{w("run")}</button>
            </Show>
            </Show>
            <Show when={toolbarRun()}>{run => (
              <WorkflowRunControls run={run()} busy={working()} onAction={action => control(run(), action)} />
            )}</Show>
            <Show when={!historical() && !showRunPanel() && activeRuns().length > 1 && !toolbarRun()}>
              <button type="button" class="wb-studio-action" title={w("chooseRunToStop")} disabled={working()}
                onClick={() => set("runHistory", true)}><WorkflowIcon name="stop" />{w("stopRun")}…</button>
            </Show>
            <Popover open={state.runHistory} onOpenChange={open => set("runHistory", open)} placement="bottom-end" gutter={8}>
              <Popover.Trigger ref={(button) => { testTrigger = button }} title={w("runHistory")} aria-label={w("runHistory")}
                disabled={working()}><WorkflowIcon name="clock" /></Popover.Trigger>
              <Popover.Content class="wb-studio-run-history" onCloseAutoFocus={(event) => {
                if (historical()) event.preventDefault()
              }}>
                <section aria-label={w("runHistory")}>
                  <header><h2>{w("runHistory")}</h2>
                    <Popover.CloseButton type="button" aria-label={w("logClose")}><WorkflowIcon name="close" /></Popover.CloseButton>
                  </header>
                  <Show when={activity.isError}>{historyError()}</Show>
                  <Show when={runs().length} fallback={<Show when={!activity.isError}><p>{id() && activity.isFetching ? t("loading") : w("noRuns")}</p></Show>}>
                    <ul>
                      <For each={[...runIndex().keys()]}>{runID => {
                        const item = () => runIndex().get(runID)!
                        return <li data-workflow-run={runID}><button type="button" aria-pressed={state.testRunID === runID && historical()} onClick={() => {
                          if (state.testRunID === runID && historical()) {
                            set({ runHistory: false, inspectingNode: false })
                            return
                          }
                          set({ view: "editor", sheet: undefined, reviewing: true, testRunID: runID, inspectingNode: false, runHistory: false, error: "" })
                        }}>
                          <span><strong>{runTitle(runID)}<Show when={notificationActivity(runID, directoryOf(item()))?.runUnread(item())}>
                            <i class="canvas-unread wb-run-unread" role="status" aria-label={t("canvasUnreadResults")} />
                          </Show></strong><small>{stamp(item().startedAt, true)}</small>
                            <small class="wb-run-project" title={directoryOf(item())}>{w("runProject")} · {projectName(item())}</small></span>
                          <span data-run-status={item().status}>{status(item())}</span>
                        </button></li>
                      }}</For>
                    </ul>
                  </Show>
                </section>
              </Popover.Content>
            </Popover>
            <Show when={historical()} fallback={<>
            <button type="button" title={w("check")} aria-label={w("check")} disabled={working()} onClick={() => void check()}>
              <WorkflowIcon name="valid" /><Show when={state.issues?.length}><i class="wb-issue-count">{state.issues?.length}</i></Show>
            </button>
            <button type="button" class="wb-studio-action" title={w("features")} aria-label={w("features")} disabled={working()} onClick={() => open("features")}><WorkflowIcon name="tool" /><span>{w("features")}</span></button>
            <button type="button" class="wb-studio-publish" disabled={working()} onClick={() => open("publish")}>{w("publish")}</button>
            </>}>
              <button type="button" class="wb-studio-publish" onClick={closeTest}><WorkbenchIcon name="back" />{w("returnToEdit")}</button>
            </Show>
          </div>
        </header>
        <Show when={state.error && !state.sheet && !(state.view === "editor" && state.testRunID)}>
          <p class="wb-studio-notice" role="alert">{state.error}</p>
        </Show>
        <div class="wb-studio-editor" data-run-panel={showRunPanel()} hidden={state.view !== "editor"}>
          <div class="wb-studio-edit-canvas" hidden={historical()}>
          <WorkflowEditor value={graph()} directory={props.runDirectory} agents={props.agents} disabled={working()} focused={state.canvasFocus}
            onEditCode={props.onChat}
            reachedNodes={reachedNodes()}
            inspectorHidden={showRunPanel()} returnPanelLabel={runPanelLabel()}
            onInspect={() => set("inspectingNode", true)} onLeaveInspector={() => { if (!historical()) set("inspectingNode", false) }}
            active={state.view === "editor" && !historical() && (!state.sheet || state.sheet === "run") && !dialog.active}
            onChange={(data, group) => revise({ data }, group)} undo={undo} redo={redo}
            canUndo={state.before.length > 0} canRedo={state.after.length > 0} history={() => open("history")}
            save={() => { if (props.dirty) void props.onSave() }} run={() => open("run")}
            runStep={(node) => {
              const refs = [...Object.values(node.config?.references ?? {}), node.config?.input ?? "task",
                ...(node.config?.groups ?? []).flatMap(group => group.inputs),
                ...(node.config?.branches ?? []).flatMap(branch => branch.rules.map(rule => rule.input)),
                ...Array.from(node.prompt.matchAll(/\{\{\s*#?([\w.-]+)#?\s*\}\}/g), match => match[1]!)]
              const input: Record<string, unknown> = Object.create(null)
              const values: Record<string, unknown> = Object.create(null)
              const vars: Record<string, unknown> = Object.create(null)
              for (const ref of refs) {
                const [root, ...keys] = ref.split(".")
                if (!root || root === "env" || !["task", "vars"].includes(root) && !root.startsWith("n_")) continue
                const target = root === "task" ? input : root === "vars" ? vars : values
                const path = root.startsWith("n_") ? [root, ...keys] : keys
                let field = target
                for (const [i, key] of path.entries()) {
                  if (i + 1 === path.length) { field[key] ??= ""; break }
                  if (typeof field[key] !== "object" || field[key] === null) field[key] = Object.create(null)
                  field = field[key] as Record<string, unknown>
                }
              }
              open("run")
              set({ step: node, stepInput: JSON.stringify({ task: input, ...(Object.keys(values).length ? { values } : {}),
                ...(Object.keys(vars).length ? { vars } : {}) }, null, 2) })
            }}
            toggleFocus={() => set("canvasFocus", !state.canvasFocus)} />
          </div>
          <Show when={historical()}>
            <div class="wb-studio-review-canvas">
              <Show when={archivedGraph.isSuccess ? archivedGraph.data : undefined} fallback={<p class="wb-studio-review-empty" role="status">
                {archivedGraph.isFetching ? t("loading") : w("missingRunGraph")}
              </p>}>
                {(graph) => <WorkflowEditor value={graph()} directory={directoryOf(selectedTest())} agents={props.agents} disabled readOnly focused={false}
                  reachedNodes={reachedNodes()}
                  inspectorHidden={showRunPanel()} returnPanelLabel={runPanelLabel()}
                  onInspect={() => set("inspectingNode", true)} onLeaveInspector={() => set("inspectingNode", false)}
                  active={!state.runHistory && !dialog.active}
                  onChange={() => undefined} undo={() => undefined} redo={() => undefined}
                  canUndo={false} canRedo={false} history={() => undefined} save={() => undefined}
                  run={() => undefined} runStep={() => undefined} toggleFocus={() => undefined} />}
              </Show>
            </div>
          </Show>
          <Show when={state.sheet === "run"}>
            <section class="wb-studio-run-panel wb-studio-run-input" hidden={!showRunPanel()} aria-label={w("testing")} onKeyDown={(event) => {
              if (event.key !== "Escape" || state.action === "run") return
              event.preventDefault()
              event.stopPropagation()
              close()
            }}>
              <WorkflowPanelResize />
              <header class="wb-log-heading"><h2>{w("testing")}</h2>
                <button type="button" aria-label={w("logClose")} title={w("logClose")} disabled={working()} onClick={close}><WorkflowIcon name="close" /></button>
              </header>
              <div class="wb-log-tabs" role="tablist" aria-label={w("testing")}>
                <button type="button" role="tab" aria-selected="true" id={runInputID + "-tab"}
                  aria-controls={runInputID}>{w("logInput")}</button>
                <For each={["logResult", "logDetails", "logTrace"] as const}>{(tab) => (
                  <button type="button" role="tab" aria-selected="false" disabled>{w(tab)}</button>
                )}</For>
              </div>
              <div class="wb-studio-sheet" role="tabpanel" id={runInputID} aria-labelledby={runInputID + "-tab"}>
                <Show when={state.error}><p class="wb-studio-notice" role="alert">{state.error}</p></Show>
                {issueList()}
                {runForm()}
              </div>
            </section>
          </Show>
          <Show when={state.testRunID}>
            <div class="wb-studio-run-panel" hidden={!showRunPanel()}>
              <WorkflowPanelResize />
              <Show when={selectedTest()?.runId} keyed fallback={<section class="wb-studio-run-input" aria-label={w("logDetail")}>
                <header class="wb-log-heading"><h2>{w("testing")}</h2>
                  <button type="button" aria-label={w("logClose")} onClick={closeTest}><WorkflowIcon name="close" /></button>
                </header>
                <Show when={activity.isError} fallback={<p role="status">{t("loading")}</p>}>{historyError()}</Show>
              </section>}>
                {(_runID) => logDetail(() => selectedTest()!, closeTest, true)}
              </Show>
            </div>
          </Show>
        </div>
        <Switch>
          <Match when={state.view === "api"}>
            <section class="wb-studio-content">
              <header><h1>{w("api")}</h1><p>{w("apiHelp")}</p></header>
              <Show when={publication.isError}><p role="alert" class="wb-studio-notice">{formatServerError(publication.error, language.t)}</p></Show>
              <Show when={published()} fallback={<div class="wb-studio-empty">{publication.isFetching ? t("loading") : w("unpublished")}</div>}>
                {(version) => <div class="wb-studio-card wb-api-card">
                  <div><code>POST</code><strong>/web/workbench/workflow/run</strong>
                    <button type="button" class="wb-secondary" onClick={() => void navigator.clipboard.writeText(apiRequest(version()))
                      .then(() => set("copied", true)).catch(fail)}>{state.copied ? w("copied") : w("copy")}</button>
                  </div>
                  <pre>{apiRequest(version())}</pre>
                  <p class="wb-help">{w("apiAuth")}</p>
                </div>}
              </Show>
            </section>
          </Match>
          <Match when={state.view === "logs"}>
            <section class="wb-log-layout">
              <div class="wb-log-list" ref={el => { logList = el }}>
                <h1>{w("logs")}</h1><p>{w("logIntro")}</p>
                <div class="wb-log-filters">
                  <select aria-label={w("statusFilter")} value={state.filter} onChange={event => set("filter", event.currentTarget.value)}>
                    <option value="">{w("allRuns")}</option>
                    <For each={["running", "completed", "failed", "killed"] as const}>{(status) => <option value={status}>{w(status)}</option>}</For>
                  </select>
                  <label><WorkbenchIcon name="search" /><input type="search" aria-label={w("logSearch")} title={w("logSearchHelp")}
                    placeholder={w("logSearch")} value={state.search} onInput={event => set("search", event.currentTarget.value)} /></label>
                </div>
                <Show when={activity.isError}>{historyError()}</Show>
                <Show when={matchingRuns().length} fallback={<Show when={!activity.isError}><p class="wb-log-empty">{activity.isFetching ? t("loading") : w(runs().length ? "logNoMatch" : "noRuns")}</p></Show>}>
                  <table class="wb-log-table"><thead><tr><th>{w("logStart")}</th><th>{w("runProject")}</th><th>{w("statusFilter")}</th><th>{w("duration")}</th><th>Tokens</th></tr></thead>
                    <tbody><For each={matchingRuns()}>{item => <tr data-active={state.runID === item.runId} onClick={() => set("runID", item.runId)}>
                      <td><button type="button" aria-pressed={state.runID === item.runId} title={item.runId}>{stamp(item.startedAt, true)}<Show when={notificationActivity(item.runId, directoryOf(item))?.runUnread(item)}>
                        <i class="canvas-unread wb-run-unread" role="status" aria-label={t("canvasUnreadResults")} />
                      </Show></button></td>
                      <td title={directoryOf(item)}>{projectName(item)}</td>
                      <td><span data-state={item.status}>{status(item)}</span></td><td>{runDuration(elapsed(item))}</td>
                      <td>{runTokens(item)?.toLocaleString(language.intl()) ?? "—"}</td>
                    </tr>}</For></tbody>
                  </table>
                </Show>
              </div>
              <Show when={selected()?.runId} keyed>{(_runID) =>
                logDetail(() => selected()!, closeLog)
              }</Show>
            </section>
          </Match>
          <Match when={state.view === "monitor"}>
            <section class="wb-studio-content">
              <header><h1>{w("monitor")}</h1></header>
              <Show when={activity.isError}>{historyError()}</Show>
              <div class="wb-studio-metrics">
                <div><small>{w("allRuns")}</small><strong>{runs().length.toLocaleString(language.intl())}</strong></div>
                <div><small>{w("successRate")}</small><strong>{activityMetrics().finished.length ?
                  new Intl.NumberFormat(language.intl(), { style: "percent", maximumFractionDigits: 1 }).format(activityMetrics().completed / activityMetrics().finished.length) : "—"}</strong></div>
                <div><small>{w("average")}</small><strong>{activityMetrics().finished.length ?
                  duration(activityMetrics().finished.reduce((sum, run) => sum + elapsed(run), 0) / activityMetrics().finished.length) : "—"}</strong></div>
                <div><small>{w("tokens")}</small><strong>{activityMetrics().tokens.toLocaleString(language.intl())}</strong></div>
              </div>
              <h2>{w("latest")}</h2>
              {runRows(runs().slice(0, 12))}
            </section>
          </Match>
        </Switch>
      </div>
      <Show when={state.sheet !== "run" ? state.sheet : undefined}>{(sheet) => (
        <WorkbenchSheet title={w(sheet())} onClose={close}>
          <div class="wb-studio-sheet" data-features={sheet() === "features" || undefined}>
            <Show when={state.error}><p class="wb-studio-notice" role="alert">{state.error}</p></Show>
            {issueList()}
            <Switch>
              <Match when={sheet() === "check"}>
                <Show when={state.issues?.length === 0}><p class="wb-studio-ok"><WorkbenchIcon name="check" />{w("valid")}</p></Show>
                <Show when={state.action === "check"}><p role="status">{t("loading")}</p></Show>
              </Match>
              <Match when={sheet() === "variables"}>
                <form onSubmit={(event) => {
                  event.preventDefault()
                  try {
                    const environment = JSON.parse(state.environment)
                    if (!environment || typeof environment !== "object" || Array.isArray(environment)) throw new Error(w("invalidJson"))
                    if (Object.keys(environment).some((key) => !/^[A-Za-z_][\w-]{0,63}$/.test(key) || ["constructor", "prototype", "__proto__"].includes(key))) throw new Error(w("invalidVariable"))
                    revise({ data: { ...graph(), environment } }); close()
                  } catch { set("error", w("invalidVariable")) }
                }}>
                  <p class="wb-help">{w("variableHelp")}</p>
                  <textarea aria-label={w("variables")} spellcheck={false} value={state.environment} onInput={(event) => set("environment", event.currentTarget.value)} />
                  <div class="wb-studio-sheet-actions"><button type="submit" class="wb-primary">{t("save")}</button></div>
                </form>
              </Match>
              <Match when={sheet() === "features"}>
                <form class="wb-feature-form" onSubmit={(event) => {
                  event.preventDefault()
                  revise({ data: { ...graph(), settings: { ...graph().settings, maxConcurrency: state.concurrency, archiveOutputs: state.archiveOutputs } } })
                  close()
                }}>
                  <div class="wb-feature-body">
                    <div class="wb-feature-limit">
                      <label for={runInputID + "-concurrency"}>{w("concurrency")}</label>
                      <input id={runInputID + "-concurrency"} aria-describedby={runInputID + "-limit-help"} type="number"
                        min="1" max="16" step="1" required value={state.concurrency}
                        onInput={(event) => set("concurrency", event.currentTarget.valueAsNumber)} />
                      <p id={runInputID + "-limit-help"}>{w("concurrencyHelp")}</p>
                    </div>
                    <label class="wb-feature-limit"><span><input type="checkbox" checked={state.archiveOutputs} onChange={event => set("archiveOutputs", event.currentTarget.checked)} /> {w("archiveOutputs")}</span><p>{w("archiveOutputsHelp")}</p></label>
                    <details class="wb-feature-shortcuts">
                      <summary>{w("shortcuts")}<WorkflowIcon name="chevron" /></summary>
                <dl class="wb-keyboard-list">
                  <For each={[
                    ["pointer", w("selection")], ["hand", w("pan")], ["pan", w("temporaryPan")],
                    ["zoomIn", t("zoomIn")], ["zoomOut", t("zoomOut")], ["fit", w("fit")],
                    ["actual", w("actualSize")], ["half", w("halfSize")], ["focus", w("focusCanvas")],
                    ["undo", w("undo")], ["redo", w("redo")], ["copy", w("copyNodes")], ["paste", w("pasteNodes")],
                    ["duplicate", w("duplicateNodes")], ["remove", w("deleteSelection")], ["organize", t("arrange")],
                    ["save", t("save")], ["history", w("history")], ["run", w("run")], ["escape", w("escape")],
                  ] satisfies [WorkflowShortcut, string][]}>{(row) => (
                    <div><dt>{row[1]}</dt><dd><kbd>{workflowShortcutText(row[0])}</kbd></dd></div>
                  )}</For>
                </dl>
                    </details>
                  </div>
                  <footer class="wb-studio-sheet-actions"><button type="submit" class="wb-primary">{t("save")}</button></footer>
                </form>
              </Match>
              <Match when={sheet() === "history"}>
                <Show when={state.before.length || state.after.length} fallback={<p class="wb-help">{w("noHistory")}</p>}>
                  <ol class="wb-history-list">
                    <For each={[...state.before].reverse()}>{(item) => <li>
                      <span><strong>{item.title}</strong><small>{stamp(item.at)} · {item.data.nodes.length} {t("nodeCount")}</small></span>
                      <button class="wb-secondary" onClick={() => { revise({ title: item.title, description: item.description, data: item.data }); close() }}>{w("restore")}</button>
                    </li>}</For>
                    <Show when={!state.before.length}><li><button class="wb-secondary" onClick={() => { redo(); close() }}>{w("redo")}</button></li></Show>
                  </ol>
                </Show>
              </Match>
              <Match when={sheet() === "publish"}>
                <form onSubmit={(event) => { event.preventDefault(); void publish() }}>
                  <label>{t("workflowName")}<input value={graph().name} disabled={working()} required pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*" maxLength={60}
                    onInput={(event) => revise({ data: { ...graph(), name: event.currentTarget.value } }, "name")} /></label>
                  <p class="wb-help">{t("workflowNameHelp")}</p>
                  <label>{t("description")}<textarea value={props.value.description} disabled={working()}
                    onInput={(event) => revise({ description: event.currentTarget.value }, "description")} /></label>
                  <p class="wb-help">{w("publishVersionHelp")}</p>
                  <div class="wb-studio-sheet-actions"><button type="submit" class="wb-primary" disabled={working()}>{w("publish")}</button></div>
                </form>
              </Match>
            </Switch>
          </div>
        </WorkbenchSheet>
      )}</Show>
    </div>
  )
}
