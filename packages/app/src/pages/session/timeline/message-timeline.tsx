import { DisclosurePanel } from "@/components/disclosure-panel"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type Accessor,
  type JSX,
} from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Binary } from "@stodex-ai/core/util/binary"
import { Dynamic, Portal } from "solid-js/web"
import { useNavigate } from "@solidjs/router"
import { useMutation } from "@tanstack/solid-query"
import {
  createVirtualizer,
  defaultRangeExtractor,
  elementScroll,
  measureElement,
  type VirtualItem,
  type Virtualizer,
} from "@tanstack/solid-virtual"
import { Accordion } from "@stodex-ai/ui/accordion"
import { Button } from "@stodex-ai/ui/button"
import { Card } from "@stodex-ai/ui/card"
import {
  ContextToolGroup,
  Message,
  MessageDivider,
  TextPartActions,
  Part as MessagePart,
  ToolRegistry,
  partDefaultOpen,
  type UserActions,
} from "@stodex-ai/session-ui/message-part"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { Icon as IconV2 } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { Dialog } from "@stodex-ai/ui/dialog"
import { DialogFooter, DialogHeader, DialogTitleGroup, DialogV2 } from "@stodex-ai/ui/v2/dialog-v2"
import { InlineInput } from "@stodex-ai/ui/inline-input"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { SessionRetry } from "@stodex-ai/session-ui/session-retry"
import { isScrollKeyTarget, scrollKey, scrollKeyOwner, scrollWheelOwner, ScrollView } from "@stodex-ai/ui/scroll-view"
import { StickyAccordionHeader } from "@stodex-ai/ui/sticky-accordion-header"
import { TextField } from "@stodex-ai/ui/text-field"
import { WebJumpToLatest, WebTurnError, WebTurnThinking } from "@/components/web-turn-state"
import type {
  AssistantMessage,
  Message as MessageType,
  Part as PartType,
  ToolPart,
  UserMessage,
} from "@stodex-ai/sdk/v2"
import { showToast } from "@/utils/toast"
import { getDirectory, getFilename } from "@stodex-ai/core/util/path"
import { Popover as KobaltePopover } from "@kobalte/core/popover"
import { normalize } from "@stodex-ai/session-ui/session-diff"
import { useFileComponent } from "@stodex-ai/ui/context/file"
import { historyLoadDistance, normalizeWheelDelta } from "@/pages/session/message-gesture"
import { SessionContextUsage } from "@/components/session-context-usage"
import { WebTaskNotification } from "@/components/web-task-notification"
import { WebMemoryNotice } from "@/components/web-memory-notice"
import { WebSessionCardIcon } from "@/components/web-session-card-icon"
import { WebCompactionFailureNotice, WebCompactionNotice, WebCompactionProgressView } from "@/components/web-compaction"
import { webCompaction, webCompactionFailure } from "@/utils/web-compaction"
import { webAgentNotification, webTaskNotification } from "@/utils/web-task-notification"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { useSessionKey } from "@/pages/session/session-layout"
import { useServerSDK } from "@/context/server-sdk"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useTabs } from "@/context/tabs"
import { legacySessionHref, requireServerKey, sessionHref } from "@/utils/session-route"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { notifySessionTabsRemoved } from "@/components/titlebar-session-events"
import { sessionTitle } from "@/utils/session-title"
import { scheduleConnectedMeasure } from "./measure"
import { createTimelineProjection } from "./projection"
import { revertedMessageIDs, visibleRevertParts } from "@/utils/session-revert"
import { MessageComment, SummaryDiff, TimelineRow, TimelineRowMap } from "./rows"
import { filterVirtualIndexes } from "./virtual-items"
import { observeTimelineOffset } from "./observe-offset"
import { same } from "@/utils/same"
import { WebPromptRail } from "./web-prompt-rail"
import { createResponseFeedback, WebResponseActions, WebUserMessageActions } from "./web-response-actions"
import { firstReplyText, isIndexedPrompt, promptIndexVersion, readLegacyPromptIndex, type WebPromptIndex } from "./web-prompt-index"
import "@/components/web-loading-ring.css"
import { WebContextGroup, WebImageActivity, WebProcessGroup, WebThinkingStep, WebToolStep } from "./web-process-group"
import { isWebCompactionContext, isWebMemoryNotification } from "./web-process-rows"
import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import { isSentImage } from "./web-tool-files"

const emptyMessages: MessageType[] = []
const emptyTools: ToolPart[] = []
const emptyAssistantMessages: AssistantMessage[] = []
const idle = { type: "idle" as const }

type FramedTimelineRow = Exclude<TimelineRow.TimelineRow, { _tag: "TurnGap" }>
type TimelineRowByTag<T extends TimelineRow.TimelineRow["_tag"]> = Extract<TimelineRow.TimelineRow, { _tag: T }>

const isAssistantRow = (row: TimelineRow.TimelineRow) =>
  row._tag !== "TurnGap" && row._tag !== "CommentStrip" && row._tag !== "UserMessage" && row._tag !== "TurnDivider"

const timelineFallbackItemSize = 60
// Enough room for the 16px loading ring and 8px on each side.
const historyGutter = 32
const historyLead = 0.4
type ReadingPosition = { key: VirtualItem["key"]; top: number; offset: number }
const timelineCache = new Map<
  string,
  {
    measurements: VirtualItem[]
    prompts?: { boundary: string; index: WebPromptIndex }
    reading?: ReadingPosition
    toolOpen: Record<string, boolean | undefined>
    replySpace?: { messageID: string; size: number; height?: number }
  }
>()

const taskDescription = (part: PartType, sessionID: string) => {
  if (part.type !== "tool" || part.tool !== "task") return
  const metadata = "metadata" in part.state ? part.state.metadata : undefined
  if (metadata?.sessionId !== sessionID) return
  const value = part.state.input?.description
  if (typeof value === "string" && value) return value
}

function TimelineDiffSummaryRow(props: {
  diffs: SummaryDiff[]
  web?: boolean
  onOpenReview?: (file?: string) => void
  onUndo?: () => void
}) {
  const i18n = useI18n()
  const language = useLanguage()
  const maxFiles = props.web ? 3 : 10
  const [state, setState] = createStore({
    showAll: false,
    expanded: [] as string[],
  })
  const showAll = () => state.showAll
  const expanded = () => state.expanded
  const overflow = createMemo(() => Math.max(0, props.diffs.length - maxFiles))
  const pending = () => props.diffs.some((diff) => diff.pending)
  const visible = createMemo(() => (showAll() ? props.diffs : props.diffs.slice(0, maxFiles)))

  const fileRow = (diff: SummaryDiff) => (
    <button
      type="button"
      data-slot="session-turn-diff-trigger"
      disabled={pending()}
      title={diff.file}
      onClick={() => props.onOpenReview?.(diff.file)}
    >
      <span data-slot="session-turn-diff-path">
        <span data-slot="session-turn-diff-directory">{/[\\/]/.test(diff.file) ? `\u202A${getDirectory(diff.file)}\u202C` : ""}</span>
        <span data-slot="session-turn-diff-filename">{getFilename(diff.file)}</span>
      </span>
      <span data-slot="session-turn-diff-meta">
        <Show when={!diff.pending}><DiffChanges changes={diff} /></Show>
      </span>
    </button>
  )

  if (props.web)
    return (
      <div
        class="web-edit-summary"
        data-slot="session-turn-diffs"
        data-component="session-turn-diffs-group"
        aria-busy={pending() || undefined}
        data-single={props.diffs.length === 1 || undefined}
      >
        <div data-slot="session-turn-diffs-header">
          <button
            type="button"
            class="web-edit-summary-main"
            disabled={pending()}
            onClick={() => props.onOpenReview?.(props.diffs[0]?.file)}
          >
            <span class="web-edit-summary-icon">
              <WebSessionCardIcon kind="changes" />
            </span>
            <span class="web-edit-summary-description">
              <span data-slot="session-turn-diffs-label">
                {props.diffs.length === 1
                  ? language.t("web.changes.editedFile", { file: getFilename(props.diffs[0].file) })
                  : language.t("web.changes.editedFiles", { count: props.diffs.length })}
              </span>
              <span class="web-edit-summary-counts">
                <Show when={!pending()}><DiffChanges changes={props.diffs} /></Show>
              </span>
              <Show when={props.diffs.length === 1}>
                <span class="web-edit-summary-hint">{language.t("web.subagents.viewChanges")} ↗</span>
              </Show>
            </span>
          </button>
          <div class="web-edit-summary-actions">
            <Show when={props.onUndo}>
              <button type="button" onClick={props.onUndo}>
                {language.t("command.session.undo")}{" "}
                <InterfaceIcon name="undo-2" size={14} />
              </button>
            </Show>
            <button type="button" class="web-change-summary" disabled={pending()} onClick={() => props.onOpenReview?.(props.diffs[0]?.file)}>
              {language.t("web.subagents.viewChanges")}
            </button>
          </div>
        </div>
        <Show when={props.diffs.length > 1}>
          <div data-component="session-turn-diffs-content">
            <For each={props.diffs.slice(0, maxFiles)}>{fileRow}</For>
            <Show when={overflow() > 0}>
              <DisclosurePanel open={showAll()}>
                <For each={props.diffs.slice(maxFiles)}>{fileRow}</For>
              </DisclosurePanel>
            </Show>
            <Show when={overflow() > 0}>
              <button
                type="button"
                data-slot="session-turn-diffs-more"
                aria-expanded={showAll()}
                onClick={() => setState("showAll", !showAll())}
              >
                {showAll()
                  ? i18n.t("ui.sessionTurn.diffs.showLess")
                  : overflow() === 1
                    ? language.t("web.changes.oneMoreFile")
                    : language.t("web.changes.moreFiles", { count: overflow() })}
                <InterfaceIcon name="chevron-down" classList={{ "rotate-180": showAll() }} />
              </button>
            </Show>
          </div>
        </Show>
      </div>
    )

  return (
    <div
      data-slot="session-turn-diffs"
      data-component="session-turn-diffs-group"
      data-show-all={showAll() || undefined}
    >
      <div data-slot="session-turn-diffs-header">
        <span data-slot="session-turn-diffs-label">
          {i18n.plural("ui.sessionTurn.diffs.changed", props.diffs.length)}
        </span>
        <DiffChanges changes={props.diffs} />
        <Show when={overflow() > 0}>
          <span data-slot="session-turn-diffs-toggle" onClick={() => setState("showAll", !showAll())}>
            {showAll() ? i18n.t("ui.sessionTurn.diffs.showLess") : i18n.t("ui.sessionTurn.diffs.showAll")}
          </span>
        </Show>
      </div>
      <div data-component="session-turn-diffs-content">
        <Accordion
          multiple
          style={{ "--sticky-accordion-offset": "44px" }}
          value={expanded()}
          onChange={(value) => setState("expanded", Array.isArray(value) ? value : value ? [value] : [])}
        >
          <For each={visible()}>
            {(diff) => {
              const opened = createMemo(() => expanded().includes(diff.file))

              return (
                <Accordion.Item value={diff.file}>
                  <StickyAccordionHeader>
                    <Accordion.Trigger>
                      <div data-slot="session-turn-diff-trigger">
                        <span data-slot="session-turn-diff-path">
                          <Show when={diff.file.includes("/")}>
                            <span data-slot="session-turn-diff-directory">{`\u202A${getDirectory(diff.file)}\u202C`}</span>
                          </Show>
                          <span data-slot="session-turn-diff-filename">{getFilename(diff.file)}</span>
                        </span>
                        <div data-slot="session-turn-diff-meta">
                          <span data-slot="session-turn-diff-changes">
                            <DiffChanges changes={diff} />
                          </span>
                          <span data-slot="session-turn-diff-chevron">
                            <Icon name="chevron-down" size="small" />
                          </span>
                        </div>
                      </div>
                    </Accordion.Trigger>
                  </StickyAccordionHeader>
                  <Accordion.Content>
                    <Show when={opened()}>
                      <TimelineDiffView diff={diff} />
                    </Show>
                  </Accordion.Content>
                </Accordion.Item>
              )
            }}
          </For>
        </Accordion>
        <Show when={overflow() > 0 && !showAll()}>
          <button
            type="button"
            data-slot="session-turn-diffs-more"
            aria-expanded={showAll()}
            onClick={() => setState("showAll", !showAll())}
          >
            {showAll() ? i18n.t("ui.sessionTurn.diffs.showLess") : i18n.plural("ui.sessionTurn.diffs.more", overflow())}
          </button>
        </Show>
      </div>
    </div>
  )
}

function TimelineDiffView(props: { diff: SummaryDiff }) {
  const fileComponent = useFileComponent()

  return (
    <div data-slot="session-turn-diff-view" data-scrollable>
      <For each={props.diff.edits ?? [props.diff]}>
        {(diff) => (
          <Dynamic component={fileComponent} mode="diff" virtualize={false} fileDiff={normalize(diff).fileDiff} />
        )}
      </For>
    </div>
  )
}

export type TimelineViewport = (el: HTMLElement) => {
  height: number
  contentHeight: number
  scrollRange: number
  offset: number
} | undefined

export type TimelineControls = {
  content: HTMLDivElement
  initiallyPaused?: boolean
  reveal: (id: string) => boolean
  end: () => void
  capture: () => void
  restore: (done: boolean) => void
  viewport: TimelineViewport
}

export function MessageTimeline(props: {
  sessionID: string
  hasMessageTarget: () => boolean
  actions?: UserActions
  onOpenReview?: (file?: string, turn?: { messageID: string; diffs: SummaryDiff[] }) => void
  floatingComposerChanges?: boolean
  reverting?: boolean
  scroll: { overflow: boolean; bottom: boolean; jump: boolean }
  onResumeScroll: () => void
  onOpenAgent?: (id: string) => void
  canvasItems?: () => readonly { id: string; at: number }[]
  renderCanvas?: (id: string, open: Accessor<boolean>, change: (open: boolean) => void) => JSX.Element
  bindViewport: (el: HTMLDivElement, controls: TimelineControls | undefined) => void
  onScheduleScrollState: (el: HTMLDivElement) => void
  onContentResize: () => void
  onAutoScrollHandleScroll: (top: number) => void
  onMarkScrollGesture: (target?: EventTarget | null) => void
  hasScrollGesture: () => boolean
  onUserScroll: () => void
  onHistoryScroll: (manual?: boolean, towardHistory?: boolean, top?: number) => void
  onAutoScrollInteraction: (event: MouseEvent) => void
  onPauseAutoScroll: () => void
  shouldAnchorBottom: () => boolean
  centered: boolean
  userMessages: UserMessage[]
  steers?: readonly { message: UserMessage; parts: PartType[]; sent: boolean }[]
  promptLabel: (id: string, parts?: PartType[]) => string
  remotePromptIndex?: WebPromptIndex | null
  promptIndexUpdated?: number
  promptIndexFailed?: boolean
  onSelectPrompt: (id: string) => void
  anchor: (id: string) => string
}) {
  let touchGesture: number | undefined

  const navigate = useNavigate()
  const serverSDK = useServerSDK()
  const sdk = useSDK()
  const sync = useSync()
  const settings = useSettings()
  const tabs = useTabs()
  const dialog = useDialog()
  const language = useLanguage()
  const i18n = useI18n()
  const { params, sessionKey } = useSessionKey()
  const ownerSessionKey = sessionKey()
  const cached = timelineCache.get(ownerSessionKey)
  const initialMeasurements = cached?.measurements
  const platform = usePlatform()

  const [listRoot, setListRoot] = createSignal<HTMLDivElement>()
  // This instance and its size cache belong to the keyed transcript, including
  // during the router transition that is preparing its replacement.
  const sessionID = () => props.sessionID
  const feedback = createResponseFeedback(() => serverSDK().scope, () => sdk().directory, sessionID)
  const sessionStatus = createMemo(() => {
    const id = sessionID()
    if (!id) return idle
    return sync().data.session_status[id] ?? idle
  })
  const sessionMessages = createMemo(() => {
    const id = sessionID()
    if (!id) return emptyMessages
    const messages = sync().data.message[id] ?? emptyMessages
    const revert = sync().session.get(id)?.revert
    if (!revert) return messages
    const hidden = revertedMessageIDs(messages, revert)
    return messages.filter((message) => !hidden.has(message.id))
  })
  const info = createMemo(() => {
    const id = sessionID()
    if (!id) return
    return sync().session.get(id)
  })
  const titleValue = createMemo(() => info()?.title)
  const titleLabel = createMemo(() => sessionTitle(titleValue()))
  const shareUrl = createMemo(() => info()?.share?.url)
  const shareEnabled = createMemo(() => sync().data.config.share !== "disabled")
  const parentID = createMemo(() => info()?.parentID)
  const parent = createMemo(() => {
    const id = parentID()
    if (!id) return
    return sync().session.get(id)
  })
  const parentMessages = createMemo(() => {
    const id = parentID()
    if (!id) return emptyMessages
    return sync().data.message[id] ?? emptyMessages
  })
  const parentTitle = createMemo(() => sessionTitle(parent()?.title) ?? language.t("command.session.new"))
  const getMsgParts = (msgId: string) => visibleRevertParts(sync().session.parts(msgId), msgId, info()?.revert)
  const getMsgPart = (messageID: string, partID: string) => {
    if (info()?.revert) return getMsgParts(messageID).find((part) => part.id === partID)
    // The store is ID-sorted. A row lookup does not need to materialize provider
    // order for every part in the message every time the row enters the viewport.
    const parts = sync().data.part[messageID]
    if (!parts) return
    const result = Binary.search(parts, partID, (part) => part.id)
    return result.found ? parts[result.index] : undefined
  }
  const childTaskDescription = createMemo(() => {
    const id = sessionID()
    if (!id) return
    return parentMessages()
      .flatMap((message) => getMsgParts(message.id))
      .map((part) => taskDescription(part, id))
      .findLast((value): value is string => !!value)
  })
  const childTitle = createMemo(() => {
    if (!parentID()) return titleLabel() ?? ""
    if (childTaskDescription()) return childTaskDescription()
    const value = titleLabel()?.replace(/\s+\(@[^)]+ subagent\)$/, "")
    if (value) return value
    return language.t("command.session.new")
  })
  const webLayout = () => isWebInterface(platform) && settings.general.newLayoutDesigns()
  const initialReading = webLayout() && !props.hasMessageTarget() ? cached?.reading : undefined
  let reading = initialReading
  let restoredReading = false
  const compaction = createMemo(() => {
    const id = sessionID()
    const value = webLayout() && id ? sync().data.session_compaction?.[id] : undefined
    return value?.status !== "interrupted" ? value : undefined
  })
  const compacting = createMemo(() => !!compaction())
  createEffect(() => {
    const value = compaction()
    if (value?.status !== "completed") return
    if (!sessionMessages().some((message) => message.id === value.messageID && webCompaction(message))) return
    const id = sessionID()
    if (id) sync().set("session_compaction", id, undefined)
  })
  const [replySpace, setReplySpace] = createStore({
    messageID: cached?.replySpace?.messageID,
    size: cached?.replySpace?.size ?? 0,
    height: cached?.replySpace?.height,
  })
  const tailSpace = () =>
    webLayout() ? Math.max(props.floatingComposerChanges ? 50 : 8, replySpace.messageID ? replySpace.size : 0) : 64
  const showHeader = createMemo(() => !!parentID() || (!webLayout() && !!titleValue()))
  const projection = createTimelineProjection({
    messages: sessionMessages,
    userMessages: () => props.userMessages,
    steers: () => props.steers ?? [],
    parts: getMsgParts,
    status: sessionStatus,
    showReasoningSummaries: settings.general.showReasoningSummaries,
    groupProcess: webLayout,
    directory: () => sdk().directory,
    compacting,
    canvasItems: props.canvasItems,
    savedRecap: (id) => {
      if (!isWebInterface(platform) || sync().data.config.showRecaps === false) return
      const recaps = info()?.metadata?.turnRecaps
      if (!recaps || typeof recaps !== "object" || !Object.hasOwn(recaps, id)) return
      const text = (recaps as Record<string, unknown>)[id]
      return typeof text === "string" ? text.trim() : undefined
    },
  })
  const activeMessageID = projection.activeMessageID
  const assistantMessagesByParent = projection.assistantMessagesByParent
  const lastAssistantGroupKey = projection.lastAssistantGroupKey
  const messageByID = projection.messageByID
  const messageLastRowIndex = projection.messageLastRowIndex
  const messageRowIndex = projection.messageRowIndex
  const timelineRows = projection.rows
  const timelineRowByKey = projection.rowByKey
  const livePrompts = createMemo(() =>
    props.userMessages.filter((message) => isIndexedPrompt(message, getMsgParts(message.id))),
  )
  const indexBoundary = createMemo(() => JSON.stringify([promptIndexVersion(info()), props.promptIndexUpdated]))
  const [legacyPrompts, setLegacyPrompts] = createSignal<WebPromptIndex>()
  const olderPrompts = () => props.remotePromptIndex ?? legacyPrompts()
  const [indexFailed, setIndexFailed] = createSignal(false)
  const indexedSession = createMemo(() => {
    const id = info()?.id
    if (id && webLayout() && !sync().session.history.reachedStart(id) && sync().session.history.more(id)) return id
  })
  createEffect(
    on([indexedSession, indexBoundary, () => props.remotePromptIndex === null], ([id, boundary, legacy]) => {
      const saved = cached?.prompts?.boundary === boundary ? cached.prompts.index : undefined
      setLegacyPrompts(legacy ? saved : undefined)
      setIndexFailed(false)
      const session = info()
      const before = id && sync().session.history.cursor(id)
      if (!legacy || saved || !id || !session || !before) return
      const controller = new AbortController()
      void readLegacyPromptIndex({
        client: sdk().client,
        session,
        before,
        label: props.promptLabel,
        signal: controller.signal,
      }).then(index => {
        if (!controller.signal.aborted) setLegacyPrompts(index)
      }).catch(error => {
        if (controller.signal.aborted) return
        setIndexFailed(true)
        console.warn("Could not load the session prompt index", error)
      })
      onCleanup(() => controller.abort())
    }),
  )
  const railMessages = createMemo(() => {
    const live = livePrompts()
    const index = olderPrompts()
    if (!indexedSession()) return live.map(message => message.id)
    if (!index) return indexFailed() || props.promptIndexFailed ? live.map(message => message.id) : []
    return [...index.prompts.keys(), ...live.filter(message => !index.prompts.has(message.id)).map(message => message.id)]
  })
  const durationFormats = createMemo(() => ({
    minute: new Intl.NumberFormat(language.intl(), { style: "unit", unit: "minute", unitDisplay: "short" }),
    second: new Intl.NumberFormat(language.intl(), { style: "unit", unit: "second", unitDisplay: "short" }),
  }))
  const [readingTurns, setReadingTurns] = createSignal<string[]>([], {
    equals: (before, after) => before.length === after.length && before.every((id, index) => id === after[index]),
  })
  const historySpace = createMemo(() => {
    const id = sessionID()
    // A cursor can point at an empty page, even on the first send. Only reserve
    // a loader gutter when the reader can actually scroll up. Paging itself
    // is independent of this space and still fills short history pages.
    return webLayout() && id && props.scroll.overflow &&
      !sync().session.history.reachedStart(id) && sync().session.history.more(id) ? historyGutter : 0
  })
  let firstReadingTurn: string | undefined

  let prependAnchor: { key: string; offset: number } | undefined
  let prependReadingKey: VirtualItem["key"] | undefined
  let prependAnchorFrame: number | undefined
  const [prepend, setPrepend] = createStore({ loading: false, indicator: false })
  const clearPrependAnchor = () => {
    firstReadingTurn = undefined
    prependReadingKey = undefined
    if (prepend.loading || prepend.indicator) setPrepend({ loading: false, indicator: false })
    prependAnchor = undefined
    if (prependAnchorFrame === undefined) return
    cancelAnimationFrame(prependAnchorFrame)
    prependAnchorFrame = undefined
  }
  const capturePrependAnchor = () => {
    const root = listRoot()
    if (webLayout() && root && !props.shouldAnchorBottom()) {
      // The first readable row may sit below the loading gutter. Keep that
      // key across adjoining pages until the reader actually changes position.
      prependReadingKey ??= virtualizer.getVirtualItemForOffset(root.scrollTop)?.key
    }
    firstReadingTurn = historySpace() ? timelineRows()[0]?.userMessageID : undefined
    setPrepend("loading", true)
    updatePrependAnchor()
  }
  const updatePrependAnchor = () => {
    // The Web virtualizer preserves the visible key on prepend and accounts for
    // subsequent row measurements. Replaying a saved DOM offset would undo
    // wheel or touch momentum that continues after the page arrives.
    if (webLayout()) return
    const root = listRoot()
    if (!root) return
    const view = root.getBoundingClientRect()
    // Virtual rows are in document order. Stop at the first visible row instead
    // of forcing layout on every overscanned row for each scroll event.
    for (const element of root.querySelectorAll<HTMLElement>("[data-timeline-key]")) {
      const rect = element.getBoundingClientRect()
      if (rect.bottom <= view.top || rect.top >= view.bottom || !element.dataset.timelineKey) continue
      prependAnchor = { key: element.dataset.timelineKey, offset: rect.top - view.top }
      return
    }
  }
  const restorePrependAnchor = (done: boolean) => {
    // A cursor can end on an empty page. No keys were prepended in that case,
    // so the virtualizer has no key change to anchor the removed padding.
    if (
      done &&
      firstReadingTurn &&
      !historySpace() &&
      !props.shouldAnchorBottom() &&
      firstReadingTurn === timelineRows()[0]?.userMessageID
    ) {
      virtualizer.scrollToOffset(Math.max(0, virtualizer.getLogicalScrollOffset() - historyGutter))
    }
    if (done) setPrepend({ loading: false, indicator: false })
    applyPrependAnchor()
  }
  const applyPrependAnchor = () => {
    const root = listRoot()
    if (!root || !prependAnchor) return
    if (prependAnchorFrame !== undefined) cancelAnimationFrame(prependAnchorFrame)
    let frames = 0
    let stable = 0
    const apply = () => {
      prependAnchorFrame = undefined
      const anchor = prependAnchor
      if (!anchor || (webLayout() && props.shouldAnchorBottom())) return
      const element = root.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(anchor.key)}"]`)
      const delta = element
        ? element.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset
        : undefined
      if (delta !== undefined && Math.abs(delta) > 0.5) {
        root.scrollTop += delta
        stable = 0
      } else {
        stable += 1
      }
      frames += 1
      if (stable >= 30 || frames >= 180) {
        if (!prepend.loading) prependAnchor = undefined
        return
      }
      prependAnchorFrame = requestAnimationFrame(apply)
    }
    prependAnchorFrame = requestAnimationFrame(apply)
  }

  const [toolOpen, setToolOpen] = createStore<Record<string, boolean | undefined>>(cached?.toolOpen ?? {})
  const itemKey = createMemo(() => {
    const rows = timelineRows()
    return (index: number) => (rows[index] ? TimelineRow.key(rows[index]) : `removed:${index}`)
  })
  let resizePinnedIndexes: number[] = []
  let resizePinFrame: number | undefined
  let virtualContent: HTMLDivElement | undefined
  let measurementBatch: { scroll?: () => void } | undefined
  let observedOffset = 0
  let correctionOffset: number | undefined
  let publishOffset: ((offset: number, scrolling: boolean) => void) | undefined
  let draggingThumb = false
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return timelineRows().length
    },
    getScrollElement: () => listRoot() ?? null,
    observeElementOffset: (instance, notify) => {
      const publish = (offset: number, scrolling: boolean) => {
        observedOffset = offset
        notify(offset, scrolling)
      }
      publishOffset = publish
      const detach = observeTimelineOffset(instance, publish, handleListScroll)
      return () => {
        if (publishOffset === publish) publishOffset = undefined
        detach?.()
      }
    },
    onChange: (instance) => {
      const range = instance.range
      if (!webLayout()) return
      updateReplySpace(instance)
      if (!range) return
      const ids: string[] = []
      const rows = timelineRows()
      for (let index = range.startIndex; index <= range.endIndex; index++) {
        const row = rows[index]
        if (row?.userMessageID && row.userMessageID !== ids.at(-1)) ids.push(row.userMessageID)
      }
      setReadingTurns(ids)
    },
    initialOffset: () => webLayout()
      ? initialReading?.offset ?? (props.hasMessageTarget() ? 0 : Number.MAX_SAFE_INTEGER)
      : props.shouldAnchorBottom() ? Number.MAX_SAFE_INTEGER : 0,
    initialMeasurementsCache: initialMeasurements,
    estimateSize: (index) => {
      if (!webLayout()) return timelineFallbackItemSize
      const row = timelineRows()[index]
      const tag = row?._tag
      if (tag === "TurnGap") return 24
      if (tag === "CanvasWorkflow") return 36
      if (row?._tag === "AssistantPart" && row.group.type === "part") {
        const ref = row.group.ref
        const part = untrack(() => getMsgPart(ref.messageID, ref.partID))
        if (part?.type === "text") {
          // Treating a multi-line table or code block as a single line mounts
          // several screens of replies before ResizeObserver can correct the range.
          const text = untrack(() => part.text).slice(0, 4096)
          const lines = text.split("\n", 40).length
          return Math.max(timelineFallbackItemSize, 16 + lines * 24)
        }
      }
      return tag === "Thinking" || tag === "Footer" ? 48 : timelineFallbackItemSize
    },
    // Document-flow rows retain fractional heights, including at browser zoom levels.
    measureElement: (element, entry, instance) => {
      const size = entry?.borderBoxSize?.[0]?.blockSize
      if (size !== undefined) return size
      if (!entry && webLayout()) {
        // The mounted window is read together after its children are attached.
        const index = instance.indexFromElement(element)
        return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index)
      }
      return measureElement(element, entry, instance)
    },
    scrollToFn: (offset, options, instance) => {
      if (!webLayout() || !virtualContent) {
        const extent = `${instance.getTotalSize()}px`
        if (virtualContent && virtualContent.style.height !== extent) virtualContent.style.height = extent
        return elementScroll(offset, options, instance)
      }
      const write = () => {
        const root = instance.scrollElement
        if (!virtualContent || !root?.isConnected) return
        // Native wheel movement can precede its scroll event. Apply measured
        // deltas to that position without discarding the user's movement.
        const movement = options.adjustments === undefined ? 0 : root.scrollTop - observedOffset
        const extent = `${instance.getTotalSize()}px`
        if (virtualContent.style.height !== extent) virtualContent.style.height = extent
          // scrollToEnd reconciles against two integer DOM heights after the
          // composer resizes. Keep its final write on the same physical pixel
          // as the row resize, without changing reading or measurement offsets.
          const end = options.adjustments === undefined && !draggingThumb && untrack(props.shouldAnchorBottom) &&
            offset === root.scrollHeight - root.clientHeight
          elementScroll(end ? root.scrollHeight : offset + movement, options, instance)
        if (options.behavior !== "smooth") {
          const top = root.scrollTop
          correctionOffset = top
          if (options.adjustments !== undefined || observedOffset !== top || Math.abs(instance.getLogicalScrollOffset() - top) > 1) {
            publishOffset?.(top, instance.isScrolling)
          }
        }
      }
      // Core accumulates all resize deltas against one offset. Commit the last
      // total once, with the new row geometry, before this delivery can paint.
      if (measurementBatch && options.adjustments !== undefined) measurementBatch.scroll = write
      else write()
    },
    get getItemKey() {
      return itemKey()
    },
    get anchorTo() {
      // Web following is reconciled after row measurement. Core end anchoring
      // also adjusts estimated inserted rows and can pull the viewport backwards.
      // Retain key anchoring while an older history page is being prepended.
      return !webLayout() || prepend.loading ? "end" : "start"
    },
    get followOnAppend() {
      return !webLayout()
    },
    scrollEndThreshold: 80,
    get scrollMargin() {
      return showHeader() ? 64 : 0
    },
    overscan: 20,
    get paddingStart() {
      return historySpace()
    },
    get paddingEnd() {
      return tailSpace()
    },
    rangeExtractor: (range): number[] => {
      const id = !webLayout() || props.shouldAnchorBottom() ? activeMessageID() : undefined
      const active = id ? (messageLastRowIndex().get(id) ?? -1) : -1
      const height = listRoot() && webLayout() ? virtualizer.scrollRect?.height : 0
      // In a short archive, reversing the wheel repeatedly remounted exactly
      // the same Markdown, file cards and action icons. Retain mounted rows,
      // but never recreate an offscreen row just because its height was cached
      // during an earlier visit.
      const retainMeasured = height && range.count <= 64 && virtualizer.getTotalSize() <= height * 6
      const window = defaultRangeExtractor(retainMeasured ? { ...range, overscan: range.count } : range)
      // A page can complete a long tool turn with several large tables.
      // Mount only the near edge above the reader on arrival, retaining
      // already painted rows. Subsequent scrolling uses the normal buffer.
      const indexes = height
        ? window.filter((index) => {
            if (index >= range.startIndex && index <= range.endIndex + 3) return true
            const item = virtualizer.measurementsCache[index]
            if (firstReadingTurn && index < range.startIndex && item &&
              !virtualizer.elementsCache.get(item.key)?.isConnected) {
              const start = virtualizer.measurementsCache[range.startIndex]?.start
              if (start !== undefined) return start - item.end < height * historyLead
            }
            if (index >= range.startIndex - 3 && index < range.startIndex) return true
            if (retainMeasured && item && virtualizer.elementsCache.get(item.key)?.isConnected) return true
            if (index < range.startIndex - range.overscan || index > range.endIndex + range.overscan) return false
            const edge = virtualizer.measurementsCache[index < range.startIndex ? range.startIndex : range.endIndex]
            return !item || !edge || (index < range.startIndex ? edge.start - item.end : item.start - edge.end) < height
          })
        : window
      if (!resizePinnedIndexes.length && active < 0) return indexes
      return filterVirtualIndexes(
        [...new Set([...resizePinnedIndexes, ...indexes, ...(active < 0 ? [] : [active])])].sort((a, b) => a - b),
        range.count,
      )
    },
  })
  function updateReplySpace(instance: Virtualizer<HTMLDivElement, HTMLDivElement>) {
    const id = replySpace.messageID
    if (!id) return
    const rows = timelineRows()
    const start = messageRowIndex().get(id)
    if (start === undefined) return
    const index = start + Number(rows[start]?._tag === "TurnGap")
    const first = instance.measurementsCache[index]
    const last = instance.measurementsCache[rows.length - 1]
    if (!first || !last || first.key !== TimelineRow.key(rows[index]) || last.key !== TimelineRow.key(rows.at(-1)!))
      return
    // Capture the visible room once. Recomputing it from a following scroll
    // offset also includes this spacer and repeatedly shrinks it on each frame.
    const height =
      replySpace.height ??
      Math.max(0, (instance.scrollRect?.height ?? 0) - 24 - (first.start - instance.getLogicalScrollOffset()))
    setReplySpace({ height, size: Math.max(0, height - (last.end - first.start)) })
  }
  let newestPrompt: { id: string; created: number } | undefined
  let pendingReply: string | undefined
  createEffect(
    on(
      () => {
        const pending = projection.lastSteer()
        const message = pending ? projection.steers().get(pending)?.message : livePrompts().at(-1)
        return (
          message && {
            id: message.id,
            created: message.time.created,
          }
        )
      },
      (message) => {
        if (!message) return
        if (message.id !== newestPrompt?.id) {
          const previous = newestPrompt
          // Backfill can temporarily remove a prompt's parts. Only newer user metadata
          // admits a reply space; restored historical content must not start a new turn.
          if (
            previous &&
            (message.created < previous.created || (message.created === previous.created && message.id < previous.id))
          )
            return
          newestPrompt = { id: message.id, created: message.created }
          // Reserve below the new prompt even while the reader is inspecting history.
          // The host owns following; replacing the old space before parts arrive
          // shrinks the scroll range and lets the browser clamp the reading position.
          pendingReply = previous && webLayout() && !prepend.loading ? message.id : undefined
        }
        if (message.id !== pendingReply || message.id === replySpace.messageID) return
        setReplySpace({ messageID: message.id, height: undefined })
        updateReplySpace(virtualizer)
      },
    ),
  )
  createEffect(() => {
    const id = replySpace.messageID
    // A message may only be hidden optimistically until its rewind finishes.
    if (!id || props.reverting || messageByID().has(id) || projection.steers().has(id)) return
    // Undo/removal retires this turn. Redo restores history, not a new admission.
    pendingReply = undefined
    setReplySpace({ messageID: undefined, size: 0, height: undefined })
  })
  const resizeItem = virtualizer.resizeItem
  let legacyEndFrame: number | undefined
  const anchorResizedBottom = () => {
    if (!props.shouldAnchorBottom() || draggingThumb) return
    const root = listRoot()
    if (!webLayout()) {
      if (props.hasScrollGesture()) return
      if (legacyEndFrame === undefined) legacyEndFrame = requestAnimationFrame(() => {
        legacyEndFrame = undefined
        if (props.shouldAnchorBottom() && !props.hasScrollGesture()) virtualizer.scrollToEnd()
      })
      return
    }
    const height = virtualizer.scrollRect?.height
    if (!virtualContent || !root?.isConnected || !height || (initialReading && !restoredReading)) return
    const total = virtualizer.getTotalSize()
    const bottom = total + virtualizer.options.scrollMargin
    const end = Math.max(0, bottom - height)
    if (Math.abs(end - observedOffset) < 1) return
    const extent = `${total}px`
    if (virtualContent.style.height !== extent) virtualContent.style.height = extent
    // The virtual viewport height is rounded. While following the tail, let
    // the browser clamp to its actual bottom at fractional display scales.
    root.scrollTop = bottom
    const top = root.scrollTop
    correctionOffset = top
    if (observedOffset !== top) publishOffset?.(top, virtualizer.isScrolling)
  }
  const applyRowSize = (index: number, size: number) => {
    const item = virtualizer.measurementsCache[index]
    const previous = item ? (virtualizer.itemSizeCache.get(item.key) ?? item.size) : undefined
    const height = virtualizer.scrollRect?.height
    if (height && previous !== undefined && Math.abs(size - previous) > height) {
      // ResizeObserver is already delivering measured sizes. Reading live DOM rects
      // here forces style/layout again for each row in the same delivery.
      const top = virtualizer.getLogicalScrollOffset()
      resizePinnedIndexes = virtualizer
        .getVirtualItems()
        .filter((item) => item.end > top && item.start < top + height)
        .map((item) => item.index)
      if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
      resizePinFrame = requestAnimationFrame(() => {
        resizePinFrame = requestAnimationFrame(() => {
          resizePinFrame = undefined
          resizePinnedIndexes = []
        })
      })
    }
    resizeItem(index, size)
    if (!webLayout() && size !== previous && listRoot()) anchorResizedBottom()
  }
  const measuredRows = new Map<VirtualItem["key"], { index: number; size: number }>()
  const mountedRows = new Set<HTMLDivElement>()
  let disposed = false
  function measureMountedRows() {
    const root = listRoot()
    if (disposed || !root?.isConnected) return
    for (const row of mountedRows) {
      if (root.contains(row)) virtualizer.resizeItem(virtualizer.indexFromElement(row), row.getBoundingClientRect().height)
    }
    mountedRows.clear()
  }
  function observeRow(element: HTMLDivElement) {
    virtualizer.measureElement(element)
    if (!webLayout()) return
    // Waiting for the first observer delivery can present estimated heights
    // for a whole turn. Read all newly attached boxes before any size writes.
    if (!mountedRows.size) queueMicrotask(measureMountedRows)
    mountedRows.add(element)
  }
  virtualizer.resizeItem = (index, size) => {
    const item = virtualizer.measurementsCache[index]
    if (!item || !webLayout()) return applyRowSize(index, size)
    if (size === (virtualizer.itemSizeCache.get(item.key) ?? item.size) && !measuredRows.has(item.key)) return
    // ResizeObserver delivers a whole set of boxes before paint. Publish them
    // together in this delivery, including when their total height is unchanged.
    if (!measuredRows.size) queueMicrotask(() => {
      if (disposed) return
      batch(() => {
        // Core retains each size and accumulates scroll corrections. Publish the
        // resulting range once instead of reconciling the entire Solid store per row.
        const options = virtualizer.options
        const notify = options.onChange
        let changed: Virtualizer<HTMLDivElement, HTMLDivElement> | undefined
        options.onChange = instance => { changed = instance }
        const pending: { scroll?: () => void } = {}
        measurementBatch = pending
        try {
          for (const [key, measured] of measuredRows) {
            const current = virtualizer.measurementsCache[measured.index]?.key === key
              ? measured.index
              : virtualItemByKey().get(key)?.index
            if (current !== undefined && virtualizer.options.getItemKey(current) === key) applyRowSize(current, measured.size)
          }
        } finally {
          measuredRows.clear()
          measurementBatch = undefined
          options.onChange = notify
        }
        if (changed) notify(changed, false)
        pending.scroll?.()
      })
    })
    measuredRows.set(item.key, { index, size })
  }
  onCleanup(() => {
    disposed = true
    if (legacyEndFrame !== undefined) cancelAnimationFrame(legacyEndFrame)
    measuredRows.clear()
    mountedRows.clear()
  })
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) => {
    if (props.shouldAnchorBottom()) return false
    // Remeasured rows above the viewport must preserve the reading position in
    // both directions. Skipping upward scrolls lets old height estimates move
    // already visible text after the wheel gesture has stopped.
    const offset = virtualizer.getLogicalScrollOffset()
    // At the start of the complete transcript, the document edge is the anchor.
    if (webLayout() && !historySpace() && offset <= 1) return false
    if (prependReadingKey !== undefined) {
      const anchor = virtualItemByKey().get(prependReadingKey)
      if (anchor && virtualizer.options.getItemKey(anchor.index) === prependReadingKey) return item.index < anchor.index
    }
    const turnStart = firstReadingTurn && messageRowIndex().get(firstReadingTurn)
    // In the loading gutter the first readable row sits below the viewport edge.
    // Rows inserted into that gap must preserve the original text as they grow.
    if (typeof turnStart === "number") {
      // Prepending creates a new TurnGap for the formerly first message.
      const reading = turnStart + Number(timelineRows()[turnStart]?._tag === "TurnGap")
      const start = virtualizer.measurementsCache[reading]?.start
      if (item.index < reading && start !== undefined && offset >= start - historyGutter - 1 && offset <= start)
        return true
    }
    const anchor = virtualizer.getVirtualItemForOffset(offset)?.index
    return anchor !== undefined && item.index < anchor
  }
  const changeWebToolOpen = (key: string, open: boolean | undefined, nestedKeys: string[] = []) => {
    // Inspecting a detail owns the scroll position; automatic process state changes still follow the stream.
    if (open !== undefined) {
      props.onPauseAutoScroll()
      const root = listRoot()
      // Replace an unfinished scrollToEnd target before detail growth moves its last row.
      if (root) virtualizer.scrollToOffset(root.scrollTop)
    }
    setToolOpen(
      produce((state) => {
        if (open === false)
          nestedKeys.forEach((nested) => {
            state[nested] = false
          })
        state[key] = open
      }),
    )
  }
  const virtualItemByKey = createMemo(
    () => new Map(virtualizer.getVirtualItems().map((item) => [item.key, item] as const)),
  )
  const virtualRowKeys = createMemo(() => virtualizer.getVirtualItems().map((item) => item.key as string), [], { equals: same })
  const virtualGaps = createMemo(() => {
    if (!webLayout()) return
    const items = virtualizer.getVirtualItems()
    const gaps = new Map<VirtualItem["key"], number>()
    for (let i = 1; i < items.length; i++) {
      if (items[i].index !== items[i - 1].index + 1) gaps.set(items[i].key, items[i].start - items[i - 1].end)
    }
    return gaps.size ? gaps : undefined
  })
  const viewportMetrics: TimelineViewport = (el) => {
    const height = virtualizer.scrollRect?.height
    if (!height || !webLayout() || el !== virtualizer.scrollElement) return
    const total = virtualizer.getTotalSize() + (showHeader() ? 64 : 0)
    return { height, contentHeight: total - historySpace(), scrollRange: Math.max(0, total - height), offset: virtualizer.getLogicalScrollOffset() }
  }
  const reveal = (id: string) => {
    const start = messageRowIndex().get(id)
    if (start === undefined || !virtualizer.scrollElement?.isConnected) return false
    const index = start + Number(timelineRows()[start]?._tag === "TurnGap")
    virtualizer.scrollToIndex(index, { align: "start" })
    return true
  }
  // A router transition can construct a second transcript while its DOM is detached.
  // Publish the scroller and its commands as one unit, only once it is on screen.
  const bindViewport = () => {
    const root = listRoot()
    if (!root?.isConnected || !virtualContent || !root.contains(virtualContent)) return
    if (mountedRows.size) measureMountedRows()
    props.bindViewport(root, {
      content: virtualContent,
      initiallyPaused: webLayout() ? !!initialReading || props.hasMessageTarget() : undefined,
      reveal,
      end: () => virtualizer.scrollToEnd(),
      capture: capturePrependAnchor,
      restore: restorePrependAnchor,
      viewport: viewportMetrics,
    })
    if (initialReading && !restoredReading && virtualizer.scrollElement === root && !props.hasMessageTarget()) {
      const index = timelineRows().findIndex(row => TimelineRow.key(row) === initialReading.key)
      const item = virtualizer.measurementsCache[index]
      if (item) {
        restoredReading = true
        virtualizer.scrollToOffset(item.start - initialReading.top, { behavior: "instant" })
      }
    }
  }

  const virtualHeight = createMemo(() => webLayout() ? virtualizer.getTotalSize() : undefined)
  createEffect(on(virtualHeight, height => {
    if (height !== undefined && listRoot()?.isConnected) props.onContentResize()
  }, { defer: true }))
  createEffect(on(listRoot, root => {
    if (root && virtualContent) {
      bindViewport()
      const observer = new ResizeObserver(() => {
        bindViewport()
        if (webLayout()) {
          props.onContentResize()
          anchorResizedBottom()
        }
      })
      observer.observe(root)
      onCleanup(() => observer.disconnect())
    }
  }))
  createEffect(() => {
    if (!timelineRows().length) return
    if (webLayout()) virtualizer.getTotalSize()
    else if (props.shouldAnchorBottom() && !props.hasScrollGesture()) clearPrependAnchor()
    anchorResizedBottom()
  })

  onCleanup(() => {
    clearPrependAnchor()
    timelineCache.delete(ownerSessionKey)
    timelineCache.set(ownerSessionKey, {
      measurements: virtualizer.takeSnapshot(),
      prompts: legacyPrompts() ? { boundary: indexBoundary(), index: legacyPrompts()! } : undefined,
      reading,
      toolOpen: { ...toolOpen },
      replySpace: replySpace.messageID
        ? { messageID: replySpace.messageID, size: replySpace.size, height: replySpace.height }
        : undefined,
    })
    while (timelineCache.size > 16) timelineCache.delete(timelineCache.keys().next().value!)
    if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
  })

  const [title, setTitle] = createStore({
    draft: "",
    editing: false,
    menuOpen: false,
    pendingRename: false,
    pendingShare: false,
  })
  let titleRef: HTMLInputElement | undefined

  const [share, setShare] = createStore({
    open: false,
    dismiss: null as "escape" | "outside" | null,
  })
  let more: HTMLButtonElement | undefined

  let historyGestureTop: number | undefined
  let previousHistoryTop = 0
  const endHistoryGesture = () => {
    historyGestureTop = undefined
  }
  const bindListRoot = (root: HTMLDivElement) => {
    if (root === listRoot()) return
    listRoot()?.removeEventListener("scrollend", endHistoryGesture)
    root.addEventListener("scrollend", endHistoryGesture)
    previousHistoryTop = root.scrollTop
    setListRoot(root)
    bindViewport()
  }

  const requestGestureHistory = (top: number) => {
    props.onHistoryScroll(true, true, top)
    // capturePrependAnchor runs synchronously only when there really is a page to load.
    if (prepend.loading) setPrepend("indicator", true)
    endHistoryGesture()
  }
  const markListGesture = (root: HTMLDivElement, delta: number, source: EventTarget | null = root) => {
    endHistoryGesture()
    if (scrollWheelOwner(root, source, delta) !== root) return false
    if (webLayout() && delta < 0) props.onPauseAutoScroll()
    props.onMarkScrollGesture(root)
    if (delta < 0) {
      const top = webLayout() && virtualizer.scrollElement === root ? virtualizer.getLogicalScrollOffset() : root.scrollTop
      if (top < historyLoadDistance) requestGestureHistory(top)
      // Input can precede a clamped native scroll. Use the actual scroll event to request history.
      else historyGestureTop = top
    }
    return true
  }
  const handleListWheel = (event: WheelEvent & { currentTarget: HTMLDivElement }) => {
    if (!prepend.loading) clearPrependAnchor()
    const root = event.currentTarget
    const delta = normalizeWheelDelta({
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      rootHeight: event.deltaMode === 2 ? root.clientHeight : 0,
    })
    if (!delta || event.ctrlKey || event.defaultPrevented || !markListGesture(root, delta, event.target)) return
    const height = virtualizer.scrollRect?.height
    if (!webLayout() || !height || !event.cancelable || event.shiftKey || event.deltaX !== 0) return
    // markListGesture already established that neither the tool output nor
    // the process list can scroll in this direction. Chromium can still
    // consume the wheel at a fractional inner edge instead of chaining it.
    const handoff = event.target instanceof Element && !!event.target.closest(".assistant-process-steps")
    if (!handoff && Math.abs(delta) < height * (delta < 0 ? historyLead : 0.7)) return
    // The last row may have grown while unmounted. A wheel jump to the end
    // must keep following as that row is measured, not stop at its old estimate.
    const next = root.scrollTop + delta
    if (delta > 0 && next >= virtualizer.getTotalSize() - height) {
      event.preventDefault()
      props.onResumeScroll()
      return
    }
    // The middle row can be mounted while the leading edge is still a spacer.
    // For disjoint viewports commit the offset and new rows in the same turn.
    if (!handoff && Math.abs(delta) < height) {
      const edge = virtualizer.getVirtualItemForOffset(delta < 0 ? Math.max(0, next) : next + height - 1)
      if (edge && virtualizer.elementsCache.get(edge.key)?.isConnected) return
    }
    event.preventDefault()
    root.scrollTo({ top: next, behavior: "instant" })
    const actual = root.scrollTop
    if (Math.abs(actual - observedOffset) > 1) publishOffset?.(actual, true)
  }

  const handleListTouchStart = (event: TouchEvent) => {
    endHistoryGesture()
    if (!prepend.loading) clearPrependAnchor()
    touchGesture = event.touches[0]?.clientY
  }

  const handleListTouchMove = (event: TouchEvent & { currentTarget: HTMLDivElement }) => {
    const next = event.touches[0]?.clientY
    const prev = touchGesture
    touchGesture = next
    if (next === undefined || prev === undefined) return

    const delta = prev - next
    if (!delta) return

    if (event.touches.length === 1) markListGesture(event.currentTarget, delta, event.target)
  }

  const handleListTouchEnd = () => {
    touchGesture = undefined
  }

  const handleListPointerDown = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    endHistoryGesture()
    if (!prepend.loading) clearPrependAnchor()
    props.onMarkScrollGesture(event.target)
  }

  const handleListPointerMove = (event: PointerEvent) => {
    if (event.buttons !== 1) return
    props.onMarkScrollGesture(event.target)
  }

  const handleListKeyDown = (event: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    const key = scrollKey(event)
    if (!key) return
    if (!isScrollKeyTarget(event.target, key)) return
    if (scrollKeyOwner(event.currentTarget, event.target, key) !== event.currentTarget) return
    if (!prepend.loading) clearPrependAnchor()
    const root = event.currentTarget
    // Measuring newly mounted history rows can cancel the browser's smooth
    // scroll midway. Home has an exact destination in the virtual timeline.
    if (webLayout() && key === "home" && root.scrollHeight > root.clientHeight) {
      props.onPauseAutoScroll()
      props.onMarkScrollGesture(root)
      root.scrollTo({ top: 0, behavior: "instant" })
      requestGestureHistory(0)
      return
    }
    const delta = key === "home" ? -Infinity : key === "up" ? -40 : key === "page-up" ? -root.clientHeight * 0.8 : 1
    markListGesture(root, delta)
  }

  function handleListScroll(root: HTMLDivElement, top: number) {
    if (sessionKey() !== ownerSessionKey) return
    if (prepend.loading) updatePrependAnchor()
    props.onScheduleScrollState(root)
    const correction = correctionOffset !== undefined && Math.abs(top - correctionOffset) < 1
    correctionOffset = undefined
    const towardHistory = !correction && top < previousHistoryTop && props.hasScrollGesture()
    previousHistoryTop = top
    if (!correction && historyGestureTop !== undefined && top < historyGestureTop && top < historyLoadDistance) requestGestureHistory(top)
    else if (!correction && !draggingThumb) props.onHistoryScroll(false, towardHistory, top)
    if (!correction && props.hasScrollGesture()) {
      if (webLayout()) prependReadingKey = prepend.loading ? virtualizer.getVirtualItemForOffset(top)?.key : undefined
      restoredReading = true
      props.onUserScroll()
      props.onAutoScrollHandleScroll(top)
      props.onMarkScrollGesture(root)
    }
    if (!webLayout()) return
    if (props.shouldAnchorBottom()) {
      reading = undefined
      return
    }
    const item = virtualizer.getVirtualItemForOffset(top + (virtualizer.scrollRect?.height ?? 0) / 2)
    if (item) reading = { key: item.key, top: item.start - top, offset: top }
  }

  onCleanup(() => {
    listRoot()?.removeEventListener("scrollend", endHistoryGesture)
    const root = listRoot()
    if (root) props.bindViewport(root, undefined)
  })

  const viewShare = () => {
    const url = shareUrl()
    if (!url) return
    platform.openLink(url)
  }

  const errorMessage = (err: unknown) => {
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error) return err.message
    return language.t("common.requestFailed")
  }

  const shareMutation = useMutation(() => ({
    mutationFn: (id: string) => serverSDK().client.session.share({ sessionID: id }),
    onError: (err) => {
      console.error("Failed to share session", err)
    },
  }))

  const unshareMutation = useMutation(() => ({
    mutationFn: (id: string) => serverSDK().client.session.unshare({ sessionID: id }),
    onError: (err) => {
      console.error("Failed to unshare session", err)
    },
  }))

  const titleMutation = useMutation(() => ({
    mutationFn: async (input: { id: string; title: string }) => {
      const current = sync()
      await sdk().client.session.update({ sessionID: input.id, title: input.title })
      return current
    },
    onSuccess: (current, input) => {
      const session = current.session.get(input.id)
      if (session) current.session.remember({ ...session, title: input.title })
      if (sync() === current && sessionID() === input.id) setTitle("editing", false)
    },
    onError: (err) => {
      showToast({
        title: language.t("common.requestFailed"),
        description: errorMessage(err),
      })
    },
  }))

  const shareSession = () => {
    const id = sessionID()
    if (!id || shareMutation.isPending) return
    if (!shareEnabled()) return
    shareMutation.mutate(id)
  }

  const unshareSession = () => {
    const id = sessionID()
    if (!id || unshareMutation.isPending) return
    if (!shareEnabled()) return
    unshareMutation.mutate(id)
  }
  const copyShareUrl = () => {
    const url = shareUrl()
    if (!url) return
    void navigator.clipboard
      .writeText(url)
      .then(() =>
        showToast({
          variant: "success",
          icon: "circle-check",
          title: language.t("session.share.copy.copied"),
          description: url,
        }),
      )
      .catch((err: unknown) =>
        showToast({
          title: language.t("common.requestFailed"),
          description: errorMessage(err),
        }),
      )
  }
  const selectShareUrlText: JSX.EventHandler<HTMLDivElement, MouseEvent> = (event) => {
    const selection = window.getSelection()
    if (!selection) return
    const range = document.createRange()
    range.selectNodeContents(event.currentTarget)
    selection.removeAllRanges()
    selection.addRange(range)
  }

  createEffect(
    on(
      sessionKey,
      () =>
        setTitle({
          draft: "",
          editing: false,
          menuOpen: false,
          pendingRename: false,
          pendingShare: false,
        }),
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [parentID(), childTaskDescription()] as const,
      ([id, description]) => {
        if (!id || description) return
        if (sync().data.message[id] !== undefined) return
        void sync().session.sync(id)
      },
      { defer: true },
    ),
  )

  const openTitleEditor = () => {
    if (!sessionID() || parentID()) return
    setTitle({ editing: true, draft: titleLabel() ?? "" })
    if (webLayout()) {
      dialog.show(() => {
        createEffect(() => {
          if (!title.editing) dialog.close()
        })
        onCleanup(() => setTitle("editing", false))
        return (
          <DialogV2 fit>
            <DialogHeader>
              <DialogTitleGroup title={language.t("common.rename")} description={undefined} />
            </DialogHeader>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                saveTitleEditor()
              }}
            >
              <div class="px-6 pb-4">
                <TextField
                  value={title.draft}
                  onChange={(value) => setTitle("draft", value)}
                  autofocus
                  disabled={titleMutation.isPending}
                  aria-label={language.t("common.rename")}
                />
              </div>
              <DialogFooter>
                <ButtonV2 type="button" onClick={closeTitleEditor}>
                  {language.t("common.cancel")}
                </ButtonV2>
                <ButtonV2 type="submit" variant="contrast" disabled={titleMutation.isPending || !title.draft.trim()}>
                  {language.t("common.save")}
                </ButtonV2>
              </DialogFooter>
            </form>
          </DialogV2>
        )
      })
      return
    }
    requestAnimationFrame(() => {
      if (!titleRef) return
      titleRef.focus()
      titleRef.select()
    })
  }

  const closeTitleEditor = () => {
    if (titleMutation.isPending) return
    setTitle("editing", false)
  }

  const saveTitleEditor = () => {
    const id = sessionID()
    if (!id) return
    if (titleMutation.isPending) return

    const next = title.draft.trim()
    if (!next || next === (titleLabel() ?? "")) {
      setTitle("editing", false)
      return
    }

    titleMutation.mutate({ id, title: next })
  }

  const navigateAfterSessionRemoval = (sessionID: string, parentID?: string, nextSessionID?: string) => {
    if (params.id !== sessionID) return
    const href = (id: string) =>
      params.serverKey ? sessionHref(requireServerKey(params.serverKey), id) : legacySessionHref(sdk().directory, id)
    if (parentID) {
      navigate(href(parentID))
      return
    }
    if (nextSessionID) {
      navigate(href(nextSessionID))
      return
    }
    if (params.serverKey) {
      tabs.newDraft({ server: requireServerKey(params.serverKey), directory: sdk().directory })
      return
    }
    navigate(`/${params.dir}/session`)
  }

  const archiveSession = async (sessionID: string) => {
    const session = sync().session.get(sessionID)
    if (!session) return

    const sessions = sync().data.session ?? []
    const index = sessions.findIndex((s) => s.id === sessionID)
    const nextSession = index === -1 ? undefined : (sessions[index + 1] ?? sessions[index - 1])

    await sdk()
      .client.session.update({ sessionID, time: { archived: Date.now() } })
      .then(() => {
        sync().set(
          produce((draft) => {
            const index = draft.session.findIndex((s) => s.id === sessionID)
            if (index !== -1) draft.session.splice(index, 1)
          }),
        )
        sync().session.evict(sessionID)
        navigateAfterSessionRemoval(sessionID, session.parentID, nextSession?.id)
        notifySessionTabsRemoved({ directory: sdk().directory, sessionIDs: [sessionID] })
      })
      .catch((err) => {
        showToast({
          title: language.t("common.requestFailed"),
          description: errorMessage(err),
        })
      })
  }

  const deleteSession = async (sessionID: string) => {
    const session = sync().session.get(sessionID)
    if (!session) return false

    const sessions = (sync().data.session ?? []).filter((s) => !s.parentID && !s.time?.archived)
    const index = sessions.findIndex((s) => s.id === sessionID)
    const nextSession = index === -1 ? undefined : (sessions[index + 1] ?? sessions[index - 1])

    const result = await sdk()
      .client.session.delete({ sessionID })
      .then((x) => x.data)
      .catch((err) => {
        showToast({
          title: language.t("session.delete.failed.title"),
          description: errorMessage(err),
        })
        return false
      })

    if (!result) return false

    const removed = new Set<string>([sessionID])
    const byParent = new Map<string, string[]>()
    for (const item of sync().data.session) {
      const parentID = item.parentID
      if (!parentID) continue
      const existing = byParent.get(parentID)
      if (existing) {
        existing.push(item.id)
        continue
      }
      byParent.set(parentID, [item.id])
    }

    const stack = [sessionID]
    while (stack.length) {
      const parentID = stack.pop()
      if (!parentID) continue

      const children = byParent.get(parentID)
      if (!children) continue

      for (const child of children) {
        if (removed.has(child)) continue
        removed.add(child)
        stack.push(child)
      }
    }

    navigateAfterSessionRemoval(sessionID, session.parentID, nextSession?.id)

    sync().set(
      produce((draft) => {
        draft.session = draft.session.filter((s) => !removed.has(s.id))
      }),
    )

    for (const id of removed) {
      sync().session.evict(id)
    }
    notifySessionTabsRemoved({ directory: sdk().directory, sessionIDs: [...removed] })
    return true
  }

  const navigateParent = () => {
    const id = parentID()
    if (!id) return
    navigate(
      params.serverKey ? sessionHref(requireServerKey(params.serverKey), id) : legacySessionHref(sdk().directory, id),
    )
  }

  function DialogDeleteSession(props: { sessionID: string }) {
    const name = createMemo(
      () => sessionTitle(sync().session.get(props.sessionID)?.title) ?? language.t("command.session.new"),
    )
    const handleDelete = async () => {
      await deleteSession(props.sessionID)
      dialog.close()
    }

    if (settings.general.newLayoutDesigns())
      return (
        <DialogV2 fit>
          <DialogHeader hideClose>
            <DialogTitleGroup
              title={language.t("session.delete.title")}
              description={language.t("session.delete.confirm", { name: name() })}
            />
          </DialogHeader>
          <DialogFooter>
            <ButtonV2 variant="ghost" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </ButtonV2>
            <ButtonV2 variant="danger" onClick={handleDelete}>
              {language.t("session.delete.button")}
            </ButtonV2>
          </DialogFooter>
        </DialogV2>
      )

    return (
      <Dialog title={language.t("session.delete.title")} fit>
        <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3">
          <div class="flex flex-col gap-1">
            <span class="text-14-regular text-text-strong">
              {language.t("session.delete.confirm", { name: name() })}
            </span>
          </div>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button variant="primary" size="large" onClick={handleDelete}>
              {language.t("session.delete.button")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  const workingTurn = (userMessageID: string) => sessionStatus().type !== "idle" && activeMessageID() === userMessageID

  const turnDurationMs = (userMessageID: string) => {
    const message = messageByID().get(userMessageID)
    if (!message || message.role !== "user") return
    const end = (assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages).reduce<number | undefined>(
      (max, item) => {
        const completed = item.time.completed
        if (typeof completed !== "number") return max
        if (max === undefined) return completed
        return Math.max(max, completed)
      },
      undefined,
    )
    if (typeof end !== "number") return
    if (end < message.time.created) return
    return end - message.time.created
  }


  const webTimingReply = (userMessageID: string) =>
    assistantMessagesByParent().get(userMessageID)?.findLast((reply) => {
      const parts = getMsgParts(reply.id)
      return !parts.length || !parts.every(isWebMemoryNotification)
    })
  const settledWebTimingReplyID = createMemo<string | undefined>((previous) => {
    if (!webLayout()) return
    // The next run can report busy before its user message becomes visible.
    if (sessionStatus().type !== "idle") return previous
    const latest = props.userMessages.at(-1)
    if (!latest) return
    const reply = webTimingReply(latest.id)
    return reply?.time.completed === undefined ? previous : reply.id
  })

  const assistantCopyPartID = (userMessageID: string) => {
    if (workingTurn(userMessageID)) return null
    if (webLayout() && (projection.webTurnTail().get(userMessageID) ?? userMessageID) !== userMessageID) return null
    const messages = assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages

    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!message) continue

      const parts = getMsgParts(message.id)
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (
          !part ||
          part.type !== "text" ||
          !part.text?.trim() ||
          isWebMemoryNotification(part) ||
          (webLayout() && isWebCompactionContext(part))
        )
          continue
        return part.id
      }
    }
  }

  const renderAssistantPartGroup = (
    row: Accessor<TimelineRowMap["AssistantPart"]>,
    onSizeChange?: () => void,
    process = false,
  ) => {
    if (row().group.type === "context") {
      const parts = createMemo(() => {
        const group = row().group
        if (group.type !== "context") return emptyTools
        return group.refs
          .map((ref) => getMsgPart(ref.messageID, ref.partID))
          .filter((part): part is ToolPart => part?.type === "tool")
      })
      const contextOpenKey = () => `context:${row().group.key}`
      const open = createMemo(() => {
        return toolOpen[contextOpenKey()] === true
      })

      return (
        <Show
          when={webLayout()}
          fallback={
            <ContextToolGroup
              parts={parts()}
              open={open()}
              onOpenChange={(value) => setToolOpen(contextOpenKey(), value)}
              busy={
                workingTurn(row().userMessageID) && lastAssistantGroupKey().get(row().userMessageID) === row().group.key
              }
              onSizeChange={onSizeChange}
            />
          }
        >
          <WebContextGroup
            parts={parts()}
            inline={process}
            open={open()}
            onOpenChange={(open) => changeWebToolOpen(contextOpenKey(), open, parts().map(partTextKey))}
            partOpen={(part) => toolOpen[partTextKey(part)] === true}
            onPartOpenChange={(part, open) => changeWebToolOpen(partTextKey(part), open)}
          />
        </Show>
      )
    }

    const message = createMemo(() => {
      const group = row().group
      if (group.type !== "part") return
      return messageByID().get(group.ref.messageID)
    })
    const part = createMemo(() => {
      const group = row().group
      if (group.type !== "part") return
      return getMsgPart(group.ref.messageID, group.ref.partID)
    })
    const defaultOpen = createMemo(() => {
      const item = part()
      if (!item) return
      return partDefaultOpen(item, settings.general.shellToolPartsExpanded(), settings.general.editToolPartsExpanded())
    })

    return (
      <Show when={message()}>
        {(message) => (
          <Show when={part()}>
            {(part) => {
              const content = (expanded?: boolean) => (
                <>
                  <Show when={row().memoryPaths}>
                    {(paths) => <WebMemoryNotice paths={paths()} />}
                  </Show>
                  <Show when={!webLayout() || !isWebMemoryNotification(part())}>
                    <Show
                      when={webLayout() && (part().type === "compaction" || webCompactionFailure(part()))}
                      fallback={
                        <MessagePart
                          part={part()}
                          message={message()}
                          showAssistantCopyPartID={webLayout() ? null : assistantCopyPartID(row().userMessageID)}
                          turnDurationMs={turnDurationMs(row().userMessageID)}
                          useV2Actions={settings.general.newLayoutDesigns()}
                          defaultOpen={defaultOpen()}
                          toolOpen={expanded ?? toolOpen[partTextKey(part())] ?? defaultOpen()}
                          onToolOpenChange={(open) => {
                            if (expanded === undefined) setToolOpen(partTextKey(part()), open)
                          }}
                          deferToolContent
                          virtualizeDiff={false}
                          onContentRendered={onSizeChange}
                        />
                      }
                    >
                      <Show
                        when={webCompactionFailure(part())}
                        fallback={
                          <WebCompactionNotice
                            message={message()}
                            auto={
                              part().type === "compaction" && (part() as Extract<PartType, { type: "compaction" }>).auto
                            }
                          />
                        }
                      >
                        {(failure) => <WebCompactionFailureNotice interrupted={failure().interrupted} />}
                      </Show>
                    </Show>
                  </Show>
                </>
              )
              const tool = createMemo(() => {
                const value = part()
                return process &&
                  value.type === "tool" &&
                  (["write", "edit", "apply_patch", "bash", "skill", "task", "webfetch", "websearch"].includes(
                    value.tool,
                  ) ||
                    !ToolRegistry.render(value.tool))
                  ? value
                  : undefined
              })
              return (
                <Show
                  when={
                    process && !webCompactionFailure(part()) && (part().type === "reasoning" || part().type === "text")
                  }
                  fallback={
                    <Show when={tool()} fallback={content()}>
                      {(tool) => (
                        <WebToolStep
                          part={tool()}
                          onContentRendered={onSizeChange}
                          onOpenFile={props.onOpenReview}
                          open={toolOpen[partTextKey(part())] ?? defaultOpen() ?? false}
                          onOpenChange={(open) => changeWebToolOpen(partTextKey(part()), open)}
                        >
                          {content(true)}
                        </WebToolStep>
                      )}
                    </Show>
                  }
                >
                  <WebThinkingStep
                    text={(part() as Extract<PartType, { type: "reasoning" | "text" }>).text}
                    note={part().type === "text"}
                    open={toolOpen[partTextKey(part())] === true}
                    onOpenChange={(open) => changeWebToolOpen(partTextKey(part()), open)}
                  >
                    <MessagePart part={part()} message={message()} onContentRendered={onSizeChange} />
                  </WebThinkingStep>
                </Show>
              )
            }}
          </Show>
        )}
      </Show>
    )
  }

  function TimelineRowFrame(input: { row: Accessor<FramedTimelineRow>; children: JSX.Element }) {
    const anchor = () => {
      const row = input.row()
      return row._tag === "CommentStrip" || (row._tag === "UserMessage" && row.anchor)
    }
    const previousAssistantPart = () => {
      const row = input.row()
      return (row._tag === "AssistantPart" || row._tag === "Process") && row.previousAssistantPart
    }

    return (
      <div
        id={anchor() ? props.anchor(input.row().userMessageID) : undefined}
        data-message-id={input.row().userMessageID}
        data-timeline-row={input.row()._tag}
        data-process-only={
          webLayout() && input.row()._tag === "Process" &&
          timelineRows()[messageLastRowIndex().get(input.row().userMessageID) ?? -1] === input.row() ? "" : undefined
        }
        classList={{
          "min-w-0 w-full max-w-full": true,
          "md:max-w-200 2xl:max-w-[1000px]": props.centered,
          "md:mx-auto": props.centered,
          "pt-3": previousAssistantPart(),
          "web-assistant-row": webLayout() && isAssistantRow(input.row()),
          "web-assistant-row-centered": webLayout() && props.centered && isAssistantRow(input.row()),
        }}
      >
        <div data-component="session-turn" class="min-w-0 w-full relative" style={{ height: "auto" }}>
          {input.children}
        </div>
      </div>
    )
  }

  const renderTimelineRow = (row: Accessor<TimelineRow.TimelineRow>, onSizeChange?: () => void) => {
    switch (row()._tag) {
      case "CanvasWorkflow": {
        const workflow = row as Accessor<TimelineRow.CanvasWorkflow>
        const key = () => `canvas:${workflow().itemID}`
        return (
          <TimelineRowFrame row={workflow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              {props.renderCanvas?.(workflow().itemID, () => !!toolOpen[key()], (open) => changeWebToolOpen(key(), open))}
            </div>
          </TimelineRowFrame>
        )
      }
      case "TurnGap":
        return <div data-timeline-row="TurnGap" aria-hidden="true" class="h-6" />
      case "CommentStrip": {
        const commentStripRow = row as Accessor<TimelineRowByTag<"CommentStrip">>
        const comments = createMemo(() =>
          (projection.steers().get(commentStripRow().userMessageID)?.parts ?? getMsgParts(commentStripRow().userMessageID))
            .flatMap((part) => MessageComment.fromPart(part) ?? []),
        )
        return (
          <TimelineRowFrame row={commentStripRow}>
            <div class="w-full px-4 md:px-5 pb-2">
              <div class="ml-auto max-w-[82%] overflow-x-auto no-scrollbar">
                <div class="flex w-max min-w-full justify-end gap-2">
                  <Index each={comments()}>
                    {(comment) => (
                      <div
                        classList={{
                          "shrink-0 max-w-[260px] rounded-[6px] border-border-weak-base bg-background-stronger px-2.5 py-2": true,
                          "border-[0.5px]": settings.general.newLayoutDesigns(),
                          border: !settings.general.newLayoutDesigns(),
                        }}
                      >
                        <div class="flex items-center gap-1.5 min-w-0 text-11-medium text-text-strong">
                          <FileIcon node={{ path: comment().path, type: "file" }} class="size-3.5 shrink-0" />
                          <span class="truncate">{getFilename(comment().path)}</span>
                          <Show when={comment().selection}>
                            {(selection) => (
                              <span class="shrink-0 text-text-weak">
                                {selection().startLine === selection().endLine
                                  ? `:${selection().startLine}`
                                  : `:${selection().startLine}-${selection().endLine}`}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="pt-1 text-12-regular text-text-strong whitespace-pre-wrap break-words">
                          {comment().comment}
                        </div>
                      </div>
                    )}
                  </Index>
                </div>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "UserMessage": {
        const userMessageRow = row as Accessor<TimelineRowByTag<"UserMessage">>
        const steer = createMemo(() => projection.steers().get(userMessageRow().userMessageID))
        const message = createMemo(() => {
          const m = messageByID().get(userMessageRow().userMessageID) ?? steer()?.message
          if (m?.role === "user") return m
        })
        const notification = createMemo(() => {
          const current = message()
          return webLayout() && current ? webTaskNotification(current, getMsgParts(current.id)) : undefined
        })
        const parts = createMemo(() => steer()?.parts ?? getMsgParts(userMessageRow().userMessageID))
        const images = createMemo(() => (webLayout() ? parts().filter(isSentImage) : []))
        const timing = createMemo(() => {
          const turn = userMessageRow().userMessageID
          if (!webLayout() || notification()) return
          const tail = projection.webTurnTail().get(turn) ?? turn
          const last = webTimingReply(tail)
          if (!last || last.time.completed === undefined) return
          if (
            tail === props.userMessages.at(-1)?.id &&
            sessionStatus().type !== "idle" &&
            last.id !== settledWebTimingReplyID()
          ) return
          const start = message()?.time.created
          if (start === undefined || last.time.completed < start) return
          const ms = last.time.completed - start
          const total = Math.round(ms / 1000)
          const duration = [
            total >= 60 ? durationFormats().minute.format(Math.floor(total / 60)) : "",
            durationFormats().second.format(total % 60),
          ]
            .filter(Boolean)
            .join(" ")
          return language.t(last.error?.name === "MessageAbortedError" ? "web.turn.stopped" : "web.turn.worked", {
            duration,
          })
        })
        const imageKey = () => `user-images:${userMessageRow().userMessageID}`
        return (
          <TimelineRowFrame row={userMessageRow}>
            <Show when={message()}>
              {(message) => (
                <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5"
                  data-steer={steer() ? (steer()!.sent ? "sent" : "sending") : undefined}>
                  <div data-slot="session-turn-message-content" aria-live="off">
                    <Show
                      when={notification()}
                      fallback={
                        <Message
                          message={message()}
                          parts={images().length ? parts().filter((part) => !isSentImage(part)) : parts()}
                          actions={steer() ? undefined : props.actions}
                          renderUserActions={webLayout() ? actions => <WebUserMessageActions {...actions} /> : undefined}
                          useV2Actions={settings.general.newLayoutDesigns()}
                        />
                      }
                    >
                      {(value) => <WebTaskNotification notification={value()} onOpenAgent={props.onOpenAgent} />}
                    </Show>
                  </div>
                  <Show when={images().length}>
                    <WebImageActivity
                      images={images().map((file) => ({ url: file.url, name: file.filename || file.mime }))}
                      open={!!toolOpen[imageKey()]}
                      onOpenChange={(open) => changeWebToolOpen(imageKey(), open)}
                      sent
                    />
                  </Show>
                  <Show when={timing() || (webLayout() && !notification() && isIndexedPrompt(message(), parts()))}>
                    {/* Reserve the existing duration line so completion does not push the reply down. */}
                    <div
                      class="web-turn-timing"
                      aria-hidden={!timing() || undefined}
                      style={{ visibility: timing() ? undefined : "hidden" }}
                    >
                      {timing() || "\u00a0"}
                    </div>
                  </Show>
                </div>
              )}
            </Show>
          </TimelineRowFrame>
        )
      }
      case "TurnDivider": {
        const turnDividerRow = row as Accessor<TimelineRowByTag<"TurnDivider">>
        return (
          <TimelineRowFrame row={turnDividerRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div data-slot="session-turn-compaction">
                <Show
                  when={webLayout() && turnDividerRow().label === "compaction"}
                  fallback={
                    <MessageDivider
                      label={language.t(
                        turnDividerRow().label === "compaction"
                          ? "ui.messagePart.compaction"
                          : "ui.message.interrupted",
                      )}
                    />
                  }
                >
                  <div class="web-compaction-notice">
                    <WebSessionCardIcon kind="context" />
                    <span>{language.t("web.activity.autoCompacted")}</span>
                  </div>
                </Show>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "AssistantPart": {
        const assistantPartRow = row as Accessor<TimelineRowByTag<"AssistantPart">>
        return (
          <TimelineRowFrame row={assistantPartRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div
                data-slot="session-turn-assistant-content"
                aria-hidden={!webLayout() && workingTurn(assistantPartRow().userMessageID)}
              >
                {renderAssistantPartGroup(assistantPartRow, onSizeChange)}
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "Process": {
        const processRow = row as Accessor<TimelineRowByTag<"Process">>
        const key = () => TimelineRow.key(processRow())
        return (
          <TimelineRowFrame row={processRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <WebProcessGroup
                onOpenAgent={props.onOpenAgent}
                directory={sdk().directory}
                images={processRow().images}
                groups={processRow().groups}
                part={getMsgPart}
                busy={
                  workingTurn(processRow().userMessageID) &&
                  projection.lastProcessKey().get(processRow().userMessageID) === key()
                }
                open={toolOpen[key()]}
                onOpenChange={(open) => {
                  const nestedKeys = processRow().groups.flatMap((group) => [
                    ...(group.type === "context" ? [`context:${group.key}`] : []),
                    ...(group.type === "context" ? group.refs : [group.ref]).map((ref) =>
                      partTextKey({ messageID: ref.messageID, id: ref.partID }),
                    ),
                  ])
                  changeWebToolOpen(key(), open, nestedKeys)
                }}
                render={(group) =>
                  renderAssistantPartGroup(
                    () => ({ userMessageID: processRow().userMessageID, group: group(), previousAssistantPart: false }),
                    onSizeChange,
                    true,
                  )
                }
              />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Recap": {
        const recap = row as Accessor<TimelineRowByTag<"Recap">>
        return (
          <TimelineRowFrame row={recap}>
            <p data-slot="session-turn-message-container" class="px-4 md:px-5 py-1 text-13-regular text-text-weak">
              {language.t("web.turnRecap")} · {recap().text}
            </p>
          </TimelineRowFrame>
        )
      }
      case "Footer": {
        const footer = row as Accessor<TimelineRowByTag<"Footer">>
        const message = createMemo(() => messageByID().get(footer().messageID))
        const part = createMemo(() => {
          const value = getMsgPart(footer().messageID, footer().partID)
          return value?.type === "text" ? value : undefined
        })
        return (
          <TimelineRowFrame row={footer}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div class="web-response-footer" data-after-changes={footer().afterChanges || undefined} aria-hidden={footer().pending || undefined}>
                <Show when={!footer().pending && message()}>
                  {(message) => (
                    <Show when={part()}>
                      {(part) => (
                        <TextPartActions
                          part={part()}
                          message={message()}
                          renderActions={(actions) => (
                            <WebResponseActions
                              text={actions.text}
                              meta={actions.meta()}
                              copied={actions.copied()}
                              onCopy={actions.copy}
                              anchor={props.anchor(footer().userMessageID)}
                              rating={feedback.rating(message().id)}
                              ready={feedback.ready()}
                              timestamp={footer().afterChanges ? message().time.created : undefined}
                              onRate={(rating) => feedback.toggle(message().id, rating)}
                            />
                          )}
                          turnDurationMs={turnDurationMs(footer().userMessageID)}
                          useV2Actions={settings.general.newLayoutDesigns()}
                        />
                      )}
                    </Show>
                  )}
                </Show>
                <Show when={!footer().pending && footer().memoryPaths}>
                  {(paths) => <WebMemoryNotice paths={paths()} />}
                </Show>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "Thinking": {
        const thinkingRow = row as Accessor<TimelineRowByTag<"Thinking">>
        return (
          <TimelineRowFrame row={thinkingRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <Show
                when={thinkingRow().userMessageID === props.userMessages.at(-1)?.id && compaction()}
                fallback={<WebTurnThinking text={thinkingRow().reasoningHeading} />}
              >
                {(value) => (
                  <div data-slot="session-turn-thinking">
                    <WebCompactionProgressView
                      value={value()}
                      dismiss={() => {
                        const id = sessionID()
                        if (id && sync().data.session_compaction?.[id]?.messageID === value().messageID)
                          sync().set("session_compaction", id, undefined)
                      }}
                    />
                  </div>
                )}
              </Show>
            </div>
          </TimelineRowFrame>
        )
      }
      case "Retry": {
        const retryRow = row as Accessor<TimelineRowByTag<"Retry">>
        return (
          <TimelineRowFrame row={retryRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <SessionRetry status={sessionStatus()} show={activeMessageID() === retryRow().userMessageID} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "DiffSummary": {
        const diffSummaryRow = row as Accessor<TimelineRowByTag<"DiffSummary">>
        return (
          <TimelineRowFrame row={diffSummaryRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <TimelineDiffSummaryRow
                diffs={diffSummaryRow().diffs}
                web={webLayout()}
                onOpenReview={(file) =>
                  props.onOpenReview?.(file, {
                    messageID: diffSummaryRow().userMessageID,
                    diffs: diffSummaryRow().diffs,
                  })
                }
                onUndo={
                  props.actions?.revert && (!webLayout() || projection.lastHumanID() === diffSummaryRow().userMessageID)
                    ? () =>
                        props.actions?.revert?.({ sessionID: sessionID()!, messageID: diffSummaryRow().userMessageID })
                    : undefined
                }
              />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Error": {
        const errorRow = row as Accessor<TimelineRowByTag<"Error">>
        return (
          <TimelineRowFrame row={errorRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <Show
                when={webLayout()}
                fallback={
                  <Card variant="error" class="error-card" role="alert">
                    <span>{errorRow().text}</span>
                  </Card>
                }
              >
                <WebTurnError text={errorRow().text} />
              </Show>
            </div>
          </TimelineRowFrame>
        )
      }
    }
  }

  function TimelineRowView(props: { row: TimelineRow.TimelineRow; onSizeChange?: () => void }) {
    return renderTimelineRow(() => props.row, props.onSizeChange)
  }

  function VirtualTimelineRow(props: { rowKey: string }) {
    let element: HTMLDivElement
    const initialItem = virtualItemByKey().get(props.rowKey)!
    const initialRow = timelineRowByKey().get(props.rowKey)!
    const item = createMemo(() => virtualItemByKey().get(props.rowKey) ?? initialItem)
    const gap = createMemo(() => virtualGaps()?.get(props.rowKey))
    const row = createMemo(() => timelineRowByKey().get(props.rowKey) ?? initialRow)
    const asyncFile = () => {
      const value = row()
      if (value._tag !== "AssistantPart" || value.group.type !== "part") return false
      const part = getMsgPart(value.group.ref.messageID, value.group.ref.partID)
      return part?.type === "tool" && ["edit", "write", "apply_patch"].includes(part.tool)
    }
    const [ready, setReady] = createSignal(initialItem.size <= timelineFallbackItemSize || !asyncFile())
    let contentMeasureFrame: number | undefined

    onMount(() => observeRow(element))

    // Web rows and their observer registrations are keyed by message. When a
    // preceding page shifts the index, the observer reads the updated data-index.
    if (!webLayout()) createEffect(
      on(
        () => item().index,
        () => {
          virtualizer.measureElement(element)
        },
        { defer: true },
      ),
    )

    onCleanup(() => {
      if (contentMeasureFrame !== undefined) cancelAnimationFrame(contentMeasureFrame)
    })

    return (
      <div
        data-timeline-key={props.rowKey}
        style={{
          position: webLayout() ? undefined : "absolute",
          top: webLayout() ? undefined : `${item().start - (showHeader() ? 64 : 0)}px`,
          left: webLayout() ? undefined : "0",
          "margin-top": gap() ? `${gap()}px` : undefined,
          width: "100%",
          height: `${item().size}px`,
          overflow: "clip",
          display: webLayout() ? "flow-root" : undefined,
          contain: webLayout() ? "size layout" : undefined,
        }}
      >
        <div
          ref={(value) => {
            element = value
          }}
          data-index={item().index}
          style={{
            "min-height": ready() ? undefined : `${initialItem.size}px`,
          }}
        >
          <TimelineRowView
            row={row()}
            onSizeChange={() => {
              setReady(true)
              if (contentMeasureFrame !== undefined) cancelAnimationFrame(contentMeasureFrame)
              contentMeasureFrame = scheduleConnectedMeasure(element, virtualizer.measureElement)
            }}
          />
        </div>
      </div>
    )
  }

  const headerActions = () => (
    <Show when={sessionID()} keyed>
      {(id) => (
        <div
          classList={{
            "shrink-0 flex items-center": true,
            "gap-2": settings.general.newLayoutDesigns(),
            "gap-3": !settings.general.newLayoutDesigns(),
          }}
        >
          <Show when={!webLayout()}>
            <SessionContextUsage
              placement="bottom"
              buttonAppearance={settings.general.newLayoutDesigns() ? "v2" : "default"}
            />
          </Show>
          <Show when={!parentID()}>
            <Show
              when={settings.general.newLayoutDesigns()}
              fallback={
                <DropdownMenu
                  gutter={4}
                  placement="bottom-end"
                  open={title.menuOpen}
                  onOpenChange={(open) => {
                    setTitle("menuOpen", open)
                    if (open) return
                  }}
                >
                  <DropdownMenu.Trigger
                    as={IconButton}
                    icon="dot-grid"
                    variant="ghost"
                    class="size-6 rounded-md data-[expanded]:bg-surface-base-active"
                    classList={{
                      "bg-surface-base-active": share.open || title.pendingShare,
                    }}
                    aria-label={language.t("common.moreOptions")}
                    aria-expanded={title.menuOpen || share.open || title.pendingShare}
                    ref={(el: HTMLButtonElement) => {
                      more = el
                    }}
                  />
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      style={{ "min-width": "104px" }}
                      onCloseAutoFocus={(event) => {
                        if (title.pendingRename) {
                          event.preventDefault()
                          setTitle("pendingRename", false)
                          openTitleEditor()
                          return
                        }
                        if (title.pendingShare) {
                          event.preventDefault()
                          requestAnimationFrame(() => {
                            setShare({ open: true, dismiss: null })
                            setTitle("pendingShare", false)
                          })
                        }
                      }}
                    >
                      <DropdownMenu.Item
                        onSelect={() => {
                          setTitle("pendingRename", true)
                          setTitle("menuOpen", false)
                        }}
                      >
                        <DropdownMenu.ItemLabel>{language.t("common.rename")}</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <Show when={shareEnabled()}>
                        <DropdownMenu.Item
                          onSelect={() => {
                            setTitle({ pendingShare: true, menuOpen: false })
                          }}
                        >
                          <DropdownMenu.ItemLabel>{language.t("session.share.action.share")}</DropdownMenu.ItemLabel>
                        </DropdownMenu.Item>
                      </Show>
                      <DropdownMenu.Item onSelect={() => void archiveSession(id)}>
                        <DropdownMenu.ItemLabel>{language.t("common.archive")}</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item onSelect={() => dialog.show(() => <DialogDeleteSession sessionID={id} />)}>
                        <DropdownMenu.ItemLabel>{language.t("common.delete")}</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu>
              }
            >
              <MenuV2
                gutter={6}
                placement="bottom-end"
                open={title.menuOpen}
                onOpenChange={(open) => {
                  setTitle("menuOpen", open)
                  if (open) return
                }}
              >
                <MenuV2.Trigger
                  as={IconButtonV2}
                  icon={<IconV2 name="outline-dots" />}
                  variant="ghost-muted"
                  size="large"
                  state={share.open || title.pendingShare ? "pressed" : undefined}
                  aria-label={language.t("common.moreOptions")}
                  aria-expanded={title.menuOpen || share.open || title.pendingShare}
                  ref={(el: HTMLButtonElement) => {
                    more = el
                  }}
                />
                <MenuV2.Portal>
                  <MenuV2.Content
                    style={{ width: "120px", "min-width": "120px" }}
                    onCloseAutoFocus={(event) => {
                      if (title.pendingRename) {
                        event.preventDefault()
                        setTitle("pendingRename", false)
                        openTitleEditor()
                        return
                      }
                      if (title.pendingShare) {
                        event.preventDefault()
                        requestAnimationFrame(() => {
                          setShare({ open: true, dismiss: null })
                          setTitle("pendingShare", false)
                        })
                      }
                    }}
                  >
                    <MenuV2.Item
                      onSelect={() => {
                        setTitle("pendingRename", true)
                        setTitle("menuOpen", false)
                      }}
                    >
                      {language.t("common.rename")}
                    </MenuV2.Item>
                    <Show when={shareEnabled()}>
                      <MenuV2.Item
                        onSelect={() => {
                          setTitle({ pendingShare: true, menuOpen: false })
                        }}
                      >
                        {language.t("session.share.action.share")}...
                      </MenuV2.Item>
                    </Show>
                    <MenuV2.Item onSelect={() => void archiveSession(id)}>{language.t("common.archive")}</MenuV2.Item>
                    <MenuV2.Separator />
                    <MenuV2.Item onSelect={() => dialog.show(() => <DialogDeleteSession sessionID={id} />)}>
                      {language.t("common.delete")}...
                    </MenuV2.Item>
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
            </Show>

            <KobaltePopover
              open={share.open}
              anchorRef={() => more}
              placement="bottom-end"
              gutter={settings.general.newLayoutDesigns() ? 6 : 4}
              modal={false}
              onOpenChange={(open) => {
                if (open) setShare("dismiss", null)
                setShare("open", open)
              }}
            >
              <KobaltePopover.Portal>
                <KobaltePopover.Content
                  data-component="popover-content"
                  classList={{
                    "flex w-80 max-w-none flex-col items-start gap-3 rounded-[10px] border-0 bg-v2-background-bg-layer-01 p-3 shadow-[var(--v2-elevation-floating)]":
                      settings.general.newLayoutDesigns(),
                  }}
                  style={{ "min-width": "320px" }}
                  onEscapeKeyDown={(event) => {
                    setShare({ dismiss: "escape", open: false })
                    event.preventDefault()
                    event.stopPropagation()
                  }}
                  onPointerDownOutside={() => {
                    setShare({ dismiss: "outside", open: false })
                  }}
                  onFocusOutside={() => {
                    setShare({ dismiss: "outside", open: false })
                  }}
                  onCloseAutoFocus={(event) => {
                    if (share.dismiss === "outside") event.preventDefault()
                    setShare("dismiss", null)
                  }}
                >
                  <Show
                    when={settings.general.newLayoutDesigns()}
                    fallback={
                      <div class="flex flex-col p-3">
                        <div class="flex flex-col gap-1">
                          <div class="text-13-medium text-text-strong">{language.t("session.share.popover.title")}</div>
                          <div class="text-12-regular text-text-weak">
                            {shareUrl()
                              ? language.t("session.share.popover.description.shared")
                              : language.t("session.share.popover.description.unshared")}
                          </div>
                        </div>
                        <div class="mt-3 flex flex-col gap-2">
                          <Show
                            when={shareUrl()}
                            fallback={
                              <Button
                                size="large"
                                variant="primary"
                                class="w-full"
                                onClick={shareSession}
                                disabled={shareMutation.isPending}
                              >
                                {shareMutation.isPending
                                  ? language.t("session.share.action.publishing")
                                  : language.t("session.share.action.publish")}
                              </Button>
                            }
                          >
                            <div class="flex flex-col gap-2">
                              <TextField
                                value={shareUrl() ?? ""}
                                readOnly
                                copyable
                                copyKind="link"
                                tabIndex={-1}
                                class="w-full"
                              />
                              <div class="grid grid-cols-2 gap-2">
                                <Button
                                  size="large"
                                  variant="secondary"
                                  class="w-full shadow-none border border-border-weak-base"
                                  onClick={unshareSession}
                                  disabled={unshareMutation.isPending}
                                >
                                  {unshareMutation.isPending
                                    ? language.t("session.share.action.unpublishing")
                                    : language.t("session.share.action.unpublish")}
                                </Button>
                                <Button
                                  size="large"
                                  variant="primary"
                                  class="w-full"
                                  onClick={viewShare}
                                  disabled={unshareMutation.isPending}
                                >
                                  {language.t("session.share.action.view")}
                                </Button>
                              </div>
                            </div>
                          </Show>
                        </div>
                      </div>
                    }
                  >
                    <div class="flex w-full flex-col gap-1.5 px-0.5 pt-0.5">
                      <div class="select-none text-[13px] font-[530] leading-none tracking-[-0.04px] text-v2-text-text-base [font-variation-settings:'slnt'_0]">
                        {language.t("session.share.popover.title")}
                      </div>
                      <div class="select-none text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-muted [font-variation-settings:'slnt'_0]">
                        {shareUrl()
                          ? language.t("session.share.popover.description.shared")
                          : language.t("session.share.popover.description.unshared")}
                      </div>
                    </div>
                    <div class="flex w-full flex-col gap-2">
                      <Show
                        when={shareUrl()}
                        fallback={
                          <ButtonV2
                            variant="contrast"
                            class="w-full"
                            onClick={shareSession}
                            disabled={shareMutation.isPending}
                          >
                            {shareMutation.isPending
                              ? language.t("session.share.action.publishing")
                              : language.t("session.share.action.publish")}
                          </ButtonV2>
                        }
                      >
                        <div class="flex flex-col gap-2">
                          <div
                            class="flex h-8 w-full items-center gap-1.5 rounded-[6px] py-1 pl-2.5 pr-1.5 shadow-[var(--v2-elevation-button-neutral)]"
                            style={{
                              background:
                                "linear-gradient(180deg, var(--v2-alpha-light-2) 0%, var(--v2-alpha-light-0) 100%), var(--v2-background-bg-button-neutral)",
                            }}
                          >
                            <div
                              class="min-w-0 flex-1 truncate select-text cursor-text text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-base [font-variation-settings:'slnt'_0]"
                              onClick={selectShareUrlText}
                            >
                              {shareUrl()}
                            </div>
                            <IconButtonV2
                              type="button"
                              size="small"
                              variant="ghost-muted"
                              icon={<IconV2 name="outline-copy" />}
                              aria-label={language.t("session.share.copy.copyLink")}
                              onClick={copyShareUrl}
                            />
                            <IconButtonV2
                              type="button"
                              size="small"
                              variant="ghost-muted"
                              icon={<IconV2 name="outline-square-arrow" />}
                              aria-label={language.t("session.share.action.view")}
                              onClick={viewShare}
                              disabled={unshareMutation.isPending}
                            />
                          </div>
                          <div class="flex w-full">
                            <ButtonV2
                              variant="outline"
                              class="w-full"
                              onClick={unshareSession}
                              disabled={unshareMutation.isPending}
                            >
                              {unshareMutation.isPending
                                ? language.t("session.share.action.unpublishing")
                                : language.t("session.share.action.unpublish")}
                            </ButtonV2>
                          </div>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </KobaltePopover.Content>
              </KobaltePopover.Portal>
            </KobaltePopover>
          </Show>
        </div>
      )}
    </Show>
  )

  // The first page can be just one short turn. Keep its tail in place while
  // older pages fill the viewport. Fully loaded short conversations start at the top.
  return (
    <div
      data-component="session-timeline"
      data-history-space={historySpace() || undefined}
      class="relative w-full h-full min-w-0"
    >
      <Show
        when={
          webLayout() &&
          railMessages().length > 0 &&
          listRoot()?.closest<HTMLElement>('[data-component="session-panel"]')
        }
      >
        {(panel) => (
          <Portal mount={panel()}>
            <WebPromptRail
              session={sessionID()!}
              messages={railMessages()}
              active={readingTurns()}
              current={props.shouldAnchorBottom() ? railMessages().at(-1) : readingTurns()[0]}
              label={(id) =>
                messageByID().has(id) ? props.promptLabel(id) : (olderPrompts()?.prompts.get(id)?.label || props.promptLabel(id, []))
              }
              select={(id) => {
                bindViewport()
                props.onSelectPrompt(id)
              }}
              excerpt={(id) => {
                for (const reply of assistantMessagesByParent().get(id) ?? []) {
                  const text = firstReplyText(getMsgParts(reply.id))
                  if (text) return text
                }
                return olderPrompts()?.excerpts.get(id) ?? ""
              }}
              loadExcerpt={async (id, signal) => {
                const index = olderPrompts()
                const session = sessionID()
                if (!index?.remote || !session || !index.prompts.has(id)) return ""
                if (index.excerpts.has(id)) return index.excerpts.get(id)!
                const response = await sdk().client.session.promptIndex({ sessionID: session, messageID: id }, { signal, throwOnError: true })
                signal.throwIfAborted()
                const text = response.data.prompts.find(prompt => prompt.id === id)?.excerpt ?? ""
                index.excerpts.set(id, text)
                return text
              }}
            />
          </Portal>
        )}
      </Show>
      <div
        data-slot="session-jump-to-latest"
        data-above-changes={props.floatingComposerChanges || undefined}
        aria-hidden={!props.scroll.overflow || !props.scroll.jump}
        class="absolute left-1/2 -translate-x-1/2 z-[60] pointer-events-none transition-all duration-200 ease-out"
        classList={{
          "bottom-8": settings.general.newLayoutDesigns(),
          "bottom-6": !settings.general.newLayoutDesigns(),
          "opacity-100 translate-y-0 scale-100": props.scroll.overflow && props.scroll.jump,
          "opacity-0 translate-y-2 pointer-events-none": !props.scroll.overflow || !props.scroll.jump,
          "scale-[0.8]": (!props.scroll.overflow || !props.scroll.jump) && settings.general.newLayoutDesigns(),
          "scale-95": (!props.scroll.overflow || !props.scroll.jump) && !settings.general.newLayoutDesigns(),
        }}
      >
        <Show
          when={settings.general.newLayoutDesigns()}
          fallback={
            <button
              type="button"
              aria-label={language.t("session.messages.jumpToLatest")}
              disabled={!props.scroll.overflow || !props.scroll.jump}
              class="flex items-center justify-center w-10 h-8 bg-transparent border-none cursor-pointer p-0 group"
              style={{ "pointer-events": props.scroll.overflow && props.scroll.jump ? "auto" : "none" }}
              onClick={props.onResumeScroll}
            >
              <div
                class="flex items-center justify-center w-8 h-6 rounded-[6px] border border-border-weaker-base bg-[color-mix(in_srgb,var(--surface-raised-stronger-non-alpha)_80%,transparent)] backdrop-blur-[0.75px] transition-colors group-hover:border-[var(--border-weak-base)] group-hover:[--icon-base:var(--icon-hover)]"
                style={{
                  "box-shadow":
                    "0 51px 60px 0 rgba(0,0,0,0.10), 0 15px 18px 0 rgba(0,0,0,0.12), 0 6.386px 7.513px 0 rgba(0,0,0,0.12), 0 2.31px 2.717px 0 rgba(0,0,0,0.20)",
                }}
              >
                <Icon name="arrow-down-to-line" size="small" />
              </div>
            </button>
          }
        >
          <WebJumpToLatest disabled={!props.scroll.overflow || !props.scroll.jump} onClick={props.onResumeScroll} />
        </Show>
      </div>
      <ScrollView
        thumbMetrics={viewportMetrics}
        virtualHeight={virtualHeight()}
        viewportRef={bindListRoot}
        passiveWheel={!webLayout()}
        onThumbDragChange={(active) => {
          draggingThumb = webLayout() && active
          if (!active) anchorResizedBottom()
        }}
        onThumbScroll={(root, delta) => {
          if (webLayout() && delta < 0 && props.shouldAnchorBottom()) props.onPauseAutoScroll()
          markListGesture(root, delta)
        }}
        onWheel={handleListWheel}
        onTouchStart={handleListTouchStart}
        onTouchMove={handleListTouchMove}
        onTouchEnd={handleListTouchEnd}
        onTouchCancel={handleListTouchEnd}
        onPointerDown={handleListPointerDown}
        onPointerMove={handleListPointerMove}
        onKeyDown={handleListKeyDown}
        onClick={props.onAutoScrollInteraction}
        class="relative min-w-0 w-full h-full"
        style={{
          "--sticky-accordion-top": showHeader() ? "48px" : "0px",
        }}
      >
        <Show when={showHeader()}>
          <div
            data-session-title
            classList={{
              "sticky top-0 z-30": true,
              "bg-[linear-gradient(to_bottom,var(--v2-background-bg-base)_48px,transparent)]":
                settings.general.newLayoutDesigns(),
              "bg-[linear-gradient(to_bottom,var(--background-stronger)_48px,transparent)]":
                !settings.general.newLayoutDesigns(),
              "w-full": true,
              "pb-4": true,
              "pr-3": true,
              "pl-2": settings.general.newLayoutDesigns(),
              "pl-2 md:pl-4": !settings.general.newLayoutDesigns(),
              "md:max-w-200 md:mx-auto 2xl:max-w-[1000px]": props.centered && !settings.general.newLayoutDesigns(),
            }}
          >
            <div class="h-12 w-full flex items-center justify-between gap-2">
              <div
                classList={{
                  "flex items-center gap-1 min-w-0 flex-1": true,
                  "pr-3": !settings.general.newLayoutDesigns(),
                }}
              >
                <div class="flex items-center min-w-0 flex-1 w-full">
                  <Show when={parentID()}>
                    <button
                      type="button"
                      data-slot="session-title-parent"
                      class="min-w-0 max-w-[40%] truncate pl-2 text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-faint transition-colors hover:text-v2-text-text-muted"
                      onClick={navigateParent}
                    >
                      {parentTitle()}
                    </button>
                    <span
                      data-slot="session-title-separator"
                      class="-translate-y-[0.5px] pl-2 pr-1 text-[11px] font-medium text-v2-text-text-faint"
                      aria-hidden="true"
                    >
                      /
                    </span>
                  </Show>
                  <Show when={childTitle() || title.editing}>
                    <Show
                      when={title.editing}
                      fallback={
                        <h1
                          data-slot="session-title-child"
                          classList={{
                            "truncate text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-base": true,
                            "w-fit rounded-[6px] px-2 py-1 hover:bg-v2-overlay-simple-overlay-hover":
                              settings.general.newLayoutDesigns(),
                            "grow-1 min-w-0": !settings.general.newLayoutDesigns(),
                          }}
                          onClick={openTitleEditor}
                        >
                          {childTitle()}
                        </h1>
                      }
                    >
                      <InlineInput
                        ref={(el) => {
                          titleRef = el
                        }}
                        data-slot="session-title-child"
                        value={title.draft}
                        disabled={titleMutation.isPending}
                        classList={{
                          "block text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-base": true,
                          "w-full flex-1 grow-1 min-w-0 pl-1 -ml-1 rounded-[6px]": !settings.general.newLayoutDesigns(),
                          "field-sizing-content self-start rounded-[6px] px-2 py-1 ":
                            settings.general.newLayoutDesigns(),
                        }}
                        style={{
                          "--inline-input-shadow": settings.general.newLayoutDesigns()
                            ? "none"
                            : "var(--shadow-xs-border-select)",
                        }}
                        onInput={(event) => setTitle("draft", event.currentTarget.value)}
                        onKeyDown={(event) => {
                          event.stopPropagation()
                          if (event.isComposing) return
                          if (event.key === "Enter") {
                            event.preventDefault()
                            void saveTitleEditor()
                            return
                          }
                          if (event.key === "Escape") {
                            event.preventDefault()
                            closeTitleEditor()
                          }
                        }}
                        onBlur={closeTitleEditor}
                      />
                    </Show>
                  </Show>
                </div>
              </div>
              <Show when={!webLayout()}>{headerActions()}</Show>
            </div>
          </div>
        </Show>
        <div
          data-timeline-virtual-content
          ref={(element) => {
            virtualContent = element
          }}
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            position: "relative",
            width: "100%",
            contain: webLayout() ? "size layout" : undefined,
          }}
        >
          {/* Keep consecutive replies together while large Markdown blocks are measured. */}
          <Show when={prepend.indicator && !props.shouldAnchorBottom() && historySpace()}>
            <div class="web-history-head" style={{ height: `${historySpace()}px` }}>
              <div
                data-slot="session-history-loading"
                role="status"
                aria-label={language.t("session.messages.loadingEarlier")}
              >
                <span class="web-loading-ring" aria-hidden="true" />
              </div>
            </div>
          </Show>
          <div
            style={
              webLayout()
                ? {
                    position: "absolute",
                    // All consecutive rows share this origin. Prepending a page or measuring
                    // a tall reply moves the group once without repositioning every sibling.
                    top: `${(virtualizer.getVirtualItems()[0]?.start ?? 0) - (showHeader() ? 64 : 0)}px`,
                    left: "0",
                    right: "0",
                  }
                : { display: "contents" }
            }
          >
            <For each={virtualRowKeys()}>{(rowKey) => <VirtualTimelineRow rowKey={rowKey} />}</For>
          </div>
          <Show when={timelineRows().length > 0}>
            <div
              data-timeline-row="bottom-spacer"
              aria-hidden="true"
              class="absolute bottom-0 left-0 w-full"
              style={{ height: `${tailSpace()}px` }}
            />
          </Show>
        </div>
      </ScrollView>
    </div>
  )
}
