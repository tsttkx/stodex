import { webTaskNotification } from "@/utils/web-task-notification"
import { WebLoading } from "@/components/web-loading"
import { WebSessionDetailsPopover } from "@/components/web-session-details-popover"
import { WebDirectoryUnavailable } from "@/components/web-directory-unavailable"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import { WebFileLinksProvider } from "@/components/web-file-card"
import { createRecordedFilePaths } from "@/utils/recorded-file-paths"
import { SessionFileView } from "@/pages/session/file-tabs"
import { WebSessionLoading } from "@/components/web-session-loading"
import { webDirectoryAllowsChat, webDirectoryStatus } from "@/utils/web-directory-status"
import { WebRequestStop } from "@/pages/session/composer/web-request-stop"
import type { AssistantMessage, Part, Project, UserMessage, VcsFileDiff } from "@stodex-ai/sdk/v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { createQuery, skipToken, useMutation, useQueryClient } from "@tanstack/solid-query"
import {
  batch,
  ErrorBoundary,
  onCleanup,
  Show,
  Match,
  Switch,
  createMemo,
  createEffect,
  createComputed,
  mapArray,
  createSignal,
  on,
  onMount,
  type ParentProps,
  untrack,
} from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { debounce } from "@solid-primitives/scheduled"
import { useLocal } from "@/context/local"
import { FileProvider, selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { createStore } from "solid-js/store"
import type { SessionReviewLineComment } from "@stodex-ai/session-ui/session-review"
import { ResizeHandle } from "@stodex-ai/ui/resize-handle"
import { Select } from "@stodex-ai/ui/select"
import { SelectV2 } from "@stodex-ai/ui/v2/select-v2"
import { isScrollKeyTarget, scrollKey, scrollKeyOwner } from "@stodex-ai/ui/scroll-view"
import { Tabs } from "@stodex-ai/ui/tabs"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { createAutoScroll } from "@stodex-ai/ui/hooks"
import { previewSelectedLines } from "@stodex-ai/session-ui/pierre/selection-bridge"
import { Button } from "@stodex-ai/ui/button"
import { showToast } from "@/utils/toast"
import { base64Encode, checksum } from "@stodex-ai/core/util/encode"
import { isTransientError } from "@stodex-ai/core/util/retry"
import { useLocation, useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { NewSessionView, SessionHeader } from "@/components/session"
import { WebWorkbenchHeader } from "@/components/session/web-workbench-header"
import { createWebSessionChanges } from "./session/web-session-changes"
import { mergeWebDiffs, webTurnDiffs } from "@/pages/session/timeline/web-turn-diffs"
import { useWebSessionTransport, WebSessionConnectionNotice } from "@/components/web-session-transport"
import { WebSessionSources } from "@/components/web-session-sources"
import { WebSubagents } from "@/components/web-subagents"
import { CanvasConversationCard, CanvasWorkflowPanel, conversationCanvasEntries } from "@/components/workbench/canvas-activity"
import { useCanvasActivity } from "@/components/workbench/canvas-data"
import { useWorkbenchText } from "@/components/workbench/copy"
import { ErrorPage } from "@/pages/error"
import { CommentsProvider, useComments } from "@/context/comments"
import { DirectoryDataProvider } from "@/pages/directory-layout"
import { useServerSync } from "@/context/server-sync"
import type { HistoryPageSize } from "@/context/session-v2-history"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { ModelsProvider } from "@/context/models"
import { useNotification } from "@/context/notification"
import { PermissionProvider, usePermission } from "@/context/permission"
import { PromptProvider, usePrompt } from "@/context/prompt"
import { isWebInterface, usePlatform } from "@/context/platform"
import { SDKProvider, useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useGlobal } from "@/context/global"
import { ServerConnection, serverName, useServer } from "@/context/server"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useTabs } from "@/context/tabs"
import { TerminalProvider, useTerminal } from "@/context/terminal"
import { PromptInput } from "@/components/prompt-input"
import { type FollowupDraft, prepareFollowup, sendFollowupDraft, type StageSteer } from "@/components/prompt-input/submit"
import {
  createPromptInputController,
  createSessionComposerController,
  createSessionComposerRegionController,
  SessionComposerRegion,
} from "@/pages/session/composer"
import {
  SESSION_OPEN_FILE_TAB,
  createOpenReviewFile,
  createSessionTabs,
  createSizing,
  shouldShowFileTree,
} from "@/pages/session/helpers"
import { MessageTimeline, type TimelineControls } from "@/pages/session/timeline/message-timeline"
import { historyLoadDistance, historyPrefetchDistance, scrollHistoryPageSize } from "@/pages/session/message-gesture"
import { createTimelineModel } from "@/pages/session/timeline/model"
import { promptIndexVersion, readRemotePromptIndex } from "@/pages/session/timeline/web-prompt-index"
import { type DiffStyle, SessionReviewTab, type SessionReviewTabProps } from "@/pages/session/review-tab"
import { useSessionLayout } from "@/pages/session/session-layout"
import { syncSessionModel } from "@/pages/session/session-model-helpers"
import {
  clampSessionPanelWidth,
  SESSION_PANEL_WIDTH_MIN,
  sessionPanelWidthMax,
} from "@/pages/session/session-panel-width"
import { SessionSidePanel } from "@/pages/session/session-side-panel"
import { sessionPanelLayout } from "@/pages/session/session-panel-layout"
import { SessionReviewEmptyChangesV2 } from "@stodex-ai/session-ui/v2/session-review-empty-changes-v2"
import { SessionReviewEmptyNoGitV2 } from "@stodex-ai/session-ui/v2/session-review-empty-no-git-v2"
import { ReviewPanelV2 } from "@/pages/session/v2/review-panel-v2"
import { createReviewPanelV2State } from "@/pages/session/v2/review-panel-v2-state"
import { reviewDiffDirectory, reviewDiffNeedsLoad, reviewRootDirectory } from "@/pages/session/v2/review-diff-kinds"
import { TerminalPanel } from "@/pages/session/terminal-panel"
import { TerminalPanelV2 } from "@/pages/session/terminal-panel-v2"
import { useComposerCommands, useComposerModelCommands } from "@/pages/session/use-composer-commands"
import { useSessionCommands } from "@/pages/session/use-session-commands"
import { useSessionHashScroll } from "@/pages/session/use-session-hash-scroll"
import { Identifier } from "@/utils/id"
import { diffs as list } from "@/utils/diffs"
import { Persist, persisted } from "@/utils/persist"
import { same } from "@/utils/same"
import { WebResizeHandle } from "@/components/web-resize-handle"
import { minimumFileToolbarWidth } from "@/components/web-file-toolbar-width"
import { extractPromptFromParts } from "@/utils/prompt"
import { formatServerError, isConfigInvalidError, isLocalSessionNotFoundError, isSessionNotFoundError } from "@/utils/server-errors"
import {
  isHttpServerKey,
  legacySessionHref,
  parseServerKey,
  requireServerKey,
  sessionHref,
} from "@/utils/session-route"
import { useUsageExceededDialogs } from "./session/usage-exceeded-dialogs"
import { createSessionOwnership } from "./session/session-ownership"
import { createSessionLineage } from "./session/session-lineage"
import { observeWebSessionInput, webSessionRuntime } from "@/utils/web-session-runtime"
import { permissionModeSystemPrompt } from "@/utils/web-permission-prompts"
import { nextRevertedUser, revertedMessageIDs } from "@/utils/session-revert"

type FollowupItem = FollowupDraft & { id: string; sentAfter?: number; steerRequested?: boolean }
type FollowupEdit = Pick<FollowupItem, "id" | "prompt" | "context">
const emptyFollowups: FollowupItem[] = []

type ChangeMode = "git" | "branch" | "turn" | "session"
type VcsMode = "git" | "branch"

const sessionViewState = () => ({
  messageId: undefined as string | undefined,
  mobileTab: "session" as "session" | "changes",
})

function isCurrentSessionNotFoundError(error: unknown, sessionID: string | undefined) {
  if (!sessionID) return false
  return isSessionNotFoundError(error, sessionID) || isLocalSessionNotFoundError(error, sessionID)
}

async function runPromptRollbackMutation<T, R>(input: {
  capturePrompt: () => { current: () => T[]; set: (value: T[]) => void; reset: () => void }
  optimistic: (prompt: { set: (value: T[]) => void; reset: () => void }) => void
  request: () => Promise<R>
  complete: (result: R) => void
  rollback: () => void
  fail: (error: unknown) => void
}) {
  const prompt = input.capturePrompt()
  const previous = prompt.current().slice()
  batch(() => input.optimistic(prompt))
  await input
    .request()
    .then(input.complete)
    .catch((error) => {
      batch(() => {
        input.rollback()
        prompt.set(previous)
      })
      input.fail(error)
    })
}

export function SessionPage() {
  return (
    <SessionProviders>
      <Page />
    </SessionProviders>
  )
}

// Rendered under app.tsx's TargetSessionRoute, which owns the per-server keyed
// remount around the server-scoped providers. Nothing here may key on the
// session ID: session tabs on the same server share this route instance, and
// workspace-scoped state (terminal, directory providers) lives below.
export function TargetSessionRouteContent() {
  const params = useParams<{ serverKey: string; id: string }>()
  return (
    <SessionRouteErrorBoundary sessionID={params.id} serverKey={requireServerKey(params.serverKey)} padded>
      <ResolvedTargetSessionRoute />
    </SessionRouteErrorBoundary>
  )
}

export function SessionRouteErrorBoundary(
  props: ParentProps<{ sessionID?: string; serverKey?: ServerConnection.Key; padded?: boolean }>,
) {
  const settings = useSettings()
  const platform = usePlatform()
  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        createEffect(on(() => [props.sessionID, props.serverKey] as const, reset, { defer: true }))
        return settings.general.newLayoutDesigns() || (isWebInterface(platform) && (isTransientError(error) || isConfigInvalidError(error))) ? (
          <SessionRouteFrame padded={props.padded}>
            <SessionPanelFrame newLayout raised={!!props.sessionID}>
              <SessionErrorFallback
                error={error}
                sessionID={props.sessionID}
                serverKey={props.serverKey}
                onRetry={reset}
              />
            </SessionPanelFrame>
          </SessionRouteFrame>
        ) : (
          <ErrorPage error={error} />
        )
      }}
    >
      {props.children}
    </ErrorBoundary>
  )
}

function SessionReadRecovery(props: { onRetry: () => void }) {
  const language = useLanguage()
  const server = useServer()
  const params = useParams<{ serverKey?: string; id?: string }>()
  const localSession = createMemo(() => {
    const old = parseServerKey(params.serverKey)
    const local = ["127.0.0.1", "localhost", "[::1]"]
    if (!params.id || !old || old === window.location.origin || !isHttpServerKey(old)) return
    if (!local.includes(window.location.hostname) || !local.includes(new URL(old).hostname)) return
    const entry = server.list.find((item) => ServerConnection.key(item) === window.location.origin)
    if (entry) return sessionHref(ServerConnection.key(entry), params.id)
  })
  makeEventListener(window, "online", () => props.onRetry())
  return (
    <div
      data-testid="session-read-recovery"
      role="status"
      class="flex flex-1 items-center justify-center gap-3 p-6 text-13-regular text-text-weak"
    >
      <span>{language.t("session.error.connection")}</span>
      <ButtonV2 variant="neutral" size="normal" onClick={() => props.onRetry()}>
        {language.t("web.connection.retrySession")}
      </ButtonV2>
      <Show when={localSession()}>
        {(href) => (
          <a class="underline" href={href()}>
            {language.t("session.error.openLocal")}
          </a>
        )}
      </Show>
    </div>
  )
}

function SessionErrorFallback(props: {
  error: unknown
  sessionID?: string
  serverKey?: ServerConnection.Key
  onRetry: () => void
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const server = useServer()
  const tabs = useTabs()
  const displayServer = createMemo(() => {
    const key = props.serverKey ?? server.key
    const conn = server.list.find((item) => ServerConnection.key(item) === key)
    return conn ? serverName(conn) : key
  })
  const closeTab = () => {
    if (!props.sessionID) return
    tabs.removeSessionTab({ server: props.serverKey ?? server.key, sessionId: props.sessionID })
  }
  if (isWebInterface(platform) && isTransientError(props.error)) return <SessionReadRecovery onRetry={props.onRetry} />
  if (isConfigInvalidError(props.error)) {
    return (
      <div data-testid="session-config-error" role="alert" class="flex flex-1 min-h-0 items-center justify-center p-6">
        <div class="w-full max-w-lg flex flex-col items-start gap-4">
          <div class="text-16-medium text-text-base">{language.t("common.requestFailed")}</div>
          <div class="whitespace-pre-wrap break-words text-13-regular text-text-weak">
            {formatServerError(props.error, language.t)}
          </div>
          <ButtonV2 variant="neutral" size="normal" onClick={props.onRetry}>
            {language.t("web.connection.retry")}
          </ButtonV2>
        </div>
      </div>
    )
  }
  if (isCurrentSessionNotFoundError(props.error, props.sessionID)) {
    return (
      <div class="flex-1 min-h-0 overflow-hidden">
        <div class="h-full px-6 pb-42 -mt-4 flex flex-col items-center justify-center text-center gap-4">
          <div class="flex flex-col items-center gap-2">
            <div class="text-16-medium text-text max-w-md">{language.t("session.error.notFound")}</div>
            <div class="text-13-regular text-text-weak max-w-md">
              {language.t("session.error.notFound.description")}
            </div>
          </div>
          <Show when={props.sessionID}>
            {(sessionID) => (
              <div class="max-w-full flex flex-col items-center gap-1">
                <div class="max-w-full text-11-regular text-text-faint break-all">{displayServer()}</div>
                <code class="max-w-full rounded-[4px] px-1 py-0.5 font-mono text-xs font-medium leading-4 text-text-base break-all bg-[color-mix(in_oklch,var(--v2-text-text-base)_8%,transparent)]">
                  {sessionID()}
                </code>
              </div>
            )}
          </Show>
          <ButtonV2 variant="neutral" size="normal" icon="xmark-small" onClick={closeTab}>
            {language.t("session.error.notFound.closeTab")}
          </ButtonV2>
        </div>
      </div>
    )
  }
  return <ErrorPage error={props.error} />
}

function ResolvedTargetSessionRoute() {
  const params = useParams<{ serverKey: string; id: string }>()
  const platform = usePlatform()
  const tabs = useTabs()
  const sync = useServerSync()
  const serverKey = createMemo(() => requireServerKey(params.serverKey))
  const current = createSessionLineage(
    () => params.id,
    () => sync().session.lineage,
  )
  const directory = createMemo(() => current()?.session.directory)
  const targetDirectory = () => directory()!

  createEffect(() => {
    const session = current()
    if (!session) return
    tabs.addSessionTab({
      server: serverKey(),
      sessionId: session.root.id,
    })
  })

  return (
    <TargetServerScopedProviders directory={directory} sessionID={() => params.id} serverKey={serverKey()}>
      {/* Non-keyed: closes only while the target's directory is unknown (uncached
          lineage mid-resolution), which tears down the workspace subtree including
          the terminal. Same-workspace tab switches keep it open because warm
          targets resolve synchronously from the sync cache. */}
      <Show
        when={directory()}
        fallback={
          <Show when={isWebInterface(platform)}>
            <WebSessionLoading />
          </Show>
        }
      >
        <SDKProvider directory={targetDirectory}>
          <DirectoryDataProvider directory={targetDirectory} server={serverKey}>
            <SessionPage />
          </DirectoryDataProvider>
        </SDKProvider>
      </Show>
    </TargetServerScopedProviders>
  )
}

function TargetServerScopedProviders(
  props: ParentProps<{ directory: () => string | undefined; sessionID: () => string | undefined; serverKey: ServerConnection.Key }>,
) {
  return (
    <PermissionProvider directory={props.directory}>
      <MarkSessionNotificationsViewed sessionID={props.sessionID} directory={props.directory} serverKey={props.serverKey} />
      <ModelsProvider directory={props.directory}>{props.children}</ModelsProvider>
    </PermissionProvider>
  )
}

function MarkSessionNotificationsViewed(props: {
  sessionID: () => string | undefined
  directory: () => string | undefined
  serverKey: ServerConnection.Key
}) {
  const notification = useNotification()
  const sdk = useServerSDK()
  const global = useGlobal()
  createEffect(() => {
    const sessionID = props.sessionID()
    if (!sessionID) return
    const current = sdk()
    const directory = props.directory()
    const owner = global.webSessions.owner(current, sessionID)
    // The URL stays on the history server when the transcript moves to its worker.
    const sessionServers = new Set([props.serverKey, ServerConnection.key(current.server)])
    if (owner) sessionServers.add(ServerConnection.key(owner))
    const projectServers = new Set([...sessionServers, ...global.webSessions.related(current).map(ServerConnection.key)])
    for (const key of projectServers) {
      const state = notification.ensureServerState(key)
      if (!state.ready()) continue
      if (directory) state.project.markNoticesViewed(directory)
      if (sessionServers.has(key) && state.session.unseenCount(sessionID) > 0)
        state.session.markViewed(sessionID)
    }
  })
  return null
}

function SessionProviders(props: ParentProps) {
  return (
    <TerminalProvider>
      <FileProvider>
        <PromptProvider>
          <CommentsProvider>{props.children}</CommentsProvider>
        </PromptProvider>
      </FileProvider>
    </TerminalProvider>
  )
}

function SessionRouteFrame(props: ParentProps<{ padded?: boolean }>) {
  return (
    <div class="relative size-full overflow-hidden flex flex-col" classList={{ "p-2": props.padded }}>
      {props.children}
    </div>
  )
}

function SessionPanelFrame(props: ParentProps<{ newLayout: boolean; raised?: boolean }>) {
  return (
    <div
      data-component="session-panel"
      classList={{
        "flex-1 min-h-0 flex flex-col": true,
        "bg-v2-background-bg-base": props.newLayout,
        "bg-background-stronger": !props.newLayout,
        "rounded-[10px] overflow-hidden": props.newLayout,
        "shadow-[var(--v2-elevation-raised)]": props.newLayout && props.raised,
      }}
    >
      {props.children}
    </div>
  )
}

export default function Page() {
  const serverSync = useServerSync()
  const layout = useLayout()
  const local = useLocal()
  const file = useFile()
  const sync = useSync()
  const queryClient = useQueryClient()
  const dialog = useDialog()
  const language = useLanguage()
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const settings = useSettings()
  const platform = usePlatform()
  const permission = usePermission()
  const prompt = usePrompt()
  const comments = useComments()
  const terminal = useTerminal()
  const [searchParams, setSearchParams] = useSearchParams<{ prompt?: string; activity?: string; workbenchItem?: string; workbenchDirectory?: string; workbenchCreate?: string; canvasRun?: string }>()
  const location = useLocation()
  const navigate = useNavigate()
  const { params, sessionKey, workspaceKey, tabs, view } = useSessionLayout()
  const reviewFile = () => view().review.file()
  const sessionOwnership = createSessionOwnership(sessionKey)
  const canvasText = useWorkbenchText()
  const currentCanvas = useCanvasActivity()
  const canvasActivity = () => {
    const canvas = currentCanvas()
    return canvas?.sdk.directory === sdk().directory && canvas.sdk.scope === sdk().scope ? canvas : undefined
  }
  const canvasEntries = createMemo(() => conversationCanvasEntries(canvasActivity(), params.id))
  const canvasItems = createMemo(
    () => [...canvasEntries().values()].map((entry) => ({ id: entry.id, at: entry.at })),
    [],
    { equals: (left, right) => left.length === right.length && left.every((entry, index) =>
      entry.id === right[index]?.id && entry.at === right[index]?.at) },
  )
  const [canvasSelection, selectCanvas] = createSignal<{ owner: string; runID: string }>()
  const directoryStatus = () => webDirectoryStatus(sync().data.path, sdk().directory)
  const transport = useWebSessionTransport()
  const directoryReady = () => transport.ready() && (!isWebInterface(platform) || directoryStatus() === "available")
  const chatReady = () =>
    transport.ready() && (!isWebInterface(platform) || webDirectoryAllowsChat(sync().data.path, sdk().directory))
  const directoryUnavailable = () =>
    isWebInterface(platform) && !!directoryStatus() && directoryStatus() !== "available"
  const newSessionDesign = createMemo(() => settings.general.newLayoutDesigns())

  createEffect(() => {
    if (!prompt.ready()) return
    untrack(() => {
      if (params.id) return
      const text = searchParams.prompt
      if (!text) return
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearchParams({ ...searchParams, prompt: undefined })
    })
  })

  const [ui, setUi] = createStore({
    cardChanges: false,
    cardOpen: false,
    cardMount: undefined as HTMLDivElement | undefined,
    webReviewOwner: "",
    webReviewMode: undefined as "unstaged" | "staged" | "commit" | undefined,
    webReviewCommit: "",
    pendingMessage: undefined as string | undefined,
    reviewSnap: false,
    workbenchExpanded: false,
    subagentsOpen: false,
    subagentsKind: "subagents" as "subagents" | "workflows",
    subagentsMount: undefined as HTMLDivElement | undefined,
    workbenchElement: undefined as HTMLDivElement | undefined,
    workbenchTabs: undefined as HTMLDivElement | undefined,
    webResizeWidth: undefined as number | undefined,
    scroll: {
      overflow: false,
      bottom: true,
      jump: false,
    },
  })

  const composer = createSessionComposerController()
  const inputController = createPromptInputController({
    sessionKey,
    sessionID: () => params.id,
    queryOptions: serverSync().queryOptions,
  })

  const workspaceTabs = createMemo(() => layout.tabs(workspaceKey))
  const sessionPanelKey = createMemo(() => (params.id ? `${serverSDK().scope}\0${params.id}` : undefined))

  createEffect(
    on(
      () => params.id,
      (id, prev) => {
        if (!id) return
        if (prev) return

        const pending = layout.handoff.tabs()
        if (!pending) return
        if (Date.now() - pending.at > 60_000) {
          layout.handoff.clearTabs()
          return
        }
        if (pending.scope !== serverSDK().scope) return

        if (pending.id !== id) return
        layout.handoff.clearTabs()
        if (pending.dir !== base64Encode(sdk().directory)) return

        const from = workspaceTabs().tabs()
        if (from.all.length === 0 && !from.active) return

        const current = tabs().tabs()
        if (current.all.length > 0 || current.active) return

        const all = normalizeTabs(from.all)
        const active = from.active ? normalizeTab(from.active) : undefined
        tabs().setAll(all)
        tabs().setActive(active && all.includes(active) ? active : all[0])

        workspaceTabs().setAll([])
        workspaceTabs().setActive(undefined)
      },
      { defer: true },
    ),
  )

  const wideViewport = createMediaQuery("(min-width: 768px)")
  const isDesktop = () => platform.platform === "desktop" || wideViewport()
  const [agentRequest, setAgentRequest] = createSignal<{ owner: string; id: string }>()
  const subagentsTabOpen = () =>
    view().reviewPanel.opened() && ["subagents", "workflows"].includes(tabs().active() ?? "")
  createEffect(
    on(
      () => [sdk().scope, sdk().directory, params.id],
      // A restored desktop tab is already visible. Do not disable its history
      // loader when the session owner is initialized after tab hydration.
      () => setUi("subagentsOpen", isWebInterface(platform) && isDesktop() && subagentsTabOpen()),
    ),
  )
  const openSubagents = (open: boolean) => {
    if (!open) setAgentRequest(undefined)
    const tab = ui.subagentsKind
    setUi("subagentsOpen", open)
    if (!isDesktop()) {
      if (!open) tabs().close(tab)
      return
    }
    if (!open) {
      tabs().close(tab)
      return
    }
    tabs().open(tab)
    view().reviewPanel.open()
    queueMicrotask(() => tabs().setActive(tab))
  }
  createComputed(
    on(
      () => ({
        desktop: isDesktop(),
        tab: tabs().active(),
        opened: subagentsTabOpen(),
      }),
      (current, previous) => {
        if (!isWebInterface(platform)) return
        if (!current.desktop) return
        if (current.tab === "subagents" || current.tab === "workflows") setUi("subagentsKind", current.tab)
        if (previous?.desktop === false && ui.subagentsOpen) {
          batch(() => {
            tabs().open(ui.subagentsKind)
            view().reviewPanel.open()
            tabs().setActive(ui.subagentsKind)
          })
          return
        }
        setUi("subagentsOpen", current.opened)
      },
    ),
  )
  let detailsTrigger: HTMLButtonElement | undefined
  createEffect(on(() => [params.id, params.serverKey], () => setUi("cardOpen", false), { defer: true }))
  const size = createSizing()
  const webTerminalTabs = () => isWebInterface(platform) && newSessionDesign() && isDesktop()
  onCleanup(() => layout.setRepositoryReview(ui.webReviewOwner, false))
  // A repository diff is already bound to this SDK and directory while the
  // next conversation is resolving its message transport.
  const reviewDirectoryReady = () => directoryReady() || (
    !!ui.webReviewMode && ui.webReviewOwner === workspaceKey() &&
    directoryStatus() === "available" && !transport.failed()
  )
  // The desktop panel is local UI. Its data providers handle directory and session availability.
  const desktopReviewOpen = createMemo(
    () =>
      (isWebInterface(platform) || reviewDirectoryReady()) &&
      isDesktop() &&
      view().reviewPanel.opened(),
  )
  const desktopV2ReviewOpen = createMemo(() => newSessionDesign() && desktopReviewOpen() && !!params.id)
  const terminalOpen = createMemo(() => directoryReady() && view().terminal.opened())
  createEffect(
    on(
      () => [webTerminalTabs(), terminalOpen(), terminal.active()] as const,
      ([web, opened, id]) => {
        if (!web || !opened) return
        view().reviewPanel.open()
        if (id) tabs().open(`terminal:${id}`)
      },
    ),
  )
  const desktopTerminalOpen = createMemo(() => isDesktop() && terminalOpen())
  const desktopInlineTerminalOnlyOpen = createMemo(
    () => newSessionDesign() && desktopTerminalOpen() && !desktopV2ReviewOpen(),
  )
  const desktopFileTreeOpen = createMemo(
    () =>
      directoryReady() &&
      isDesktop() &&
      shouldShowFileTree({
        visible: settings.visibility.fileTree(),
        opened: layout.fileTree.opened(),
      }),
  )
  const desktopSessionResizeOpen = createMemo(() =>
    newSessionDesign() ? desktopV2ReviewOpen() || desktopTerminalOpen() : desktopReviewOpen(),
  )
  const desktopSidePanelOpen = createMemo(() => desktopSessionResizeOpen() || desktopFileTreeOpen())
  const webWorkbench = createMemo(() => isWebInterface(platform) && newSessionDesign() && desktopSidePanelOpen())
  createEffect(() => {
    if (!webWorkbench()) setUi("workbenchExpanded", false)
  })
  let panelRow: HTMLDivElement | undefined
  const [panelRowWidth, setPanelRowWidth] = createSignal<number>()
  const closeWorkbench = () => {
    setUi("webResizeWidth", undefined)
    view().reviewPanel.close()
    view().terminal.close()
    layout.fileTree.close()
  }
  createResizeObserver(
    () => panelRow,
    ({ width }) => {
      const previous = panelRowWidth()
      setPanelRowWidth(width)
      if (previous === undefined || width >= previous || !webWorkbench() || ui.workbenchExpanded) return
      const minimum = minimumFileToolbarWidth(ui.workbenchElement)
      if (minimum !== undefined && width - sessionPanelResizedWidth() < minimum) closeWorkbench()
    },
  )
  const splitReview = createMemo(
    () =>
      (newSessionDesign() ? desktopV2ReviewOpen() : desktopReviewOpen()) &&
      layout.review.diffStyle() === "split" &&
      (!isWebInterface(platform) || !newSessionDesign() || !tabs().active() || tabs().active() === "review"),
  )
  // The observer reports the content-box width, which already excludes the row
  // padding; only the flex gap between the panels remains to subtract.
  const sessionPanelAvailable = createMemo(() => {
    const width = panelRowWidth()
    if (width === undefined) return undefined
    return width - (settings.general.newLayoutDesigns() && !isWebInterface(platform) ? 8 : 0)
  })
  const sessionPanelMax = createMemo(() => {
    const available = sessionPanelAvailable()
    if (available === undefined) return 1000
    if (isWebInterface(platform)) return available - Math.min(280, available / 2)
    return sessionPanelWidthMax({ available, split: splitReview() })
  })
  const sessionPanelMin = () =>
    isWebInterface(platform) ? Math.min(320, (sessionPanelAvailable() ?? 1000) / 2) : SESSION_PANEL_WIDTH_MIN
  // Clamp at render time so window or sidebar resizes squeeze the chat panel
  // instead of the review pane, without overwriting the persisted width.
  const sessionPanelResizedWidth = createMemo(() => {
    const width = ui.webResizeWidth ?? layout.session.width()
    if (isWebInterface(platform)) return Math.max(sessionPanelMin(), Math.min(width, sessionPanelMax()))
    return clampSessionPanelWidth({
      width,
      available: sessionPanelAvailable(),
      split: splitReview(),
    })
  })
  const sessionPanelWidth = createMemo(() => {
    if (!desktopSidePanelOpen()) return "100%"
    if (desktopSessionResizeOpen()) return `${sessionPanelResizedWidth()}px`
    return `calc(100% - ${layout.fileTree.width()}px)`
  })
  // The tabs live in the title bar. Size them from the same split as the pane
  // so a pointer move updates both edges in the same frame.
  const webWorkbenchWidth = createMemo(() => {
    const available = sessionPanelAvailable() ?? 0
    if (ui.workbenchExpanded) return available
    if (!desktopSessionResizeOpen()) return Math.min(available, layout.fileTree.width())
    return Math.max(0, available - sessionPanelResizedWidth())
  })
  const centered = createMemo(() => isDesktop() && !desktopReviewOpen())
  const desktopV2PanelLayout = createMemo(() =>
    sessionPanelLayout({
      review: desktopV2ReviewOpen(),
      terminal: desktopTerminalOpen() && !webTerminalTabs(),
      files: desktopFileTreeOpen(),
    }),
  )

  function normalizeTab(tab: string) {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  function normalizeTabs(list: string[]) {
    const seen = new Set<string>()
    const next: string[] = []
    for (const item of list) {
      const value = normalizeTab(item)
      if (seen.has(value)) continue
      seen.add(value)
      next.push(value)
    }
    return next
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }
  const chooseCanvasRun = (runID?: string) => {
    const run = canvasActivity()?.runs().find((entry) => entry.runId === runID)
    selectCanvas(run ? { owner: sessionOwnership.key(), runID: run.runId } : undefined)
  }
  const openCanvasRun = (runID?: string) => {
    chooseCanvasRun(runID)
    batch(() => {
      setUi("subagentsOpen", false)
      tabs().open("canvas-workflows")
      tabs().setActive("canvas-workflows")
      openReviewPanel()
      if (!isDesktop()) setStore("mobileTab", "changes")
    })
  }
  createEffect(() => {
    const runID = searchParams.canvasRun
    const activity = canvasActivity()
    if (!runID || !activity || !activity.runs().some((run) => run.runId === runID)) return
    untrack(() => {
      openCanvasRun(runID)
      setSearchParams({ canvasRun: undefined }, { replace: true, scroll: false })
    })
  })
  const openCanvas = (itemID?: string) => {
    setSearchParams({
      activity: "workflows",
      workbenchItem: itemID,
      workbenchDirectory: undefined,
      workbenchCreate: itemID ? undefined : "1",
    }, { scroll: false })
  }

  const info = createMemo(() => (params.id ? sync().session.get(params.id) : undefined))
  const promptIndex = createQuery(() => {
    const id = params.id
    const source = sdk()
    const sessions = sync().session
    return {
      queryKey: [source.scope, "promptIndex", id] as const,
      enabled: !!id && isWebInterface(platform) && settings.general.newLayoutDesigns(),
      staleTime: Infinity,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const version = promptIndexVersion(sessions.get(id!))
        return { version, index: await readRemotePromptIndex(source.client, id!, signal) }
      },
    }
  }, () => serverSync().promptIndexClient)
  // The session listing can supply newer metadata before this page receives an event.
  createEffect(on([sessionKey, () => promptIndexVersion(info()), () => promptIndex.dataUpdatedAt], ([, version]) => {
    const id = params.id
    if (!id || !version) return
    const key = [sdk().scope, "promptIndex", id] as const
    const client = serverSync().promptIndexClient
    const cached = client.getQueryData<{ version?: string }>(key)
    if (cached && cached.version !== version) void client.invalidateQueries({ queryKey: key, exact: true })
  }))
  const isChildSession = createMemo(() => !!info()?.parentID)
  const diffs = createMemo(() => (params.id ? list(sync().data.session_diff[params.id]) : []))
  const canReview = createMemo(() => (isWebInterface(platform) ? reviewDirectoryReady() : !!sync().project))
  const reviewTab = createMemo(() => isDesktop() && (!isWebInterface(platform) || tabs().showReviewTab()))
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: reviewTab,
    hasReview: canReview,
  })
  const activeTab = tabState.activeTab
  const activeFileTab = tabState.activeFileTab
  const activePreviewPath = () => {
    const tab = activeFileTab()
    const path = tab ? file.pathFromTab(tab) : undefined
    return path && file.isPreview(path) ? path : undefined
  }
  const revertMessageID = createMemo(() => info()?.revert?.messageID)
  const timeline = createTimelineModel({ sessionID: () => params.id, revertMessageID, revert: () => info()?.revert })
  const historyLoading = timeline.history.loading
  const historyMore = timeline.history.more
  const lastUserMessage = timeline.lastUserMessage
  const messages = timeline.messages
  const messagesReady = timeline.ready
  const recordedFiles = createRecordedFilePaths(messages, (id) => sync().session.parts(id))
  const referenceFiles = createMemo(
    () => [
      ...new Set(
        [
          ...diffs().map((diff) => diff.file),
          ...(info()?.summary?.diffs ?? []).map((diff) => diff.file),
          ...messages().flatMap((message) =>
            message.role === "user" ? (message.summary?.diffs ?? []).map((diff) => diff.file) : [],
          ),
          ...recordedFiles(),
        ].filter((path): path is string => !!path),
      ),
    ],
    [],
    { equals: (a, b) => a.length === b.length && a.every((path, index) => path === b[index]) },
  )
  const sessionSync = timeline.resource
  const userMessages = timeline.userMessages
  const visibleUserMessages = timeline.visibleUserMessages

  createEffect(() => {
    const id = params.id
    if (!isWebInterface(platform) || !directoryReady() || !id || !messagesReady()) return
    void webSessionRuntime(sdk().client, sdk().scope)
      .open(id)
      .catch((error: unknown) => {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: formatServerError(error, language.t),
        })
      })
  })

  createEffect(() => {
    const tab = activeFileTab()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (path) void file.load(path)
  })

  createEffect(
    on(
      () => lastUserMessage()?.id,
      () => {
        const msg = lastUserMessage()
        if (!msg) return
        syncSessionModel(local, msg)
      },
    ),
  )

  createEffect(
    on(
      () => {
        if (!isWebInterface(platform)) return
        const current = info()
        return JSON.stringify([current?.id, current?.agent, current?.model])
      },
      () => {
        const current = info()
        if (!current || !isWebInterface(platform)) return
        local.session.reconcile({
          sessionID: current.id,
          agent: current.agent,
          model: current.model
            ? { providerID: current.model.providerID, modelID: current.model.id, variant: current.model.variant }
            : undefined,
        })
      },
    ),
  )

  createEffect(
    on(
      () => ({ dir: sdk().directory, id: params.id }),
      (next, prev) => {
        if (!prev) return
        if (next.dir === prev.dir && next.id === prev.id) return
        if (prev.id && !next.id) local.session.reset()
      },
      { defer: true },
    ),
  )

  const [store, setStore] = createStore({
    ...sessionViewState(),
    newSessionWorktree: "main",
    deferRender: false,
  })

  const [followup, setFollowup, , followupReady] = persisted(
    Persist.serverWorkspace(serverSDK().scope, sdk().directory, "followup", ["followup.v1"]),
    createStore<{
      items: Record<string, FollowupItem[] | undefined>
      failed: Record<string, string | undefined>
      paused: Record<string, boolean | undefined>
      edit: Record<string, FollowupEdit | undefined>
    }>({
      items: {},
      failed: {},
      paused: {},
      edit: {},
    }),
  )

  createComputed((prev) => {
    const key = sessionKey()
    if (key !== prev) {
      setStore("deferRender", true)
      const owner = sessionOwnership.capture()
      requestAnimationFrame(() => {
        setTimeout(() => owner.run(() => setStore("deferRender", false)), 0)
      })
    }
    return key
  })

  let reviewFrame: number | undefined
  let todoFrame: number | undefined
  let todoTimer: number | undefined
  let diffFrame: number | undefined
  let diffTimer: number | undefined

  createComputed((prev) => {
    const open = desktopReviewOpen()
    if (prev === undefined || prev === open) return open

    if (reviewFrame !== undefined) cancelAnimationFrame(reviewFrame)
    setUi("reviewSnap", true)
    reviewFrame = requestAnimationFrame(() => {
      reviewFrame = undefined
      setUi("reviewSnap", false)
    })
    return open
  }, desktopReviewOpen())

  const [reviewTurn, setReviewTurn] = createSignal<{ owner: string; messageID: string; diffs: ReturnType<typeof turnDiffs> }>()
  const selectedReviewTurn = () => (reviewTurn()?.owner === sessionKey() ? reviewTurn() : undefined)
  const selectReviewMode = (mode: ChangeMode) => {
    const turn = isWebInterface(platform) && mode === "turn" ? latestTurn()[0] : undefined
    setReviewTurn(turn ? { owner: sessionKey(), messageID: turn.id, diffs: turnDiffs() } : undefined)
    view().review.setMode(mode)
  }
  const latestTurn = createMemo<UserMessage[]>(() => {
    if (!isWebInterface(platform)) return []
    const users = timeline.visibleUserMessages()
    const index = users.findLastIndex(user => !webTaskNotification(user, sync().session.parts(user.id)))
    return index < 0 ? [] : users.slice(index)
  }, [], { equals: same })
  const latestDiffReplies = createMemo<AssistantMessage[]>(() => {
    const parents = new Set(latestTurn().filter(user => !user.summary?.diffs?.length).map(user => user.id))
    if (!parents.size) return []
    return messages().filter((message): message is AssistantMessage => message.role === "assistant" && parents.has(message.parentID))
  }, [], { equals: same })
  const turnDiffs = createMemo(() => {
    if (!isWebInterface(platform)) return list(lastUserMessage()?.summary?.diffs)
    const turn = latestTurn()
    const parts = new Map(turn.filter(user => !user.summary?.diffs?.length).map(user => [user.id, [] as Part[]]))
    for (const reply of latestDiffReplies()) parts.get(reply.parentID)?.push(...sync().session.parts(reply.id))
    return mergeWebDiffs(turn.flatMap(user =>
      user.summary?.diffs?.length ? user.summary.diffs : webTurnDiffs(parts.get(user.id) ?? []),
    ), sdk().directory)
  })
  const selectedTurnDiffs = createMemo(() => {
    const selected = selectedReviewTurn()
    if (!selected || selected.messageID === latestTurn()[0]?.id) return turnDiffs()
    const users = timeline.visibleUserMessages()
    const start = users.findIndex(user => user.id === selected.messageID)
    if (start < 0) return selected.diffs
    const end = users.findIndex((user, index) => index > start && !webTaskNotification(user, sync().session.parts(user.id)))
    const turn = users.slice(start, end < 0 ? undefined : end)
    const parts = new Map(turn.filter(user => !user.summary?.diffs?.length).map(user => [user.id, [] as Part[]]))
    if (parts.size) {
      for (const reply of messages()) {
        if (reply.role === "assistant" && parts.has(reply.parentID))
          parts.get(reply.parentID)!.push(...sync().session.parts(reply.id))
      }
    }
    return mergeWebDiffs(turn.flatMap(user =>
      user.summary?.diffs?.length ? user.summary.diffs : webTurnDiffs(parts.get(user.id) ?? []),
    ), sdk().directory)
  })
  const historicalReviewTurn = () => !!selectedReviewTurn() && selectedReviewTurn()?.messageID !== latestTurn()[0]?.id
  const nogit = createMemo(() => {
    const project = sync().project
    if (isWebInterface(platform)) {
      const directoryVcs = sync().data.projectVcs
      if (directoryVcs !== undefined) return directoryVcs !== "git"
      if (!project && !sync().data.vcs?.branch)
        return info()?.projectID === "global" || sync().data.project === "global"
    }
    return !!project && project.vcs !== "git"
  })
  const reviewMode = () => {
    const saved = view().review.mode()
    if (!isWebInterface(platform) || !nogit()) return saved ?? "git"
    if (saved === "session" || saved === "turn") return saved
    return selectedReviewTurn() || turnDiffs().length ? "turn" : "session"
  }
  const changesOptions = createMemo<ChangeMode[]>(() => {
    if (isWebInterface(platform)) return nogit() ? ["turn", "session"] : ["turn", "session", "git", "branch"]
    const list: ChangeMode[] = []
    const project = sync().project
    const vcs = sync().data.vcs
    if (project?.vcs === "git") list.push("git")
    if (project?.vcs === "git" && vcs?.branch && vcs?.default_branch && vcs.branch !== vcs.default_branch) {
      list.push("branch")
    }
    list.push("turn")
    return list
  })
  const mobileChanges = createMemo(() => directoryReady() && !isDesktop() && store.mobileTab === "changes")
  const wantsReview = createMemo(
    () =>
      directoryReady() &&
      (isDesktop()
        ? desktopFileTreeOpen() || (desktopReviewOpen() && activeTab() === "review")
        : store.mobileTab === "changes"),
  )
  createComputed(() => {
    if (!isWebInterface(platform) || !directoryReady() || reviewMode() !== "turn" || selectedReviewTurn()) return
    if (isDesktop() ? !desktopReviewOpen() || activeTab() !== "review" : !mobileChanges()) return
    const turn = latestTurn()[0]
    if (!turn) return
    // A promoted steer is a new user turn, not a request to replace the diff being read.
    setReviewTurn({ owner: sessionKey(), messageID: turn.id, diffs: turnDiffs() })
  })
  const vcsMode = createMemo<VcsMode | undefined>(() => {
    const mode = reviewMode()
    if (mode === "git" || mode === "branch") return mode
  })
  const vcsKey = createMemo(
    () =>
      [
        "session-vcs",
        sdk().scope,
        sdk().directory,
        sync().data.vcs?.branch ?? "",
        sync().data.vcs?.default_branch ?? "",
      ] as const,
  )
  const vcsQuery = createQuery(() => {
    const mode = vcsMode()
    const enabled = directoryReady() && wantsReview() && sync().project?.vcs === "git"

    return {
      queryKey: [...vcsKey(), mode] as const,
      enabled,
      queryFn: mode
        ? async ({ signal }) => list((await sdk().client.vcs.diff({ mode }, { signal, throwOnError: true })).data)
        : skipToken,
    }
  })
  const projectChanges = createQuery(() => ({
    queryKey: [...vcsKey(), "git"] as const,
    enabled: ui.cardChanges && directoryReady() && sync().project?.vcs === "git",
    queryFn: async ({ signal }) =>
      list((await sdk().client.vcs.diff({ mode: "git" }, { signal, throwOnError: true })).data),
    staleTime: 15000,
  }))
  const wantSessionChanges = () =>
    isWebInterface(platform) &&
    directoryReady() &&
    ((ui.cardChanges && (sync().project?.vcs !== "git" || (projectChanges.isSuccess && !projectChanges.data.length))) ||
      (wantsReview() && reviewMode() === "session"))
  const sessionChanges = createWebSessionChanges({
    sdk,
    id: () => params.id,
    info,
    enabled: wantSessionChanges,
    loadArchive: () =>
      isWebInterface(platform) &&
      wantsReview() &&
      reviewMode() === "session" &&
      historyMore() &&
      !diffs().length &&
      !info()?.summary?.diffs?.length,
    messages,
    parts: (id) => sync().session.parts(id),
    snapshot: () => (diffs().length ? diffs() : (info()?.summary?.diffs ?? [])),
  })
  const cardMode = () =>
    sync().project?.vcs !== "git" ||
    (projectChanges.isSuccess && !projectChanges.data.length && (sessionChanges.files().length || historyMore()))
      ? "session"
      : "git"
  const refreshVcs = debounce(() => void queryClient.invalidateQueries({ queryKey: vcsKey() }), 100)
  const reviewDiffs = () => {
    if (reviewMode() === "git" || reviewMode() === "branch")
      // avoids suspense
      return vcsQuery.isFetched ? (vcsQuery.data ?? []) : []
    return reviewMode() === "session" ? sessionChanges.files() : selectedTurnDiffs()
  }
  const activeReviewFile = () => {
    const diffs = reviewDiffs()
    const selected = reviewFile()
    if (selected && diffs.some((diff) => diff.file === selected)) return selected
    return diffs[0]?.file
  }
  const reviewCount = () => reviewDiffs().length
  const hasReview = () => reviewCount() > 0
  const reviewReady = () => {
    if (reviewMode() === "session")
      return messagesReady() && (sessionChanges.files().length > 0 || !sessionChanges.archive.isFetching)
    if (nogit()) return true
    if (reviewMode() === "git" || reviewMode() === "branch") return !vcsQuery.isPending
    return true
  }
  const loadReviewDiff = async (file: string, version?: number): Promise<VcsFileDiff | undefined> => {
    const mode = vcsMode()
    if (!mode) return
    const root = reviewRootDirectory(sync().project?.worktree ?? sdk().directory)
    const directory = reviewDiffDirectory(root, file)
    const source = reviewDiffs().find((diff) => diff.file === file)
    const valid = (diff: VcsFileDiff | undefined) => {
      if (!diff || !source) return
      if (diff.additions !== source.additions || diff.deletions !== source.deletions) return
      if (reviewDiffNeedsLoad(diff)) return
      return diff
    }
    const request = (scope: string, context?: number) => {
      const queryKey = [serverSDK().scope, ...vcsKey(), mode, "directory", scope, context, version] as const
      return queryClient
        .fetchQuery({
          queryKey,
          staleTime: Number.POSITIVE_INFINITY,
          retry: 2,
          queryFn: () =>
            sdk()
              .client.vcs.diff({ mode, directory: scope, context })
              .then((result) => result.data ?? []),
        })
        .then((diffs) => {
          const diff = valid(diffs.find((diff) => diff.file === file))
          // An incomplete read is not a permanent result for this revision.
          // Otherwise Retry would keep returning the same cached empty patch.
          if (!diff) queryClient.removeQueries({ queryKey, exact: true })
          return diff
        })
    }

    if (directory !== root) {
      try {
        const scoped = await request(directory)
        if (scoped) return scoped
      } catch (error) {
        console.debug("[session-review] failed to load scoped vcs diff", { mode, file, directory, error })
      }
    }
    try {
      const bounded = await request(root, 3)
      if (bounded) return bounded
    } catch (error) {
      console.debug("[session-review] failed to load bounded vcs diff", { mode, file, root, error })
    }
  }

  const newSessionWorktree = createMemo(() => {
    if (store.newSessionWorktree === "create") return "create"
    const project = sync().project
    if (project && sdk().directory !== project.worktree) return sdk().directory
    return "main"
  })

  const setActiveMessage = (message: UserMessage | undefined) => {
    messageMark = scrollMark
    setStore("messageId", message?.id)
  }

  const anchor = (id: string) => `message-${id}`

  const cursor = () => {
    const root = scroller
    if (!root) return store.messageId

    const box = root.getBoundingClientRect()
    const line = box.top + 100
    const list = [...root.querySelectorAll<HTMLElement>("[data-message-id]")]
      .map((el) => {
        const id = el.dataset.messageId
        if (!id) return

        const rect = el.getBoundingClientRect()
        return { id, top: rect.top, bottom: rect.bottom }
      })
      .filter((item): item is { id: string; top: number; bottom: number } => !!item)

    const shown = list.filter((item) => item.bottom > box.top && item.top < box.bottom)
    const hit = shown.find((item) => item.top <= line && item.bottom >= line)
    if (hit) return hit.id

    const near = [...shown].sort((a, b) => {
      const da = Math.abs(a.top - line)
      const db = Math.abs(b.top - line)
      if (da !== db) return da - db
      return a.top - b.top
    })[0]
    if (near) return near.id

    return list.filter((item) => item.top <= line).at(-1)?.id ?? list[0]?.id ?? store.messageId
  }

  function navigateMessageByOffset(offset: number) {
    const msgs = visibleUserMessages()
    if (msgs.length === 0) return

    const current = store.messageId && messageMark === scrollMark ? store.messageId : cursor()
    const base = current ? msgs.findIndex((m) => m.id === current) : msgs.length
    const currentIndex = base === -1 ? msgs.length : base
    const targetIndex = currentIndex + offset
    if (targetIndex < 0 || targetIndex > msgs.length) return

    if (targetIndex === msgs.length) {
      resumeScroll()
      return
    }

    autoScroll.pause()
    scrollToMessage(msgs[targetIndex], "auto")
  }

  function upsert(next: Project) {
    const list = serverSync().data.project
    sync().set("project", next.id)
    const idx = list.findIndex((item) => item.id === next.id)
    if (idx >= 0) {
      serverSync().set(
        "project",
        list.map((item, i) => (i === idx ? { ...item, ...next } : item)),
      )
      return
    }
    const at = list.findIndex((item) => item.id > next.id)
    if (at >= 0) {
      serverSync().set("project", [...list.slice(0, at), next, ...list.slice(at)])
      return
    }
    serverSync().set("project", [...list, next])
  }

  const gitMutation = useMutation(() => ({
    mutationFn: () => sdk().client.project.initGit(),
    onSuccess: (x) => {
      if (!x.data) return
      upsert(x.data)
    },
    onError: (err) => {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(err, language.t),
      })
    },
  }))

  function initGit() {
    if (gitMutation.isPending) return
    gitMutation.mutate()
  }

  let inputRef!: HTMLDivElement
  let promptDock: HTMLDivElement | undefined
  let dockHeight = 0
  let scroller: HTMLDivElement | undefined
  const [timelineContent, setTimelineContent] = createSignal<HTMLDivElement>()
  let timelineControls: TimelineControls | undefined
  const scrollToEnd = () => timelineControls?.end()
  let scrollMark = 0
  let messageMark = 0

  const scrollGestureWindowMs = 250
  let lastScrollGesture = 0

  const markScrollGesture = (target?: EventTarget | null) => {
    const root = scroller
    if (!root) return

    const el = target instanceof Element ? target : undefined
    const nested = el?.closest("[data-scrollable]")
    if (nested && nested !== root) return

    lastScrollGesture = Date.now()
  }

  const hasScrollGesture = () => Date.now() - lastScrollGesture < scrollGestureWindowMs

  createEffect(
    on(
      () => {
        const id = params.id
        const active = !!id && (sync().data.session_working(id) || composer.blocked())
        return { scope: sdk().scope, dir: sdk().directory, id, active }
      },
      ({ scope, dir, id, active }, previous) => {
        // The first render may already be busy. A retry within that same turn
        // must not schedule another read or cancel the pending first one.
        if (active && previous?.active && previous.scope === scope && previous.dir === dir && previous.id === id) return
        if (todoFrame !== undefined) cancelAnimationFrame(todoFrame)
        if (todoTimer !== undefined) window.clearTimeout(todoTimer)
        todoFrame = undefined
        todoTimer = undefined
        if (!id || !active) return
        const cached = untrack(() => sync().data.todo[id] !== undefined)

        todoFrame = requestAnimationFrame(() => {
          todoFrame = undefined
          todoTimer = window.setTimeout(() => {
            todoTimer = undefined
            if (sdk().scope !== scope || sdk().directory !== dir || params.id !== id) return
            untrack(() => {
              void sync().session.todo(id, cached ? { force: true } : undefined)
            })
          }, 0)
        })
      },
    ),
  )

  createEffect(
    on(
      () => visibleUserMessages().at(-1)?.id,
      (lastId, prevLastId) => {
        if (lastId && prevLastId && lastId > prevLastId) {
          setStore("messageId", undefined)
        }
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      sessionKey,
      () => {
        setStore(sessionViewState())
        setUi("pendingMessage", undefined)
      },
      { defer: true },
    ),
  )

  const stopVcs = sdk().event.listen((evt) => {
    if (evt.details.type !== "file.watcher.updated") return
    const props =
      typeof evt.details.properties === "object" && evt.details.properties
        ? (evt.details.properties as Record<string, unknown>)
        : undefined
    const file = typeof props?.file === "string" ? props.file : undefined
    if (!file || file.startsWith(".git/")) return
    refreshVcs()
  })
  onCleanup(stopVcs)

  createEffect(
    on(
      () => sdk().directory,
      (dir) => {
        if (!dir) return
        setStore("newSessionWorktree", "main")
      },
      { defer: true },
    ),
  )

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview = input.preview ?? selectionPreview(input.file, selection)
    const saved = comments.add({
      file: input.file,
      selection: input.selection,
      comment: input.comment,
    })
    prompt.context.add({
      type: "file",
      path: input.file,
      selection,
      comment: input.comment,
      commentID: saved.id,
      commentOrigin: input.origin,
      preview,
    })
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    prompt.context.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(input.preview ? { preview: input.preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    prompt.context.removeComment(input.file, input.id)
  }

  const reviewCommentActions = createMemo(() => ({
    moreLabel: language.t("common.moreOptions"),
    editLabel: language.t("common.edit"),
    deleteLabel: language.t("common.delete"),
    saveLabel: language.t("common.save"),
  }))

  const isEditableTarget = (target: EventTarget | null | undefined) => {
    if (!(target instanceof HTMLElement)) return false
    return /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.isContentEditable
  }

  const deepActiveElement = () => {
    let current: Element | null = document.activeElement
    while (current instanceof HTMLElement && current.shadowRoot?.activeElement) {
      current = current.shadowRoot.activeElement
    }
    return current instanceof HTMLElement ? current : undefined
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    const path = event.composedPath()
    const target = path.find((item): item is HTMLElement => item instanceof HTMLElement)
    const activeElement = deepActiveElement()

    const protectedTarget = path.some(
      (item) => item instanceof HTMLElement && item.closest("[data-prevent-autofocus]") !== null,
    )
    if (protectedTarget || isEditableTarget(target)) return

    if (activeElement) {
      const isProtected = activeElement.closest("[data-prevent-autofocus]")
      const isInput = isEditableTarget(activeElement)
      if (isProtected || isInput) return
    }
    if (dialog.active) return

    if (activeElement === inputRef) {
      if (event.key === "Escape") inputRef?.blur()
      return
    }

    const key = scrollKey(event)
    if (key) {
      if (!scroller || !isScrollKeyTarget(target ?? null, key)) return
      if (scrollKeyOwner(scroller, target ?? null, key) !== scroller) return
      markScrollGesture(scroller)
      return
    }

    if (event.key.length === 1 && event.key !== "Unidentified" && !(event.ctrlKey || event.metaKey)) {
      if (composer.blocked() || isChildSession()) return
      inputRef?.focus()
    }
  }

  createEffect(() => {
    if (!layout.ready()) return
    if (sync().status !== "complete") return
    if (!sync().project) return
    const list = changesOptions()
    const mode = reviewMode()
    if (list.includes(mode)) return
    const next = list[0]
    if (!next) return
    view().review.setMode(next)
  })

  createEffect(
    on(
      () => sync().data.session_status[params.id ?? ""]?.type,
      (next, prev) => {
        if (next !== "idle" || prev === undefined || prev === "idle") return
        refreshVcs()
      },
      { defer: true },
    ),
  )

  const fileTreeTab = () => layout.fileTree.tab()
  const setFileTreeTab = (value: "changes" | "all") => layout.fileTree.setTab(value)

  const [tree, setTree] = createStore({
    reviewScroll: undefined as HTMLDivElement | undefined,
    pendingDiff: undefined as string | undefined,
  })

  createEffect(
    on(
      sessionKey,
      () => {
        setTree({
          reviewScroll: undefined,
          pendingDiff: undefined,
        })
      },
      { defer: true },
    ),
  )

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    setFileTreeTab("all")
  }

  const focusInput = () => {
    if (isChildSession()) return
    inputRef?.focus()
  }

  const DirectoryCommands = () => {
    useComposerCommands({
      onOpenWorkflows: () => {
        setUi("subagentsKind", "workflows")
        openSubagents(true)
      },
    })
    return null
  }
  const ModelCommands = () => {
    useComposerModelCommands()
    return null
  }
  useSessionCommands({
    navigateMessageByOffset,
    setActiveMessage,
    focusInput,
    review: reviewTab,
    workbenchTerminals: webTerminalTabs,
    fileBrowser: () => newSessionDesign() && isDesktop() && !!params.id,
  })

  const openReviewFile = createOpenReviewFile({
    showAllFiles,
    tabForPath: file.tab,
    openTab: tabs().open,
    setActive: tabs().setActive,
    loadFile: file.load,
  })

  const changesLabel = (option: ChangeMode) => {
    if (option === "session") return language.t("web.review.mode.session")
    if (option === "git") return language.t("ui.sessionReview.title.git")
    if (option === "branch") return language.t("ui.sessionReview.title.branch")
    return historicalReviewTurn()
      ? language.t("web.review.mode.selectedTurn")
      : language.t("ui.sessionReview.title.lastTurn")
  }

  const changesTitle = () => {
    if (!canReview()) {
      return null
    }

    return (
      <Select
        options={changesOptions()}
        current={reviewMode()}
        label={changesLabel}
        onSelect={(option) => option && selectReviewMode(option)}
        variant="ghost"
        size="small"
        valueClass="text-14-medium"
      />
    )
  }

  const changesTitleV2 = () => {
    if (!canReview()) {
      return null
    }

    return (
      <SelectV2
        appearance="inline"
        options={changesOptions()}
        current={reviewMode()}
        label={changesLabel}
        placement="bottom-start"
        gutter={6}
        onSelect={(option) => option && selectReviewMode(option)}
      />
    )
  }

  const empty = (text: string) => (
    <div class="h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6">
      <div class="text-14-regular text-text-weak max-w-56">{text}</div>
    </div>
  )

  const createGit = (input: { emptyClass: string }) => (
    <div class={input.emptyClass}>
      <div class="flex flex-col gap-3">
        <div class="text-14-medium text-text-strong">{language.t("session.review.noVcs.createGit.title")}</div>
        <div class="text-14-regular text-text-base max-w-md" style={{ "line-height": "var(--line-height-normal)" }}>
          {language.t("session.review.noVcs.createGit.description")}
        </div>
      </div>
      <Button size="large" disabled={gitMutation.isPending} onClick={initGit}>
        {gitMutation.isPending
          ? language.t("session.review.noVcs.createGit.actionLoading")
          : language.t("session.review.noVcs.createGit.action")}
      </Button>
    </div>
  )

  const reviewEmptyText = createMemo(() => {
    if (reviewMode() === "git") return language.t("session.review.noUncommittedChanges")
    if (reviewMode() === "branch") return language.t("session.review.noBranchChanges")
    return language.t("session.review.noChanges")
  })

  const reviewEmpty = (input: { loadingClass: string; emptyClass: string }) => {
    if (reviewMode() === "git" || reviewMode() === "branch") {
      if (!reviewReady())
        return (
          <div class={input.loadingClass}>
            <WebLoading label={language.t("session.review.loadingChanges")} />
          </div>
        )
      return empty(reviewEmptyText())
    }

    if (reviewMode() === "turn") {
      if (!isWebInterface(platform) && nogit()) return createGit(input)
      return empty(reviewEmptyText())
    }

    return (
      <div class={input.emptyClass}>
        <div class="text-14-regular text-text-weak max-w-56">{reviewEmptyText()}</div>
      </div>
    )
  }

  const reviewEmptyV2 = () => {
    if (vcsMode() && vcsQuery.error) return <p role="alert">{formatServerError(vcsQuery.error, language.t)}</p>
    if ((reviewMode() === "git" || reviewMode() === "branch") && !reviewReady()) {
      return (
        <div class="px-6 py-4 text-text-weak">
          <WebLoading label={language.t("session.review.loadingChanges")} />
        </div>
      )
    }
    if (reviewMode() === "session" && sessionChanges.archive.error)
      return <p role="alert">{formatServerError(sessionChanges.archive.error, language.t)}</p>
    if (!isWebInterface(platform) && reviewMode() === "turn" && nogit()) {
      return <SessionReviewEmptyNoGitV2 pending={gitMutation.isPending} onInitGit={initGit} />
    }
    return <SessionReviewEmptyChangesV2 />
  }

  const reviewContent = (input: {
    diffStyle: DiffStyle
    onDiffStyleChange?: (style: DiffStyle) => void
    classes?: SessionReviewTabProps["classes"]
    loadingClass: string
    emptyClass: string
  }) => (
    <Show when={!store.deferRender}>
      <SessionReviewTab
        title={changesTitle()}
        empty={reviewEmpty(input)}
        diffs={reviewDiffs}
        view={view}
        diffStyle={input.diffStyle}
        onDiffStyleChange={input.onDiffStyleChange}
        onScrollRef={(el) => setTree("reviewScroll", el)}
        focusedFile={activeReviewFile()}
        onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
        onLineCommentUpdate={updateCommentInContext}
        onLineCommentDelete={removeCommentFromContext}
        lineCommentActions={reviewCommentActions()}
        commentMentions={{
          items: file.searchFilesAndDirectories,
        }}
        comments={comments.all()}
        focusedComment={comments.focus()}
        onFocusedCommentChange={comments.setFocus}
        onViewFile={openReviewFile}
        classes={input.classes}
      />
    </Show>
  )

  const reviewV2State = createReviewPanelV2State()

  // Getters defer reactive reads to the consuming scope. Eager reads here ran inside
  // the side panel's Show children and remounted the whole review panel on unrelated
  // updates such as session switches.
  const reviewPanelV2Props = () => ({
    get noGit() {
      return nogit()
    },
    get webScope() {
      if (nogit() || ui.webReviewOwner !== workspaceKey()) return
      return { mode: ui.webReviewMode, commit: ui.webReviewCommit }
    },
    onWebScopeChange: (mode: "unstaged" | "staged" | "commit" | undefined, commit: string) => {
      batch(() => {
        layout.setRepositoryReview(workspaceKey(), !!mode)
        setUi({ webReviewOwner: workspaceKey(), webReviewMode: mode, webReviewCommit: commit })
      })
    },
    get mode() {
      return reviewMode()
    },
    get selectedTurn() {
      return historicalReviewTurn()
    },
    onModeChange: selectReviewMode,
    onRefresh: () => {
      if (vcsMode()) return vcsQuery.refetch({ throwOnError: true })
      return serverSync().session.sync(params.id!, { force: true })
    },
    get title() {
      return changesTitleV2()
    },
    get empty() {
      return reviewEmptyV2()
    },
    diffs: reviewDiffs,
    diffsReady: reviewReady,
    get diffVersion() {
      return vcsQuery.dataUpdatedAt
    },
    loadDiff: loadReviewDiff,
    get activeFile() {
      return activeReviewFile()
    },
    onSelectFile: focusReviewDiff,
    onViewFile: openReviewFile,
    get diffStyle() {
      return layout.review.diffStyle()
    },
    onDiffStyleChange: layout.review.setDiffStyle,
    state: reviewV2State,
    onLineComment: (comment: SessionReviewLineComment) => addCommentToContext({ ...comment, origin: "review" }),
    onLineCommentUpdate: updateCommentInContext,
    onLineCommentDelete: removeCommentFromContext,
    get lineCommentActions() {
      return reviewCommentActions()
    },
    get comments() {
      return comments.all()
    },
    get focusedComment() {
      return comments.focus()
    },
    onFocusedCommentChange: (focus: { file: string; id: string } | null) => {
      // The preview clears the focus once it has opened the comment; persist the
      // focused file as the active selection so the preview stays on it. Skip
      // files outside the current diff set (their focus is cleared unhandled).
      if (!focus) {
        const current = comments.focus()
        if (current && reviewDiffs().some((diff) => diff.file === current.file)) focusReviewDiff(current.file)
      }
      comments.setFocus(focus)
    },
  })

  // Latch: defer only the first diff render off the mount critical path. This Page
  // stays mounted across same-workspace session tab switches, so gating on every
  // deferRender flip tore down and remounted the whole review pane on tab switch.
  const reviewPanelV2Rendered = createMemo<boolean>((prev) => prev || !store.deferRender, false)

  const reviewPanelV2 = () => (
    <div class="flex flex-col h-full overflow-hidden bg-background-stronger contain-strict">
      <Show when={reviewPanelV2Rendered()}>
        <ReviewPanelV2 {...reviewPanelV2Props()} />
      </Show>
    </div>
  )

  const reviewPanel = () => (
    <div
      classList={{
        "flex flex-col h-full overflow-hidden contain-strict": true,
        "bg-v2-background-bg-base": settings.general.newLayoutDesigns(),
        "bg-background-stronger": !settings.general.newLayoutDesigns(),
      }}
    >
      <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
        {reviewContent({
          diffStyle: layout.review.diffStyle(),
          onDiffStyleChange: layout.review.setDiffStyle,
          loadingClass: "px-6 py-4 text-text-weak",
          emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
        })}
      </div>
    </div>
  )

  createEffect(
    on(
      activeFileTab,
      (active) => {
        if (!active) return
        if (fileTreeTab() !== "changes") return
        showAllFiles()
      },
      { defer: true },
    ),
  )

  const reviewDiffId = (path: string) => {
    const sum = checksum(path)
    if (!sum) return
    return `session-review-diff-${sum}`
  }

  const reviewDiffTop = (path: string) => {
    const root = tree.reviewScroll
    if (!root) return

    const id = reviewDiffId(path)
    if (!id) return

    const el = document.getElementById(id)
    if (!(el instanceof HTMLElement)) return
    if (!root.contains(el)) return

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    return a.top - b.top + root.scrollTop
  }

  const scrollToReviewDiff = (path: string) => {
    const root = tree.reviewScroll
    if (!root) return false

    const top = reviewDiffTop(path)
    if (top === undefined) return false

    view().setScroll("review", { x: root.scrollLeft, y: top })
    root.scrollTo({ top, behavior: "auto" })
    return true
  }

  const focusReviewDiff = (path: string) => {
    openReviewPanel()
    view().review.openPath(path)
    view().review.setFile(path)
    setTree("pendingDiff", path)
  }

  createEffect(() => {
    const pending = tree.pendingDiff
    if (!pending) return
    if (!tree.reviewScroll) return
    if (!reviewReady()) return

    const attempt = (count: number) => {
      if (tree.pendingDiff !== pending) return
      if (count > 60) {
        setTree("pendingDiff", undefined)
        return
      }

      const root = tree.reviewScroll
      if (!root) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (!scrollToReviewDiff(pending)) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      const top = reviewDiffTop(pending)
      if (top === undefined) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (Math.abs(root.scrollTop - top) <= 1) {
        setTree("pendingDiff", undefined)
        return
      }

      requestAnimationFrame(() => attempt(count + 1))
    }

    requestAnimationFrame(() => attempt(0))
  })

  createEffect(() => {
    const id = params.id
    if (!id) return

    if (!wantsReview()) return
    if (sync().data.session_diff[id] !== undefined) return
    if (sync().status === "loading") return

    void sync().session.diff(id)
  })

  createEffect(
    on(
      () => [sessionKey(), wantsReview()] as const,
      ([key, wants]) => {
        if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
        if (diffTimer !== undefined) window.clearTimeout(diffTimer)
        diffFrame = undefined
        diffTimer = undefined
        if (!wants) return

        const id = params.id
        if (!id) return
        if (!untrack(() => sync().data.session_diff[id] !== undefined)) return

        diffFrame = requestAnimationFrame(() => {
          diffFrame = undefined
          diffTimer = window.setTimeout(() => {
            diffTimer = undefined
            if (sessionKey() !== key) return
            void sync().session.diff(id, { force: true })
          }, 0)
        })
      },
      { defer: true },
    ),
  )

  let treeDir: string | undefined
  createEffect(() => {
    const dir = sdk().directory
    if (!isDesktop()) return
    if (!directoryReady() || !layout.fileTree.opened()) return
    if (sync().status === "loading") return

    fileTreeTab()
    const refresh = treeDir !== dir
    treeDir = dir
    void (refresh ? file.tree.refresh("") : file.tree.list(""))
  })

  createEffect(
    on(
      () => sdk().directory,
      () => {
        const tab = activeFileTab()
        if (!tab) return
        const path = file.pathFromTab(tab)
        if (!path) return
        void file.load(path, { force: true })
      },
      { defer: true },
    ),
  )

  const historyViewport = (el: HTMLElement) => timelineControls?.viewport(el)
  const autoScroll = createAutoScroll({
    working: () => true,
    overflowAnchor: "none",
    scrollRange: (el) => historyViewport?.(el)?.scrollRange,
    // Trackpads can stop just a few pixels above the end. Following from
    // there would pull the reader down on the next row measurement or token.
    bottomThreshold: isWebInterface(platform) ? 1 : undefined,
  })
  createEffect(
    on(
      () => params.id,
      (id, previous) => {
        if (isWebInterface(platform) && settings.general.newLayoutDesigns()) return
        if (!id || !previous || id === previous) return
        if (location.hash || store.messageId || ui.pendingMessage) return
        autoScroll.resume()
      },
    ),
  )

  let scrollStateFrame: number | undefined
  let scrollStateTimer: number | undefined
  let scrollStateTarget: HTMLDivElement | undefined
  let fillFrame: number | undefined

  const jumpThreshold = (el: HTMLDivElement) =>
    isWebInterface(platform) && settings.general.newLayoutDesigns() ? 300 : Math.max(400, el.clientHeight)

  const updateScrollState = (el: HTMLDivElement) => {
    const viewport = historyViewport?.(el)
    const max = viewport?.scrollRange ?? (el.scrollHeight - el.clientHeight)
    const distance = max - (viewport?.offset ?? el.scrollTop)
    const overflow = max > 1
    const bottom = !overflow || distance <= 2
    const jump = overflow && distance > jumpThreshold(el)

    if (ui.scroll.overflow === overflow && ui.scroll.bottom === bottom && ui.scroll.jump === jump) return
    setUi("scroll", { overflow, bottom, jump })
  }

  const scheduleScrollState = (el: HTMLDivElement) => {
    scrollStateTarget = el
    if (scrollStateFrame !== undefined || scrollStateTimer !== undefined) return

    scrollStateFrame = requestAnimationFrame(() => {
      scrollStateFrame = undefined
      // Virtual rows write their layout in animation frames. Read scroll sizes
      // after that frame paints instead of forcing a second layout before paint.
      scrollStateTimer = window.setTimeout(() => {
        scrollStateTimer = undefined
        const target = scrollStateTarget
        scrollStateTarget = undefined
        if (!target?.isConnected) return
        updateScrollState(target)
      }, 0)
    })
  }

  const resumeScroll = () => {
    setStore("messageId", undefined)
    autoScroll.resume()
    scrollToEnd()
    clearMessageHash()

    const el = scroller
    if (el) scheduleScrollState(el)
  }

  // When the user returns to the bottom, treat the active message as "latest".
  createEffect(
    on(
      autoScroll.userScrolled,
      (scrolled) => {
        if (scrolled) return
        setStore("messageId", undefined)
        clearMessageHash()
      },
      { defer: true },
    ),
  )

  let fill = () => {}

  const bindViewport = (el: HTMLDivElement, controls: TimelineControls | undefined) => {
    if (!controls && el !== scroller) return
    if (controls && (!el.isConnected || (panelRow && !panelRow.contains(el)) || el === scroller)) return
    timelineControls = controls
    scroller = controls ? el : undefined
    setTimelineContent(controls?.content)
    if (controls) lastScrollGesture = 0
    autoScroll.scrollRef(scroller, controls?.initiallyPaused)
    if (!controls) return
    scheduleScrollState(el)
    fill()
  }

  const markUserScroll = () => {
    scrollMark += 1
  }

  // The virtual timeline commits its extent and follow position together.
  // The native layout still follows content through the generic observer.
  const nativeContent = () => isWebInterface(platform) && settings.general.newLayoutDesigns() ? undefined : timelineContent()
  createEffect(() => autoScroll.contentRef(nativeContent()))
  const contentResized = () => {
    if (scroller) scheduleScrollState(scroller)
    fill()
  }
  createResizeObserver(nativeContent, contentResized)

  const historyRequests = new Set<string>()
  let historyContinuationFrame: number | undefined
  let tailAttempt: { session: string; cursor?: string } | undefined
  const loadOlder = async (count?: HistoryPageSize) => {
    const owner = sessionOwnership.capture()
    const id = params.id
    if (!id || historyLoading() || historyRequests.has(owner.key)) return
    historyRequests.add(owner.key)
    const before = sync().session.history.cursor(id)
    try {
      await timeline.history.loadOlder({
        count,
        before: () => owner.run(() => timelineControls?.capture()),
        after: (done) => owner.run(() => timelineControls?.restore(done)),
      })
    } finally {
      historyRequests.delete(owner.key)
    }
    // A page containing only hidden records can advance without adding a row.
    if (!owner.current() || sync().session.history.cursor(id) === before) return
    // onHistoryScroll checks the current position on the next frame. Reading scrollTop here
    // synchronously lays out all the newly inserted rows before their sizes are delivered.
    if (!autoScroll.userScrolled() || !scroller || !historyMore()) return
    if (historyContinuationFrame !== undefined) cancelAnimationFrame(historyContinuationFrame)
    historyContinuationFrame = requestAnimationFrame(() => {
      historyContinuationFrame = undefined
      owner.run(onHistoryScroll)
    })
  }
  const onHistoryScroll = (manual = false, towardHistory = false, top?: number) => {
    const el = scroller
    if (!el || !historyMore()) return
    if (historyRequests.has(sessionOwnership.key()) || historyLoading() || (!manual && !autoScroll.userScrolled())) return
    const web = isWebInterface(platform)
    const viewport = historyViewport?.(el)
    const distance = web && towardHistory && !manual ? historyPrefetchDistance(viewport?.height ?? el.clientHeight) : historyLoadDistance
    if ((top ?? viewport?.offset ?? el.scrollTop) >= distance) return
    void loadOlder(web && params.id
      ? scrollHistoryPageSize(sync().session.history.cursor(params.id), viewport, hasScrollGesture())
      : undefined)
  }

  onCleanup(() => {
    if (historyContinuationFrame !== undefined) cancelAnimationFrame(historyContinuationFrame)
  })

  fill = () => {
    if (fillFrame !== undefined) return

    fillFrame = requestAnimationFrame(() => {
      fillFrame = undefined

      if (!params.id || !messagesReady()) return
      if (historyLoading()) return

      const el = scroller
      if (!el) return
      const viewport = historyViewport?.(el)
      const height = viewport?.height ?? el.clientHeight
      if (!height) return
      const web = isWebInterface(platform)
      if (sync().session.history.partialTurn(params.id) && historyMore()) {
        // Hydrate the skipped provider steps through the same anchored path as
        // wheel pagination, even when the recent answer already fills the view.
        const session = sessionOwnership.key()
        const cursor = sync().session.history.cursor(params.id)
        if (tailAttempt?.session === session && tailAttempt.cursor === cursor) return
        tailAttempt = { session, cursor }
        void loadOlder("previous-turn").catch(() => {})
        return
      }
      tailAttempt = undefined
      // A complete last reply can fill the screen while leaving the first
      // upward wheel step at an unloaded boundary. Warm one screen above it.
      const contentHeight = viewport?.contentHeight ?? el.scrollHeight - Number(el.closest<HTMLElement>("[data-history-space]")?.dataset.historySpace ?? 0)
      // A wheel gesture can precede the first history response. If there is no
      // scrollable content yet, it cannot trigger a subsequent scroll event.
      const underfilled = contentHeight <= height + 1
      // A reopen can start at an automatic receipt. Resolve its owning request
      // after first paint before presenting a file count or offering an undo.
      if (web && historyMore() && visibleUserMessages().length && visibleUserMessages().every(
        message => webTaskNotification(message, sync().session.parts(message.id)),
      )) {
        void loadOlder(16)
        return
      }
      if (autoScroll.userScrolled() && !(web && underfilled)) return
      if (contentHeight > height * (web ? 2 : 1) + 1) return
      if (!historyMore()) return
      void loadOlder(web ? (underfilled ? "previous-turn" : 8) : undefined)
    })
  }

  createEffect(
    on(
      () =>
        [
          params.id,
          messagesReady(),
          historyMore(),
          historyLoading(),
          autoScroll.userScrolled(),
          visibleUserMessages().length,
        ] as const,
      ([id, ready, more, loading]) => {
        if (!id || !ready || loading) return
        if (!more) return
        fill()
      },
      { defer: true },
    ),
  )

  const draft = (id: string, parts = sync().session.parts(id)) =>
    extractPromptFromParts(parts, {
      directory: sdk().directory,
      attachmentName: language.t("common.attachment"),
    })

  const line = (id: string, parts = sync().session.parts(id)) => {
    const text = draft(id, parts)
      .map((part) => (part.type === "image" ? `[image:${part.filename}]` : part.content))
      .join("")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text
    return `[${language.t("common.attachment")}]`
  }

  const fail = (err: unknown) => {
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: formatServerError(err, language.t),
    })
  }

  const merge = (next: NonNullable<ReturnType<typeof info>>, target = sync()) => target.session.remember(next)

  const roll = (sessionID: string, next: NonNullable<ReturnType<typeof info>>["revert"], target = sync()) => {
    const session = target.session.get(sessionID)
    if (!session) return
    const revert =
      isWebInterface(platform) && next && !next.messageIDs
        ? {
            ...next,
            boundary: "before" as const,
            messageIDs: [...revertedMessageIDs(target.data.message[sessionID] ?? [], next)],
          }
        : next
    target.session.remember({ ...session, revert })
  }

  const busy = (sessionID: string) => sync().data.session_working(sessionID)

  const queuedFollowups = createMemo(() => {
    const id = params.id
    if (!id) return emptyFollowups
    return followup.items[id] ?? emptyFollowups
  })

  const [sendingRows, setSendingRows] = createStore<Record<string, string[] | undefined>>({})
  const followupBusy = (sessionID: string, id?: string) =>
    id ? !!sendingRows[sessionID]?.includes(id) : !!sendingRows[sessionID]?.length
  const reserveFollowup = (sessionID: string, id: string) => {
    setSendingRows(sessionID, rows => [...(rows ?? []), id])
    return () => setSendingRows(sessionID, rows => rows && rows.length > 1 ? rows.filter(row => row !== id) : undefined)
  }
  // Both Enter and the dock persist the original ID before posting. Store
  // click order here, never reorder bubbles when receipts arrive out of order.
  const stageSteer: StageSteer = item => {
    const done = batch(() => {
      const release = reserveFollowup(item.sessionID, item.id)
      setFollowup("items", item.sessionID, items => [
        ...(items ?? []).filter(entry => entry.id !== item.id),
        { ...item, steerRequested: true },
      ])
      if (params.id === item.sessionID && !autoScroll.userScrolled()) resumeScroll()
      return release
    })
    const onCursor = (seq: number) => setFollowup("items", item.sessionID, items =>
      items?.map(entry => entry.id === item.id && !entry.sentAfter ? { ...entry, sentAfter: seq } : entry),
    )
    return {
      done,
      onCursor,
      onAdmitted: receipt => {
        if (receipt.cancelledSeq === undefined) return onCursor(receipt.admittedSeq ?? 0)
        setFollowup("items", item.sessionID, items => items?.filter(entry => entry.id !== item.id))
      },
    }
  }
  const [recoveringSteers, setRecoveringSteers] = createSignal<string[]>([])
  const pendingSteers = createMemo(() => queuedFollowups().filter(item =>
    item.sentAfter !== undefined || recoveringSteers().includes(item.id) ||
    (item.steerRequested && followupBusy(item.sessionID, item.id)),
  ))
  // Admission replaces the store object. Keep the same parts (including
  // attachment IDs) and creation time until the matching history event.
  const steerRows = createMemo<{ message: UserMessage; parts: Part[]; sent: boolean }[]>((previous) =>
    pendingSteers().map(item => {
      const sent = item.sentAfter !== undefined
      const row = previous?.find(row => row.message.id === item.id && row.message.sessionID === item.sessionID)
      if (row) return row.sent === sent ? row : { ...row, sent }
      const draft = prepareFollowup(item, item.id)
      return { message: draft.message, parts: draft.optimisticParts, sent }
    }),
  )

  const editingFollowup = createMemo(() => {
    const id = params.id
    if (!id) return
    return followup.edit[id]
  })

  const followupMutation = useMutation(() => ({
    mutationFn: async (input: { sessionID: string; id: string; manual?: boolean; stops?: number; steer?: ReturnType<StageSteer> }) => {
      if (!chatReady()) return
      const owner = sessionOwnership.capture()
      const item = (followup.items[input.sessionID] ?? []).find((entry) => entry.id === input.id)
      if (!item || item.sentAfter !== undefined) return

      if (isWebInterface(platform)) {
        const saved = await permission.waitForMode(item.sessionID, item.sessionDirectory).then(
          () => true,
          (err) => {
            setFollowup("failed", input.sessionID, input.id)
            fail(err)
            return false
          },
        )
        if (!saved || !owner.current() || !chatReady()) return
        if (input.stops !== undefined && webSessionRuntime(sdk().client, sdk().scope).stopped(input.sessionID) !== input.stops) return
      }

      setFollowup("failed", input.sessionID, undefined)

      const ok = await sendFollowupDraft({
        client: sdk().client,
        sync: sync(),
        serverSync: serverSync(),
        draft: item,
        messageID: item.id,
        web: isWebInterface(platform)
          ? {
              scope: sdk().scope,
              system: permissionModeSystemPrompt(permission.mode(item.sessionID, item.sessionDirectory)),
              delivery: input.manual ? "steer" : "queue",
            }
          : undefined,
        optimisticBusy: item.sessionDirectory === sdk().directory && !busy(input.sessionID),
        onAdmitted: input.steer?.onAdmitted,
        onCursor: input.steer?.onCursor,
      }).catch((err) => {
        setFollowup("failed", input.sessionID, input.id)
        fail(err)
        return false
      })
      if (!ok) return

      // Keep the same message ID until the authoritative user event arrives.
      setFollowup("items", input.sessionID, items => (items ?? []).flatMap(entry => {
        if (entry.id !== input.id) return [entry]
        if (input.manual && isWebInterface(platform)) return [{ ...entry, sentAfter: entry.sentAfter ?? 0 }]
        return []
      }))
      if (input.manual) setFollowup("paused", input.sessionID, undefined)
    },
  }))

  const sendingFollowup = createMemo(() => {
    const id = params.id
    if (!id) return
    return sendingRows[id]
  })

  const queueEnabled = createMemo(() => {
    const id = params.id
    if (!id) return false
    return settings.general.followup() === "queue" && busy(id) && !composer.blocked() && !isChildSession()
  })

  const followupText = (item: FollowupDraft) => {
    const text = item.prompt
      .map((part) => {
        if (part.type === "image") return ""
        if (part.type === "file") return `[file:${part.path}]`
        if (part.type === "agent") return `@${part.name}`
        return part.content
      })
      .join("")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => !!line)

    if (text) return text
    return item.prompt.find((part) => part.type === "image")?.filename || language.t("common.attachment")
  }

  const queueFollowup = (draft: FollowupDraft) => {
    setFollowup("items", draft.sessionID, (items) => [
      ...(items ?? []),
      { id: Identifier.ascending("message"), ...draft },
    ])
    setFollowup("failed", draft.sessionID, undefined)
    setFollowup("paused", draft.sessionID, undefined)
  }

  const dockItems = createMemo(() => queuedFollowups().filter(item => !pendingSteers().some(entry => entry.id === item.id)))
  const followupDock = createMemo(
    mapArray(dockItems, (item) => {
      const image = item.prompt.find((part) => part.type === "image")
      return {
        id: item.id,
        text: followupText(item),
        thumbnail: image?.dataUrl.startsWith("data:image/") ? image.dataUrl : undefined,
      }
    }),
  )

  const sendFollowup = (sessionID: string, id: string, opts?: { manual?: boolean }) => {
    if (sync().session.get(sessionID)?.parentID) return Promise.resolve()
    const item = (followup.items[sessionID] ?? []).find((entry) => entry.id === id)
    if (!item || item.sentAfter !== undefined) return Promise.resolve()
    if (followupBusy(sessionID, opts?.manual ? id : undefined)) return Promise.resolve()

    const stops = opts?.manual && isWebInterface(platform)
      ? webSessionRuntime(sdk().client, sdk().scope).stopped(sessionID)
      : undefined
    const steer = stops !== undefined ? stageSteer(item) : undefined
    const release = steer?.done ?? reserveFollowup(sessionID, id)
    return followupMutation
      .mutateAsync({ sessionID, id, manual: opts?.manual, stops, steer })
      .finally(release)
  }

  const editFollowup = (id: string) => {
    const sessionID = params.id
    if (!sessionID) return
    if (followupBusy(sessionID, id)) return

    const item = queuedFollowups().find((entry) => entry.id === id)
    if (!item || item.sentAfter !== undefined) return

    setFollowup("items", sessionID, (items) => (items ?? []).filter((entry) => entry.id !== id))
    setFollowup("failed", sessionID, (value) => (value === id ? undefined : value))
    setFollowup("edit", sessionID, {
      id: item.id,
      prompt: item.prompt,
      context: item.context,
    })
  }

  const clearFollowupEdit = () => {
    const id = params.id
    if (!id) return
    setFollowup("edit", id, undefined)
  }

  const halt = (sessionID: string) => {
    if (!busy(sessionID)) return Promise.resolve()
    if (isWebInterface(platform)) return webSessionRuntime(sdk().client, sdk().scope).interrupt(sessionID)
    return sdk()
      .client.session.abort({ sessionID })
      .catch(() => {})
  }

  const revertMutation = useMutation(() => ({
    mutationFn: async (input: { sessionID: string; messageID: string }) => {
      const client = sdk().client
      const scope = sdk().scope
      const target = sync()
      const last = target.session.get(input.sessionID)?.revert
      const value = draft(input.messageID)
      await runPromptRollbackMutation({
        capturePrompt: prompt.capture,
        optimistic: (prompt) => {
          roll(input.sessionID, { messageID: input.messageID }, target)
          prompt.set(value)
        },
        request: async () => {
          if (!isWebInterface(platform)) return halt(input.sessionID).then(() => client.session.revert(input))
          const revert = await webSessionRuntime(client, scope).revert(input)
          const current = target.session.get(input.sessionID)
          return { data: current ? { ...current, revert } : undefined }
        },
        complete: (result) => {
          if (result.data) merge(result.data, target)
        },
        rollback: () => roll(input.sessionID, last, target),
        fail,
      })
    },
  }))

  const restoreMutation = useMutation(() => ({
    mutationFn: async (id: string) => {
      const sessionID = params.id
      if (!sessionID) return

      const client = sdk().client
      const scope = sdk().scope
      const target = sync()
      const last = target.session.get(sessionID)?.revert
      const next = isWebInterface(platform)
        ? nextRevertedUser(userMessages(), last, id)
        : userMessages().find((item) => item.id > id)

      await runPromptRollbackMutation({
        capturePrompt: prompt.capture,
        optimistic: (promptSession) => {
          roll(sessionID, next ? { messageID: next.id } : undefined, target)
          if (next) {
            promptSession.set(draft(next.id))
            return
          }
          promptSession.reset()
        },
        request: async () => {
          if (isWebInterface(platform)) {
            const revert = await webSessionRuntime(client, scope).revert({
              sessionID,
              messageID: next?.id,
              files: last?.restoreFiles ?? true,
            })
            const current = target.session.get(sessionID)
            return { data: current ? { ...current, revert } : undefined }
          }
          return !next
            ? halt(sessionID).then(() => client.session.unrevert({ sessionID }))
            : halt(sessionID).then(() => client.session.revert({ sessionID, messageID: next.id }))
        },
        complete: (result) => {
          if (result.data) merge(result.data, target)
        },
        rollback: () => roll(sessionID, last, target),
        fail,
      })
    },
  }))

  const reverting = createMemo(() => revertMutation.isPending || restoreMutation.isPending)
  const restoring = createMemo(() => (restoreMutation.isPending ? restoreMutation.variables : undefined))

  const revert = (input: { sessionID: string; messageID: string }) => {
    if (!directoryReady() || reverting()) return
    return revertMutation.mutateAsync(input)
  }

  const restore = (id: string) => {
    if (!directoryReady() || !params.id || reverting()) return
    return restoreMutation.mutateAsync(id)
  }

  const rolled = createMemo(() => {
    const id = revertMessageID()
    if (!id) return []
    const hidden = isWebInterface(platform) ? revertedMessageIDs(timeline.messages(), info()?.revert) : undefined
    return userMessages()
      .filter((item) => (hidden ? hidden.has(item.id) : item.id >= id))
      .map((item) => ({ id: item.id, text: line(item.id) }))
  })

  const actions = { revert }

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return

    const item = queuedFollowups().find(entry => entry.sentAfter === undefined && !entry.steerRequested)
    if (!item) return
    if (followupBusy(sessionID)) return
    if (followup.failed[sessionID] === item.id) return
    if (followup.paused[sessionID]) return
    if (isChildSession()) return
    if (composer.blocked() || !chatReady()) return
    if (busy(sessionID)) return

    void sendFollowup(sessionID, item.id)
  })

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return
    const visible = new Set(userMessages()
      .filter(message => !serverSync().session.optimistic.has(sessionID, message.id))
      .map(message => message.id))
    if (!queuedFollowups().some(item => visible.has(item.id))) return
    setFollowup("items", sessionID, items => items?.filter(item => !visible.has(item.id)))
  })

  createEffect(() => {
    const context = sdk()
    const stop = context.event.listen(({ details: event }) => {
      // Both HTTP attempts may have lost their replies. An admission which
      // arrives after the retry row was restored still owns that exact ID.
      if (event.type === "session.next.prompt.admitted") {
        const props = event.properties
        if (followupBusy(props.sessionID, props.messageID)) return
        const item = followup.items[props.sessionID]?.find(entry => entry.id === props.messageID)
        if (!item?.steerRequested || item.sentAfter !== undefined) return
        setFollowup("items", props.sessionID, rows => rows?.map(entry =>
          entry.id === props.messageID ? { ...entry, sentAfter: 0 } : entry,
        ))
        return
      }
      if (event.type !== "session.next.prompt.decided" || event.properties.decision !== "cancel") return
      setFollowup("items", event.properties.sessionID, items => items?.filter(item => item.id !== event.properties.messageID))
    })
    onCleanup(stop)
  })

  // A reload can miss both promotion and cancellation. Recover receipts from
  // durable events without resubmitting the message or waking another run.
  createEffect(on([sessionKey, () => transport.ready(), followupReady, messagesReady], () => {
    const sessionID = params.id
    if (!sessionID || !transport.ready() || !followupReady() || !messagesReady()) return
    const receipts = untrack(() => queuedFollowups().filter(item => item.sentAfter !== undefined || item.steerRequested))
    if (!receipts.length) return
    const context = sdk()
    const target = serverSync().session
    const runtime = webSessionRuntime(context.client, context.scope)
    // Stop can run while the lookup is pending. Register every submitted ID
    // first, including those whose receipts were lost, but never queued drafts.
    for (const item of receipts) runtime.recoverInput(sessionID, item.id)
    setRecoveringSteers(receipts.filter(item => item.sentAfter === undefined).map(item => item.id))
    const replay = new AbortController()
    onCleanup(() => {
      replay.abort()
      setRecoveringSteers([])
    })
    const reconcile = async (batch: typeof receipts) => {
      let after = Math.min(...batch.map(item => item.sentAfter ?? 0))
      const inputIDs = batch.map(item => item.id)
      const pending = new Set(inputIDs)
      const readPage = (after: number) => context.client.v2.session.history(
        { sessionID, after, limit: 100, inputIDs },
        { throwOnError: true, signal: replay.signal },
      )
      while (!replay.signal.aborted && pending.size) {
        const previous = after
        const result = await readPage(after)
        if (replay.signal.aborted) return
        for (const event of result.data.data) {
          after = Math.max(after, event.durable?.seq ?? after)
          if (event.data.sessionID !== sessionID) continue
          if (event.type === "session.next.prompt.admitted" && pending.has(event.data.messageID)) {
            setFollowup("items", sessionID, items => items?.map(item =>
              item.id === event.data.messageID && !item.sentAfter
                ? { ...item, sentAfter: event.durable?.seq ?? 0 }
                : item,
            ))
          }
          if (event.type !== "session.next.prompted" &&
              !(event.type === "session.next.prompt.decided" && event.data.decision === "cancel")) continue
          if (!pending.delete(event.data.messageID)) continue
          observeWebSessionInput(context.scope, sessionID, event.data.messageID, true)
          if (event.type === "session.next.prompted") target.apply({ id: event.id, type: event.type, properties: event.data })
          if (event.type === "session.next.prompt.decided")
            setFollowup("items", sessionID, items => items?.filter(item => item.id !== event.data.messageID))
        }
        if (!result.data.hasMore || after <= previous) return
      }
    }
    void (async () => {
      // The query accepts up to 32 IDs. Keep paging for older servers which
      // return all intervening events instead of filtering by input.
      for (let i = 0; i < receipts.length && !replay.signal.aborted; i += 32)
        await reconcile(receipts.slice(i, i + 32))
    })().catch(error => { if (!replay.signal.aborted) fail(error) }).finally(() => {
      if (!replay.signal.aborted) setRecoveringSteers([])
    })
  }))

  createResizeObserver(
    () => promptDock,
    ({ height }) => {
      const next = Math.ceil(height)

      if (next === dockHeight) return

      const el = scroller
      dockHeight = next
      if (el && !autoScroll.userScrolled() && !location.hash && !store.messageId && !ui.pendingMessage) scrollToEnd()

      if (el) scheduleScrollState(el)
      fill()
    },
  )

  const { clearMessageHash, scrollToMessage, selectPrompt } = useSessionHashScroll({
    sessionKey,
    sessionID: () => params.id,
    messagesReady,
    get viewportRestoresPosition() { return isWebInterface(platform) && settings.general.newLayoutDesigns() },
    visibleUserMessages,
    historyMore,
    historyLoading,
    // An explicit jump can span hundreds of stored records. Read a larger
    // projected page here; wheel prefetch and mixed legacy pages stay bounded.
    loadMore: (sessionID) => {
      if (sessionID !== params.id) return Promise.resolve()
      const cursor = new URLSearchParams(sync().session.history.cursor(sessionID))
      return loadOlder(cursor.has("projected") && !cursor.has("legacy") ? 128 : 48)
    },
    onLoadError: fail,
    currentMessageId: () => store.messageId,
    pendingMessage: () => ui.pendingMessage,
    setPendingMessage: (value) => setUi("pendingMessage", value),
    setActiveMessage,
    autoScroll: {
      pause: autoScroll.pause,
      forceScrollToBottom: () => {
        autoScroll.resume()
        scrollToEnd()
      },
    },
    scroller: () => scroller,
    anchor,
    revealMessage: (id) => timelineControls?.reveal(id) ?? false,
    scheduleScrollState,
    consumePendingMessage: layout.pendingMessage.consume,
  })

  createEffect(
    on(
      () => params.id,
      (id) => {
        if (!id) requestAnimationFrame(() => inputRef?.focus())
      },
    ),
  )

  onMount(() => {
    makeEventListener(document, "keydown", handleKeyDown)
  })

  onCleanup(() => {
    if (reviewFrame !== undefined) cancelAnimationFrame(reviewFrame)
    if (todoFrame !== undefined) cancelAnimationFrame(todoFrame)
    if (todoTimer !== undefined) window.clearTimeout(todoTimer)
    if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
    if (diffTimer !== undefined) window.clearTimeout(diffTimer)
    if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
    if (scrollStateTimer !== undefined) window.clearTimeout(scrollStateTimer)
    if (fillFrame !== undefined) cancelAnimationFrame(fillFrame)
  })

  useUsageExceededDialogs()

  const showComposerChanges = createMemo(
    () => isWebInterface(platform) && newSessionDesign() && !!params.id && !pendingSteers().length && turnDiffs().length > 0,
  )
  const floatingComposerChanges = createMemo(
    () =>
      showComposerChanges() &&
      !isChildSession() &&
      !composer.blocked() &&
      !composer.dock() &&
      !rolled().length &&
      !followupDock().length &&
      !sync().data.bootstrapError &&
      !directoryUnavailable(),
  )

  const composerRegion = () => {
    const controller = createSessionComposerRegionController({
      state: composer,
      sessionKey,
      sessionID: () => params.id,
      prompt,
      ready: () => !store.deferRender && messagesReady(),
      centered,
      todo: {
        collapsed: () => view().todoCollapsed.get(),
        onToggle: () => view().todoCollapsed.set(!view().todoCollapsed.get()),
      },
      followup: () =>
        params.id && !isChildSession()
          ? {
              items: followupDock(),
              sending: sendingFollowup(),
              onSend: (id) => void sendFollowup(params.id!, id, { manual: true }),
              onEdit: editFollowup,
              onRemove: (id) => {
                const sessionID = params.id
                if (!sessionID || followupBusy(sessionID, id)) return
                setFollowup("items", sessionID, (items) => items?.filter((entry) => entry.id !== id || entry.sentAfter !== undefined))
                setFollowup("failed", sessionID, (failed) => (failed === id ? undefined : failed))
              },
            }
          : undefined,
      revert: () =>
        rolled().length > 0
          ? {
              items: rolled(),
              restoring: restoring(),
              disabled: !chatReady() || reverting(),
              onRestore: restore,
            }
          : undefined,
      onResponseSubmit: () => {
        if (!isWebInterface(platform) || !autoScroll.userScrolled()) resumeScroll()
      },
      openParent: () => {
        const id = info()?.parentID
        if (!id) return
        navigate(
          params.serverKey
            ? sessionHref(requireServerKey(params.serverKey), id)
            : legacySessionHref(sdk().directory, id),
        )
      },
      setPromptRef: (el) => {
        inputRef = el
      },
      setDockRef: (el) => {
        promptDock = el
      },
    })
    return (
      <SessionComposerRegion
        controller={controller}
        promptHeader={
          <Show when={showComposerChanges() && (!directoryUnavailable() || directoryStatus() === "missing") && !composer.blocked() && !isChildSession()}>
            <div class="web-composer-changes-slot" data-floating={floatingComposerChanges() || undefined} inert={!prompt.ready()}>
              <button
                type="button"
                class="web-composer-changes"
                title={language.t("session.tab.changes")}
                onClick={() =>
                  batch(() => {
                    setUi({ webReviewOwner: workspaceKey(), webReviewMode: undefined, webReviewCommit: "" })
                    reviewV2State.setFilter("")
                    selectReviewMode("turn")
                    tabs().setActive("review")
                    if (!isDesktop()) setStore("mobileTab", "changes")
                    openReviewPanel()
                  })
                }
              >
                <span>{language.plural("session.review.filesChanged", turnDiffs().length)}</span>
                <DiffChanges changes={turnDiffs()} />
              </button>
            </div>
          </Show>
        }
        promptInput={
          <Show
            when={
              isWebInterface(platform) ? !directoryUnavailable() || directoryStatus() === "missing" : directoryReady()
            }
            fallback={
              <Show when={transport.ready()} fallback={<WebSessionConnectionNotice />}>
                <Show when={params.id && busy(params.id)}>
                  <WebRequestStop />
                </Show>
              </Show>
            }
          >
            <div
              class="contents"
              data-component="session-composer-availability"
              inert={isWebInterface(platform) && !prompt.ready()}
              aria-busy={!chatReady() || !prompt.ready()}
            >
              <PromptInput
                disabled={isWebInterface(platform) && (!chatReady() || !prompt.ready())}
                controls={inputController()}
                ref={(el) => {
                  inputRef = el
                }}
                newSessionWorktree={newSessionWorktree()}
                onNewSessionWorktreeReset={() => setStore("newSessionWorktree", "main")}
                onSubmit={() => {
                  comments.clear()
                  if (!isWebInterface(platform) || !params.id || !busy(params.id)) resumeScroll()
                }}
                edit={editingFollowup()}
                onEditLoaded={clearFollowupEdit}
                shouldQueue={queueEnabled}
                onQueue={queueFollowup}
                stageSteer={stageSteer}
                onAbort={() => {
                  const id = params.id
                  if (!id) return
                  setFollowup("paused", id, true)
                }}
              />
            </div>
            <Show when={isWebInterface(platform) && transport.failed()}>
              <WebSessionConnectionNotice />
            </Show>
          </Show>
        }
      />
    )
  }

  const mobileTabs = (compact = false, bottom = false) => (
    <Tabs value={store.mobileTab} class="h-auto">
      <Tabs.List
        classList={{
          "!h-9": compact,
          "[&::after]:!border-b-0 [&::after]:!border-t [&::after]:!border-border-weak-base": bottom,
        }}
      >
        <Tabs.Trigger
          value="session"
          classList={{
            "!w-1/2 !max-w-none": true,
            "!border-b-0 !border-t !border-border-weak-base [&:has([data-selected])]:!border-t-transparent": bottom,
          }}
          classes={{ button: compact ? "w-full !py-2" : "w-full" }}
          onClick={() => setStore("mobileTab", "session")}
        >
          {language.t("session.tab.session")}
        </Tabs.Trigger>
        <Tabs.Trigger
          value="changes"
          classList={{
            "!w-1/2 !max-w-none !border-r-0": true,
            "!border-b-0 !border-t !border-border-weak-base [&:has([data-selected])]:!border-t-transparent": bottom,
          }}
          classes={{ button: compact ? "w-full !py-2" : "w-full" }}
          onClick={() => setStore("mobileTab", "changes")}
        >
          {activePreviewPath()?.split("/").at(-1) ??
            (hasReview()
              ? language.plural("session.review.filesChanged", reviewCount())
              : language.t("session.review.change.other"))}
        </Tabs.Trigger>
      </Tabs.List>
    </Tabs>
  )
  const mobileTabsBottom = createMemo(
    () => !isDesktop() && settings.general.newLayoutDesigns() && settings.general.mobileTitlebarPosition() === "bottom",
  )

  const sessionErrorFallback = (error: unknown, reset: () => void) => {
    createEffect(on(sessionKey, reset, { defer: true }))
    const retry = () => {
      if (!isConfigInvalidError(error)) return reset()
      // The timeline resource lives above this boundary. Resetting the view alone
      // would immediately throw its old error again after the file is corrected.
      void Promise.allSettled([timeline.refetch(), serverSync().retryDirectory(sdk().directory)]).then(reset)
    }
    return <SessionErrorFallback error={error} sessionID={params.id} onRetry={retry} />
  }

  const sessionPanelContent = () => (
    <Show
      when={!isWebInterface(platform) || !isTransientError(sessionSync.error) || messagesReady()}
      fallback={<SessionReadRecovery onRetry={() => void timeline.refetch()} />}
    >
      {isWebInterface(platform)
        ? (() => {
            // Reading the resource itself suspends the router transition and retains the old conversation.
            if (sessionSync.error && !isTransientError(sessionSync.error)) throw sessionSync.error
            return ""
          })()
        : (sessionSync() ?? "")}
      <Show when={!isDesktop() && !!params.id && settings.general.newLayoutDesigns() && !mobileTabsBottom()}>
        {mobileTabs(true)}
      </Show>
      <div class="flex-1 min-h-0 overflow-hidden">
        <Switch>
          <Match when={params.id && mobileChanges()}>
            <div class="relative h-full overflow-hidden">
              <Show
                when={isWebInterface(platform) && activePreviewPath() && activeFileTab()}
                fallback={
                  isWebInterface(platform)
                    ? activeTab() === "sources"
                      ? sourcesPanel()
                      : activeTab() === "canvas-workflows"
                        ? canvasPanel()
                        : reviewPanelV2()
                    : reviewContent({
                        diffStyle: "unified",
                        classes: {
                          root: "pb-8 [&_[data-slot=session-review-list]]:pb-0",
                          header: "px-4 !h-16 !pb-4",
                          container: "px-4",
                        },
                        loadingClass: "px-4 py-4 text-text-weak",
                        emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
                      })
                }
              >
                {(tab) => <SessionFileView tab={tab()} />}
              </Show>
            </div>
          </Match>
          <Match when={params.id}>
            <Show
              when={messagesReady() ? params.id : undefined}
              keyed
              fallback={
                <Show when={isWebInterface(platform)}>
                  <div
                    class="web-session-loading"
                    data-component="web-session-loading"
                    role="status"
                    aria-label={language.t("common.loading")}
                  >
                    <span aria-hidden="true" />
                  </div>
                </Show>
              }
            >
              {(id) => (
                <MessageTimeline
                  sessionID={id}
                  steers={steerRows()}
                  hasMessageTarget={() => !!(location.hash || ui.pendingMessage)}
                  canvasItems={canvasItems}
                  renderCanvas={(id, open, change) => (
                    <Show when={canvasEntries().get(id)}>
                      {(entry) => <CanvasConversationCard entry={entry()} expanded={open()} setExpanded={change} openCanvas={openCanvas} openRun={openCanvasRun} />}
                    </Show>
                  )}
                  onOpenAgent={(id) => {
                    setUi("subagentsKind", "subagents")
                    openSubagents(true)
                    setAgentRequest({ owner: sessionOwnership.key(), id })
                  }}
                  actions={actions}
                  onOpenReview={(path, turn) => {
                    if (turn && isWebInterface(platform)) {
                      batch(() => {
                        setUi({ webReviewOwner: workspaceKey(), webReviewMode: undefined, webReviewCommit: "" })
                        reviewV2State.setFilter("")
                        setReviewTurn({ ...turn, owner: sessionKey() })
                        view().review.setMode("turn")
                        tabs().setActive("review")
                        if (!isDesktop()) setStore("mobileTab", "changes")
                        openReviewPanel()
                        if (path) focusReviewDiff(path)
                      })
                      return
                    }
                    if (path) {
                      if (!isDesktop()) setStore("mobileTab", "changes")
                      openReviewPanel()
                      openReviewFile(path)
                      return
                    }
                    if (!isDesktop()) setStore("mobileTab", "changes")
                    view().review.setMode("turn")
                    tabs().setActive("review")
                    openReviewPanel()
                  }}
                  floatingComposerChanges={floatingComposerChanges()}
                  reverting={reverting()}
                  scroll={ui.scroll}
                  onResumeScroll={resumeScroll}
                  onPauseAutoScroll={() => {
                    lastScrollGesture = 0
                    autoScroll.pause(true)
                  }}
                  bindViewport={bindViewport}
                  onScheduleScrollState={scheduleScrollState}
                  onContentResize={contentResized}
                  onAutoScrollHandleScroll={autoScroll.handleScroll}
                  onMarkScrollGesture={markScrollGesture}
                  hasScrollGesture={hasScrollGesture}
                  onUserScroll={markUserScroll}
                  onHistoryScroll={onHistoryScroll}
                  onAutoScrollInteraction={autoScroll.handleInteraction}
                  shouldAnchorBottom={() =>
                    !location.hash && !store.messageId && !ui.pendingMessage && !autoScroll.userScrolled()
                  }
                  centered={centered()}
                  userMessages={visibleUserMessages()}
                  promptLabel={line}
                  remotePromptIndex={promptIndex.isPending ? undefined : promptIndex.data?.index}
                  promptIndexUpdated={promptIndex.dataUpdatedAt}
                  promptIndexFailed={promptIndex.isError}
                  onSelectPrompt={(id) => {
                    autoScroll.pause(true)
                    selectPrompt(id)
                  }}
                  anchor={anchor}
                />
              )}
            </Show>
          </Match>
          <Match when={true}>
            <NewSessionView worktree={newSessionWorktree()} />
          </Match>
        </Switch>
      </div>

      <Show when={directoryUnavailable() && directoryStatus() !== "missing"}>
        <WebDirectoryUnavailable directory={sdk().directory} status={directoryStatus()} />
      </Show>
      <Show when={isWebInterface(platform) && sync().data.bootstrapError}>
        <WebDirectoryUnavailable
          directory={sdk().directory}
          error={sync().data.bootstrapError}
          onRetry={() => void serverSync().retryDirectory(sdk().directory)}
        />
      </Show>
      <Show when={(params.id || !newSessionDesign()) && !mobileChanges()}>{(_) => composerRegion()}</Show>
      <Show when={!!params.id && mobileTabsBottom()}>{mobileTabs(true, true)}</Show>
    </Show>
  )

  const sourcesPanel = () => (
    <WebSessionSources sdk={sdk()} sync={serverSync()} sessionID={params.id!} onOpenFile={openWebFile} />
  )
  const canvasPanel = () => (
    <Show when={canvasActivity()} keyed>
      {(activity) => <CanvasWorkflowPanel activity={activity}
        runID={canvasSelection()?.owner === sessionOwnership.key() ? canvasSelection()?.runID : undefined}
        selectRun={chooseCanvasRun}
        openCanvas={openCanvas}
        openChat={(sessionID) => {
          if (!sessionID || params.id === sessionID) return
          navigate(sessionHref(ServerConnection.key(serverSDK().server), sessionID))
        }}
        close={isDesktop() ? undefined : () => { setStore("mobileTab", "session"); view().reviewPanel.close() }}
      />}
    </Show>
  )

  const openWebFile = (path: string) => {
    setUi("subagentsOpen", false)
    const tab = file.tab(path)
    tabs().open(tab)
    tabs().setActive(tab)
    openReviewPanel()
    if (!isDesktop()) setStore("mobileTab", "changes")
  }

  return (
    <WebFileLinksProvider
      enabled={isWebInterface(platform)}
      sessionID={params.id}
      references={referenceFiles()}
      onOpen={openWebFile}
    >
      <SessionRouteFrame>
        <SessionHeader>
          <WebSessionDetailsPopover draft={!params.id} open={ui.cardOpen}
            triggerRef={(button) => { detailsTrigger = button }}
            onOpenChange={(open) => setUi("cardOpen", open)}>
            <div class="web-session-card-slot" ref={(element) => {
              setUi("cardMount", element)
              onCleanup(() => { if (ui.cardMount === element) setUi("cardMount", undefined) })
            }} />
            <div class="web-session-card web-session-card-fallback">
              <header><span>{sdk().directory.split(/[\\/]/).filter(Boolean).at(-1)}</span></header>
              <Show when={params.id} fallback={<p class="web-header-empty">{language.t("web.header.empty")}</p>}>
                <Show when={transport.ready()} fallback={<WebSessionConnectionNotice />}>
                  <p class="web-header-empty">
                    {directoryUnavailable() && directoryStatus() !== "missing"
                      ? language.t("web.directory.unavailable.title") : <WebLoading />}
                  </p>
                </Show>
              </Show>
            </div>
          </WebSessionDetailsPopover>
        </SessionHeader>
        <Show when={webWorkbench()}>
          <WebWorkbenchHeader
            tabsRef={(element) => setUi("workbenchTabs", element)}
            width={webWorkbenchWidth()}
            expanded={ui.workbenchExpanded}
            expand={() => setUi("workbenchExpanded", (value) => !value)}
            close={closeWorkbench}
          />
        </Show>
        <Show when={isWebInterface(platform) || directoryReady()}>
          <ModelCommands />
        </Show>
        <Show when={directoryReady()}>
          <DirectoryCommands />
        </Show>
        <div
          ref={panelRow}
          data-component="session-panel-row"
          data-subagents-open={ui.subagentsOpen}
          class="flex-1 min-h-0 flex flex-col md:flex-row"
          classList={{
            "gap-2 p-2": settings.general.newLayoutDesigns(),
          }}
        >
          <Show when={!isDesktop() && !!params.id && !settings.general.newLayoutDesigns()}>{mobileTabs()}</Show>

          <div
            data-component={isWebInterface(platform) ? "session-conversation" : undefined}
            classList={{
              "@container relative shrink-0 flex flex-col min-h-0 h-full flex-1 md:flex-none": true,
              "transition-[width] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width] motion-reduce:transition-none":
                !isWebInterface(platform) && !size.active() && !ui.reviewSnap && !desktopInlineTerminalOnlyOpen(),
            }}
            style={{
              width: sessionPanelWidth(),
              display: webWorkbench() && ui.workbenchExpanded ? "none" : undefined,
            }}
          >
            {settings.general.newLayoutDesigns() ? (
              <Show when={isWebInterface(platform) ? !!sessionPanelKey() : sessionPanelKey()} keyed>
                {(_) => (
                  <SessionPanelFrame newLayout raised={!!params.id}>
                    <ErrorBoundary fallback={sessionErrorFallback}>{sessionPanelContent()}</ErrorBoundary>
                  </SessionPanelFrame>
                )}
              </Show>
            ) : (
              <SessionPanelFrame newLayout={false} raised={!!params.id}>
                {sessionPanelContent()}
              </SessionPanelFrame>
            )}

            <Show when={desktopSessionResizeOpen()}>
              <Show
                when={isWebInterface(platform)}
                fallback={
                  <div onPointerDown={() => size.start()}>
                    <ResizeHandle
                      classList={{
                        "-right-1": settings.general.newLayoutDesigns(),
                      }}
                      direction="horizontal"
                      size={sessionPanelResizedWidth()}
                      min={SESSION_PANEL_WIDTH_MIN}
                      max={sessionPanelMax()}
                      onResize={(width) => {
                        size.touch()
                        layout.session.resize(width)
                      }}
                    />
                  </div>
                }
              >
                <WebResizeHandle
                  label={language.t("session.panel.reviewAndFiles")}
                  size={sessionPanelResizedWidth()}
                  min={sessionPanelMin()}
                  max={sessionPanelMax()}
                  onStart={() => size.start()}
                  onResize={(width) => {
                    size.touch()
                    setUi("webResizeWidth", width)
                  }}
                  onEnd={(release) => {
                    if (release && release.requested > release.start) {
                      const available = sessionPanelAvailable()
                      const minimum = minimumFileToolbarWidth(ui.workbenchElement)
                      if (available !== undefined && minimum !== undefined && available - release.requested < minimum)
                        return closeWorkbench()
                    }
                    const width = ui.webResizeWidth
                    if (width === undefined) return
                    batch(() => {
                      layout.session.resize(width)
                      setUi("webResizeWidth", undefined)
                    })
                  }}
                />
              </Show>
            </Show>
          </div>

          <Show when={!newSessionDesign() && desktopSidePanelOpen()}>
            <SessionSidePanel
              sourcesPanel={sourcesPanel}
              canvasPanel={canvasPanel}
              subagentsKind={ui.subagentsKind}
              subagentsMount={isWebInterface(platform) ? (element) => setUi("subagentsMount", element) : undefined}
              canReview={canReview}
              diffs={reviewDiffs}
              diffsReady={reviewReady}
              empty={reviewEmptyText}
              hasReview={hasReview}
              reviewHasFocusableContent={hasReview}
              reviewCount={reviewCount}
              reviewPanel={reviewPanel}
              activeDiff={activeReviewFile()}
              focusReviewDiff={focusReviewDiff}
              reviewSnap={ui.reviewSnap}
              size={size}
            />
          </Show>
          <Show when={newSessionDesign()}>
            <Show when={isDesktop() ? desktopV2PanelLayout().visible : terminalOpen()}>
              <div
                ref={(element) => {
                  setUi("workbenchElement", element)
                  onCleanup(() => {
                    if (ui.workbenchElement === element) setUi("workbenchElement", undefined)
                  })
                }}
                data-component="session-workbench"
                class="min-w-0 h-full flex flex-1 flex-col"
              >
                <Show when={isDesktop() && (desktopV2ReviewOpen() || desktopFileTreeOpen())}>
                  <div class="min-h-0 flex-1">
                    <SessionSidePanel
                      sourcesPanel={sourcesPanel}
                      canvasPanel={canvasPanel}
                      subagentsKind={ui.subagentsKind}
                      workbenchTerminals={webTerminalTabs()}
                      tabMount={isWebInterface(platform) ? ui.workbenchTabs : undefined}
                      subagentsMount={
                        isWebInterface(platform) ? (element) => setUi("subagentsMount", element) : undefined
                      }
                      canReview={canReview}
                      diffs={reviewDiffs}
                      diffsReady={reviewReady}
                      empty={reviewEmptyText}
                      hasReview={hasReview}
                      reviewHasFocusableContent={() => hasReview() || reviewV2State.sidebarOpened()}
                      reviewCount={reviewCount}
                      reviewPanel={reviewPanelV2}
                      fileBrowserState={reviewV2State}
                      activeDiff={activeReviewFile()}
                      focusReviewDiff={focusReviewDiff}
                      reviewSnap={ui.reviewSnap}
                      size={size}
                      stacked={desktopV2PanelLayout().stacked}
                    />
                  </div>
                </Show>
                <Show when={desktopV2PanelLayout().stacked}>
                  <div class="relative h-2 shrink-0" onPointerDown={() => size.start()}>
                    <ResizeHandle
                      class="!relative !inset-auto !h-full !w-full !transform-none"
                      direction="vertical"
                      size={layout.terminal.height()}
                      min={100}
                      max={typeof window === "undefined" ? 600 : window.innerHeight * 0.6}
                      collapseThreshold={50}
                      onResize={(height) => {
                        size.touch()
                        layout.terminal.resize(height)
                      }}
                      onCollapse={() => view().terminal.close()}
                    />
                  </div>
                </Show>
                <Show when={terminalOpen() && !webTerminalTabs()}>
                  <div
                    classList={{
                      "min-h-0 shrink-0": desktopV2PanelLayout().stacked,
                      "min-h-0 flex-1": !desktopV2PanelLayout().stacked,
                    }}
                  >
                    <TerminalPanelV2 stacked={desktopV2PanelLayout().stacked} />
                  </div>
                </Show>
              </div>
            </Show>
          </Show>
          <Show when={isWebInterface(platform) && chatReady() && params.id}>
            <WebSubagents
              cardMount={ui.cardMount}
              cardOpen={ui.cardOpen}
              closeCard={() => setUi("cardOpen", false)}
              focusCard={() => detailsTrigger?.focus({ preventScroll: true })}
              requestedAgent={agentRequest()?.owner === sessionOwnership.key() ? agentRequest() : undefined}
              onAgentRequestHandled={() => setAgentRequest(undefined)}
              sdk={sdk()}
              changes={() =>
                cardMode() === "git" ? (projectChanges.isSuccess ? projectChanges.data : []) : sessionChanges.files()
              }
              onChangesVisible={(visible) => setUi("cardChanges", visible)}
              sync={serverSync()}
              sessionID={params.id!}
              opened={ui.subagentsOpen}
              kind={ui.subagentsKind}
              onKindChange={(kind) => setUi("subagentsKind", kind)}
              panelMount={ui.subagentsMount}
              onOpenChange={openSubagents}
              onOpenFile={openWebFile}
              onOpenCanvas={openCanvasRun}
              canvasLabel={canvasText("canvasWorkflow")}
              canvasCount={canvasActivity()?.count()}
              canvasUnread={canvasActivity()?.unread()}
              onOpenSources={() => {
                setUi("subagentsOpen", false)
                tabs().open("sources")
                openReviewPanel()
                if (!isDesktop()) setStore("mobileTab", "changes")
                // Select after the workbench has registered the new tab trigger.
                queueMicrotask(() => tabs().setActive("sources"))
              }}
              onOpenReview={() => {
                setUi("subagentsOpen", false)
                if (!isDesktop()) setStore("mobileTab", "changes")
                setUi({ webReviewOwner: workspaceKey(), webReviewMode: undefined, webReviewCommit: "" })
                reviewV2State.setFilter("")
                view().review.setMode(cardMode())
                tabs().setActive("review")
                openReviewPanel()
              }}
            />
          </Show>
        </div>

        <Show when={directoryReady() && !newSessionDesign()}>
          <TerminalPanel />
        </Show>
      </SessionRouteFrame>
    </WebFileLinksProvider>
  )
}
