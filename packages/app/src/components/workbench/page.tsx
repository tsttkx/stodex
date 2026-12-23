import { libraryAutosave, type LibraryAutosave } from "./library-autosave"
import { WebApplicationLoading } from "../web-application-loading"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { batch, createEffect, createMemo, createSignal, createUniqueId, For, lazy, on, onCleanup, onMount, Show, Suspense, untrack, useContext } from "solid-js"
import { libraryEntryPending, librarySourceTitles, requestedWorkbenchItem, WorkbenchContentReady, WorkbenchPresentation, type WorkbenchPage } from "./presentation"
import { createStore, unwrap } from "solid-js/store"
import { Portal } from "solid-js/web"
import { normalizeSearch } from "@stodex-ai/schema/library-search"
import { isDeepEqual } from "remeda"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/solid-query"
import { useBeforeLeave, useParams, useNavigate, useSearchParams } from "@solidjs/router"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { getFilename } from "@stodex-ai/core/util/path"
import { PromptProvider, usePrompt, type WorkspaceContextItem } from "@/context/prompt"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import type { DynamicWorkflowRunProgress, WorkbenchSave } from "@stodex-ai/sdk/v2"
import { FileProvider } from "@/context/file"
import { ModelsProvider } from "@/context/models"
import { SDKProvider, useSDK } from "@/context/sdk"
import { useGlobal } from "@/context/global"
import { useServerSync } from "@/context/server-sync"
import { useServerSDK } from "@/context/server-sdk"
import { useTabs } from "@/context/tabs"
import { ServerConnection } from "@/context/server"
import { useLanguage } from "@/context/language"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { DialogV2, DialogHeader, DialogTitle, DialogBody } from "@stodex-ai/ui/v2/dialog-v2"
import { Icon } from "@stodex-ai/ui/icon"
import { Persist, persisted } from "@/utils/persist"
import { formatServerError, isConflictError } from "@/utils/server-errors"
import { sessionHref } from "@/utils/session-route"
import { WebLoading } from "../web-loading"
import { downloadWebFile } from "../web-file-actions"
import { filePreviewBlob } from "../web-file-card"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import { LibraryMenu, type LibraryAction } from "./library-menu"
import { LibraryHistory, LibraryHistoryPreview } from "./library-history"
import { exceedsLibraryLimit, libraryUploadLimit, personalLibraryQuery, uploadLibraryBlob } from "./personal-library"
import { PersonalLibraryPicker, type LibraryReference } from "./personal-library-picker"
import { LibraryReferenceFile, LibraryReferencePane, type LibraryReferenceTab } from "./library-reference-pane"
import type { PageProposalRequest } from "./library-editor"
import { useWorkbenchText } from "./copy"
import { WorkbenchSheet } from "./sheet"
import { canvasItemsKey, loadCanvasItems, useCanvasActivity } from "./canvas-data"
import LibraryCatalogItems from "./library-catalog-items"
import { experienceEdit, experienceExcerpt, experiencePage } from "./experience-page"
import LibraryImageGallery from "./library-image-gallery"
import LibraryTemplates from "./library-templates"
import { historyDirectoryKey } from "../web-session-history"
import { createWorkbenchItemID, isMissingWorkbenchItemError, isSameSavedContent, pendingSnapshotsOf, submitWorkbenchDraft, type PendingDraftSave } from "./workbench-save-reconcile"
import "../settings-v2/resource-library.css"
import "./workbench.css"
import "./library-appearance.css"
import "./library-markdown.css"

const WorkflowStudio = lazy(() => import("./workflow-studio"))
const WorkflowLogDetail = lazy(() => import("./workflow-log-detail").then(module => ({ default: module.WorkflowLogDetail })))
const LibraryEditor = lazy(() => import("./library-editor"))
const LibraryFile = lazy(() => import("./library-file"))
const ExperienceFile = lazy(() => import("./experience-file"))
const ImportFile = lazy(() => import("./import-file"))
const MemoryImport = lazy(() => import("./memory-import"))
const recentPreviewCount = 5

// Solid's For keys entries by object identity. A background refetch must not
// remove an unchanged button while a user is pressing it or navigating by key.
function stableRows<T extends { id: string }>(read: () => T[]) {
  return createMemo<T[]>((previous) => {
    const next = read()
    if (!previous.length || !next.length) return next
    const rows = new Map(previous.map(row => [row.id, row]))
    return next.map(row => {
      const original = rows.get(row.id)
      return original && isDeepEqual(original, row) ? original : row
    })
  }, [])
}

type LibraryCatalog = "all" | "page" | "slides" | "images" | "sheets"
const spaceTypes = [
  ["all", "all"], ["page", "pages"], ["slides", "slides"], ["sheets", "librarySpaceSpreadsheet"],
  ["images", "images"], ["markdown", "libraryMarkdown"], ["word", "libraryWordFiles"],
  ["pdf", "libraryPdfFiles"], ["video", "libraryVideo"], ["audio", "libraryAudio"], ["subtitles", "librarySubtitles"],
  ["other", "libraryOtherFiles"],
] as const

function libraryContentType(item: { kind: string; path?: string }) {
  return item.kind === "file" ? Workbench.libraryFileType(item.path ?? "") : item.kind
}

type HistoryTarget = { id: string; title: string; area: "main" | "reference"; trigger?: HTMLElement }

export type { WorkbenchPage } from "./presentation"
export type WorkbenchDraft = {
  value: Workbench.Save
  base: string
  updatedAt?: number
  sourceRun?: Workbench.Item["sourceRun"]
  pending?: PendingDraftSave
}
type LibraryRecent = { title: string; id: string; path?: string } | { title: string; id?: undefined; path: string; directory?: string }
type DraftState = { items: Record<string, WorkbenchDraft | undefined>; recent: LibraryRecent[]; favorites: string[]; imported: string[]; spaceView: "grid" | "list"; catalogView?: "grid" | "list"; recentCollapsed?: boolean }
const emptyDrafts = (): DraftState => ({ items: {}, recent: [], favorites: [], imported: [], spaceView: "grid", catalogView: "list" })
const decodeItem = Schema.decodeUnknownSync(Workbench.Item)
const savePayload = (input: Workbench.Save): WorkbenchSave => JSON.parse(JSON.stringify(input))
const isContainer = (kind: Workbench.Kind) => kind === "folder" || kind === "space"
const editable = (item: Workbench.Item): Workbench.Save => ({
  id: item.id,
  expectedRevision: item.revision,
  title: item.title,
  description: item.description,
  sourceSessionID: item.sourceSessionID,
  parentID: item.parentID,
  data: item.data,
})

export default function WorkbenchPage(props: { page: WorkbenchPage; active?: boolean; onClose: () => void; hostDirectory?: () => string | undefined; hostSessionID?: () => string | undefined }) {
  const sync = useServerSync()
  const server = useServerSDK()
  const global = useGlobal()
  const cache = useQueryClient()
  const t = useWorkbenchText()
  const language = useLanguage()
  const hostDirectory = () => props.hostDirectory?.()
  const [query] = useSearchParams<{ workbenchDirectory?: string; activity?: string }>()
  const projects = createMemo(() => {
    const context = global.ensureServerCtx(server().server)
    const known = [
      hostDirectory(),
      ...context.projects.list().flatMap((project) => [project.worktree, ...(project.sandboxes ?? [])]),
      ...context.sync.data.project.flatMap((project) => [project.worktree, ...(project.sandboxes ?? [])]),
      ...Object.values(context.sync.session.data.info).flatMap((session) => session?.directory ? [session.directory] : []),
    ].filter((directory): directory is string => !!directory && directory !== "/")
    return [...new Map(known.map((directory) => [historyDirectoryKey(directory), directory])).values()]
  })
  const library = useQuery(() => ({
    ...personalLibraryQuery(server()),
    enabled: props.active !== false && props.page !== "workflows",
  }))
  // Personal drafts are scoped to the server, not to the directory being
  // resolved. Start the desktop read on entry, in parallel with that request.
  const libraryDrafts = props.page === "library"
    ? persisted(Persist.serverGlobal(server().scope, "personal-library-drafts"), createStore(emptyDrafts()))
    : undefined
  const imported = new Set<string>()
  const pendingProjects: string[] = []
  let migrating = false
  const [migration, setMigration] = createStore<Record<string, "pending" | "done" | "failed">>({})
  const legacyDirectory = createMemo(() => {
    const directory = query.workbenchDirectory
    return directory ? projects().find((entry) => base64Encode(historyDirectoryKey(entry)) === directory) : undefined
  })
  const migrate = async (sdk: ReturnType<typeof server>, directory: string) => {
    if (migrating) return
    migrating = true
    let changed = false
    while (pendingProjects.length) {
      const project = pendingProjects.shift()!
      const key = historyDirectoryKey(project)
      const done = await cache.fetchQuery({
        queryKey: [sdk.scope, key, "personal-library-project-import"],
        queryFn: async () => (await sdk.createClient({ directory: project }).workbench.initializeLibrary({ importProject: true }, { throwOnError: true })).data,
        staleTime: Infinity,
        retry: false,
      }).then(() => true, () => false)
      setMigration(key, done ? "done" : "failed")
      changed ||= done
    }
    migrating = false
    if (changed) {
      void cache.invalidateQueries({ queryKey: [sdk.scope, directory, "web-workbench"] })
      void cache.invalidateQueries({ queryKey: [sdk.scope, directory, "web-library-spaces"] })
    }
  }
  createEffect(() => {
    const directory = library.data
    if (props.active === false || props.page !== "library" || !directory) return
    const sdk = server()
    projects().filter((project) => historyDirectoryKey(project) !== historyDirectoryKey(directory)).forEach((project) => {
      const key = historyDirectoryKey(project)
      if (imported.has(key)) return
      imported.add(key)
      setMigration(key, "pending")
      if (project === legacyDirectory()) pendingProjects.unshift(project)
      if (project !== legacyDirectory()) pendingProjects.push(project)
    })
    void migrate(sdk, directory)
  })
  const owner = createMemo<string | undefined>((previous) => props.active === false ? previous : props.page !== "workflows"
    ? library.data : sync().data.path.home)
  return (
    <Show when={owner()} keyed fallback={props.page !== "workflows" ? (
      <Show when={library.isError} fallback={<WebApplicationLoading library />}>
        <div class="wb-page"><WorkbenchContentReady page={query.activity === "experience" ? "experience" : props.page} /><div class="wb-column"><p role="alert">{formatServerError(library.error, language.t)}</p>
          <button class="wb-secondary" onClick={() => void library.refetch()}>{t("retry")}</button></div></div>
      </Show>
    ) : undefined}>
      {(directory) => <SDKProvider directory={() => hostDirectory() ?? directory}>
        <PromptProvider>
          <SDKProvider directory={directory}>
          <ModelsProvider directory={() => hostDirectory() ?? sync().data.path.home}>
          <FileProvider library={props.page !== "workflows"}>
            <WorkbenchContent {...props} libraryDrafts={libraryDrafts} projects={projects} hostDirectory={hostDirectory} legacyProjects={() => props.page === "library"
              ? projects().filter((project) => migration[historyDirectoryKey(project)] === "done") : projects()}
              legacyPending={() => {
                const project = legacyDirectory()
                return props.page === "library" && !!project && !["done", "failed"].includes(migration[historyDirectoryKey(project)] ?? "pending")
              }} />
          </FileProvider>
          </ModelsProvider>
          </SDKProvider>
        </PromptProvider>
      </SDKProvider>}
    </Show>
  )
}

function WorkbenchContent(props: {
  active?: boolean
  page: WorkbenchPage
  libraryDrafts?: ReturnType<typeof persisted<DraftState>>
  createMount?: HTMLElement
  closeNavigation?: () => void
  onClose: () => void
  projects: () => string[]
  hostDirectory: () => string | undefined
  hostSessionID?: () => string | undefined
  legacyProjects: () => string[]
  legacyPending: () => boolean
}) {
  const sdk = useSDK()()
  const sync = useServerSync()()
  const serverSDK = useServerSDK()()
  const server = serverSDK.server
  const params = useParams()
  const [query, setQuery] = useSearchParams<{ activity?: string; workbenchItem?: string; workbenchTable?: string; workbenchDirectory?: string; workbenchCreate?: string; draftId?: string }>()
  const experienceCategory = () => props.page === "library" && query.activity === "experience"
  const [createMount, setCreateMount] = createSignal<HTMLElement>()
  const cache = useQueryClient()
  const canvasActivity = useCanvasActivity()
  const workflowActivity = () => {
    const activity = props.page === "workflows" ? canvasActivity() : undefined
    return activity?.sdk.scope === sdk.scope ? activity : undefined
  }
  const presentation = useContext(WorkbenchPresentation)
  const hostSession = () => props.hostSessionID?.()
  const prompt = usePrompt()
  const tabs = useTabs()
  const navigate = useNavigate()
  const language = useLanguage()
  const dialog = useDialog()
  const t = useWorkbenchText()
  const spacesListID = createUniqueId()
  const recentListID = createUniqueId()
  const navigationID = createUniqueId()
  let navigationToggle: HTMLButtonElement | undefined
  const controller = new AbortController()
  const lifetime = { alive: true, request: 0, chat: 0 }
  const draftSaves = new Map<string, Promise<Workbench.Item | undefined>>()
  const [workflowDeletion, setWorkflowDeletion] = createStore({
    target: undefined as { key?: string; id?: string; revision?: string; title: string; trigger: HTMLElement; saving?: Promise<Workbench.Item | undefined> } | undefined,
    pending: false,
    error: "",
  })
  const [savingDrafts, setSavingDrafts] = createStore<Record<string, boolean>>({})
  const referenceLoads = new Map<string, AbortController>()
  const [drafts, write, , ready] = props.libraryDrafts ?? persisted(
    Persist.serverGlobal(sdk.scope, `personal-${props.page}-drafts`),
    createStore<DraftState>(emptyDrafts()),
  )
  const mergeDrafts = (directory: string, legacy: DraftState) => {
    const project = historyDirectoryKey(directory)
    if (drafts.imported.includes(project)) return
    for (const [key, item] of Object.entries(legacy.items)) {
      if (!item || item.base === JSON.stringify(item.value) || drafts.items[key]) continue
      const kind = item.value.data.kind
      if (props.page === "library" ? kind === "page" || isContainer(kind) : belongs(kind)) write("items", key, structuredClone(unwrap(item)))
    }
    if (props.page === "library") {
      const known = new Set(drafts.recent.flatMap((item) => item.id ? [item.id] : []))
      write("recent", [...drafts.recent, ...legacy.recent.filter((item) => item.id && !known.has(item.id)).map((item) => ({ ...item }))].slice(0, 24))
      write("favorites", [...new Set([...drafts.favorites, ...legacy.favorites])])
    }
    write("imported", [...drafts.imported, project])
  }
  const [state, set] = createStore({
    selected: "",
    query: "",
    searchQuery: "",
    category: "all",
    busy: false,
    saving: false,
    creatingWorkbook: false,
    loading: false,
    openingWorkflow: "",
    requestedWorkflowRun: undefined as { itemID: string; runID: string } | undefined,
    error: "",
    importing: "",
    using: false,
    task: "",
    newConversation: false,
    remoteChange: false,
    preview: undefined as { path: string; title: string; directory: string } | undefined,
    importDirectory: "",
    recentExpanded: false,
    spacesExpanded: true,
    navigationOpen: false,
    folder: "",
    libraryDialog: "" as "" | "folder" | "space" | "rename" | "trash" | "move" | "space-comment",
    trashSpace: undefined as { title: string; revision: string } | undefined,
    spaceType: "all" as (typeof spaceTypes)[number][0],
    spaceTab: "overview" as "overview" | "contents",
    spaceDescription: undefined as { value: string; revision: string } | undefined,
    spaceComment: undefined as { value: string; item: Workbench.Item } | undefined,
    libraryTitle: "",
    libraryParent: "",
    libraryTarget: "",
    libraryPending: false,
    libraryError: "",
    uploading: false,
    pageToolbar: undefined as HTMLElement | undefined,
    pageDescription: false,
  })
  const [references, setReferences] = createStore({ tabs: [] as LibraryReferenceTab[], active: "", hidden: false, maximized: false })
  const [history, setHistory] = createStore({
    target: undefined as HistoryTarget | undefined,
    versions: [] as Workbench.Item[],
    revision: "",
    error: "",
    loading: false,
    mutating: "",
    confirm: false,
    contentsDirty: false,
  })
  let historyRequest: AbortController | undefined
  createEffect(on(() => state.selected, () => {
    referenceLoads.forEach((request) => request.abort())
    referenceLoads.clear()
    setReferences({ tabs: [], active: "", hidden: false, maximized: false })
  }, { defer: true }))
  let uploadInput: HTMLInputElement | undefined
  let experienceUpload: HTMLInputElement | undefined
  let imageUploadInput: HTMLInputElement | undefined
  let referencePhotoInput: HTMLInputElement | undefined
  let searchInput: HTMLInputElement | undefined
  let templates: HTMLDivElement | undefined
  const workbenchListKey = props.page === "experience" ? [sdk.scope, "personal-experiences"] : [sdk.scope, sdk.directory, "web-workbench"]
  const list = useInfiniteQuery(() => ({
    queryKey: workbenchListKey,
    enabled: props.active !== false && props.page !== "workflows",
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      (await sdk.client.workbench.list({ cursor: pageParam, kind: props.page === "experience" ? "experience" : undefined }, { signal, throwOnError: true })).data,
    getNextPageParam: (page) => page.cursor,
    staleTime: 30_000,
    retry: false,
  }))
  createEffect(() => {
    const query = props.page === "library" && state.category !== "trash" ? state.query.trim().slice(0, 200) : ""
    if (!query) {
      set("searchQuery", "")
      return
    }
    const timer = setTimeout(() => set("searchQuery", query), 130)
    onCleanup(() => clearTimeout(timer))
  })
  const searching = () => props.page === "library" && !!state.query.trim() && state.category !== "trash"
  const spaceListing = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "web-library-spaces"],
    enabled: props.active !== false && props.page === "library",
    async queryFn({ signal }) {
      const items: Workbench.Summary[] = []
      let cursor: string | undefined
      do {
        const { data } = await sdk.client.workbench.list({ kind: "space", cursor }, { signal, throwOnError: true })
        items.push(...data.items)
        cursor = data.cursor
      } while (cursor)
      return items.map((item) => ({ ...item, directory: sdk.directory }))
    },
    staleTime: 30_000,
    retry: false,
  }))
  const trash = useInfiniteQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "web-library-trash"],
    enabled: props.active !== false && props.page === "library" && state.category === "trash",
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      (await sdk.client.workbench.list({ cursor: pageParam, trash: "true" }, { signal, throwOnError: true })).data,
    getNextPageParam: (page) => page.cursor,
    staleTime: 0,
    retry: false,
  }))
  const workflows = useQuery(() => ({
    queryKey: canvasItemsKey(sdk),
    enabled: props.active !== false && props.page === "workflows",
    queryFn: ({ signal }) => loadCanvasItems(sdk.client, signal),
    staleTime: 10_000,
    retry: false,
  }))
  // A warm Solid Query can report success before its resource resolves. Reading
  // it during render subscribes the entire page to later refreshes, detaching
  // the search field. Seed from cache, then observe changes outside rendering.
  const readWorkflows = () => props.page === "workflows" && (workflows.isSuccess || workflows.isRefetchError)
    ? workflows.data
    : undefined
  const [workflowItems, setWorkflowItems] = createSignal(untrack(readWorkflows))
  createEffect(() => setWorkflowItems(readWorkflows()))
  const orphanWorkflowRuns = createMemo(() => {
    const activity = workflowActivity()
    const items = workflowItems()
    if (!activity || !items) return []
    const ids = new Set(items.map(item => item.id))
    return activity.runs().filter(run => run.canvas && !ids.has(run.canvas.itemID) &&
      (run.status === "running" || activity.runUnread(run)))
  })
  const draft = () => drafts.items[state.selected]
  const value = () => draft()?.value
  const isSaving = (key = state.selected) => (key ? !!savingDrafts[key] : false) || state.saving
  createEffect(() => { state.selected; set("pageDescription", false) })
  const dirty = () => !!draft() && JSON.stringify(draft()!.value) !== draft()!.base
  const experience = () => {
    const data = value()?.data
    return data?.kind === "experience" ? data : undefined
  }
  const experienceStatus = () => (
    <Show when={experience()}>{(data) => (
      <select class="wb-experience-status" aria-label={t("experienceStatus")} title={t("experienceHelp")}
        disabled={state.busy} value={data().status}
        onChange={(event) => change({ data: { ...data(), status: event.currentTarget.value as Workbench.Experience["status"] } })}>
        <option value="draft">{t("draft")}</option>
        <option value="ready">{t("ready")}</option>
        <option value="inactive">{t("inactive")}</option>
      </select>
    )}</Show>
  )
  const libraryFile = () => {
    const item = value()
    return item?.data.kind === "file" ? { path: item.data.path, title: item.title, directory: sdk.directory } : state.preview
  }
  const recentDirectory = (item: LibraryRecent) =>
    ("directory" in item ? item.directory : undefined) ?? sdk.directory
  const recordRecent = (item: LibraryRecent) => {
    const directory = historyDirectoryKey(recentDirectory(item))
    const index = drafts.recent.findIndex((existing) => item.id
      ? existing.id === item.id
      : !existing.id && existing.path === item.path && historyDirectoryKey(recentDirectory(existing)) === directory)
    if (index < 0) {
      write("recent", (recent) => [item, ...recent].slice(0, 24))
      return
    }
    const existing = drafts.recent[index]
    if (existing.title !== item.title || existing.path !== item.path) write("recent", index, item)
  }
  const belongs = (kind: Workbench.Kind) =>
    props.page === "library"
      ? kind === "page" || kind === "file" || isContainer(kind)
      : props.page === "workflows"
        ? kind === "workflow"
        : kind === "experience"
  const refreshList = () => {
    if (props.page === "workflows") {
      void cache.invalidateQueries({ queryKey: canvasItemsKey(sdk) })
      return
    }
    if (props.page === "library") void spaceListing.refetch()
    if (searching()) void search.refetch()
    return list.refetch()
  }
  const waitingForQuery = () => searching() && state.searchQuery !== state.query.trim().slice(0, 200)
  const listPending = () => props.page === "workflows" ? workflows.isPending : waitingForQuery() || visibleList().isLoading
  const listError = () => props.page === "workflows" ? workflows.error : visibleList().error
  const stored = () => props.page === "workflows"
    ? (workflowItems() ?? []).map(item => ({ ...item, directory: sdk.directory })).sort((a, b) => b.updatedAt - a.updatedAt)
    : (list.isSuccess ? list.data.pages.flatMap((page) => page.items) : []).map((item) => ({ ...item, directory: sdk.directory }))
  const spaces = createMemo(() => (spaceListing.isSuccess ? spaceListing.data : stored()).filter((item) => item.kind === "space"))
  const librarySummaries = createMemo(() => props.page === "library"
    ? [...new Map([...spaces(), ...stored()].filter((item) => belongs(item.kind)).map((item) => [item.id, item])).values()]
    : [])
  const pageParent = () => librarySummaries().find((item) => item.id === value()?.parentID)
  const folder = () => librarySummaries().find((item) => item.id === state.folder)
  const parentFolder = () => librarySummaries().find(item => item.id === folder()?.parentID && isContainer(item.kind))
  const activeSpace = () => {
    const container = folder()
    return container?.kind === "space" ? container : undefined
  }
  const catalog = (): LibraryCatalog | undefined => {
    if (props.page !== "library" || state.folder) return
    const category = state.category
    if (category === "all" || category === "page" || category === "slides" || category === "images" || category === "sheets") return category
  }
  const [catalogTab, setCatalogTab] = createStore({
    current: "all" as "all" | "favorite" | "owned" | "uploaded",
    ownedType: "all" as (typeof spaceTypes)[number][0] | "favorite",
    sort: "recent" as "recent" | "title",
    hideTemplates: false,
  })
  const search = useInfiniteQuery(() => {
    const parentID = state.category === "all" ? state.folder || undefined : undefined
    const type = activeSpace() ? state.spaceType
      : catalog() === "all" && catalogTab.current === "owned" ? catalogTab.ownedType : catalog()
    const kind = type === "page" ? "page" as const : undefined
    const fileType = type && type !== "all" && type !== "favorite" && type !== "page" ? type : undefined
    const filter = { query: state.searchQuery, parentID, kind, fileType }
    return {
      queryKey: [...workbenchListKey, "search", filter],
      enabled: props.active !== false && searching() && !!filter.query && filter.query === state.query.trim().slice(0, 200),
      initialPageParam: undefined as string | undefined,
      queryFn: async ({ pageParam, signal }) => (await sdk.client.workbench.list(
        { ...filter, cursor: pageParam }, { signal, throwOnError: true },
      )).data,
      getNextPageParam: page => page.cursor,
      staleTime: 0, retry: false,
    }
  })
  const visibleList = () => searching() ? search : list
  const isFavorite = (id: string | undefined) => !!id && (drafts.favorites ?? []).includes(id)
  const items = stableRows(() => {
    const fold = props.page === "library" ? normalizeSearch : (text: string) => text.toLocaleLowerCase()
    const query = fold(state.query.trim())
    const saved = searching()
      ? (search.isSuccess && !waitingForQuery() ? search.data.pages.flatMap(page => page.items).map(item => ({ ...item, directory: sdk.directory })) : [])
      : stored()
    const local = Object.entries(drafts.items).flatMap(([key, item]) =>
      item && belongs(item.value.data.kind) && JSON.stringify(item.value) !== item.base
        ? [
            {
              id: item.value.id ?? key,
              kind: item.value.data.kind,
              title: item.value.title,
              description: item.value.description,
              ...(query && item.value.data.kind === "page" && fold(item.value.data.content).includes(query)
                ? { searchMatch: { field: "content" as const, snippet: item.value.data.content.slice(0, 260) } } : {}),
              revision: "",
              updatedAt: Date.now(),
              local: true,
              directory: sdk.directory,
              parentID: item.value.parentID ?? undefined,
              ...(item.value.data.kind === "file" ? {
                path: item.value.data.path,
                image: saved.find((entry) => entry.id === item.value.id)?.image,
              } : {}),
              ...(item.value.data.kind === "experience" ? { status: item.value.data.status } : {}),
              ...(item.value.data.kind === "workflow" ? { nodes: item.value.data.nodes.length } : {}),
            },
          ]
        : [],
    )
    const ids = new Set(
      Object.values(drafts.items).flatMap((item) => {
        if (!item || JSON.stringify(item.value) === item.base) return []
        const matched: string[] = []
        if (item.value.id) matched.push(item.value.id)
        if (item.pending?.id) matched.push(item.pending.id)
        return matched
      }),
    )
    return [
      ...local,
      ...saved
        .filter((item) => belongs(item.kind) && !ids.has(item.id))
        .map((item) => ({ ...item, local: false })),
    ]
      .filter((item) =>
        ("searchMatch" in item && !!item.searchMatch) ||
        !query || fold(`${item.title} ${item.description} ${"path" in item ? item.path : ""}`).includes(query),
      )
      .filter((item) => {
        if (props.page === "library") {
          if (state.category === "trash") return false
          if (state.category === "favorites") return isFavorite(item.id)
          if (state.category === "all" && state.folder &&
            (item.parentID ?? "") !== state.folder) return false
          if (activeSpace() && state.spaceType !== "all" && libraryContentType(item) !== state.spaceType) return false
          if (catalog() && catalogTab.current === "favorite" && !isFavorite(item.id)) return false
          if (catalog() === "all" && catalogTab.current === "owned") {
            const filter = catalogTab.ownedType
            if (filter === "favorite") return isFavorite(item.id)
            if (filter !== "all") return libraryContentType(item) === filter
          }
        }
        if (state.category === "all") return true
        if (props.page === "experience") return item.status === state.category
        if (state.category === "page") return item.kind === "page"
        if (item.kind !== "file") return false
        if (["images", "sheets", "slides"].includes(state.category)) return libraryContentType(item) === state.category
        return true
      })
  })
  const recent = createMemo(() => drafts.recent.filter((item) => !item.id || !list.isSuccess ||
    list.hasNextPage || librarySummaries().some((entry) => entry.id === item.id)))
  const current = () => lifetime.alive && !controller.signal.aborted
  const navigationCurrent = (request: number) => current() && props.active !== false && request === lifetime.request
  const [discard, setDiscard] = createSignal<{ filename: string; resolve: (answer: boolean) => void }>()
  let closingForChat = false
  const confirmDiscard = () => {
    if (!current() || isSaving() || discard()) return Promise.resolve(false)
    const filename = value()?.title || state.preview?.title || t("files")
    return new Promise<boolean>((resolve) => setDiscard({ filename, resolve }))
  }
  const pageSaves = new Map<string, LibraryAutosave>()
  let fileSave: LibraryAutosave | undefined
  const pageAutosave = (key: string) => {
    const existing = pageSaves.get(key)
    if (existing) return existing
    const handle = libraryAutosave(() => {
      const entry = drafts.items[key]
      return !!entry && JSON.stringify(entry.value) !== entry.base
    }, async () => !!await save(key))
    pageSaves.set(key, handle)
    return handle
  }
  const pendingLibrary = () => props.page !== "workflows" ? [
    ...pageSaves.values(), fileSave, overviewSave,
  ].filter((entry): entry is LibraryAutosave => !!entry?.pending()) : []
  const hasLibraryEdits = () => history.contentsDirty || pendingLibrary().length > 0
  const leaveLibraryEditor = async (reloading?: LibraryAutosave) => {
    // Saving an attachment can take long enough for its experience status to change.
    while (current()) {
      const next = pendingLibrary().find(entry => entry !== reloading)
      if (!next) return !history.contentsDirty || await confirmDiscard()
      if (!await next.flush()) return false
    }
    return false
  }
  const answerDiscard = (answer: boolean) => {
    const pending = discard()
    setDiscard(undefined)
    pending?.resolve(answer && current() && !isSaving())
  }
  onCleanup(() => answerDiscard(false))
  useBeforeLeave((event) => {
    if (props.active === false) return
    if (!hasLibraryEdits() || event.defaultPrevented || closingForChat) return
    const destination = typeof event.to === "string" ? new URL(event.to, window.location.href) : undefined
    const activity = new URLSearchParams(event.from.search).get("activity")
    if (destination?.pathname === event.from.pathname && destination.searchParams.get("activity") === activity) return
    event.preventDefault()
    void leaveLibraryEditor().then((leave) => { if (leave) event.retry(true) })
  })
  const change = (next: Partial<Workbench.Save>, key = state.selected) => {
    const item = drafts.items[key]?.value
    if (!item || (state.selected === key && state.busy)) return
    write("items", key, "value", { ...unwrap(item), ...next })
    if (item.data.kind === "page" || item.data.kind === "experience") pageAutosave(key).schedule()
  }
  const workflowDetail = (id: string, revision?: string) => ({
    queryKey: [sdk.scope, "canvas-workflow-detail", id, revision ?? ""],
    staleTime: revision ? 10_000 : 0,
    gcTime: 60_000,
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      decodeItem((await sdk.client.workbench.read({ id }, { signal, throwOnError: true })).data),
  })
  const draftKeyFor = (id: string) => drafts.items[id] ? id : Object.keys(drafts.items).find(key => {
    const entry = drafts.items[key]
    return entry?.value.id === id || entry?.pending?.id === id
  })
  const markWorkflowItem = (id: string, revision?: string) => {
    if (revision) workflowActivity()?.markItem({ id, revision })
  }
  const open = async (item: { id: string; local?: boolean; revision?: string }, reload = false) => {
    if (props.active === false) return
    if (!reload && !state.loading && value()?.id === item.id) return
    const request = ++lifetime.request
    const restoring = reload && value()?.id === item.id ? pageSaves.get(state.selected) : undefined
    if (restoring && isSaving()) return
    restoring?.cancel()
    if (hasLibraryEdits() && !await leaveLibraryEditor(restoring)) return
    if (!navigationCurrent(request)) return
    const selectRoute = () => setQuery({
      workbenchItem: item.id,
      workbenchTable: query.workbenchItem === item.id ? query.workbenchTable : undefined,
    }, { replace: true, scroll: false })
    set({ error: "", using: false, importing: "", remoteChange: false, preview: undefined, navigationOpen: false })
    const cachedKey = draftKeyFor(item.id)
    const cached = cachedKey ? drafts.items[cachedKey] : undefined
    const studio = props.page === "workflows" ? WorkflowStudio.preload() : undefined
    const revision = item.revision ?? (props.page === "workflows"
      ? cache.getQueryData<Awaited<ReturnType<typeof loadCanvasItems>>>(canvasItemsKey(sdk))?.find(entry => entry.id === item.id)?.revision
      : undefined)
    if (
      !reload &&
      cached && cachedKey &&
      belongs(cached.value.data.kind) &&
      (item.local || (props.page === "library" && item.revision === undefined) ||
        cached.base !== JSON.stringify(cached.value) ||
        cached.value.expectedRevision === revision)
    ) {
      if (studio) {
        const loaded = await studio.then(() => true, (error: unknown) => {
          if (navigationCurrent(request)) set("error", formatServerError(error, language.t))
          return false
        })
        if (!loaded || !navigationCurrent(request)) return
      }
      set({ selected: cachedKey, loading: false, openingWorkflow: "" })
      selectRoute()
      markWorkflowItem(item.id, cached.value.expectedRevision)
      if (props.page === "library" && cached.value.id) {
        const item = cached.value
        recordRecent({ id: item.id!, title: item.title, path: item.data.kind === "file" ? item.data.path : undefined })
      }
      if (cached.value.id && (props.page === "library" || (props.page === "experience" && !item.revision)))
        void refresh(false)
      return
    }
    set({ loading: true, openingWorkflow: studio ? item.id : "" })
    const detail = studio ? cache.fetchQuery({ ...workflowDetail(item.id, revision), ...(reload ? { staleTime: 0 } : {}) })
      : sdk.client.workbench.read({ id: item.id }, { signal: controller.signal, throwOnError: true }).then(({ data }) => decodeItem(data))
    await Promise.all([detail, studio]).then(
      ([loaded]) => {
        if (!navigationCurrent(request)) return
        const next = editable(loaded)
        if (!belongs(next.data.kind)) {
          // Older messages saved only an ID and a title. The shared item may
          // still resolve even when its original tool result is no longer loaded.
          if (props.page === "library" && next.data.kind === "experience" && query.workbenchItem === item.id) {
            setQuery({
              activity: "experience", workbenchItem: item.id, workbenchTable: undefined,
              workbenchDirectory: undefined, workbenchCreate: undefined, libraryLocal: undefined,
            }, { replace: true, scroll: false })
            return
          }
          if (props.page === "library") set("error", t("libraryReferenceUnavailable"))
          return
        }
        if (props.page === "library" && isContainer(next.data.kind)) {
          showLibraryContainer(loaded.id)
          return
        }
        write("items", cachedKey ?? item.id, { value: next, base: JSON.stringify(next), updatedAt: loaded.updatedAt, sourceRun: loaded.sourceRun, pending: undefined })
        set("selected", cachedKey ?? item.id)
        selectRoute()
        markWorkflowItem(loaded.id, loaded.revision)
        if (props.page === "library") {
          recordRecent({ id: item.id, title: next.title, path: next.data.kind === "file" ? next.data.path : undefined })
        }
      },
      (error: unknown) => {
        if (!navigationCurrent(request)) return
        if (reload && cachedKey && cached && isMissingWorkbenchItemError(error)) {
          // The server copy was removed while a local draft remained cached; clear stale revision
          // and re-save the local draft cleanly instead of leaving an unrecoverable ENOENT error.
          const local = unwrap(cached.value)
          write("items", cachedKey, {
            value: { ...local, expectedRevision: undefined },
            base: "",
            pending: { id: local.id ?? cached.pending?.id ?? createWorkbenchItemID() },
          })
          set({ selected: cachedKey, error: "", remoteChange: false })
          void save(cachedKey)
          return
        }
        set("error", formatServerError(error, language.t))
      },
    )
    if (navigationCurrent(request)) set({ loading: false, openingWorkflow: "" })
  }
  const create = async (
    data: Workbench.Data,
    title: string,
    description = "",
    parentID?: string,
    sourceSessionID = props.page === "experience" ? hostSession() : undefined,
  ) => {
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    ++lifetime.request
    setQuery({ workbenchItem: undefined, workbenchTable: undefined }, { replace: true, scroll: false })
    const key = `draft-${crypto.randomUUID()}`
    write("items", key, {
      value: { title, description, data, sourceSessionID, parentID },
      base: "",
      pending: { id: createWorkbenchItemID() },
    })
    set({ selected: key, error: "", importing: "", using: false, loading: false, preview: undefined, navigationOpen: false })
    if (data.kind === "page" || data.kind === "experience") pageAutosave(key).schedule()
  }
  const openPreview = async (path: string, title: string, directory = sdk.directory) => {
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    ++lifetime.request
    const preview = { path, title, directory }
    setQuery({ workbenchItem: undefined, workbenchTable: undefined }, { replace: true, scroll: false })
    set({ selected: "", preview, loading: false, importing: "", using: false, error: "", navigationOpen: false })
    recordRecent(preview)
  }
  const newItem = (sourceSessionID?: string) => {
    if (props.page === "library") return create({ kind: "page", content: "" }, t("libraryUntitledPage"), "", state.folder || undefined)
    if (props.page === "experience")
      return create(
        { kind: "experience", status: "draft", when: "", steps: [], exceptions: "", source: "" },
        t("newExperience"),
      )
    create(
      {
        kind: "workflow",
        name: "new-workflow",
        nodes: [
          { id: "n_start", kind: "start", title: t("start"), prompt: "", agent: "general", x: 72, y: 104 },
          { id: "n_output", kind: "output", title: t("output"), prompt: "", agent: "general", x: 396, y: 104 },
        ],
        edges: [{ source: "n_start", target: "n_output" }],
      },
      t("newWorkflow"),
      "",
      undefined,
      sourceSessionID,
    )
  }
  const reportDraftError = (key: string, message: string) => {
    if (state.selected === key) return set({ error: message, remoteChange: false })
    setReferences("tabs", (tab) => tab.key === key, "error", message)
  }
  const save = (key = state.selected): Promise<Workbench.Item | undefined> => {
    const draft = drafts.items[key]
    const primary = state.selected === key
    if (!draft || (primary && state.busy) || workflowDeletion.target?.key === key) return Promise.resolve(undefined)
    const inFlight = draftSaves.get(key)
    if (inFlight) return inFlight
    if (savingDrafts[key] || (primary && state.saving)) return Promise.resolve(undefined)
    setSavingDrafts(key, true)
    if (primary) set("error", "")
    if (!primary) setReferences("tabs", (tab) => tab.key === key, { saving: true, error: "" })
    const input = savePayload(draft.value)
    const request = lifetime.request
    const snapshot = JSON.stringify(input)
    const writing = snapshot !== draft.base
    const previousPending = draft.pending ? JSON.parse(JSON.stringify(unwrap(draft.pending))) as PendingDraftSave : undefined
    const targetID = input.id ?? previousPending?.id ?? createWorkbenchItemID()
    const read = async () => {
      const response = await sdk.client.workbench.read({ id: targetID }, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(writing ? 8_000 : 20_000)]),
        throwOnError: true,
      })
      controller.signal.throwIfAborted()
      return decodeItem(response.data)
    }
    const applySavedItem = (item: Workbench.Item) => {
      const next = editable(item)
      const local = drafts.items[key]?.value
      const edited = local && JSON.stringify(local) !== snapshot
      if (edited && !writing && input.expectedRevision !== item.revision) {
        if (state.selected === key) set("remoteChange", true)
        if (state.selected !== key) reportDraftError(key, t("remoteChange"))
        return undefined
      }
      write("items", key, {
        value: edited ? { ...unwrap(local), id: item.id, expectedRevision: item.revision } : next,
        base: JSON.stringify(next),
        updatedAt: item.updatedAt,
        sourceRun: item.sourceRun,
        pending: undefined,
      })
      if (!input.id && state.selected === key && navigationCurrent(request)) setQuery({ workbenchItem: item.id }, { replace: true, scroll: false })
      if (props.page === "library" && (state.selected === key || !primary)) {
        recordRecent({ id: item.id, title: item.title, path: item.data.kind === "file" ? item.data.path : undefined })
      }
      if (writing) refreshList()
      return item
    }
    const execute = async () => {
      try {
        const item = writing ? await submitWorkbenchDraft({
          id: targetID,
          value: input,
          pending: previousPending,
          read,
          record: (pending) => {
            controller.signal.throwIfAborted()
            write("items", key, "pending", () => pending)
            return ready.flush()
          },
          write: async (body) => {
            const response = await sdk.client.workbench.save({ workbenchSave: body }, {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
              throwOnError: true,
            })
            return decodeItem(response.data)
          },
          conflict: () => new Error(t("remoteChange")),
        }) : await read()
        if (current()) return applySavedItem(item)
      } catch (error) {
        if (current()) reportDraftError(key, isConflictError(error) ? t("remoteChange") : formatServerError(error, language.t))
      }
    }
    const saving = execute().finally(() => {
      draftSaves.delete(key)
      if (!current()) return
      setSavingDrafts(key, false)
      setReferences("tabs", (tab) => tab.key === key, "saving", false)
    })
    draftSaves.set(key, saving)
    return saving
  }
  const saveLatest = async (key = state.selected) => {
    const primary = key === state.selected
    while (current() && (primary ? key === state.selected : references.tabs.some((tab) => tab.key === key))) {
      const saved = await save(key)
      if (!saved || !current() || (primary ? key !== state.selected : !references.tabs.some((tab) => tab.key === key))) return
      const draft = drafts.items[key]
      if (!draft || JSON.stringify(draft.value) === draft.base) return saved
    }
  }
  // Auto-save workflow edits after a 5s idle interval instead of firing immediately on every tweak.
  createEffect(() => {
    if (value()?.data.kind !== "workflow" || !dirty() || state.busy || isSaving() || state.remoteChange || state.error || workflowDeletion.target?.key === state.selected) return
    if (!value()?.title.trim()) return
    const key = state.selected
    const timer = setTimeout(() => void save(key), 5000)
    onCleanup(() => clearTimeout(timer))
  })
  const chatDirectory = () => props.hostDirectory() ?? (props.page === "experience" ? sync.data.path.home : sdk.directory)
  const chatTarget = (fresh = false) => {
    const intent = ++lifetime.chat
    const request = lifetime.request
    const directory = chatDirectory()
    const session = hostSession()
    const routeChat = params.id ?? query.draftId
    return {
      intent, directory, sessionID: fresh || state.newConversation ? undefined : session,
      current: () => navigationCurrent(request) && intent === lifetime.chat && directory === chatDirectory()
        && session === hostSession() && routeChat === (params.id ?? query.draftId),
    }
  }
  const closePreparation = () => {
    ++lifetime.chat
    set({ using: false, busy: false })
  }
  const newChat = async (target: ReturnType<typeof chatTarget>, text: string, reference?: WorkspaceContextItem) => {
    if (!target.current()) return false
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return false
    if (!target.current()) return false
    const closeForChat = () => {
      // This action already obtained consent before changing the chat or its prompt.
      closingForChat = true
      try { props.onClose() } finally { closingForChat = false }
    }
    if (target.sessionID) {
      await prompt.ready.promise
      if (!target.current()) return false
      const parts = prompt.current().map((part) => ({ ...part }))
      const end = parts.reduce((end, part) => (part.type === "image" ? end : Math.max(end, part.end)), 0)
      const content = `${end ? "\n\n" : ""}${text}`
      if (reference) prompt.context.add(reference)
      prompt.set([...parts, { type: "text", content, start: end, end: end + content.length }], end + content.length)
      closeForChat()
      return true
    }
    closeForChat()
    tabs.newDraft({
      server: ServerConnection.key(server), directory: target.directory, initialWorkspaceContext: reference,
    }, text, { fresh: true })
    return true
  }
  const use = async () => {
    if (!state.using || state.busy || !state.task.trim()) return
    const target = chatTarget()
    const task = state.task.trim()
    const saved = await saveLatest()
    if (!saved || !target.current()) return
    if (saved.data.kind === "workflow") {
      set({ busy: true, error: "" })
      const result = await sdk.client.workbench
        .publish({ id: saved.id, expectedRevision: saved.revision }, { signal: controller.signal, throwOnError: true })
        .then(
          (response) => response.data,
          (error: unknown) => {
            if (target.current()) set("error", formatServerError(error, language.t))
            return undefined
          },
        )
      if (current() && target.intent === lifetime.chat) set("busy", false)
      if (!result || !target.current()) return
      return newChat(target,
        `用 canvas_workflow_run 运行已发布的画布工作流「${saved.title}」（id：${saved.id}，expectedRevision：${result.revision ?? saved.revision}，mode：published，requestID：${crypto.randomUUID()}，重试时复用此 ID）。本次任务作为 args：\n${task}\n用 canvas_workflow_status 查询进度，结束后用 canvas_workflow_result 读取结果。若任务要求共享交付或记录经验，用 canvas_workflow_save_result 保存，并把返回的项目条目 ID 交给协作者。`,
      )
    }
    const text = language.locale().startsWith("zh")
      ? `请参考「${saved.title}」。\n${task}`
      : `Please refer to “${saved.title}”.\n${task}`
    return newChat(target, text, {
      type: "workspace", id: saved.id, title: saved.title, kind: saved.data.kind,
      needsReview: saved.data.kind === "experience" && saved.data.status !== "ready",
    })
  }
  const chatEdit = async (instructions: string) => {
    const target = chatTarget()
    const saved = value() ? await saveLatest() : undefined
    if (!target.current() || (value() && !saved)) return
    if (props.page === "experience") {
      void newChat(target, `根据真实会话内容提炼一条有来源的工作经验，先保存为 draft。\n${instructions}\n${saved ? `先用 workspace_read 读取共享项目 ID ${saved.id}。` : ""}通过 workspace_write 保存。更新前读取最新版本。用 data.content 写完整正文，保留真实来源，按内容自然组织。\n${recentConversation()}`)
      return
    }
    void newChat(target, `请协作制作可以跨项目复用的画布工作流。\n${instructions}\n${saved ? `用 canvas_workflow_get 读取 ${saved.id}，修改后用 canvas_workflow_update 传入最新 expectedRevision。` : "若用户要求创建并执行，直接用 canvas_workflow_run 同时传 create、args 和本次唯一 requestID，重试复用该 ID；只要求制作模板时用 canvas_workflow_create 保存。"}保存前用 canvas_workflow_validate 检查。可将画布或资料 ID 交给协作智能体复核。节点可用 workspace_read 读取项目资料与经验。完成后报告画布 ID 和实际改动。`)
  }
  const recentConversation = () => {
    const id = hostSession()
    return id
      ? (sync.session.data.message[id] ?? [])
          .slice(-12)
          .flatMap((message) =>
            sync.session
              .parts(message.id)
              .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : [])),
          )
          .join("\n\n")
          .slice(-16_000)
      : ""
  }
  const openConversation = async (id: string | undefined, runId?: string) => {
    if (!id) return
    const request = lifetime.request
    if (props.page === "experience" && hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    props.onClose()
    tabs.addSessionTab({ server: ServerConnection.key(server), sessionId: id })
    navigate(sessionHref(ServerConnection.key(server), id) + (runId ? "?" + new URLSearchParams({ canvasRun: runId }) : ""))
  }
  const source = () => openConversation(value()?.sourceSessionID)
  const workflowRunLabel = (run: DynamicWorkflowRunProgress) => t(run.status === "running"
    ? run.paused ? "canvasPaused" : "canvasRunning"
    : run.status === "completed" ? "canvasSucceeded" : run.status === "failed" ? "canvasFailed" : "canvasStopped")
  const showWorkflowRun = (item: { id: string; local?: boolean; revision?: string }, run: DynamicWorkflowRunProgress) => {
    set("requestedWorkflowRun", { itemID: item.id, runID: run.runId })
    void open(item)
  }
  const showOrphanWorkflowRun = (run: DynamicWorkflowRunProgress) => {
    const activity = workflowActivity()
    if (!activity) return
    dialog.show(() => <DialogV2 class="wb-orphan-run-dialog" size="large">
      <DialogHeader hideClose><DialogTitle>{t("canvasRunDetails")}</DialogTitle></DialogHeader>
      <DialogBody class="canvas-panel wb-orphan-run-body">
        <Suspense fallback={<WebLoading fill />}>
          <WorkflowLogDetail directory={run.runDirectory ?? activity.sdk.directory} summary={run}
            onSnapshot={snapshot => activity.markRun(snapshot)}
            stamp={at => new Intl.DateTimeFormat(language.intl(), { dateStyle: "short", timeStyle: "short" }).format(Number(at))}
            close={dialog.close} openChat={openConversation} busy={false}>
            <span class="wb-orphan-run-title">{run.canvas?.title || run.workflowName}</span>
          </WorkflowLogDetail>
        </Suspense>
      </DialogBody>
    </DialogV2>)
  }
  const clearDetail = () => {
    ++lifetime.request
    setQuery({ workbenchItem: props.page === "library" ? state.folder || undefined : undefined, workbenchTable: undefined, workbenchDirectory: undefined },
      { replace: true, scroll: false })
    set({ selected: "", error: "", remoteChange: false, preview: undefined, loading: false, requestedWorkflowRun: undefined })
  }
  const back = async () => {
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    clearDetail()
  }
  const askDeleteWorkflow = (item: { id: string; revision?: string; title: string }, trigger: HTMLElement) => {
    if (workflowDeletion.target || props.page !== "workflows") return
    const key = draftKeyFor(item.id)
    const entry = key ? drafts.items[key] : undefined
    setWorkflowDeletion({ error: "", target: {
      key, id: entry ? entry.value.id ?? entry.pending?.id : item.id,
      revision: entry?.value.expectedRevision || item.revision, title: item.title, trigger, saving: key ? draftSaves.get(key) : undefined,
    } })
  }
  const deleteWorkflow = async () => {
    const target = workflowDeletion.target
    if (!target || workflowDeletion.pending) return
    setWorkflowDeletion({ pending: true, error: "" })
    try {
      const saved = await target.saving
      if (!current()) return
      const entry = target.key ? drafts.items[target.key] : undefined
      const id = saved?.id ?? target.id
      const revision = saved?.revision ?? target.revision
      const submitted = pendingSnapshotsOf(entry?.pending)
      if ((!entry || entry.value.id) && !revision && !submitted.length) throw new Error(t("workflowDeleteConflict"))
      if (id && (revision || submitted.length)) {
        const expectedRevision = revision || await pendingWorkflowRevision(id, submitted)
        await sdk.client.workbench.libraryMutation({ workbenchLibraryMutation: { action: "trash", id, expectedRevision } }, requestOptions)
      }
      if (!current()) return
      if (id) {
        await cache.cancelQueries({ queryKey: canvasItemsKey(sdk) })
        cache.setQueryData<Awaited<ReturnType<typeof loadCanvasItems>>>(canvasItemsKey(sdk), items => items?.filter(item => item.id !== id))
        cache.removeQueries({ queryKey: [sdk.scope, "canvas-workflow-detail", id] })
      }
      if (!current()) return
      batch(() => {
        if ((target.key && state.selected === target.key) || (id && (value()?.id === id || state.openingWorkflow === id))) clearDetail()
        for (const [key, draft] of Object.entries(drafts.items)) {
          if (key === target.key || (id && (draft?.value.id === id || draft?.pending?.id === id))) write("items", key, undefined)
        }
        setWorkflowDeletion({ target: undefined, error: "" })
      })
      refreshList()
    } catch (error) {
      if (current()) setWorkflowDeletion("error", isConflictError(error) ? t("workflowDeleteConflict") : formatServerError(error, language.t))
    } finally {
      if (current()) setWorkflowDeletion("pending", false)
    }
  }
  async function pendingWorkflowRevision(id: string, submitted: WorkbenchSave[]) {
    // A disconnected first save may still be running on the server. If read misses,
    // establish the same ID before trashing it so its late write cannot revive the draft.
    const remote = await sdk.client.workbench.read({ id }, requestOptions).then(
      ({ data }) => decodeItem(data),
      (error: unknown) => { if (!isMissingWorkbenchItemError(error)) throw error },
    )
    if (!remote) {
      const { data } = await sdk.client.workbench.save({ workbenchSave: { ...submitted[submitted.length - 1]!, id } }, requestOptions)
      return data.revision
    }
    if (remote.data.kind !== "workflow" || !submitted.some(snapshot => isSameSavedContent(snapshot, remote))) throw new Error(t("workflowDeleteConflict"))
    return remote.revision
  }
  const selectExperience = async () => {
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    set("navigationOpen", false)
    if (experienceCategory()) return
    setQuery({ activity: "experience", workbenchItem: undefined, workbenchTable: undefined,
      workbenchDirectory: undefined, workbenchCreate: undefined }, { scroll: false })
  }
  createEffect(on(experienceCategory, active => {
    if (!active) return
    ++lifetime.request
    set({ selected: "", preview: undefined, folder: "", query: "", category: "all", error: "", loading: false, navigationOpen: false })
    setCatalogTab({ current: "all", ownedType: "all" })
    setReferences({ hidden: true, maximized: false })
  }))
  const libraryCategory = async (category: string) => {
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return false
    if (!navigationCurrent(request)) return false
    const closeCurrent = state.folder || value() || state.preview || state.loading
    set({ category, query: "", folder: "", navigationOpen: false })
    setCatalogTab({ current: "all", ownedType: "all" })
    if (experienceCategory()) setQuery({ activity: "library", workbenchItem: undefined, workbenchTable: undefined,
      workbenchDirectory: undefined, workbenchCreate: undefined }, { scroll: false })
    else if (closeCurrent) clearDetail()
    return true
  }
  createEffect(on(() => props.active, (active) => {
    if (active === false) {
      // Keep saves alive in the cached page, but invalidate its pending navigation.
      ++lifetime.request
      closePreparation()
      return
    }
    if (!experienceCategory() && !query.workbenchItem && query.workbenchCreate !== "1") {
      if (props.page === "library") void libraryCategory("all")
      if (props.page !== "library") clearDetail()
    }
    refreshList()
  }, { defer: true }))
  const startProjectImport = () => set({ importing: "file", importDirectory: props.hostDirectory() ?? props.projects()[0] ?? "" })
  const exportPage = async (page = value(), key = state.selected) => {
    if (page?.data.kind === "experience") page = experiencePage(page, t("exceptions"))
    if (page?.data.kind !== "page") return
    const name = page.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().replace(/[. ]+$/, "") || t("pages")
    const { exportLibraryPageMarkdown } = await import("./library-page-export")
    const result = await exportLibraryPageMarkdown(page.data.content, (id) => loadPageAsset(id, controller.signal))
    if (!current()) return
    if (result.missingAssets) reportDraftError(key, t("libraryExportAssetsUnavailable"))
    downloadWebFile(new Blob([result.markdown], { type: "text/markdown;charset=utf-8" }), /\.md$/i.test(name) ? name : `${name}.md`)
  }
  const requestOptions = { signal: controller.signal, throwOnError: true as const }
  const applyLibraryItem = (item: Workbench.Item) => {
    const key = Object.keys(drafts.items).find((key) => drafts.items[key]?.value.id === item.id) ?? item.id
    const next = editable(item)
    write("items", key, { value: next, base: JSON.stringify(next), updatedAt: item.updatedAt, sourceRun: item.sourceRun })
    if (item.data.kind === "file") {
      setReferences("tabs", (tab) => tab.id === item.id, { path: item.data.path, title: item.title })
    }
    if (item.data.kind === "space" && !item.deletedAt) {
      // The next edit must start from the saved revision even while the catalog refreshes.
      cache.setQueryData<NonNullable<typeof list.data>>(workbenchListKey, (data) => data && ({
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          items: page.items.map((entry) => entry.id !== item.id ? entry : {
            ...entry, title: item.title, description: item.description, revision: item.revision,
            parentID: item.parentID ?? undefined, updatedAt: item.updatedAt,
          }),
        })),
      }))
    }
    if (state.category === "trash") void trash.refetch()
    return refreshList()
  }
  const closeLibraryDialog = () => set({ libraryDialog: "", libraryError: "", spaceComment: undefined, trashSpace: undefined })
  const withLibraryRequest = async <T,>(work: () => Promise<T>) => {
    if (state.libraryPending) return
    set({ libraryPending: true, libraryError: "" })
    return work().catch((error: unknown) => {
      if (!current()) return
      const message = isConflictError(error) ? t("remoteChange") : formatServerError(error, language.t)
      set(state.libraryDialog ? "libraryError" : "error", message)
    }).finally(() => {
      if (current()) set("libraryPending", false)
    })
  }
  const openLibraryEntry = async (item: { id: string; kind: Workbench.Kind; local?: boolean; revision?: string }) => {
    if (experienceCategory()) {
      set("navigationOpen", false)
      return setQuery({ activity: "library", workbenchItem: item.id, workbenchTable: undefined }, { scroll: false })
    }
    if (!isContainer(item.kind)) return void open(item)
    const request = lifetime.request
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (!navigationCurrent(request)) return
    showLibraryContainer(item.id)
  }
  const showLibraryContainer = (id: string) => {
    ++lifetime.request
    const switched = state.folder !== id
    set({ selected: "", preview: undefined, folder: id, category: "all", query: "", error: "", loading: false, navigationOpen: false,
      ...(switched ? { spaceTab: "overview" as const, spaceType: "all" as const, spaceDescription: undefined } : {}) })
    setQuery({ workbenchItem: id, workbenchTable: undefined }, { replace: true, scroll: false })
  }
  const loadReference = async (id: string) => {
    const request = new AbortController()
    referenceLoads.get(id)?.abort()
    referenceLoads.set(id, request)
    setReferences("tabs", (tab) => tab.id === id, { loading: true, error: "" })
    const active = () => current() && !request.signal.aborted
    await sdk.client.workbench.read({ id }, {
      ...requestOptions, signal: AbortSignal.any([controller.signal, request.signal]),
    }).then(({ data }) => {
      if (!active()) return
      const item = decodeItem(data)
      if (item.deletedAt || (item.data.kind !== "file" && item.data.kind !== "page")) {
        setReferences("tabs", (tab) => tab.id === id, "error", t("libraryReferenceUnavailable"))
        return
      }
      const key = Object.keys(drafts.items).find((key) => key === id || drafts.items[key]?.value.id === id) ?? id
      const local = drafts.items[key]
      const edited = local && JSON.stringify(local.value) !== local.base
      if (!edited && !draftSaves.has(key)) {
        const next = editable(item)
        write("items", key, { value: next, base: JSON.stringify(next), updatedAt: item.updatedAt, sourceRun: item.sourceRun })
      }
      const path = item.data.kind === "file" ? item.data.path : undefined
      setReferences("tabs", (tab) => tab.id === id, {
        key, title: item.title, kind: item.data.kind, path, saving: draftSaves.has(key),
        error: edited && local.value.expectedRevision !== item.revision ? t("remoteChange") : "",
      })
      recordRecent({ id, title: item.title, path })
    }).catch((error: unknown) => {
      if (active()) setReferences("tabs", (tab) => tab.id === id, "error", formatServerError(error, language.t))
    }).finally(() => {
      if (referenceLoads.get(id) === request) referenceLoads.delete(id)
      if (active()) setReferences("tabs", (tab) => tab.id === id, "loading", false)
    })
  }
  const openReference = (id: string, kind: LibraryReference["kind"], allowMain = false) => {
    if (props.page === "experience") {
      const request = lifetime.request
      void leaveLibraryEditor().then(ok => {
        if (ok && navigationCurrent(request)) setQuery({ activity: "library", workbenchItem: id, workbenchTable: undefined })
      })
      return
    }
    if (isContainer(kind)) return openLibraryEntry({ id, kind })
    if ((!allowMain && id === value()?.id) || (kind !== "page" && kind !== "file")) return
    if (!references.tabs.some((tab) => tab.id === id)) {
      const item = librarySummaries().find((item) => item.id === id)
      setReferences("tabs", (tabs) => [...tabs, { id, kind, title: item?.title ?? t("loading"), path: item?.path }])
      void loadReference(id)
    }
    setReferences({ active: id, hidden: false })
  }
  const newReferenceTab = () => {
    const id = "tab-" + crypto.randomUUID()
    setReferences({ tabs: [...references.tabs, { id, kind: "new", title: t("libraryNewTab") }], active: id, hidden: false })
  }
  const referenceMenu = () => (
    <MenuV2 placement="bottom-end" gutter={5}>
      <MenuV2.Trigger class="wb-pane-switch" aria-label={t("libraryOpenedTabs")} title={t("libraryOpenedTabs")}>
        <WorkbenchIcon name="right-pane" size={16} />
      </MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu wb-open-tabs-menu">
        <MenuV2.Group><MenuV2.GroupLabel>{t("libraryOpenedTabs")}</MenuV2.GroupLabel>
          <Show when={value() && !references.tabs.some((tab) => tab.id === value()?.id)}>
            <MenuV2.Item onSelect={async () => {
              const item = value()
              if (!item || (item.data.kind !== "page" && item.data.kind !== "file")) return
              const id = item.id ?? (await saveLatest())?.id
              if (id) openReference(id, item.data.kind, true)
            }} shortcut={<Icon name="expand" size="small" />}>
              <WorkbenchIcon name={value()?.data.kind === "page" ? "page" : libraryFileIcon(libraryFile()?.path)} size={18} />
              <span>{value()?.title}</span>
            </MenuV2.Item>
          </Show>
          <For each={references.tabs}>{(tab) =>
            <MenuV2.Item onSelect={() => setReferences({ active: tab.id, hidden: false })}
              shortcut={tab.id === value()?.id ? <Icon name="expand" size="small" /> : undefined}>
              <WorkbenchIcon name={tab.kind === "new" ? "site" : tab.kind === "page" ? "page" : libraryFileIcon(tab.path)} size={18} />
              <span>{(tab.key && drafts.items[tab.key]?.value.title) || tab.title}</span>
              <Show when={tab.id === references.active && !references.hidden}><WorkbenchIcon name="check" size={14} /></Show>
            </MenuV2.Item>
          }</For>
          <MenuV2.Separator />
          <MenuV2.Item class="wb-new-tab-action" onSelect={newReferenceTab}><WorkbenchIcon name="plus" size={18} />{t("libraryNewTab")}</MenuV2.Item>
        </MenuV2.Group>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
  )
  const closeReference = async (id: string) => {
    const key = references.tabs.find((tab) => tab.id === id)?.key
    if (key && pageSaves.get(key)?.pending() && !await pageSaves.get(key)!.flush()) return
    const index = references.tabs.findIndex((tab) => tab.id === id)
    if (index < 0) return
    referenceLoads.get(id)?.abort()
    referenceLoads.delete(id)
    const tabs = references.tabs.filter((tab) => tab.id !== id)
    setReferences({ tabs, active: references.active === id ? tabs[Math.min(index, tabs.length - 1)]?.id ?? "" : references.active })
  }
  const referenceLocation = (parentID: string | null | undefined) => {
    const path: string[] = []
    const seen = new Set<string>()
    const entries = librarySummaries()
    for (let item = entries.find((entry) => entry.id === parentID); item && !seen.has(item.id);) {
      seen.add(item.id)
      path.unshift(item.title)
      const next = item.parentID
      item = entries.find((entry) => entry.id === next)
    }
    return path.join(" › ") || t("library")
  }
  const pickReference = () => dialog.show(() => (
    <PersonalLibraryPicker server={serverSDK} title={t("libraryOpenReference")} kinds={["page", "file"]} exclude={value()?.id}
      onSelect={(item) => {
        dialog.close()
        if (item.kind === "page" || item.kind === "file") openReference(item.id, item.kind)
      }} />
  ))
  const newLibraryContainer = (kind: "folder" | "space") => {
    set({ libraryDialog: kind, libraryTitle: "", libraryError: "" })
  }
  const saveSpaceDescription = async () => {
    const space = activeSpace()
    if (!space || !state.spaceDescription) return
    const description = { ...state.spaceDescription }
    set("error", "")
    await withLibraryRequest(async () => {
      const item = decodeItem((await sdk.client.workbench.read({ id: space.id }, requestOptions)).data)
      if (!current() || state.folder !== space.id) return
      const { data } = await sdk.client.workbench.save({ workbenchSave: savePayload({
        ...editable(item), expectedRevision: description.revision, description: description.value.trim(),
      }) }, requestOptions)
      if (!current()) return
      const saved = decodeItem(data)
      await applyLibraryItem(saved)
      if (!current() || state.folder !== space.id || !state.spaceDescription) return
      if (state.spaceDescription.value === description.value) set("spaceDescription", undefined)
      if (state.spaceDescription) set("spaceDescription", "revision", saved.revision)
    })
  }
  const overviewSave = libraryAutosave(() => descriptionDirty(), async () => {
    await saveSpaceDescription()
    return !descriptionDirty() || !!state.spaceDescription && !state.libraryPending && !state.error && !state.libraryError
  })
  const openSpaceComment = async () => {
    const space = activeSpace()
    if (!space) return
    if (overviewSave.pending() && !await overviewSave.flush()) return
    if (!current() || state.folder !== space.id || state.libraryPending) return
    set({ libraryDialog: "space-comment", libraryTarget: space.id, spaceComment: undefined })
    await withLibraryRequest(async () => {
      const item = decodeItem((await sdk.client.workbench.read({ id: space.id }, requestOptions)).data)
      if (current() && state.libraryDialog === "space-comment" && state.libraryTarget === space.id && item.data.kind === "space") {
        set("spaceComment", { value: item.data.comment ?? "", item })
      }
    })
  }
  const saveSpaceComment = async () => {
    const draft = state.spaceComment
    if (!draft) return
    await withLibraryRequest(async () => {
      const { data } = await sdk.client.workbench.save({ workbenchSave: savePayload({
        ...editable(draft.item), data: { kind: "space", comment: draft.value.trim() || undefined },
      }) }, requestOptions)
      if (!current()) return
      applyLibraryItem(decodeItem(data))
      closeLibraryDialog()
    })
  }
  const libraryAction = async (action: LibraryAction, target?: { id: string; title: string; kind?: Workbench.Kind; parentID?: string }) => {
    if (action === "history") {
      const item = target ?? value()
      if (item?.id) toggleHistory({ id: item.id, title: item.title, area: "main" })
      return
    }
    if (state.busy || isSaving() || state.libraryPending) return
    if (action === "trash" && hasLibraryEdits()) {
      const affected = target && librarySubtree(target.id)
      if ((!affected || affected.has(value()?.id ?? "") || references.tabs.some(tab => affected.has(tab.id))) && !await leaveLibraryEditor()) return
    }
    const favoriteID = target?.id ?? value()?.id
    if (action === "favorite" && favoriteID) {
      write("favorites", (favorites) => isFavorite(favoriteID)
        ? favorites.filter((id) => id !== favoriteID)
        : [favoriteID, ...(favorites ?? [])])
      return
    }
    if (!target && !value()?.id && state.preview && !(await importPreview())) return
    const item = target ?? await saveLatest()
    if (!current() || !item?.id) return
    if (action === "favorite") {
      write("favorites", (favorites) => [item.id, ...(favorites ?? []).filter((id) => id !== item.id)])
      return
    }
    const space = action === "trash" && target?.kind === "space" ? librarySummaries().find(entry => entry.id === target.id) : undefined
    set({ libraryDialog: action, libraryTarget: item.id, libraryParent: item.parentID ?? "", libraryError: "",
      trashSpace: space?.revision ? { title: space.title, revision: space.revision } : undefined })
  }
  const historyOpen = (id: string | undefined, area: HistoryTarget["area"]) =>
    !!id && history.target?.id === id && history.target.area === area
  const closeHistory = (focus = true) => {
    const trigger = history.target?.trigger
    historyRequest?.abort()
    historyRequest = undefined
    setHistory({ target: undefined, versions: [], revision: "", error: "", loading: false, confirm: false })
    if (focus) queueMicrotask(() => trigger?.focus({ preventScroll: true }))
  }
  const refreshLibraryHistory = async (id: string, preserveSelection = false) => {
    historyRequest?.abort()
    const request = new AbortController()
    historyRequest = request
    const active = () => current() && historyRequest === request && !request.signal.aborted
    setHistory({ loading: true, error: "" })
    try {
      const { data } = await sdk.client.workbench.libraryHistory({ id }, {
        ...requestOptions, signal: AbortSignal.any([controller.signal, request.signal]),
      })
      if (!active()) return
      const versions = data.map((item) => decodeItem(item))
      const revision = preserveSelection && versions.some((version) => version.revision === history.revision)
        ? history.revision : versions[0]?.revision ?? ""
      setHistory({ versions, revision })
    } catch (error) {
      if (active()) setHistory("error", formatServerError(error, language.t))
    } finally {
      if (active()) setHistory("loading", false)
    }
  }
  const toggleHistory = (target: HistoryTarget) => {
    const same = historyOpen(target.id, target.area)
    closeHistory(false)
    if (same) return
    setHistory("target", target)
    void refreshLibraryHistory(target.id)
  }
  const historyDraftKey = (id = history.target?.id) =>
    id ? Object.keys(drafts.items).find((key) => drafts.items[key]?.value.id === id) : undefined
  const historyBlocked = (id = history.target?.id) => {
    if (!id) return false
    const key = historyDraftKey(id)
    const local = key ? drafts.items[key] : undefined
    const space = activeSpace()
    return !!(local && local.base !== JSON.stringify(local.value)) ||
      (space?.id === id && !!state.spaceDescription && state.spaceDescription.value !== space.description) ||
      (id === value()?.id && (state.busy || isSaving() || history.contentsDirty)) ||
      references.tabs.some((tab) => tab.id === id && tab.saving)
  }
  const olderVersion = () => history.revision !== history.versions[0]?.revision
    ? history.versions.find((version) => version.revision === history.revision) : undefined
  const historyPreview = (area: HistoryTarget["area"]) => (
    <Show when={history.target?.area === area && olderVersion()} keyed>{(version) => (
      <FileProvider><LibraryHistoryPreview version={version} onCurrent={selectCurrentVersion} onLoadAsset={loadPageAsset} /></FileProvider>
    )}</Show>
  )
  const selectCurrentVersion = () => setHistory("revision", history.versions[0]?.revision ?? "")
  const mutateHistory = async (action: "record-version" | "restore-version") => {
    const target = history.target
    const latest = history.versions[0]
    if (!target || !latest || history.loading || history.mutating || historyBlocked() || history.error) return
    const revision = olderVersion()
    if (action === "restore-version" && (!revision || (revision.data.kind === "file" && !revision.versionPath))) return
    setHistory({ confirm: false, mutating: target.id })
    const same = () => history.target?.id === target.id && history.target.area === target.area
    try {
      const { data } = await sdk.client.workbench.libraryMutation({ workbenchLibraryMutation: {
        id: target.id, expectedRevision: latest.revision, action, revision: revision?.revision,
      } }, requestOptions)
      if (!current()) return
      const item = decodeItem(data)
      if (historyBlocked(item.id)) {
        const key = historyDraftKey(item.id)
        if (key) reportDraftError(key, t("remoteChange"))
        if (same()) setHistory("error", t("remoteChange"))
        void refreshList()
        return
      }
      void applyLibraryItem(item)
      if (same()) await refreshLibraryHistory(target.id)
    } catch (error) {
      if (current() && same()) setHistory("error", isConflictError(error) ? t("remoteChange") : formatServerError(error, language.t))
    } finally {
      if (current()) setHistory("mutating", "")
    }
  }
  createEffect(() => {
    const target = history.target
    if (!target) return
    const active = target.area === "reference" ? references.active : value()?.id || state.folder
    if (active !== target.id) closeHistory(false)
  })
  createEffect(on(() => {
    const key = historyDraftKey()
    return key ? drafts.items[key]?.value.expectedRevision : undefined
  }, (revision, previous) => {
    const id = history.target?.id
    const latest = history.versions[0]?.revision
    if (id && revision && previous && latest && revision !== latest && !history.mutating) void refreshLibraryHistory(id, true)
  }, { defer: true }))
  onCleanup(() => historyRequest?.abort())
  const libraryTarget = () => librarySummaries().find((item) => item.id === state.libraryTarget)
  const selectedLibraryRevision = () => state.trashSpace?.revision ?? (value()?.id === state.libraryTarget ? value()?.expectedRevision : libraryTarget()?.revision)
  const librarySubtree = (id: string) => {
    const children = new Map<string, string[]>()
    for (const item of [
      ...librarySummaries(),
      ...Object.entries(drafts.items).flatMap(([key, draft]) =>
        draft ? [{ id: draft.value.id ?? key, parentID: draft.value.parentID }] : []),
    ]) {
      if (!item.parentID) continue
      const siblings = children.get(item.parentID)
      if (siblings) siblings.push(item.id)
      else children.set(item.parentID, [item.id])
    }
    const subtree = new Set([id])
    for (const parent of subtree) for (const child of children.get(parent) ?? []) subtree.add(child)
    return subtree
  }
  const libraryMoveTargets = () => {
    const excluded = librarySubtree(state.libraryTarget)
    return librarySummaries().filter(item => !excluded.has(item.id) && (item.kind === "page" || isContainer(item.kind)))
  }
  const changeLibraryLocation = async () => {
    const mode = state.libraryDialog
    const title = state.libraryTitle.trim()
    const id = state.libraryTarget
    const parentID = state.libraryParent || null
    await withLibraryRequest(async () => {
      const input = mode === "folder" || mode === "space"
        ? { title, description: "", data: { kind: mode }, parentID: mode === "folder" ? state.folder || undefined : undefined }
        : editable(decodeItem((await sdk.client.workbench.read({ id }, requestOptions)).data))
      const next = decodeItem((await sdk.client.workbench.save({ workbenchSave: savePayload({
        ...input,
        ...(mode === "move" ? { parentID } : {}),
        ...(mode === "rename" ? { title } : {}),
      }) }, requestOptions)).data)
      if (!current()) return
      applyLibraryItem(next)
      closeLibraryDialog()
      if (mode === "space") set("spacesExpanded", true)
      if (mode === "folder" || mode === "space") openLibraryEntry({ id: next.id, kind: next.data.kind })
    })
  }
  const libraryMutation = async (input: Workbench.LibraryMutation) => {
    const removed = input.action === "trash" ? librarySubtree(input.id) : new Set<string>()
    const next = await withLibraryRequest(async () => {
      const { data } = await sdk.client.workbench.libraryMutation({ workbenchLibraryMutation: input }, requestOptions)
      if (!current()) return
      const item = decodeItem(data)
      applyLibraryItem(item)
      return item
    })
    if (!next) return
    if (input.action === "trash") {
      write("recent", (items) => items.filter((item) => !item.id || !removed.has(item.id)))
      if (history.target && removed.has(history.target.id)) closeHistory(false)
      for (const tab of references.tabs.filter(tab => removed.has(tab.id))) await closeReference(tab.id)
      if (removed.has(state.folder)) {
        set("folder", next.parentID ?? "")
        await back()
      } else if (removed.has(value()?.id ?? state.selected)) await back()
      for (const [key, draft] of Object.entries(drafts.items)) {
        if (draft?.value.id && removed.has(draft.value.id) && JSON.stringify(draft.value) === draft.base) write("items", key, undefined)
      }
      closeLibraryDialog()
      return
    }
  }
  const uploadLimitError = (name: string) => `${name} · ${t("uploadTooLarge").replace("{size}", String(libraryUploadLimit(name)))}`
  const uploadPageFile = async (file: File, key = state.selected, signal?: AbortSignal): Promise<LibraryReference | undefined> => {
    if (signal?.aborted) return
    const parent = await saveLatest(key)
    if (!parent || !current() || signal?.aborted || (parent.data.kind !== "page" && parent.data.kind !== "experience")) return
    if (exceedsLibraryLimit(file.name, file.size)) {
      reportDraftError(key, uploadLimitError(file.name))
      return
    }
    if (!current() || signal?.aborted) return
    return uploadLibraryBlob(server.http, sdk.directory, file, { filename: file.name, parentID: parent.data.kind === "page" ? parent.id : undefined },
      signal ? AbortSignal.any([requestOptions.signal, signal]) : requestOptions.signal).then(({ data }) => {
      if (!current() || signal?.aborted) return
      const item = decodeItem(data)
      if (item.data.kind !== "file") return
      applyLibraryItem(item)
      recordRecent({ id: item.id, title: item.title, path: item.data.path })
      return { id: item.id, kind: "file" as const, title: item.title, path: item.data.path }
    }, (error: unknown) => {
      if (current() && !signal?.aborted) reportDraftError(key, formatServerError(error, language.t))
      return undefined
    })
  }
  const createSubpage = async (title: string, key = state.selected): Promise<LibraryReference | undefined> => {
    const parent = await saveLatest(key)
    if (!parent || !current() || (parent.data.kind !== "page" && parent.data.kind !== "experience")) return
    return sdk.client.workbench.save({ workbenchSave: {
      title, description: "", parentID: parent.data.kind === "page" ? parent.id : undefined, data: { kind: "page", content: "" },
    } }, requestOptions).then(({ data }) => {
      if (!current()) return
      const child = decodeItem(data)
      applyLibraryItem(child)
      recordRecent({ id: child.id, title: child.title })
      return { id: child.id, kind: "page" as const, title: child.title }
    }, (error: unknown) => {
      if (current()) reportDraftError(key, formatServerError(error, language.t))
      return undefined
    })
  }
  const loadPageAsset = async (id: string, signal: AbortSignal) => {
    const options = { signal, throwOnError: true as const }
    const item = decodeItem((await sdk.client.workbench.read({ id }, options)).data)
    if (item.data.kind !== "file") return
    const { data } = await sdk.client.file.read({ path: item.data.path }, options)
    const blob = filePreviewBlob(item.data.path, data)
    return /^(image|audio|video)\//.test(blob.type) ? blob : undefined
  }
  const askPage = async (text: string, key = state.selected) => {
    const target = chatTarget()
    const page = await saveLatest(key)
    if (!page || !target.current() || (page.data.kind !== "page" && page.data.kind !== "experience")) return false
    return newChat(target, text, { type: "workspace", id: page.id, title: page.title, kind: page.data.kind,
      needsReview: page.data.kind === "experience" && page.data.status !== "ready" })
  }
  const proposePage = (input: PageProposalRequest, signal: AbortSignal) => {
    const directory = props.hostDirectory() ?? sdk.directory
    const client = directory === sdk.directory ? sdk.client : serverSDK.createClient({ directory })
    return client.workbench.libraryProposal(input, { signal: AbortSignal.any([signal, controller.signal]), throwOnError: true }).then(
      ({ data }) => data.text,
      (error: unknown) => { throw new Error(formatServerError(error, language.t)) },
    )
  }
  const uploadLibrary = async (files: FileList | File[], referencePhoto = false) => {
    if (state.uploading) return
    const parentID = state.folder || undefined
    let regularImageUploaded = false
    const batch = Array.from(files)
    const errors = batch.filter((file) => exceedsLibraryLimit(file.name, file.size)).map((file) => uploadLimitError(file.name))
    set({ uploading: true, error: errors.join("\n") })
    try {
      for (const file of batch.filter((file) => !exceedsLibraryLimit(file.name, file.size))) {
        if (!current()) return
        await uploadLibraryBlob(server.http, sdk.directory, file, {
          filename: file.name, parentID, ...(referencePhoto ? { referencePhoto } : {}),
        }, requestOptions.signal).then(({ data }) => {
          if (!current()) return
          const item = decodeItem(data)
          if (item.image?.source === "uploaded" && !item.image.reference) regularImageUploaded = true
          recordRecent({ id: item.id, title: item.title, path: item.data.kind === "file" ? item.data.path : undefined })
        }).catch((error: unknown) => {
          errors.push(`${file.name} · ${formatServerError(error, language.t)}`)
          if (current()) set("error", errors.join("\n"))
        })
      }
    } finally {
      if (current()) {
        set("uploading", false)
        if (regularImageUploaded && catalog() === "images") setCatalogTab("current", "uploaded")
        refreshList()
      }
    }
  }
  const saveLibraryContents = async (blob: Blob, path: string, create = false, acknowledged?: (path: string) => void) => {
    if (isSaving() || state.busy || state.uploading) return false
    const key = state.selected
    const previewPath = state.preview?.path
    const target = create ? undefined : value()
    if (target?.data.kind === "file" && target.data.path !== path) return false
    const parentID = state.folder || undefined
    if (exceedsLibraryLimit(getFilename(path), blob.size)) {
      set("error", uploadLimitError(getFilename(path)))
      return false
    }
    const request = lifetime.request
    set({ saving: true, error: "" })
    const result = await uploadLibraryBlob(server.http, sdk.directory, blob, {
      filename: getFilename(path), parentID,
      id: target?.id, expectedRevision: target?.expectedRevision,
    }, requestOptions.signal).then(({ data }) => {
      if (!current()) return false
      const saved = decodeItem(data)
      const pending = target?.id === saved.id ? drafts.items[key] : undefined
      const metadata = pending?.value.data.kind === "file" && pending.value.data.path === path &&
        pending.base !== JSON.stringify(pending.value) ? {
          title: pending.value.title, description: pending.value.description, parentID: pending.value.parentID,
        } : undefined
      batch(() => {
        if (saved.data.kind === "file") acknowledged?.(saved.data.path)
        void applyLibraryItem(saved)
        if (metadata) write("items", key, "value", { ...editable(saved), ...metadata })
      })
      if (!navigationCurrent(request) || state.selected !== key || state.preview?.path !== previewPath) return true
      const preview = state.preview
      if (preview) write("recent", (recent) => recent.filter((item) => item.id || item.path !== preview.path || !("directory" in item) || item.directory !== preview.directory))
      set({ selected: key && target?.id ? key : saved.id, preview: undefined, remoteChange: false })
      setQuery({ workbenchItem: saved.id }, { replace: true, scroll: false })
      recordRecent({ id: saved.id, title: saved.title, path: saved.data.kind === "file" ? saved.data.path : undefined })
      return true
    }).catch((error: unknown) => {
      if (current() && lifetime.request === request)
        set("error", isConflictError(error) ? t("remoteChange") : formatServerError(error, language.t))
      return false
    }).finally(() => { if (current()) set("saving", false) })
    if (result && target?.id && current() && lifetime.request === request && state.selected === key && dirty()) {
      await saveLatest(key)
    }
    return result
  }
  const importPreview = async (useInChat = false) => {
    if (value()?.id) {
      if (useInChat) set("using", true)
      return true
    }
    const preview = state.preview
    if (!preview || isSaving() || state.busy) return false
    const request = lifetime.request
    const content = await serverSDK.createClient({ directory: preview.directory }).file.read({ path: preview.path }, requestOptions)
      .then(({ data }) => data, (error: unknown) => {
        if (current() && request === lifetime.request) set("error", formatServerError(error, language.t))
        return undefined
      })
    if (!content || !current() || request !== lifetime.request) return false
    const saved = await saveLibraryContents(filePreviewBlob(preview.path, content), preview.path, true)
    if (saved && useInChat && current() && request === lifetime.request) set("using", true)
    return saved
  }
  const createSlides = async (title = t("libraryUntitledSlides"), slides: { title: string; body: string }[] = []) => {
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    const { addBlankSlide, addSlideTextBox, createPresentation, emu, savePresentation, setShapeTextFormat } = await import("@office-kit/pptx")
    if (!current()) return
    const presentation = createPresentation()
    if (!slides.length) addBlankSlide(presentation)
    for (const content of slides) {
      const slide = addBlankSlide(presentation)
      const headline = addSlideTextBox(slide, { x: emu(940000), y: emu(875000), w: emu(9300000), h: emu(1030000), text: content.title })
      setShapeTextFormat(headline, { font: "Arial", size: 32, bold: true })
      const body = addSlideTextBox(slide, { x: emu(940000), y: emu(2360000), w: emu(9300000), h: emu(3100000), text: content.body })
      setShapeTextFormat(body, { font: "Arial", size: 19 })
    }
    const data = await savePresentation(presentation)
    if (current()) await saveLibraryContents(new Blob([new Uint8Array(data)]), `${title}.pptx`, true)
  }
  const refresh = async (reloadList = true) => {
    if (reloadList) refreshList()
    const id = value()?.id
    const revision = value()?.expectedRevision
    if (!id || state.busy || isSaving() || state.loading) return
    const response = await sdk.client.workbench
      .read({ id }, { signal: controller.signal, throwOnError: true }).then(({ data }) => decodeItem(data))
      .catch(() => undefined)
    if (!response || !current() || value()?.id !== id || value()?.expectedRevision !== revision || state.busy || isSaving()) return
    if (value()?.expectedRevision === response.revision) return
    if (dirty() || history.contentsDirty) return set("remoteChange", true)
    const next = editable(response)
    write("items", state.selected, { value: next, base: JSON.stringify(next), updatedAt: response.updatedAt })
    set("remoteChange", false)
  }
  onMount(() => {
    const pending = { timer: undefined as ReturnType<typeof setTimeout> | undefined }
    const schedule = (update: () => unknown = refresh) => {
      clearTimeout(pending.timer)
      if (props.active === false) return
      pending.timer = setTimeout(() => {
        if (props.active !== false) void update()
      }, 120)
    }
    // Global event directories use native separators; route directories may use
    // forward slashes. Match the item path so Windows updates are not dropped.
    const stop = serverSDK.event.listen((event) => {
      if (event.details.type !== "file.watcher.updated") return
      const path = event.details.properties.file.replaceAll("\\", "/")
      const folder = `${sdk.directory.replaceAll("\\", "/").replace(/\/$/, "")}/.stodex/workspace/items/`
      const matches = /^[a-z]:\/|^\/\//i.test(folder)
        ? path.toLowerCase().startsWith(folder.toLowerCase())
        : path.startsWith(folder)
      const shared = props.page !== "library" && path.endsWith(".json") && path.includes("/workbench/.stodex/workspace/items/")
      if (shared || (matches && path.endsWith(".json"))) schedule()
    })
    // Opening a reference already reads the item or revalidates its saved draft.
    // Only workflows can open a cached revision without that check.
    schedule(props.page === "workflows" ? refresh : refreshList)
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasLibraryEdits()) return
      event.preventDefault()
      event.returnValue = ""
      void leaveLibraryEditor()
    }
    const flushWindow = (event: Event) => {
      if (!(event instanceof CustomEvent) || !hasLibraryEdits()) return
      event.detail.waitUntil(leaveLibraryEditor())
    }
    window.addEventListener("beforeunload", beforeUnload)
    window.addEventListener("stodex-library-flush", flushWindow)
    onCleanup(() => {
      window.removeEventListener("beforeunload", beforeUnload)
      window.removeEventListener("stodex-library-flush", flushWindow)
    })
    const focus = () => {
      if (document.visibilityState === "visible") schedule()
    }
    window.addEventListener("focus", focus)
    document.addEventListener("visibilitychange", focus)
    onCleanup(() => {
      stop()
      clearTimeout(pending.timer)
      window.removeEventListener("focus", focus)
      document.removeEventListener("visibilitychange", focus)
    })
    const previous = document.activeElement
    const escape = (event: KeyboardEvent) => {
      if (props.active === false || experienceCategory()) return
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented ||
        dialog.active || document.querySelector(".wb-sheet, .wb-log-enlarged[open]")) return
      if (props.page === "library") {
        const target = event.target
        if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"))) return
        if (!references.active && (state.selected || state.preview || state.loading)) return
      }
      event.preventDefault()
      if (references.active && !references.hidden) return closeReference(references.active)
      if (state.selected || state.preview || state.loading) return back()
      props.onClose()
    }
    window.addEventListener("keydown", escape)
    onCleanup(() => {
      window.removeEventListener("keydown", escape)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    })
  })
  onCleanup(() => {
    pageSaves.forEach((entry) => entry.cancel())
    overviewSave.cancel()
    lifetime.alive = false
    controller.abort()
  })
  createEffect(on(() => props.page, () => {
    set({ selected: "", query: "", category: "all", importing: "", error: "", using: false, preview: undefined, folder: "" })
    closeLibraryDialog()
  }, { defer: true }))
  const contentReady = () => {
    if (props.page === "workflows") return ready() || (workflows.isSuccess && !!workflowItems()?.length)
    if (!ready()) return false
    if (props.page !== "library") return !state.loading
    return props.active === false || !libraryEntryPending({
      requested: query.workbenchItem, selected: state.selected, folder: state.folder, preview: !!state.preview, error: state.error,
    })
  }
  const requestedItem = createMemo(() => props.active === false || experienceCategory() || !ready() ? undefined :
    requestedWorkbenchItem(query.workbenchItem, props.legacyPending))
  createEffect(() => {
    const id = requestedItem()
    if (!id) return
    untrack(() => {
      if (props.page === "library") {
        if (value()?.id !== id && (state.folder !== id || value() || state.preview)) void open({ id })
        return
      }
      if (props.page === "experience" ? value()?.id !== id : !state.selected && !state.preview) void open({ id })
    })
  })
  createEffect(() => {
    if (props.active === false || props.page !== "library" || state.category === "trash" || !ready()) return
    if (searching()) return
    if (!state.folder && state.category === "all" && catalogTab.current === "all" && catalogTab.sort === "recent" && !value()?.id) return
    if (list.hasNextPage && !list.isFetching && !list.isFetchNextPageError) void list.fetchNextPage()
  })
  createEffect(() => {
    if (props.active === false || props.page !== "workflows" || query.workbenchCreate !== "1" || !ready()) return
    untrack(() => {
      // Only the conversation's "New" action sets this flag on the shared workbench page.
      setQuery({ workbenchCreate: undefined }, { replace: true, scroll: false })
      newItem(hostSession())
    })
  })
  const errorNotice = (includeList: boolean) => (
    <Show when={state.error || (includeList && listError())}>
      <div class="wb-error" role="alert">
        <span>{state.error || t(props.page === "workflows" ? "workflowsLoadError" : props.page === "library" ? "libraryLoadError" : "experienceLoadError")}</span>
        <Show when={includeList && listError()}>
          <details>
            <summary>{t("details")}</summary>
            <p>{formatServerError(listError(), language.t)}</p>
          </details>
        </Show>
        <Show when={state.error && value()?.id}>
          <button
            onClick={() => {
              const id = value()?.id
              if (id) void open({ id }, true)
            }}
          >
            {t("reloadSaved")}
          </button>
        </Show>
        <button
          onClick={() => {
            set("error", "")
            if (value()) {
              void save()
              return
            }
            const id = requestedItem()
            if (props.page === "library" && id && !state.folder && !state.preview) {
              void open({ id }, true)
              return
            }
            refreshList()
          }}
        >
          {t("retry")}
        </button>
      </div>
    </Show>
  )
  const title = () => t(props.page)
  const description = () => state.spaceDescription?.value ?? activeSpace()?.description ?? ""
  const descriptionDirty = () => !!state.spaceDescription && description() !== activeSpace()?.description
  const showContents = () => !activeSpace() || state.spaceTab === "contents"
  const templateCategory = () => {
    const category = catalog()
    if (!category || category === "images" || category === "sheets" || catalogTab.hideTemplates || catalogTab.current !== "all" || state.query.trim()) return
    return category
  }
  const catalogEntries = stableRows(() => {
    const sources = librarySourceTitles(librarySummaries(), items())
    return items().map((item) => ({ ...item, source: item.parentID ? sources.get(item.parentID) : undefined, favorite: isFavorite(item.id) }))
      .sort((first, second) => catalogTab.sort === "title" ? first.title.localeCompare(second.title, language.intl(), { numeric: true }) : second.updatedAt - first.updatedAt)
  })
  const referencePhotos = createMemo(() => catalog() === "images"
    ? catalogEntries().filter((item) => "image" in item && item.image?.reference)
    : [])
  const galleryImages = createMemo(() => {
    if (catalog() !== "images") return []
    const source = catalogTab.current === "uploaded" ? "uploaded" : "generated"
    return catalogEntries().filter((item) => "image" in item && item.image?.source === source && !item.image.reference)
  })
  const emptyLibraryTitle = () => {
    if (state.query.trim()) return t("noMatch")
    if (state.category === "favorites" || catalogTab.current === "favorite" || (catalogTab.current === "owned" && catalogTab.ownedType === "favorite")) return t("libraryNoFavorites")
    if (catalog() === "images") return t(catalogTab.current === "uploaded" ? "libraryNoUploads" : "libraryNoImages")
    return t("empty")
  }
  const showTemplates = async () => {
    if ((!catalog() || catalog() === "images" || catalog() === "sheets") && !await libraryCategory("all")) return
    set("query", "")
    setCatalogTab({ current: "all", hideTemplates: false })
    requestAnimationFrame(() => templates?.scrollIntoView({ block: "nearest" }))
  }
  const launchSlides = (title?: string, slides?: { title: string; body: string }[]) =>
    void createSlides(title, slides).catch((error: unknown) => { if (current()) set("error", formatServerError(error, language.t)) })
  const linkExperience = async (file: { id: string; title: string }) => {
    await create({ kind: "experience", fileID: file.id, status: "draft", when: "", steps: [], exceptions: "", source: t("library") }, file.title)
    if (experience()?.fileID === file.id) await saveLatest()
  }
  const uploadExperience = async (file: File) => {
    if (state.uploading || state.busy) return
    if (exceedsLibraryLimit(file.name, file.size)) return set("error", uploadLimitError(file.name))
    const request = lifetime.request
    set({ uploading: true, error: "" })
    try {
      const result = await uploadLibraryBlob(server.http, sdk.directory, file, { filename: file.name }, controller.signal)
      const saved = decodeItem(result.data)
      void cache.invalidateQueries({ queryKey: [sdk.scope, sdk.directory, "web-workbench"] })
      if (navigationCurrent(request) && saved.data.kind === "file") await linkExperience(saved)
    } catch (error) {
      if (navigationCurrent(request)) set("error", formatServerError(error, language.t))
    } finally {
      if (current()) set("uploading", false)
    }
  }
  const createWorkbook = async (insideSpace = false) => {
    if (state.creatingWorkbook || isSaving() || state.busy || state.uploading) return
    if (hasLibraryEdits() && !await leaveLibraryEditor()) return
    if (insideSpace) set("spaceTab", "contents")
    const request = lifetime.request
    set("creatingWorkbook", true)
    try {
      const { writeLibraryWorkbook } = await import("./library-workbook")
      if (!navigationCurrent(request)) return
      const name = `${t("libraryUntitledWorkbook")}.xlsx`
      if (props.page === "experience") return await uploadExperience(new File([writeLibraryWorkbook()], name))
      await saveLibraryContents(writeLibraryWorkbook(), name, true)
    } catch (error) {
      if (current() && request === lifetime.request) set("error", formatServerError(error, language.t))
    } finally {
      if (current()) set("creatingWorkbook", false)
    }
  }
  const workbookMenuItem = (insideSpace: boolean) => (
    <MenuV2.Item disabled={state.creatingWorkbook || isSaving() || state.busy || state.uploading} onSelect={() => void createWorkbook(insideSpace)}>
      <WorkbenchIcon name="sheet" size={15} />{t("librarySpaceSpreadsheet")}
    </MenuV2.Item>
  )
  const connectTools = async () => {
    const { DialogSelectMcp } = await import("@/components/dialog-select-mcp")
    if (current()) dialog.show(() => <DialogSelectMcp client={serverSDK.createClient({ directory: props.hostDirectory() ?? sdk.directory })} />)
  }
  const librarySearch = () => (
    <label class="wb-search" classList={{ "resource-search": props.page === "workflows" }}>
      <WorkbenchIcon name="search" />
      <input ref={searchInput} type="search" aria-label={t("search")} title={t(props.page === "library" ? "librarySearch" : "search")}
        placeholder={t(props.page === "library" ? "librarySearchShort" : "search")} value={state.query}
        onInput={(event) => {
          const value = event.currentTarget.value
          set("query", value)
          if (value.trim() && activeSpace()) set("spaceTab", "contents")
        }} />
    </label>
  )
  const libraryCreate = (insideSpace: boolean, sidebar = false) => (
    <MenuV2 placement={sidebar ? "bottom-start" : "bottom-end"} gutter={6}>
      <MenuV2.Trigger class={sidebar ? "wb-library-create" : "wb-primary"}>
        <Show when={sidebar}><WorkbenchIcon name="plus" /></Show>
        {t(!sidebar && props.page === "experience" ? "newExperience" : insideSpace ? "librarySpaceCreate" : "create")}<Show when={!sidebar}><Icon name="chevron-down" size="small" /></Show>
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-library-create-menu" onClick={props.closeNavigation}>
          <Show when={!insideSpace && props.page !== "experience"}>
            <MenuV2.Item onSelect={showTemplates}><WorkbenchIcon name="grid" size={15} />{t("libraryStartTemplate")}</MenuV2.Item>
            <MenuV2.Separator />
          </Show>
          <MenuV2.Item onSelect={() => { if (insideSpace) set("spaceTab", "contents"); newItem() }}>
            <WorkbenchIcon name="file" size={15} />{t(insideSpace ? "librarySpacePage" : "createPage")}
          </MenuV2.Item>
          <Show when={props.page !== "experience"} fallback={<>
            {workbookMenuItem(false)}
            <MenuV2.Separator />
            <MenuV2.Item disabled={state.uploading} onSelect={() => dialog.show(() => (
              <PersonalLibraryPicker server={serverSDK} title={t("experiencePickFile")} kinds={["file"]}
                onSelect={(item) => {
                  if (item.kind !== "file") return
                  dialog.close()
                  void linkExperience(item)
                }} />
            ))}><WorkbenchIcon name="folder" size={15} />{t("experiencePickFile")}</MenuV2.Item>
            <MenuV2.Item disabled={state.uploading} onSelect={() => experienceUpload?.click()}>
              <WorkbenchIcon name="open" size={15} />{t("uploadFiles")}
            </MenuV2.Item>
            <MenuV2.Separator />
            <MenuV2.Item onSelect={() => set("importing", "memory")}><InterfaceIcon name="brain" size={15} />{t("importMemory")}</MenuV2.Item>
            <Show when={params.id}>
              <MenuV2.Item onSelect={() => chatEdit("")}><InterfaceIcon name="message-square" size={15} />{t("extractChat")}</MenuV2.Item>
            </Show>
          </>}>
          <MenuV2.Item disabled={isSaving() || state.busy || state.uploading} onSelect={async () => {
            if (hasLibraryEdits() && !await leaveLibraryEditor()) return
            if (insideSpace) set("spaceTab", "contents")
            await saveLibraryContents(new Blob([], { type: "text/markdown" }), t("libraryUntitledMarkdown") + ".md", true)
          }}>
            <WorkbenchIcon name="file" size={15} />{t("libraryMarkdown")}
          </MenuV2.Item>
          <Show when={insideSpace}>
            {workbookMenuItem(true)}
          </Show>
          <MenuV2.Item disabled={isSaving()} onSelect={() => {
            if (insideSpace) set("spaceTab", "contents")
            launchSlides()
          }}>
            <WorkbenchIcon name="slides" size={15} />{t(insideSpace ? "librarySpaceSlides" : "libraryCreateSlides")}
          </MenuV2.Item>
          <Show when={!insideSpace}>
            {workbookMenuItem(false)}
            <MenuV2.Item disabled={state.uploading} onSelect={() => imageUploadInput?.click()}><WorkbenchIcon name="image" size={15} />{t("libraryUploadImage")}</MenuV2.Item>
            <MenuV2.Separator />
            <MenuV2.Item onSelect={() => newLibraryContainer("folder")}><WorkbenchIcon name="folder" size={15} />{t("newFolder")}</MenuV2.Item>
            <MenuV2.Item onSelect={() => newLibraryContainer("space")}><WorkbenchIcon name="space" size={15} />{t("newSpace")}</MenuV2.Item>
            <MenuV2.Separator />
            <MenuV2.Item disabled={state.uploading} onSelect={() => uploadInput?.click()}><WorkbenchIcon name="open" size={15} />{t("uploadFiles")}</MenuV2.Item>
            <MenuV2.Item disabled={!props.projects().length} onSelect={startProjectImport}><WorkbenchIcon name="folder" size={15} />{t("addFile")}</MenuV2.Item>
            <MenuV2.Item onSelect={() => void connectTools()}><WorkbenchIcon name="code" size={15} />{t("libraryConnectTools")}</MenuV2.Item>
          </Show>
          </Show>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
  const spaceToolbar = () => (
    <Show when={!value() && !state.preview && activeSpace()}>{(space) => <div class="wb-space-toolbar">
      <MenuV2 placement="bottom-start" gutter={5}>
        <MenuV2.Trigger class="wb-space-switcher" aria-label={t("librarySpaceSwitch")}>
          <WorkbenchIcon name="space" size={15} /><span>{space().title}</span><Icon name="chevron-down" size="small" />
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-space-selection-menu">
            <MenuV2.Item onSelect={() => libraryCategory("all")}>{t("libraryRoot")}</MenuV2.Item>
            <MenuV2.Separator />
            <For each={spaces()}>{(entry) => <MenuV2.Item onSelect={() => openLibraryEntry(entry)}>
              <WorkbenchIcon name="space" size={15} /><span class="wb-space-menu-title" title={entry.title}>{entry.title}</span>
              <Show when={entry.id === space().id}><Icon name="check" size="small" /></Show>
            </MenuV2.Item>}</For>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
      <MenuV2 placement="bottom-end" gutter={5}>
        <MenuV2.Trigger class="wb-space-switcher" aria-label={t("libraryMore")}><span aria-hidden="true">···</span></MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content class="web-file-actions-menu wb-library-menu">
            <MenuV2.Item onSelect={() => set({ libraryDialog: "rename", libraryTarget: space().id, libraryTitle: space().title })}>{t("libraryRename")}</MenuV2.Item>
            <LibraryMenu saved favorite={isFavorite(space().id)} rootOnly onAction={(action) => void libraryAction(action, space())} />
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    </div>}</Show>
  )
  return (
    <Show when={props.active !== false || presentation?.activity() === props.page}>
    <section class="wb-page" data-page={props.page} data-detail={!!(value() || state.preview) || undefined} data-pane-maximized={references.active && !references.hidden && references.maximized || undefined} aria-label={title()}
      onDragOver={(event) => {
        if (props.page !== "library" || !event.dataTransfer?.types.includes("Files")) return
        event.preventDefault()
        event.dataTransfer.dropEffect = state.uploading || state.category === "trash" ? "none" : "copy"
      }}
      onDrop={(event) => {
        if (props.page !== "library" || !event.dataTransfer?.files.length) return
        event.preventDefault()
        if (experienceCategory()) return
        if (state.category !== "trash") void uploadLibrary(Array.from(event.dataTransfer.files))
      }}>
      <Show when={props.page === "experience"}>
        <input type="file" hidden data-experience-upload ref={experienceUpload} aria-label={t("uploadFiles")}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""
            if (file) void uploadExperience(file)
          }} />
        <Show when={props.createMount}>{mount =>
          <Portal mount={mount()}>{libraryCreate(false, true)}</Portal>}
        </Show>
      </Show>
      <For each={props.legacyProjects()}>{(directory) =>
        <LibraryDraftMigration directory={directory} ready={ready()} onLoad={mergeDrafts} />}
      </For>
      <Show when={props.page === "library"}>
        <button type="button" class="wb-library-nav-toggle" ref={navigationToggle} aria-controls={navigationID}
          aria-expanded={state.navigationOpen} onClick={() => set("navigationOpen", !state.navigationOpen)}>
          <WorkbenchIcon name="list" size={16} /><span>{t("libraryNavigation")}</span><Icon name="chevron-down" size="small" />
        </button>
        <Show when={state.navigationOpen}><button type="button" class="wb-library-nav-backdrop" tabIndex={-1}
          aria-label={language.t("common.close")} onClick={() => { set("navigationOpen", false); navigationToggle?.focus() }} /></Show>
        <aside class="wb-navigation" id={navigationID} data-open={state.navigationOpen || undefined}
          onKeyDown={event => {
            if (event.key !== "Escape" || !state.navigationOpen || event.defaultPrevented) return
            event.stopPropagation()
            set("navigationOpen", false)
            navigationToggle?.focus()
          }}>
          <input type="file" hidden multiple ref={uploadInput} aria-label={t("uploadFiles")}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ""
              if (files.length) void uploadLibrary(files)
            }} />
          <div class="wb-library-nav-content">
            <div class="wb-library-navigation-heading">
              <h2>{t("library")}</h2>
              <button type="button" aria-label={t("search")} title={t("search")}
                onClick={async () => { if (await libraryCategory("all")) searchInput?.focus() }}><WorkbenchIcon name="search" /></button>
            </div>
            <Show when={!experienceCategory()} fallback={<div ref={setCreateMount} />}>{libraryCreate(false, true)}</Show>
            <input hidden type="file" accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.avif" multiple ref={imageUploadInput}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ""
                if (files.length) void uploadLibrary(files)
              }} />
            <input hidden type="file" accept=".png,.jpg,.jpeg,.webp,.gif,.svg,.avif" multiple ref={referencePhotoInput}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ""
                if (files.length) void uploadLibrary(files, true)
              }} />
            <For
              each={
                [
                  ["all", "all"],
                  ["owned", "libraryCatalogOwned"],
                  ["favorites", "favorites"],
                  ["page", "pages"],
                  ["slides", "slides"],
                  ["images", "images"],
                  ["sheets", "sheets"],
                ] as const
              }
            >
              {(item) => {
                const selected = () => !experienceCategory() && !state.folder && !value() && !state.preview && (item[0] === "owned"
                  ? state.category === "all" && catalogTab.current === "owned"
                  : state.category === item[0] && (item[0] !== "all" || catalogTab.current !== "owned"))
                return <button type="button" classList={{ selected: selected() }} aria-pressed={selected()} onClick={async () => {
                  if (!await libraryCategory(item[0] === "owned" ? "all" : item[0])) return
                  if (item[0] === "owned") setCatalogTab("current", "owned")
                }}>
                  <WorkbenchIcon name={{
                    all: "library", owned: "folder", favorites: "star", page: "file",
                    slides: "slides", images: "image", sheets: "sheet",
                  }[item[0]] as Parameters<typeof WorkbenchIcon>[0]["name"]} size={16} />
                  {t(item[1])}
                </button>
              }}
            </For>
            <button type="button" data-action="library-experience" classList={{ selected: experienceCategory() }}
              aria-pressed={experienceCategory()} onClick={selectExperience}>
              <WorkbenchIcon name="experience" size={16} />{t("experience")}
            </button>
            <section class="wb-nav-spaces" aria-label={t("library")}>
              <div class="wb-nav-spaces-heading">
                <button type="button" class="wb-nav-spaces-toggle" aria-expanded={state.spacesExpanded}
                  aria-controls={spacesListID} onClick={() => set("spacesExpanded", !state.spacesExpanded)}>
                  {t("library")}
                  <Icon name="chevron-down" size="small" />
                </button>
                <button type="button" class="wb-nav-space-create" aria-label={t("newSpace")} title={t("newSpace")}
                  onClick={() => newLibraryContainer("space")}>
                  <WorkbenchIcon name="plus" size={16} />
                </button>
              </div>
              <div id={spacesListID} class="wb-nav-spaces-list" hidden={!state.spacesExpanded}>
                <For each={spaces()}>
                  {(item) => (
                    <div class="wb-nav-space-row" data-space-id={item.id}>
                      <button type="button" class="wb-nav-file" title={item.title} aria-current={state.folder === item.id ? "true" : undefined}
                        onClick={() => openLibraryEntry(item)}>
                        <WorkbenchIcon name="space" size={16} />
                        <span>{item.title}</span>
                      </button>
                      <button type="button" class="wb-nav-space-delete" disabled={state.libraryPending || state.busy || isSaving()}
                        title={t("libraryDeleteNamedSpace").replace("{space}", item.title)}
                        aria-label={t("libraryDeleteNamedSpace").replace("{space}", item.title)}
                        onClick={() => void libraryAction("trash", item)}>
                        <WorkbenchIcon name="trash" size={15} />
                      </button>
                    </div>
                  )}
                </For>
                <Show when={spaceListing.isError}>
                  <button type="button" class="wb-nav-more" onClick={() => void spaceListing.refetch()}>{t("retry")}</button>
                </Show>
              </div>
            </section>
            <Show when={recent().length}>
              <section class="wb-nav-spaces" aria-label={t("recent")}>
              <div class="wb-nav-spaces-heading">
                <button type="button" class="wb-nav-spaces-toggle" aria-expanded={!drafts.recentCollapsed}
                  aria-controls={recentListID} onClick={() => write("recentCollapsed", !drafts.recentCollapsed)}>
                  {t("recent")}<Icon name="chevron-down" size="small" />
                </button>
              </div>
              <div id={recentListID} class="wb-nav-spaces-list" hidden={drafts.recentCollapsed}>
              <For each={state.recentExpanded ? recent() : recent().slice(0, recentPreviewCount)}>
                {(item) => (
                  <button
                    type="button"
                    class="wb-nav-file"
                    title={item.id ? item.path ?? item.title : `${recentDirectory(item).replace(/[\\/]+$/, "")}/${item.path}`}
                    aria-current={(item.id ? (references.active && !references.hidden ? references.active : value()?.id) === item.id :
                      !!state.preview && state.preview.path === item.path &&
                      historyDirectoryKey(state.preview.directory) === historyDirectoryKey(recentDirectory(item))) ? "true" : undefined}
                    onClick={async () => {
                      if (experienceCategory() && item.id) return openLibraryEntry({ id: item.id, kind: "file" })
                      if (experienceCategory() && !await libraryCategory("all")) return
                      if (item.id !== undefined) return open(item)
                      return openPreview(item.path, item.title, item.directory)
                    }}
                  >
                    <WorkbenchIcon name={libraryFileIcon(item.path)} size={16} />
                    <span>{item.title}</span>
                  </button>
                )}
              </For>
              <Show when={recent().length > recentPreviewCount}>
                <button type="button" class="wb-nav-more" aria-expanded={state.recentExpanded}
                  onClick={() => set("recentExpanded", !state.recentExpanded)}>{t(state.recentExpanded ? "less" : "more")}</button>
              </Show>
              </div>
              </section>
            </Show>
          </div>
          <button class="wb-library-trash" type="button" aria-pressed={state.category === "trash" && !value() && !state.preview}
            classList={{ selected: state.category === "trash" && !value() && !state.preview }} onClick={() => libraryCategory("trash")}>
            <WorkbenchIcon name="trash" size={16} />{t("libraryTrash")}
          </button>
        </aside>
      </Show>
      <Show when={props.page === "library" && state.libraryDialog}>
        <WorkbenchSheet title={t({
          folder: "newFolder", space: "newSpace", rename: "libraryRename", move: "libraryMove",
          trash: state.trashSpace ? "libraryDeleteSpace" : "libraryTrashItem", "space-comment": "librarySpaceComment",
        }[state.libraryDialog as Exclude<typeof state.libraryDialog, "">] as Parameters<typeof t>[0])}
          closeLabel={language.t("common.close")} onClose={closeLibraryDialog}>
          <Show when={state.libraryError}><p role="alert" class="wb-library-error">{state.libraryError}</p></Show>
          <Show when={state.libraryDialog === "space-comment"}>
            <Show when={state.spaceComment} fallback={state.libraryPending ? <WebLoading /> : undefined}>{(draft) => (
              <form class="wb-library-form" onSubmit={(event) => { event.preventDefault(); void saveSpaceComment() }}>
                <label>{t("librarySpaceComment")}<textarea maxLength={2000} value={draft().value}
                  onInput={(event) => set("spaceComment", "value", event.currentTarget.value)} /></label>
                <button type="submit" class="wb-primary" disabled={state.libraryPending}>{t("save")}</button>
              </form>
            )}</Show>
          </Show>
          <Show when={state.libraryDialog === "folder" || state.libraryDialog === "space" || state.libraryDialog === "rename"}>
            <form class="wb-library-form" onSubmit={(event) => {
              event.preventDefault()
              if (state.libraryTitle.trim()) void changeLibraryLocation()
            }}>
              <label>{t("title")}<input maxlength="200" value={state.libraryTitle}
                onInput={(event) => set("libraryTitle", event.currentTarget.value)} /></label>
              <button class="wb-primary" disabled={state.libraryPending || !state.libraryTitle.trim()}>{t("save")}</button>
            </form>
          </Show>
          <Show when={state.libraryDialog === "move"}>
            <form class="wb-library-form" onSubmit={(event) => { event.preventDefault(); void changeLibraryLocation() }}>
              <label>{t("libraryDestination")}<select aria-label={t("libraryDestination")} value={state.libraryParent}
                onChange={(event) => set("libraryParent", event.currentTarget.value)}>
                <option value="">{t("libraryRoot")}</option>
                <For each={libraryMoveTargets()}>{(item) => <option value={item.id}>{item.title}</option>}</For>
              </select></label>
              <button class="wb-primary" disabled={state.libraryPending}>{t("save")}</button>
            </form>
          </Show>
          <Show when={state.libraryDialog === "trash"}>
            <div class="wb-library-form">
              <p>{state.trashSpace ? t("libraryTrashSpaceHelp").replace("{space}", state.trashSpace.title) : t("libraryTrashHelp")}</p>
              <div class="wb-library-trash-actions">
                <Show when={state.trashSpace}><button type="button" class="wb-secondary" disabled={state.libraryPending}
                  onClick={closeLibraryDialog}>{t("cancel")}</button></Show>
                <button type="button" class="wb-primary" disabled={state.libraryPending || !selectedLibraryRevision()} onClick={() => void libraryMutation({
                  id: state.libraryTarget, action: "trash", expectedRevision: selectedLibraryRevision()!,
                })}>{t("libraryTrashItem")}</button>
              </div>
            </div>
          </Show>
        </WorkbenchSheet>
      </Show>
      <Show when={!experienceCategory()} fallback={
        <WorkbenchContent page="experience" active={props.active} onClose={props.onClose}
          createMount={createMount()} closeNavigation={() => set("navigationOpen", false)}
          projects={props.projects} hostDirectory={props.hostDirectory} hostSessionID={props.hostSessionID}
          legacyProjects={props.projects} legacyPending={props.legacyPending} />
      }>
      <div class="wb-main" inert={props.page === "library" && state.loading} aria-busy={state.loading || undefined}>
        <Show when={props.page === "library" && (value() || state.preview) && (!references.active || references.hidden)}>
          <header class="wb-pane-launch">{referenceMenu()}</header>
        </Show>
        <Show when={references.active && !references.hidden && value()}>
          <div class="wb-reference-main-title">
            <WorkbenchIcon name="file" size={15} />
            <span>{value()?.title || t("libraryUntitledPage")}</span>
          </div>
        </Show>
        {spaceToolbar()}
        <Show when={state.error && (value() || state.preview)}>{errorNotice(false)}</Show>
        <Show when={contentReady()} fallback={<WebLoading fill />}>
          <WorkbenchContentReady page={props.page} />
          <Show when={libraryFile()} fallback={
          <Show
            when={value()}
            fallback={
              <div class="wb-column" classList={{ "resource-library": props.page === "workflows" }} data-space={!!activeSpace() || undefined} data-catalog={catalog()}>
                <Show when={props.page === "library" && state.category === "trash"} fallback={
                <>
                <Show when={props.page !== "workflows"} fallback={
                  <header class="wb-heading wb-workflow-heading">
                    <h1 title={t("workflowsIntro")}>{title()}</h1>
                    <div class="resource-toolbar">
                      <div>
                        <button type="button" class="resource-primary" onClick={() => newItem()}>
                          <InterfaceIcon name="plus" />{t("newWorkflow")}
                        </button>
                        <button type="button" class="resource-button" onClick={() => chatEdit("")}>
                          <InterfaceIcon name="message-square" />{t("graphEdit")}
                        </button>
                      </div>
                      <div class="wb-workflow-tools">
                        {librarySearch()}
                        <button type="button" class="resource-icon wb-refresh" aria-label={t("refresh")} title={t("refresh")} onClick={refreshList}>
                          <WorkbenchIcon name="refresh" size={16} />
                        </button>
                      </div>
                    </div>
                  </header>
                }>
                <header class="wb-heading">
                  <div>
                    <Show when={folder() && !activeSpace()}>
                      <nav class="wb-library-breadcrumb" aria-label={t("libraryNavigation")}>
                        <button type="button" onClick={() => libraryCategory("all")}>{t("libraryRoot")}</button>
                        <Show when={parentFolder()}>{parent => <>
                          <span aria-hidden="true">/</span>
                          <button type="button" title={parent().title} onClick={async () => {
                            const target = parent()
                            await openLibraryEntry(target)
                            if (target.kind === "space" && state.folder === target.id) set("spaceTab", "contents")
                          }}>{parent().title}</button>
                        </>}</Show>
                      </nav>
                    </Show>
                    <h1 title={folder()?.title}>{folder()?.title ?? (props.page === "library" ? t({
                      all: catalogTab.current === "owned" ? "libraryCatalogOwned" : "all",
                      page: "pages", files: "files", sheets: "sheets", slides: "slides", images: "images", favorites: "favorites",
                    }[state.category] as Parameters<typeof t>[0] ?? "all") : title())}</h1>
                  </div>
                  <Show when={props.page === "library"} fallback={libraryCreate(false)}>
                    <Show when={activeSpace()} fallback={
                      <Show when={catalog()} fallback={libraryCreate(false)}>{(category) =>
                        <div class="wb-space-heading-actions">
                          {librarySearch()}
                          <Show when={category() !== "all"} fallback={libraryCreate(false)}>
                            <button type="button" class="wb-primary" disabled={isSaving() || state.uploading || (category() === "sheets" && (state.creatingWorkbook || state.busy))} onClick={() => {
                              if (category() === "sheets") return void createWorkbook()
                              if (category() === "page") return newItem()
                              if (category() === "slides") return launchSlides()
                              imageUploadInput?.click()
                            }}>
                              {t(category() === "sheets" ? "libraryCreateWorkbook" : category() === "page" ? "createPage" : category() === "slides" ? "libraryCreateSlides" : "libraryUploadImage")}
                            </button>
                          </Show>
                        </div>
                      }</Show>
                    }>
                      <div class="wb-space-heading-actions">{librarySearch()}{libraryCreate(true)}</div>
                    </Show>
                  </Show>
                </header>
                </Show>
                <Show when={catalog()}>{(category) =>
                  <div class="wb-catalog-toolbar">
                    <Show when={category() === "all" && catalogTab.current === "owned"} fallback={
                    <div class="wb-catalog-tabs" role="tablist" aria-label={t("library")}>
                      <For each={category() === "images" ? ["all", "uploaded"] as const
                        : category() === "page" ? ["all", "owned"] as const
                        : ["all", "favorite", "owned"] as const}>
                        {(tab) => <button type="button" role="tab" aria-selected={catalogTab.current === tab}
                          onClick={() => setCatalogTab("current", tab)}>{t({
                            all: category() === "images" ? "libraryCatalogImages" : category() === "all" ? "libraryCatalogRecommended" : "all",
                            favorite: "favorites", owned: "libraryCatalogOwned", uploaded: "libraryCatalogUploaded",
                          }[tab] as Parameters<typeof t>[0])}</button>}
                      </For>
                    </div>
                    }>
                      <div class="wb-catalog-tabs" role="tablist" aria-label={t("libraryCatalogOwned")}>
                        <For each={[...spaceTypes, ["favorite", "favorites"]] as const}>{(tab) => (
                          <button type="button" role="tab" aria-selected={catalogTab.ownedType === tab[0]}
                            onClick={() => setCatalogTab("ownedType", tab[0])}>{t(tab[1])}</button>
                        )}</For>
                      </div>
                    </Show>
                    <Show when={category() !== "images"}>
                      <div class="wb-catalog-view">
                        <Show when={category() !== "page"}>
                          <MenuV2 placement="bottom-end" gutter={6}>
                            <MenuV2.Trigger aria-label={t(catalogTab.sort === "recent" ? "librarySortRecent" : "librarySortTitle")}
                            title={t(catalogTab.sort === "recent" ? "librarySortRecent" : "librarySortTitle")}><WorkbenchIcon name="sort" size={14} /></MenuV2.Trigger>
                            <MenuV2.Portal>
                              <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                                <MenuV2.RadioGroup value={catalogTab.sort} onChange={(value) => setCatalogTab("sort", value === "title" ? "title" : "recent")}>
                                  <MenuV2.RadioItem value="recent">{t("librarySortRecent")}</MenuV2.RadioItem>
                                  <MenuV2.RadioItem value="title">{t("librarySortTitle")}</MenuV2.RadioItem>
                                </MenuV2.RadioGroup>
                              </MenuV2.Content>
                            </MenuV2.Portal>
                          </MenuV2>
                        </Show>
                        <For each={["grid", "list"] as const}>{(mode) => {
                          const label = t(mode === "grid" ? "librarySpaceGrid" : "librarySpaceList")
                          return <button type="button" aria-label={label} title={label} aria-pressed={(drafts.catalogView ?? "list") === mode}
                            onClick={() => write("catalogView", mode)}><WorkbenchIcon name={mode} size={15} /></button>
                        }}</For>
                      </div>
                    </Show>
                  </div>
                }</Show>
                <Show when={catalog() === "images"}>
                  <section class="wb-reference-photos" aria-labelledby="wb-reference-photos-heading">
                    <h2 id="wb-reference-photos-heading">{t("libraryReferencePhotos")}</h2>
                    <button type="button" class="wb-add-reference-photo" disabled={isSaving() || state.uploading}
                      onClick={() => referencePhotoInput?.click()}>
                      <WorkbenchIcon name="plus" size={14} />{t("libraryAddReferencePhoto")}
                    </button>
                    <Show when={referencePhotos().length}>
                      <LibraryImageGallery items={referencePhotos()} onOpen={openLibraryEntry} compact />
                    </Show>
                  </section>
                </Show>
                <Show when={templateCategory()}>{(category) =>
                  <div ref={templates} class="wb-catalog-templates">
                    <LibraryTemplates category={category()} disabled={isSaving() || state.uploading}
                      onDismiss={() => setCatalogTab("hideTemplates", true)} onCreate={(template) => {
                        if (template.kind === "slides") return launchSlides(template.title, template.slides)
                        create({ kind: "page", content: template.content }, template.title)
                      }} />
                  </div>
                }</Show>
                <Show when={activeSpace()}>{(space) => <div class="wb-space-tabs">
                  <div class="wb-space-tab-list" role="tablist" aria-label={space().title}>
                    <For each={["overview", "contents"] as const}>{(tab) =>
                      <button type="button" role="tab" aria-selected={state.spaceTab === tab} onClick={() => set("spaceTab", tab)}>
                        {t(tab === "overview" ? "librarySpaceOverview" : "librarySpaceContents")}
                      </button>}
                    </For>
                  </div>
                  <div class="wb-space-view-tools">
                    <Show when={showContents()} fallback={<>
                      <button type="button" aria-label={t("libraryHistory")} title={t("libraryHistory")} onClick={() => void libraryAction("history", space())}>
                        <WorkbenchIcon name="history" size={16} />
                      </button>
                      <button type="button" aria-label={t("librarySpaceComment")} title={t("librarySpaceComment")} onClick={() => void openSpaceComment()}>
                        <Icon name="comment" size="small" />
                      </button>
                    </>}>
                      <For each={["grid", "list"] as const}>{(mode) => {
                        const label = t(mode === "grid" ? "librarySpaceGrid" : "librarySpaceList")
                        return <button type="button" aria-label={label} title={label} aria-pressed={drafts.spaceView === mode} onClick={() => write("spaceView", mode)}>
                          <WorkbenchIcon name={mode} size={16} />
                        </button>
                      }}</For>
                    </Show>
                  </div>
                </div>}</Show>
                <Show when={activeSpace() && showContents()}>
                  <div class="wb-catalog-tabs wb-space-type-tabs" role="group" aria-label={t("libraryFileType")}>
                    <For each={spaceTypes}>{([type, label]) => <button type="button" aria-pressed={state.spaceType === type}
                      onClick={() => set("spaceType", type)}>{t(label)}</button>}</For>
                  </div>
                </Show>
                <Show when={!showContents() && activeSpace()}>{(space) =>
                  <section class="wb-space-overview" role="tabpanel" aria-label={t("librarySpaceOverview")}>
                    <h2>{t("librarySpaceAbout").replace("{space}", space().title)}</h2>
                    <textarea class="wb-space-description" aria-label={t("librarySpaceDescription")}
                      placeholder={t("librarySpaceDescriptionHint")} maxLength={2000} rows={3} value={description()}
                      onInput={(event) => {
                        set("spaceDescription", { value: event.currentTarget.value, revision: state.spaceDescription?.revision ?? space().revision! })
                        overviewSave.schedule()
                      }} />
                    <Show when={descriptionDirty()}>
                      <button type="button" class="wb-secondary" disabled={state.libraryPending} onClick={() => void overviewSave.flush()}>
                        {t("librarySpaceSaveDescription")}
                      </button>
                    </Show>
                    <button type="button" class="wb-space-intro-action" disabled={state.libraryPending || descriptionDirty()}
                      title={descriptionDirty() ? t("librarySpaceIntroSaveFirst") : undefined}
                      onClick={() => void newChat(chatTarget(true), t("librarySpaceIntroAction"), {
                        type: "workspace", id: space().id, title: space().title, kind: "space",
                      })}>
                      <span aria-hidden="true">↳</span><span>{t("librarySpaceIntroAction")}</span>
                    </button>
                  </section>
                }</Show>
                <Show when={props.page !== "workflows" && !activeSpace() && !catalog()}>
                <div class="wb-filters">
                  <Show when={props.page === "library"}>
                    <Show when={props.projects().length}>
                      <button class="wb-secondary" onClick={startProjectImport}>{t("addFile")}</button>
                    </Show>
                    <button class="wb-secondary" disabled={state.uploading} onClick={() => uploadInput?.click()}>
                      {t(state.uploading ? "uploading" : "uploadFiles")}
                    </button>
                    <Show when={folder()}>
                      {(container) => <MenuV2 placement="bottom-start">
                        <MenuV2.Trigger class="wb-secondary">{t("libraryMore")}</MenuV2.Trigger>
                        <MenuV2.Portal>
                          <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                            <MenuV2.Item onSelect={() => set({ libraryDialog: "rename", libraryTarget: container().id, libraryTitle: container().title })}>
                              {t("libraryRename")}
                            </MenuV2.Item>
                            <LibraryMenu saved favorite={isFavorite(container().id)} rootOnly={container().kind === "space"}
                              onAction={(action) => void libraryAction(action, container())} />
                          </MenuV2.Content>
                        </MenuV2.Portal>
                      </MenuV2>}
                    </Show>
                  </Show>
                  <Show when={props.page === "experience"}>
                    <For
                      each={
                        [
                          ["all", "all"],
                          ["ready", "ready"],
                          ["draft", "draft"],
                          ["inactive", "inactive"],
                        ] as const
                      }
                    >
                      {(entry) => (
                        <button
                          classList={{ selected: state.category === entry[0] }}
                          onClick={() => set("category", entry[0])}
                        >
                          {t(entry[1])}
                        </button>
                      )}
                    </For>
                  </Show>
                  <div class="wb-filter-tools">
                    {librarySearch()}
                    <button type="button" class="wb-refresh" aria-label={t("refresh")} title={t("refresh")} onClick={refreshList}>
                      <WorkbenchIcon name="refresh" size={16} />
                    </button>
                  </div>
                </div>
                </Show>
                {errorNotice(true)}
                <Show when={orphanWorkflowRuns().length}>
                  <section class="wb-orphan-workflow-runs" aria-label={t("canvasRunDetails")}>
                    <For each={orphanWorkflowRuns()}>{run =>
                      <button type="button" data-workflow-run={run.runId} onClick={() => showOrphanWorkflowRun(run)}>
                        <WorkbenchIcon name="workflows" size={16} />
                        <strong>{run.canvas?.title || run.workflowName}</strong>
                        <span>{workflowRunLabel(run)}</span>
                        <Show when={workflowActivity()?.runUnread(run)}>
                          <i class="canvas-unread" role="status" aria-label={t("canvasUnreadResults")} />
                        </Show>
                        <span>{t("canvasRunDetails")}</span>
                      </button>
                    }</For>
                  </section>
                </Show>
                <Show when={showContents()}>
                <Show
                  when={!listPending() || items().length}
                  fallback={
                    <Show when={listPending()}>
                      <WebLoading fill />
                    </Show>
                  }
                >
                  <Show
                    when={catalog() === "images" ? galleryImages().length : items().length}
                    fallback={
                      <Show when={props.page !== "library"} fallback={
                        <Show when={!listError() && !(catalog() === "images" && state.query.trim() && referencePhotos().length)}>
                          <Show when={!visibleList().isFetchingNextPage} fallback={<WebLoading />}>
                            <div class="wb-empty wb-library-empty" role="status">
                              <WorkbenchIcon name={state.query.trim() ? "search" : state.category === "favorites" || catalogTab.current === "favorite" ? "star" : catalog() === "images" ? "image" : "library"} />
                              <h2>{emptyLibraryTitle()}</h2>
                              <Show when={state.query.trim()}><button type="button" class="wb-secondary"
                                onClick={() => { set("query", ""); searchInput?.focus() }}>{t("libraryClearSearch")}</button></Show>
                            </div>
                          </Show>
                        </Show>
                      }>
                      <div class="wb-empty">
                        <WorkbenchIcon name={props.page} />
                        <h2>{state.query || state.category !== "all" || (activeSpace() && state.spaceType !== "all") ? t("noMatch") : t("empty")}</h2>
                        <p>
                          {state.query || state.category !== "all" || (activeSpace() && state.spaceType !== "all")
                            ? t("noMatchHelp")
                            : t(props.page === "workflows" ? "emptyWorkflows" : "emptyExperience")}
                        </p>
                        <Show when={props.page === "workflows" && !catalog()}><button class="wb-secondary" onClick={() => newItem()}>
                          {t("newWorkflow")}
                        </button></Show>
                      </div>
                      </Show>
                    }
                  >
                    <Show when={props.page !== "experience"} fallback={
                      <LibraryCatalogItems items={items()} view="list" columns="experience" query={state.query} onOpen={open} />
                    }>
                    <Show when={!catalog()} fallback={catalog() === "images"
                      ? <LibraryImageGallery items={galleryImages()} onOpen={openLibraryEntry}
                          label={t(catalogTab.current === "uploaded" ? "libraryCatalogUploaded" : "libraryCatalogImages")} />
                      : <LibraryCatalogItems items={catalogEntries()} query={state.searchQuery} view={drafts.catalogView ?? "list"}
                          columns={catalog() === "slides" ? "slides" : "activity"} onOpen={openLibraryEntry} />}>
                    <Show when={activeSpace() && drafts.spaceView === "list"} fallback={
                    <div class="wb-items" classList={{ "resource-rows": props.page === "workflows" }} data-kind={props.page} data-space={!!activeSpace() || undefined}>
                      <For each={items()}>
                        {(item) => {
                          const activity = () => workflowActivity()
                          const runs = () => activity()?.workflowRuns().get(item.id) ?? []
                          const running = () => runs().filter(run => run.status === "running")
                          const unread = () => runs().filter(run => activity()?.runUnread(run))
                          const latest = () => running()[0] ?? runs()[0]
                          const draftUnread = () => activity()?.items().some(entry => entry.id === item.id && activity()?.itemUnread(entry))
                          const card = (
                          <button type="button" class="wb-item" classList={{ "resource-summary": props.page === "workflows" }}
                            data-item-id={item.id} title={props.page === "experience" ? undefined : item.title}
                            aria-busy={state.loading && state.openingWorkflow === item.id || undefined}
                            onPointerEnter={props.page === "workflows" ? () => void WorkflowStudio.preload().catch(() => {}) : undefined}
                            onFocus={props.page === "workflows" ? () => void WorkflowStudio.preload().catch(() => {}) : undefined}
                            onClick={() => {
                            if (props.page === "library") return openLibraryEntry(item)
                            set("requestedWorkflowRun", undefined)
                            void open(item)
                          }}>
                            <Show when={props.page !== "workflows"} fallback={
                              <>
                                <span class="resource-mark wb-workflow-mark"><WorkbenchIcon name="workflows" size={16} /></span>
                                <span class="resource-text">
                                  <span class="wb-workflow-name">
                                    <strong>{item.title}</strong>
                                    <Show when={draftUnread()}>
                                      <span class="wb-workflow-draft-update" role="status" aria-label={t("canvasDraftUpdate")}>
                                        <i class="canvas-unread" aria-hidden="true" />{t("canvasDraftUpdate")}
                                      </span>
                                    </Show>
                                  </span>
                                  <Show when={item.description}>
                                    <span title={item.description}>{item.description}</span>
                                  </Show>
                                </span>
                                <span class="wb-workflow-meta">
                                  <span>{item.local ? t("localDraft") : `${item.nodes ?? 0} ${t("nodeCount")}`}</span>
                                  <Show when={state.loading && state.openingWorkflow === item.id} fallback={
                                    <span>{item.local ? t("unsaved") : new Intl.DateTimeFormat(language.intl(), {
                                      month: "short", day: "numeric",
                                    }).format(item.updatedAt)}</span>
                                  }><span role="status">{t("loading")}</span></Show>
                                </span>
                              </>
                            }>
                            <Show when={props.page === "library"}>
                              <div class="wb-thumbnail">
                                <Show
                                  when={item.kind === "page"}
                                  fallback={
                                    <WorkbenchIcon
                                      name={item.kind === "folder" || item.kind === "space" ? item.kind : libraryFileIcon(item.path)}
                                    />
                                  }
                                >
                                  <div class="wb-paper">
                                    <strong>{item.title}</strong>
                                    <For each={[0, 1, 2, 3, 4, 5]}>{() => <i />}</For>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                            <div class="wb-item-copy">
                              <Show when={props.page !== "library"}>
                                <span class="wb-item-icon">
                                  <WorkbenchIcon name="experience" />
                                </span>
                              </Show>
                              <h3>{item.title}</h3>
                              <Show when={props.page === "library" && isFavorite(item.id)}>
                                <span class="wb-library-favorite" title={t("favorites")}><WorkbenchIcon name="star" size={14} /></span>
                              </Show>
                              <Show when={item.description}>
                                <p>{item.description}</p>
                              </Show>
                              <footer>
                                <span>
                                  {item.local
                                    ? t("localDraft")
                                    : props.page === "experience"
                                      ? t(
                                          item.status === "ready"
                                            ? "ready"
                                            : item.status === "inactive"
                                              ? "inactive"
                                              : "draft",
                                        )
                                      : item.kind === "page"
                                          ? t("pages")
                                          : item.kind === "folder" ? t("folder")
                                            : item.kind === "space" ? t("spaces")
                                              : (item.path?.split(".").at(-1)?.toUpperCase() ?? t("files"))}
                                </span>
                                  <span>
                                    {item.local
                                      ? t("unsaved")
                                      : new Intl.DateTimeFormat(language.intl(), {
                                          month: "short",
                                          day: "numeric",
                                        }).format(item.updatedAt)}
                                  </span>
                              </footer>
                            </div>
                            </Show>
                          </button>
                          )
                          if (props.page !== "workflows") return card
                          return <div class="resource-row wb-workflow-card" data-workflow-id={item.id}>
                            {card}
                            <Show when={runs().length}>
                              <div class="wb-workflow-activity">
                                <Show when={latest()}>{run =>
                                  <button type="button" data-workflow-run={run().runId} data-run-status={run().paused ? "paused" : run().status}
                                    title={`${workflowRunLabel(run())} · ${t("canvasRunDetails")}`}
                                    onClick={() => showWorkflowRun(item, run())}>
                                    <span class="wb-workflow-state-dot" aria-hidden="true" />
                                    {workflowRunLabel(run())}<Show when={running().length > 1}> · {running().length}</Show>
                                  </button>
                                }</Show>
                                <Show when={unread().length}>
                                  <button type="button" data-unread-results={unread().length}
                                    onClick={() => showWorkflowRun(item, unread()[0])}>
                                    <i class="canvas-unread" aria-hidden="true" />{t("canvasUnreadResults")} · {unread().length}
                                  </button>
                                </Show>
                              </div>
                            </Show>
                            <button type="button" class="wb-workflow-remove" aria-label={t("deleteWorkflow")} title={t("deleteWorkflow")} aria-description={item.title}
                              onClick={event => askDeleteWorkflow(item, event.currentTarget)}><WorkbenchIcon name="trash" size={16} /></button>
                          </div>
                        }}
                      </For>
                    </div>
                    }>
                      <div class="wb-space-rows" role="table" aria-label={t("librarySpaceContents")}>
                        <div class="wb-space-row" role="row">
                          <span role="columnheader">{t("librarySpaceName")}</span>
                          <span role="columnheader">{t("librarySpaceRecentActivity")}</span>
                        </div>
                        <For each={items()}>{(item) => <div class="wb-space-row" role="row">
                          <div role="cell">
                            <button type="button" title={item.title} onClick={() => openLibraryEntry(item)}>
                              <span class="wb-catalog-file-badge" data-icon={item.kind === "folder" || item.kind === "space" ? item.kind : libraryFileIcon(item.path)} data-page={item.kind === "page" || undefined}>
                                <WorkbenchIcon name={item.kind === "folder" || item.kind === "space" ? item.kind : libraryFileIcon(item.path)} size={17} />
                              </span>
                              <span>{item.title}</span>
                            </button>
                          </div>
                          <div role="cell">
                            <Show when={!item.local} fallback={<span>{t("unsaved")}</span>}>
                              <time datetime={new Date(item.updatedAt).toISOString()}>
                                {new Intl.DateTimeFormat(language.intl(), { dateStyle: "medium", timeStyle: "short" }).format(item.updatedAt)}
                              </time>
                            </Show>
                          </div>
                        </div>}</For>
                      </div>
                    </Show>
                    </Show>
                  </Show>
                </Show>
                  </Show>
                  <Show when={visibleList().hasNextPage}>
                  <button
                    class="wb-secondary wb-more"
                    disabled={visibleList().isFetchingNextPage}
                    onClick={() => void visibleList().fetchNextPage()}
                  >
                    {visibleList().isFetchingNextPage ? t("loading") : t("more")}
                  </button>
                </Show>
                </Show>
                </>
                }>
                  <header class="wb-heading"><h1>{t("libraryTrash")}</h1></header>
                  <Show when={state.error || trash.error}>
                    <p role="alert" class="wb-library-error">{state.error || formatServerError(trash.error, language.t)}</p>
                    <button class="wb-secondary" onClick={() => { set("error", ""); void trash.refetch() }}>{t("retry")}</button>
                  </Show>
                  <Show when={!trash.isLoading} fallback={<WebLoading />}>
                    <Show when={trash.data?.pages.some((page) => page.items.length)} fallback={
                      <Show when={!trash.error}><div class="wb-empty wb-library-empty" role="status"><WorkbenchIcon name="trash" /><h2>{t("libraryTrashEmpty")}</h2></div></Show>
                    }>
                      <ul class="wb-library-rows">
                        <For each={trash.data?.pages.flatMap((page) => page.items)}>
                          {(item) => <li><span title={item.title}><WorkbenchIcon name={item.kind === "space" || item.kind === "folder" ? item.kind : libraryFileIcon(item.path)} size={17} />
                            <span>{item.title}</span></span>
                            <button class="wb-secondary" disabled={state.libraryPending} onClick={() => void libraryMutation({
                              id: item.id, expectedRevision: item.revision, action: "restore",
                            })}>{t("libraryRestore")}</button>
                          </li>}
                        </For>
                      </ul>
                    </Show>
                    <Show when={trash.hasNextPage}>
                      <button class="wb-secondary" disabled={trash.isFetchingNextPage} onClick={() => void trash.fetchNextPage()}>{t("more")}</button>
                    </Show>
                  </Show>
                </Show>
              </div>
            }
          >
            {(value) => (
              <div class="wb-detail">
                <Show when={state.remoteChange && !state.error}>
                  <div class="wb-sync-notice" role="status">
                    <span>{t("remoteChange")}</span>
                    <button onClick={() => {
                      const id = value().id
                      if (id) void open({ id }, true)
                    }}>{t("reloadSaved")}</button>
                  </div>
                </Show>
                <Suspense fallback={<WebLoading fill />}>
                  <Show when={value().data.kind === "workflow"} fallback={
                    <>
                      <Show when={experience()?.fileID} keyed fallback={<>
                      <header class="wb-detail-toolbar" data-document-toolbar>
                        <button class="wb-detail-back" aria-label={t("back")} onClick={back}><WorkbenchIcon name="back" /></button>
                        <Show when={value().data.kind === "page" || experience()} fallback={<strong>{value().title}</strong>}>
                          <MenuV2 placement="bottom-start" gutter={6}>
                            <MenuV2.Trigger class="wb-page-title-menu" aria-label={t("libraryMore")} title={value().title}>
                              <WorkbenchIcon name="file" size={15} />
                              <span>{value().title || t("libraryUntitledPage")}</span>
                              <Icon name="chevron-down" size="small" />
                            </MenuV2.Trigger>
                            <MenuV2.Portal>
                              <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                                <MenuV2.Item onSelect={() => void exportPage()}>{t("downloadMarkdown")}</MenuV2.Item>
                                <MenuV2.Item onSelect={() => set("pageDescription", true)}>{t("description")}</MenuV2.Item>
                                <Show when={value().sourceSessionID}>
                                  <MenuV2.Item onSelect={source}>{t("openSource")}</MenuV2.Item>
                                  <Show when={draft()?.sourceRun}>{(run) =>
                                    <MenuV2.Item onSelect={() => openConversation(value().sourceSessionID, run().runId)}>{t("sourceRun")}</MenuV2.Item>}
                                  </Show>
                                </Show>
                                <MenuV2.Item disabled={state.busy} onSelect={() => set("using", true)}>{t("useChat")}</MenuV2.Item>
                                <Show when={!experience()}>
                                <Show when={value().id}>
                                  <MenuV2.Item onSelect={() => create({ kind: "page", content: "" }, t("libraryUntitledPage"), "", value().id)}>
                                    {t("addSubpage")}
                                  </MenuV2.Item>
                                </Show>
                                <MenuV2.Separator />
                                <LibraryMenu saved={!!value().id} favorite={isFavorite(value().id)} disabled={state.libraryPending || isSaving()}
                                  onAction={(action) => void libraryAction(action)} />
                                </Show>
                              </MenuV2.Content>
                            </MenuV2.Portal>
                          </MenuV2>
                          <div class="wb-editor-tools-mount" ref={(element) => set("pageToolbar", element)} />
                        </Show>
                        <div class="wb-toolbar-actions">
                          <span role="status">{isSaving() ? t("saving") : dirty() ? t("unsaved") : t("saved")}</span>
                          {experienceStatus()}
                          <button class="wb-secondary" disabled={isSaving() || state.busy || !dirty() || value().id === history.mutating} onClick={() => void save()}>
                            {t("save")}
                          </button>
                          <Show when={value().data.kind === "page"}>
                            <Show when={value().id}>{(id) => (
                              <button type="button" class="wb-history-tool" title={t("libraryHistory")} aria-label={t("libraryHistory")}
                                aria-expanded={historyOpen(id(), "main")} onClick={(event) => toggleHistory({
                                  id: id(), title: value().title, area: "main", trigger: event.currentTarget,
                                })}><WorkbenchIcon name="history" size={16} /></button>
                            )}</Show>
                            <button type="button" class="wb-history-tool" title={t("downloadMarkdown")} aria-label={t("downloadMarkdown")}
                              onClick={() => void exportPage()}><Icon name="download" size="small" /></button>
                          </Show>
                          <Show when={experience()}>
                            <button type="button" class="wb-history-tool" title={t("downloadMarkdown")} aria-label={t("downloadMarkdown")}
                              onClick={() => void exportPage()}><Icon name="download" size="small" /></button>
                          </Show>
                        </div>
                      </header>
                      <Show when={value().data.kind === "page" || experience()}>
                        <Show when={state.selected} keyed>{(key) => (
                          <LibraryEditor value={experiencePage(value(), t("exceptions"))} disabled={state.busy || value().id === history.mutating}
                            onChange={(next) => change(experienceEdit(value(), next), key)}
                            toolbar={state.pageToolbar} descriptionVisible={state.pageDescription}
                            updatedAt={draft()?.updatedAt}
                            location={experience() ? experience()?.source || t("experience") : pageParent()?.title ?? t("library")}
                            onLocation={() => {
                              if (experience()) return value().sourceSessionID ? void source() : void back()
                              const parent = pageParent()
                              if (parent) openLibraryEntry(parent)
                              if (!parent) libraryCategory("all")
                            }}
                            onOpenReference={openReference}
                            onOpenChat={openConversation}
                            onAttach={(file, signal) => uploadPageFile(file, key, signal)}
                            onCreateSubpage={(title) => createSubpage(title, key)}
                            onLoadAsset={loadPageAsset}
                            onAsk={(text) => askPage(text, key)}
                            onPropose={proposePage}
                            onSave={() => save(key)} />
                        )}</Show>
                      </Show>
                      </>}>{(id) => (
                        <ExperienceFile fileID={id} statusControl={experienceStatus()} onBack={back}
                          onUse={() => set("using", true)} onSource={value().sourceSessionID ? source : undefined}
                          onAutosave={(handle) => { fileSave = handle }}
                          onContentsDirtyChange={(dirty) => setHistory("contentsDirty", dirty)}
                          confirmDiscard={confirmDiscard}
                          onSaved={() => {
                            void cache.invalidateQueries({ queryKey: [sdk.scope, sdk.directory, "web-workbench"] })
                            refreshList()
                          }} />
                      )}</Show>
                    </>
                  }>
                    <Show when={state.selected} keyed>
                      <WorkflowStudio
                        active={props.active}
                        requestedRunID={state.requestedWorkflowRun?.itemID === value().id ? state.requestedWorkflowRun?.runID : undefined}
                        value={value()}
                        dirty={dirty()}
                        busy={state.busy}
                        saving={isSaving()}
                        savedAt={draft()?.updatedAt}
                        runDirectory={chatDirectory()}
                        sessionID={hostSession()}
                        agents={sync.child(chatDirectory())[0].agent.filter((agent) =>
                          !agent.hidden && agent.mode !== "primary" &&
                          !["statusline-setup", "coordinator", "intake", "architect", "scheduler", "worker", "reviewer"].includes(agent.name),
                        )}
                        onChange={change}
                        onSave={saveLatest}
                        onCheck={async () => (await sdk.client.workbench.check(
                          { workbenchSave: savePayload(value()) }, { signal: controller.signal, throwOnError: true },
                        )).data.issues}
                        onChat={chatEdit}
                        onUse={() => set("using", true)}
                        onOpenConversation={openConversation}
                        onBack={back}
                        onDelete={trigger => askDeleteWorkflow({ id: state.selected, title: value().title, revision: value().expectedRevision }, trigger)}
                      />
                    </Show>
                  </Show>
                </Suspense>
              </div>
            )}
          </Show>
          }>
            {(item) => (
              <Suspense fallback={<WebLoading fill />}>
                <SDKProvider directory={() => item().directory}>
                <FileProvider>
                <LibraryFile
                  path={item().path}
                  title={item().title}
                  itemID={value()?.id}
                  saved={!!value()?.id}
                  dirty={dirty()}
                  saving={isSaving()}
                  busy={state.busy || value()?.id === history.mutating}
                  favorite={isFavorite(value()?.id)}
                  onLibraryAction={(action) => void libraryAction(action)}
                  historyOpen={historyOpen(value()?.id, "main")}
                  onVersionHistory={value()?.id ? (trigger) => toggleHistory({
                    id: value()!.id!, title: item().title, area: "main", trigger,
                  }) : undefined}
                  onContentsDirtyChange={(dirty) => setHistory("contentsDirty", dirty)}
                  confirmDiscard={confirmDiscard}
                  onReload={history.contentsDirty && value()?.id ? () => void open({ id: value()!.id! }, true) : undefined}
                  onBack={back}
                  onAdd={() => void (value()?.id ? saveLatest() : importPreview())}
                  onRename={value() ? (title) => change({ title }) : undefined}
                  onSaveContents={(blob, path, acknowledged) => saveLibraryContents(blob, path, false, acknowledged)}
                  onAutosave={(handle) => { fileSave = handle }}
                  onUse={() => void importPreview(true)}
                  onSource={value()?.sourceSessionID ? source : undefined}
                />
                </FileProvider>
                </SDKProvider>
              </Suspense>
            )}
          </Show>
        </Show>
        <Show when={state.importing}>
          <WorkbenchSheet
            title={t(state.importing === "file" ? "addFile" : "memoryTitle")}
            onClose={() => set("importing", "")}
          >
            <Suspense fallback={<WebLoading />}>
              <Show
                when={state.importing === "file"}
                fallback={
                  <Show when={chatDirectory()} keyed>{(directory) =>
                    <SDKProvider directory={directory}>
                      <MemoryImport
                        onSelect={(title, content, source) =>
                          create(
                            { kind: "experience", status: "draft", when: "", steps: [content], exceptions: "", source },
                            title,
                            experienceExcerpt(content),
                          )
                        }
                      />
                    </SDKProvider>
                  }</Show>
                }
              >
                <div class="wb-library-form">
                  <label>{t("project")}
                    <select value={state.importDirectory} title={state.importDirectory}
                      onChange={(event) => set("importDirectory", event.currentTarget.value)}>
                      <For each={props.projects()}>{(directory) => <option value={directory}>{directory}</option>}</For>
                    </select>
                  </label>
                  <Show when={state.importDirectory} keyed>{(directory) => <SDKProvider directory={directory}>
                    <ImportFile onSelect={(path) => openPreview(path, getFilename(path), directory)} />
                  </SDKProvider>}</Show>
                </div>
              </Show>
            </Suspense>
          </WorkbenchSheet>
        </Show>
        <Show when={state.using}>
          <WorkbenchSheet
            title={t(value()?.data.kind === "workflow" ? "taskInput" : "resourceTaskInput")}
            onClose={closePreparation}
          >
            <form
              class="wb-use-form"
              onSubmit={(event) => {
                event.preventDefault()
                if (state.task.trim()) void use()
              }}
            >
              <textarea
                aria-label={t(value()?.data.kind === "workflow" ? "taskInput" : "resourceTaskInput")}
                placeholder={t("taskPlaceholder")}
                value={state.task}
                disabled={state.busy}
                onInput={(event) => set("task", event.currentTarget.value)}
              />
              <label class="wb-conversation-choice">
                {t("destination")}
                <select
                  value={hostSession() && !state.newConversation ? "current" : "new"}
                  disabled={!hostSession() || state.busy}
                  onChange={(event) => set("newConversation", event.currentTarget.value === "new")}
                >
                  <Show when={hostSession()}><option value="current">{t("currentChat")}</option></Show>
                  <option value="new">{t("continueChat")}</option>
                </select>
              </label>
              <p class="wb-help">{t(value()?.data.kind === "workflow" ? "publishHelp" : "resourceUseHelp")}</p>
              <button class="wb-primary" type="submit" disabled={state.busy || !state.task.trim()}>
                {t("confirmUse")} →
              </button>
            </form>
          </WorkbenchSheet>
        </Show>
        {historyPreview("main")}
      </div>
      <Show when={props.page === "library" && references.active && references.tabs.length > 0}>
        <LibraryReferencePane
          hidden={references.hidden}
          tabs={references.tabs}
          active={references.active}
          title={(tab) => (tab.key && drafts.items[tab.key]?.value.title) || tab.title}
          onActivate={(id) => setReferences("active", id)}
          onClose={closeReference}
          tools={() => <>
            <button class="wb-pane-switch" type="button" aria-label={t(references.maximized ? "librarySplitPane" : "libraryExpandPane")}
              onClick={() => setReferences("maximized", !references.maximized)}><Icon name="expand" size="small" /></button>
            <button class="wb-pane-switch" type="button" aria-label={t("libraryHidePane")} title={t("libraryHidePane")}
              onClick={() => setReferences({ hidden: true, maximized: false })}><WorkbenchIcon name="right-pane" size={16} /></button>
          </>}
          onAdd={pickReference}
          onRetry={(id) => void loadReference(id)}
          render={(tab) => (<>
            <Show when={tab.kind === "new"}>
              <PersonalLibraryPicker server={serverSDK} title={t("libraryOpenReference")} embedded kinds={["page", "file"]}
                onSelect={(item) => {
                  if (item.kind !== "page" && item.kind !== "file") return
                  openReference(item.id, item.kind, true)
                  void closeReference(tab.id)
                }} />
            </Show>
            <Show when={tab.key} keyed>{(key) => <Show when={drafts.items[key]}>{(entry) => (
              <Show when={entry().value.data.kind === "page"} fallback={
                <Show when={tab.path}>{(path) => (
                  <FileProvider>
                     <LibraryReferenceFile path={path()} onOpen={() => void open({ id: tab.id })}
                       historyOpen={historyOpen(tab.id, "reference")} onVersionHistory={(trigger) => toggleHistory({
                         id: tab.id, title: entry().value.title, area: "reference", trigger,
                       })} />
                  </FileProvider>
                )}</Show>
              }>
                <header class="wb-detail-toolbar wb-reference-tools" data-document-toolbar>
                  <MenuV2 placement="bottom-start" gutter={6}>
                    <MenuV2.Trigger class="wb-page-title-menu" aria-label={t("libraryMore")}>
                      <WorkbenchIcon name="file" size={15} />
                      <Icon name="chevron-down" size="small" />
                    </MenuV2.Trigger>
                    <MenuV2.Portal>
                      <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                        <MenuV2.Item onSelect={() => void exportPage(entry().value, key)}>{t("downloadMarkdown")}</MenuV2.Item>
                        <MenuV2.Item onSelect={() => toggleHistory({ id: tab.id, title: entry().value.title, area: "reference" })}>{t("libraryHistory")}</MenuV2.Item>
                        <MenuV2.Item onSelect={() => void open({ id: tab.id })}>{t("libraryOpenInMain")}</MenuV2.Item>
                      </MenuV2.Content>
                    </MenuV2.Portal>
                  </MenuV2>
                  <div class="wb-editor-tools-mount" ref={(element) => setReferences("tabs", (item) => item.id === tab.id, "toolbar", element)} />
                  <div class="wb-toolbar-actions">
                    <button type="button" class="wb-secondary" disabled={tab.saving || tab.id === history.mutating || entry().base === JSON.stringify(entry().value)}
                      onClick={() => void save(key)}>{t("save")}</button>
                    <button type="button" class="wb-history-tool" title={t("libraryHistory")} aria-label={t("libraryHistory")}
                      aria-expanded={historyOpen(tab.id, "reference")} onClick={(event) => toggleHistory({
                        id: tab.id, title: entry().value.title, area: "reference", trigger: event.currentTarget,
                      })}><WorkbenchIcon name="history" size={16} /></button>
                    <button type="button" class="wb-history-tool" title={t("downloadMarkdown")} aria-label={t("downloadMarkdown")}
                      onClick={() => void exportPage(entry().value, key)}><Icon name="download" size="small" /></button>
                  </div>
                </header>
                <Suspense fallback={<WebLoading fill />}>
                  <LibraryEditor value={entry().value} toolbar={tab.toolbar} primary={false} descriptionVisible={false}
                     disabled={tab.id === history.mutating} updatedAt={entry().updatedAt}
                    location={referenceLocation(entry().value.parentID)}
                    onLocation={() => {
                      const parent = librarySummaries().find((item) => item.id === entry().value.parentID)
                      if (!parent || parent.kind === "workflow" || parent.kind === "experience") return
                      openReference(parent.id, parent.kind)
                    }}
                    onChange={(next) => change(next, key)}
                    onSave={() => save(key)}
                    onOpenReference={openReference}
                    onOpenChat={openConversation}
                    onAttach={(file, signal) => uploadPageFile(file, key, signal)}
                    onCreateSubpage={(title) => createSubpage(title, key)}
                    onLoadAsset={loadPageAsset}
                    onAsk={(text) => askPage(text, key)}
                    onPropose={proposePage} />
                </Suspense>
              </Show>
            )}</Show>}</Show>
            <Show when={historyOpen(tab.id, "reference")}>{historyPreview("reference")}</Show>
          </>)}
        />
      </Show>
      <Show when={history.target}>{(target) => (
        <LibraryHistory title={history.versions[0]?.title ?? target().title} versions={history.versions} revision={history.revision}
          pending={history.loading || !!history.mutating} blocked={historyBlocked()} error={history.error}
          onSelect={(revision) => setHistory("revision", revision)} onClose={closeHistory}
          onRecord={() => void mutateHistory("record-version")} onRestore={() => setHistory("confirm", true)}
          onRetry={() => void refreshLibraryHistory(target().id, true)} />
      )}</Show>
      <Show when={discard()}>{(request) => (
        <WorkbenchSheet title={t("libraryDiscardOfficeChanges")} closeLabel={language.t("common.close")}
          description={t("libraryDiscardDescription").replace("{name}", () => request().filename)} onClose={() => answerDiscard(false)}>
          <div class="wb-discard-actions">
            <button class="wb-secondary" type="button" data-autofocus onClick={() => answerDiscard(false)}>{t("libraryKeepEditing")}</button>
            <button class="wb-primary" type="button" onClick={() => answerDiscard(true)}>{t("libraryDiscardAction")}</button>
          </div>
        </WorkbenchSheet>
      )}</Show>
      <Show when={history.confirm}>
        <WorkbenchSheet title={t("libraryHistoryConfirm")} closeLabel={language.t("common.close")}
          onClose={() => setHistory("confirm", false)}>
          <p>{t("libraryHistoryConfirmHelp")}</p>
          <div class="wb-library-dialog-actions">
            <button class="wb-secondary" type="button" onClick={() => setHistory("confirm", false)}>{t("cancel")}</button>
            <button class="wb-primary" type="button" disabled={historyBlocked()} onClick={() => void mutateHistory("restore-version")}>
              {t("libraryRestoreVersion")}
            </button>
          </div>
        </WorkbenchSheet>
      </Show>
      <Show when={workflowDeletion.target} keyed>{target => (
        <WorkbenchSheet title={t("deleteWorkflow")} description={t("workflowDeleteQuestion").replace("{title}", () => target.title)}
          closeLabel={language.t("common.close")} returnFocus={target.trigger}
          onClose={() => { if (!workflowDeletion.pending) setWorkflowDeletion({ target: undefined, error: "" }) }}>
          <Show when={workflowDeletion.error}><p role="alert" class="wb-library-error">{workflowDeletion.error}</p></Show>
          <div class="wb-library-dialog-actions">
            <button type="button" class="wb-secondary" data-autofocus disabled={workflowDeletion.pending}
              onClick={() => setWorkflowDeletion({ target: undefined, error: "" })}>{t("cancel")}</button>
            <button type="button" class="wb-primary wb-confirm-delete" disabled={workflowDeletion.pending} aria-busy={workflowDeletion.pending}
              onClick={() => void deleteWorkflow()}>{t("confirmDeleteWorkflow")}</button>
          </div>
        </WorkbenchSheet>
      )}</Show>
      </Show>
    </section>
    </Show>
  )
}

function LibraryDraftMigration(props: { directory: string; ready: boolean; onLoad: (directory: string, drafts: DraftState) => void }) {
  const sdk = useSDK()()
  const [drafts, , , ready] = persisted(Persist.serverWorkspace(sdk.scope, props.directory, "workbench-drafts"), createStore(emptyDrafts()))
  createEffect(() => {
    if (ready() && props.ready) untrack(() => props.onLoad(props.directory, drafts))
  })
  return null
}
