import { WebLoading } from "@/components/web-loading"
import { For, Match, Show, Switch, createEffect, createMemo, createUniqueId, onCleanup, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { Tabs } from "@stodex-ai/ui/tabs"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { useWorkbenchText } from "@/components/workbench/copy"
import { Icon } from "@stodex-ai/ui/icon"
import { TooltipKeybind } from "@stodex-ai/ui/tooltip"
import { ResizeHandle } from "@stodex-ai/ui/resize-handle"
import { Mark } from "@stodex-ai/ui/logo"
import { DragDropProvider, DragDropSensors, DragOverlay, SortableProvider, closestCenter } from "@thisbeyond/solid-dnd"
import type { DragEvent } from "@thisbeyond/solid-dnd"
import type { SnapshotFileDiff, VcsFileDiff } from "@stodex-ai/sdk/v2"
import { ConstrainDragYAxis, getDraggableId } from "@/utils/solid-dnd"
import { useDialog } from "@stodex-ai/ui/context/dialog"

import FileTree from "@/components/file-tree"
import { SessionContextUsage } from "@/components/session-context-usage"

const reviewTabID = "session-side-panel-review-tab"
const reviewTabPanelID = "session-side-panel-review-tabpanel"
import { SessionContextTab, SortableTab, FileVisual } from "@/components/session"
import { useCommand } from "@/context/command"
import { useFile, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useTerminal } from "@/context/terminal"
import { TerminalPanelV2 } from "@/pages/session/terminal-panel-v2"
import { terminalTabLabel } from "@/pages/session/terminal-label"
import { useSettings } from "@/context/settings"
import { isWebInterface, usePlatform } from "@/context/platform"
import { WebBrowserTab, BrowserTabIcon, browserLocation } from "@/components/session/web-browser-tab"
import { WebSessionCardIcon } from "@/components/web-session-card-icon"
import { createFileTabListSync } from "@/pages/session/file-tab-scroll"
import { FileTabContent } from "@/pages/session/file-tabs"
import {
  SESSION_OPEN_FILE_TAB,
  createOpenSessionFileTab,
  createSessionTabs,
  getTabReorderIndex,
  shouldShowFileTree,
  type Sizing,
} from "@/pages/session/helpers"
import { setSessionHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"
import { SessionFileBrowserTab, type SessionFileBrowserState } from "@/pages/session/v2/session-file-browser-tab"

type RenderDiff = (SnapshotFileDiff & { file: string }) | VcsFileDiff

function renderDiff(value: SnapshotFileDiff | VcsFileDiff): value is RenderDiff {
  return typeof value.file === "string"
}

export function SessionSidePanel(props: {
  sourcesPanel?: () => JSX.Element
  canvasPanel?: () => JSX.Element
  subagentsKind?: "subagents" | "workflows"
  subagentsMount?: (element: HTMLDivElement | undefined) => void
  workbenchTerminals?: boolean
  tabMount?: HTMLDivElement
  canReview: () => boolean
  diffs: () => (SnapshotFileDiff | VcsFileDiff)[]
  diffsReady: () => boolean
  empty: () => string
  hasReview: () => boolean
  reviewHasFocusableContent: () => boolean
  reviewCount: () => number
  reviewPanel: () => JSX.Element
  fileBrowserState?: SessionFileBrowserState
  activeDiff?: string
  focusReviewDiff: (path: string) => void
  reviewSnap: boolean
  size: Sizing
  stacked?: boolean
}) {
  const layout = useLayout()
  const settings = useSettings()
  const terminal = useTerminal()
  const file = useFile()
  const language = useLanguage()
  const platform = usePlatform()
  const command = useCommand()
  const dialog = useDialog()
  const { sessionKey, tabs, view, params } = useSessionLayout()

  const wideViewport = createMediaQuery("(min-width: 768px)")
  const isDesktop = () => platform.platform === "desktop" || wideViewport()
  const shown = settings.visibility.fileTree

  const reviewOpen = createMemo(() => isDesktop() && view().reviewPanel.opened())
  const fileOpen = createMemo(
    () =>
      isDesktop() &&
      shouldShowFileTree({
        visible: shown(),
        opened: layout.fileTree.opened(),
      }),
  )
  const open = createMemo(() => reviewOpen() || fileOpen())
  const reviewTab = createMemo(() => isDesktop() && (!isWebInterface(platform) || tabs().showReviewTab()))
  const panelWidth = createMemo(() => {
    if (!open()) return "0px"
    if (reviewOpen()) return "auto"
    return `${layout.fileTree.width()}px`
  })
  const treeWidth = createMemo(() => (fileOpen() ? `${layout.fileTree.width()}px` : "0px"))

  const diffs = createMemo(() => props.diffs().filter(renderDiff))
  const diffFiles = createMemo(() => diffs().map((d) => d.file))
  const kinds = createMemo(() => {
    const merge = (a: "add" | "del" | "mix" | undefined, b: "add" | "del" | "mix") => {
      if (!a) return b
      if (a === b) return a
      return "mix" as const
    }

    const normalize = (p: string) => p.replaceAll("\\\\", "/").replace(/\/+$/, "")

    const out = new Map<string, "add" | "del" | "mix">()
    for (const diff of diffs()) {
      const file = normalize(diff.file)
      const kind = diff.status === "added" ? "add" : diff.status === "deleted" ? "del" : "mix"

      out.set(file, kind)

      const parts = file.split("/")
      for (const [idx] of parts.slice(0, -1).entries()) {
        const dir = parts.slice(0, idx + 1).join("/")
        if (!dir) continue
        out.set(dir, merge(out.get(dir), kind))
      }
    }
    return out
  })

  const empty = (msg: string) => (
    <div class="h-full flex flex-col">
      <div class="h-6 shrink-0" aria-hidden />
      <div class="flex-1 pb-64 flex items-center justify-center text-center">
        <div class="text-12-regular text-text-weak">{msg}</div>
      </div>
    </div>
  )

  const nofiles = createMemo(() => {
    const state = file.tree.state("")
    if (!state?.loaded) return false
    return file.tree.children("").length === 0
  })

  const normalizeTab = (tab: string) => {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }

  const openTab = createOpenSessionFileTab({
    normalizeTab,
    openTab: tabs().open,
    pathFromTab: file.pathFromTab,
    loadFile: file.load,
    openReviewPanel,
    setActive: tabs().setActive,
  })

  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: reviewTab,
    hasReview: props.canReview,
    fileBrowser: () => !!props.fileBrowserState,
  })
  const contextOpen = tabState.contextOpen
  const panelTabs = tabState.panelTabs
  const openedTabs = tabState.openedTabs
  const activeTab = tabState.activeTab
  const activeFileTab = tabState.activeFileTab
  // The title bar and active panel mount independently. Link them before either registers with Tabs.
  const fileTabsID = createUniqueId()
  const fileTabID = (tab: string) => `${fileTabsID}-file-${encodeURIComponent(tab)}`

  createEffect(() => {
    if (!props.workbenchTerminals || !terminal.ready()) return
    const ids = terminal.all().map((pty) => `terminal:${pty.id}`)
    const previous = tabs().all()
    const next = [
      ...previous.filter((tab) => !tab.startsWith("terminal:") || ids.includes(tab)),
      ...ids.filter((id) => !previous.includes(id)),
    ]
    if (next.length !== previous.length || next.some((tab, index) => tab !== previous[index])) tabs().setAll(next)
    if (tabs().active()?.startsWith("terminal:") && !ids.includes(tabs().active()!))
      tabs().setActive(next[0] ?? (reviewTab() ? "review" : undefined))
  })
  const closePanelTab = (tab: string) => {
    if (tab.startsWith("terminal:")) {
      if (terminal.all().length === 1) view().terminal.close()
      void terminal.close(tab.slice("terminal:".length))
    }
    tabs().close(tab)
  }
  const terminalLabel = (tab: string) => {
    const pty = terminal.all().find((item) => `terminal:${item.id}` === tab)
    return pty
      ? terminalTabLabel({
          title: pty.title,
          titleNumber: pty.titleNumber,
          t: language.t as (key: string, vars?: Record<string, string | number | boolean>) => string,
        })
      : language.t("terminal.title")
  }

  const fileTreeTab = () => layout.fileTree.tab()

  const setFileTreeTabValue = (value: string) => {
    if (value !== "changes" && value !== "all") return
    layout.fileTree.setTab(value)
  }

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    layout.fileTree.setTab("all")
  }

  const [store, setStore] = createStore({
    activeDraggable: undefined as string | undefined,
  })
  let fileFilter: HTMLInputElement | undefined
  const temporaryTab = tabs().preview
  const previewTab = (value: string) => {
    const next = normalizeTab(value)
    tabs().previewTab(next)
    const path = file.pathFromTab(next)
    if (path) void file.load(path)
    openReviewPanel()
    queueMicrotask(() => tabs().setActive(next))
  }
  const openFileBrowser = () => {
    previewTab(SESSION_OPEN_FILE_TAB)
    queueMicrotask(() => fileFilter?.focus())
  }
  const canvasText = useWorkbenchText()
  const hasDynamicTabs = () =>
    tabs().all().some((tab) => tab === "sources" || tab === "canvas-workflows") || (isWebInterface(platform) && reviewTab())
  const activateTab = (value: string, fromTab = false) => {
    // While Sources or Changes registers, the tab collection can report the old
    // selection. The session owns programmatic changes, the tab strip owns user input.
    if (hasDynamicTabs() && tabs().active() && !fromTab) return
    if (value === tabs().active()) return
    const next = normalizeTab(value)
    if (next.startsWith("terminal:")) {
      terminal.open(next.slice("terminal:".length))
      view().terminal.open()
    }
    const path = file.pathFromTab(next)
    if (path) void file.load(path)
    openReviewPanel()
    tabs().setActive(next)
  }
  const browserTab = createMemo(() => {
    if (!props.fileBrowserState) return undefined
    if (activeTab() === SESSION_OPEN_FILE_TAB) return SESSION_OPEN_FILE_TAB
    return activeFileTab()
  })
  const browserKinds = createMemo(() => new Map([...kinds()].filter(([, kind]) => kind !== "mix")))

  const handleDragStart = (event: unknown) => {
    const id = getDraggableId(event)
    if (!id) return
    setStore("activeDraggable", id)
  }

  const handleDragOver = (event: DragEvent) => {
    const { draggable, droppable } = event
    if (!draggable || !droppable) return

    const currentTabs = tabs().all()
    const toIndex = getTabReorderIndex(currentTabs, draggable.id.toString(), droppable.id.toString())
    if (toIndex === undefined) return
    tabs().move(draggable.id.toString(), toIndex)
  }

  const handleDragEnd = () => {
    setStore("activeDraggable", undefined)
  }

  createEffect(() => {
    if (!file.ready()) return

    setSessionHandoff(sessionKey(), {
      files: tabs()
        .all()
        .reduce<Record<string, SelectedLineRange | null>>((acc, tab) => {
          const path = file.pathFromTab(tab)
          if (!path) return acc

          const selected = file.selectedLines(path)
          acc[path] =
            selected && typeof selected === "object" && "start" in selected && "end" in selected
              ? (selected as SelectedLineRange)
              : null

          return acc
        }, {}),
    })
  })

  const tabHeader = () => (
    <div class="sticky top-0 shrink-0 flex">
      <Tabs.List
        ref={(el: HTMLDivElement) => {
          const interaction = new AbortController()
          const options = { capture: true, signal: interaction.signal }
          const select = (target: EventTarget | null) => {
            if (!hasDynamicTabs() || !(target instanceof Element)) return
            const tab = target.closest<HTMLElement>('[role="tab"][data-value]')
            if (tab?.dataset.value && el.contains(tab)) activateTab(tab.dataset.value, true)
          }
          el.addEventListener("click", (event) => select(event.target), options)
          el.addEventListener(
            "keydown",
            (event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End", "Enter", " "].includes(event.key)) return
              // Let the tab library move focus, including in RTL, before selecting the destination.
              requestAnimationFrame(() => select(document.activeElement))
            },
            options,
          )
          onCleanup(() => interaction.abort())
          const stop = createFileTabListSync({ el, contextOpen })
          onCleanup(stop)
        }}
      >
        <Show when={reviewTab() && props.canReview()}>
          <Tabs.Trigger
            value="review"
            id={reviewTabID}
            aria-controls={activeTab() === "review" ? reviewTabPanelID : undefined}
            onMiddleClick={() => isWebInterface(platform) && tabs().close("review")}
            closeButton={
              isWebInterface(platform) && (
                <IconButton
                  icon="close-small"
                  variant="ghost"
                  class="h-5 w-5"
                  data-action="workbench-tab-close"
                  aria-label={language.t("common.closeTab")}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => tabs().close("review")}
                />
              )
            }
          >
            <div class="flex items-center gap-1.5">
              <Show when={isWebInterface(platform)}>
                <WebSessionCardIcon kind="changes" />
              </Show>
              <div>{language.t(isWebInterface(platform) ? "web.sessionCard.changes" : "session.tab.review")}</div>
              <Show when={props.hasReview()}>
                <div>{props.reviewCount()}</div>
              </Show>
            </div>
          </Tabs.Trigger>
        </Show>
        <Show when={contextOpen()}>
          <Tabs.Trigger
            value="context"
            closeButton={
              <TooltipKeybind
                title={language.t("common.closeTab")}
                keybind={command.keybind("tab.close")}
                placement="bottom"
                gutter={10}
              >
                <IconButton
                  icon="close-small"
                  variant="ghost"
                  class="h-5 w-5"
                  onClick={() => tabs().close("context")}
                  aria-label={language.t("common.closeTab")}
                />
              </TooltipKeybind>
            }
            hideCloseButton
            onMiddleClick={() => tabs().close("context")}
          >
            <div class="flex items-center gap-2">
              <SessionContextUsage variant="indicator" />
              <div>{language.t("session.tab.context")}</div>
            </div>
          </Tabs.Trigger>
        </Show>
        <SortableProvider ids={openedTabs()}>
          <For each={panelTabs()}>
            {(tab) => (
              <Show
                when={tab === SESSION_OPEN_FILE_TAB}
                fallback={
                  <Show
                    when={
                      tab === "sources" ||
                      tab === "subagents" ||
                      tab === "workflows" ||
                      tab === "canvas-workflows" ||
                      tab.startsWith("browser:") ||
                      tab.startsWith("terminal:")
                    }
                    fallback={
                      <SortableTab
                        tab={tab}
                        tabID={fileTabID(tab)}
                        temporary={temporaryTab() === tab}
                        onTabClose={tabs().close}
                        onTabDoubleClick={temporaryTab() === tab ? openTab : undefined}
                      />
                    }
                  >
                    <Tabs.Trigger
                      value={tab}
                      id={tab === "subagents" || tab === "workflows" ? `session-${tab}-tab` : undefined}
                      aria-controls={tab === "subagents" || tab === "workflows" ? `session-${tab}-tabpanel` : undefined}
                      onMiddleClick={() => closePanelTab(tab)}
                      closeButton={
                        <Show
                          when={tab === "sources"}
                          fallback={
                            <IconButton
                              icon="close-small"
                              variant="ghost"
                              class="h-5 w-5"
                              data-action={tab === "subagents" ? "subagents-close" : "workbench-tab-close"}
                              aria-label={language.t("common.closeTab")}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => closePanelTab(tab)}
                            />
                          }
                        >
                          <button
                            type="button"
                            class="web-source-tab-close"
                            data-action="workbench-tab-close"
                            aria-label={language.t("common.closeTab")}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => closePanelTab(tab)}
                          >
                            <WebSessionCardIcon kind="tab-close" />
                          </button>
                        </Show>
                      }
                    >
                      <span class="flex items-center gap-1.5">
                        <Show when={!tab.startsWith("browser:")} fallback={<BrowserTabIcon tab={tab} />}>
                          <WebSessionCardIcon
                            kind={
                              tab === "sources"
                                ? "sources"
                                : tab === "workflows" || tab === "canvas-workflows"
                                  ? "workflow"
                                  : tab === "subagents"
                                    ? "subagents"
                                    : tab.startsWith("browser:")
                                      ? "preview"
                                      : tab.startsWith("terminal:")
                                        ? "terminal"
                                        : "changes"
                            }
                          />
                        </Show>
                        <span class="sidebar-browser-tab-title">
                          {tab.startsWith("terminal:")
                            ? terminalLabel(tab)
                            : tab.startsWith("browser:") && browserLocation(tab)?.title
                              ? browserLocation(tab)?.title
                              : tab === "canvas-workflows"
                                ? canvasText("canvasWorkflow")
                                : language.t(
                                  tab === "sources"
                                    ? "web.sessionCard.sources"
                                    : tab === "workflows"
                                      ? "web.workflow.title"
                                      : tab === "subagents"
                                        ? "web.subagents.title"
                                        : "session.workbench.browser",
                                )}
                        </span>
                      </span>
                    </Tabs.Trigger>
                  </Show>
                }
              >
                <Tabs.Trigger
                  value={SESSION_OPEN_FILE_TAB}
                  id={fileTabID(tab)}
                  aria-controls={`panel-${fileTabID(tab)}`}
                  closeButton={
                    <TooltipKeybind
                      title={language.t("common.closeTab")}
                      keybind={command.keybind("tab.close")}
                      placement="bottom"
                      gutter={10}
                    >
                      <IconButton
                        icon="close-small"
                        variant="ghost"
                        class="h-5 w-5"
                        onClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                        aria-label={language.t("common.closeTab")}
                      />
                    </TooltipKeybind>
                  }
                  hideCloseButton
                  onMiddleClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                >
                  <div class="flex items-center gap-1.5 italic">
                    <Icon name="open-file" size="small" />
                    <span>{language.t("command.file.open")}</span>
                  </div>
                </Tabs.Trigger>
              </Show>
            )}
          </For>
        </SortableProvider>
        <Show when={!props.tabMount}>
          <div class="bg-background-stronger h-full shrink-0 sticky right-0 z-10 flex items-center justify-center pr-3">
            <TooltipKeybind
              title={language.t("command.file.open")}
              keybind={command.keybind("file.open")}
              class="flex items-center"
            >
              <IconButton
                icon="plus-small"
                variant="ghost"
                iconSize="large"
                class="!rounded-md"
                onClick={() => {
                  if (props.fileBrowserState) {
                    openFileBrowser()
                    return
                  }
                  void import("@/components/dialog-select-file").then((x) => {
                    dialog.show(() => <x.DialogSelectFile mode="files" onOpenFile={showAllFiles} />)
                  })
                }}
                aria-label={language.t("command.file.open")}
              />
            </TooltipKeybind>
          </div>
        </Show>
      </Tabs.List>
    </div>
  )

  return (
    <Show when={isDesktop() && !(settings.general.newLayoutDesigns() && !params.id)}>
      <aside
        id="review-panel"
        aria-label={language.t("session.panel.reviewAndFiles")}
        aria-hidden={!open()}
        inert={!open()}
        class="relative min-w-0 flex overflow-hidden bg-background-base"
        classList={{
          "h-full shrink-0": !props.stacked,
          "h-full min-h-0": props.stacked,
          "pointer-events-none": !open(),
          "transition-[width] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width] motion-reduce:transition-none":
            !props.size.active() && !props.reviewSnap,
          "rounded-[10px] shadow-[var(--v2-elevation-raised)] overflow-hidden": settings.general.newLayoutDesigns(),
          "flex-1": reviewOpen(),
        }}
        style={{ width: panelWidth() }}
      >
        <Show when={open()}>
          <div
            class="size-full flex"
            classList={{
              "border-l border-border-weaker-base": !settings.general.newLayoutDesigns(),
            }}
          >
            <Show when={reviewOpen()}>
              <div class="relative min-w-0 h-full flex-1 overflow-hidden bg-background-base">
                <div class="size-full min-w-0 h-full bg-background-base">
                  <DragDropProvider
                    onDragStart={handleDragStart}
                    onDragEnd={handleDragEnd}
                    onDragOver={handleDragOver}
                    collisionDetector={closestCenter}
                  >
                    <DragDropSensors />
                    <ConstrainDragYAxis />
                    <Tabs value={activeTab()} onChange={activateTab}>
                      <Show when={props.tabMount} fallback={tabHeader()}>
                        {(mount) => (
                          <Portal mount={mount()}>
                            <div data-component="tabs" data-variant="normal" data-orientation="horizontal">
                              {tabHeader()}
                            </div>
                          </Portal>
                        )}
                      </Show>

                      <Show when={activeTab() === "sources"}>
                        <Tabs.Content value="sources" class="h-full min-h-0 overflow-hidden">
                          {props.sourcesPanel?.()}
                        </Tabs.Content>
                      </Show>
                      <Show when={activeTab() === "canvas-workflows"}>
                        <Tabs.Content value="canvas-workflows" class="h-full min-h-0 overflow-hidden">
                          {props.canvasPanel?.()}
                        </Tabs.Content>
                      </Show>
                      <Show when={reviewTab() && props.canReview() && activeTab() === "review"}>
                        <div
                          id={reviewTabPanelID}
                          role="tabpanel"
                          aria-labelledby={reviewTabID}
                          tabIndex={props.reviewHasFocusableContent() ? undefined : 0}
                          data-slot="tabs-content"
                          class="flex flex-col h-full overflow-hidden contain-strict"
                        >
                          {props.reviewPanel()}
                        </div>
                      </Show>

                      <Show
                        when={
                          props.subagentsMount && panelTabs().some((tab) => tab === "subagents" || tab === "workflows")
                        }
                      >
                        <div
                          ref={(element) => {
                            props.subagentsMount?.(element)
                            onCleanup(() => props.subagentsMount?.(undefined))
                          }}
                          id={`session-${props.subagentsKind ?? "subagents"}-tabpanel`}
                          role="tabpanel"
                          aria-labelledby={`session-${props.subagentsKind ?? "subagents"}-tab`}
                          data-slot="tabs-content"
                          class="h-full min-h-0 overflow-hidden"
                          style={{
                            display: activeTab() === "subagents" || activeTab() === "workflows" ? "flex" : "none",
                          }}
                        />
                      </Show>

                      <For each={panelTabs().filter((tab) => tab.startsWith("browser:"))}>
                        {(tab) => (
                          <div
                            role="tabpanel"
                            data-slot="tabs-content"
                            data-workbench-tab={tab}
                            class="h-full min-h-0 overflow-hidden"
                            style={{ display: activeTab() === tab ? "block" : "none" }}
                          >
                            <WebBrowserTab tab={tab} />
                          </div>
                        )}
                      </For>

                      <Show when={props.workbenchTerminals}>
                        <div
                          data-slot="tabs-content"
                          data-workbench-terminal
                          role="tabpanel"
                          class="h-full min-h-0 overflow-hidden"
                          style={{ display: activeTab().startsWith("terminal:") ? "block" : "none" }}
                        >
                          <TerminalPanelV2 workbench active={activeTab().startsWith("terminal:")} />
                        </div>
                      </Show>

                      <Show when={activeTab() === "empty"}>
                        <Tabs.Content value="empty" class="flex flex-col h-full overflow-hidden contain-strict">
                          <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                            <div class="h-full px-6 pb-42 -mt-4 flex flex-col items-center justify-center text-center gap-6">
                              <Mark class="w-14 opacity-10" />
                              <div class="text-14-regular text-text-weak max-w-56">
                                {language.t("session.files.selectToOpen")}
                              </div>
                            </div>
                          </div>
                        </Tabs.Content>
                      </Show>

                      <Show when={activeTab() === "context"}>
                        <Tabs.Content value="context" class="flex flex-col h-full overflow-hidden contain-strict">
                          <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                            <SessionContextTab />
                          </div>
                        </Tabs.Content>
                      </Show>

                      <Show when={browserTab()}>
                        <SessionFileBrowserTab
                          tab={browserTab()!}
                          tabID={fileTabID(browserTab()!)}
                          placeholder={browserTab() === SESSION_OPEN_FILE_TAB}
                          active={file.pathFromTab(browserTab()!)}
                          kinds={browserKinds()}
                          state={props.fileBrowserState!}
                          onSelect={(path) => previewTab(file.tab(path))}
                          onSelectPermanent={(path) => openTab(file.tab(path))}
                          filterRef={(element) => (fileFilter = element)}
                        />
                      </Show>

                      <Show when={!props.fileBrowserState && activeFileTab()} keyed>
                        {(tab) => <FileTabContent tab={tab} tabID={fileTabID(tab)} />}
                      </Show>
                    </Tabs>
                    <DragOverlay>
                      <Show when={store.activeDraggable} keyed>
                        {(tab) => {
                          const path = file.pathFromTab(tab)
                          return (
                            <div data-component="tabs-drag-preview">
                              <Show when={path}>
                                {(p) => <FileVisual active path={p()} temporary={temporaryTab() === tab} />}
                              </Show>
                            </div>
                          )
                        }}
                      </Show>
                    </DragOverlay>
                  </DragDropProvider>
                </div>
              </div>
            </Show>

            <Show when={fileOpen()}>
              <div
                id="file-tree-panel"
                class="relative min-w-0 h-full shrink-0 overflow-hidden"
                classList={{
                  "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width] motion-reduce:transition-none":
                    !props.size.active(),
                }}
                style={{ width: treeWidth() }}
              >
                <div
                  class="h-full flex flex-col overflow-hidden group/filetree"
                  classList={{ "border-l border-border-weaker-base": reviewOpen() }}
                >
                  <Tabs
                    variant="pill"
                    value={fileTreeTab()}
                    onChange={setFileTreeTabValue}
                    class="h-full"
                    data-scope="filetree"
                  >
                    <Tabs.List>
                      <Tabs.Trigger value="changes" class="flex-1" classes={{ button: "w-full" }}>
                        {props.reviewCount()} {language.plural("session.review.change", props.reviewCount())}
                      </Tabs.Trigger>
                      <Tabs.Trigger value="all" class="flex-1" classes={{ button: "w-full" }}>
                        {language.t("session.files.all")}
                      </Tabs.Trigger>
                    </Tabs.List>
                    <Show when={fileTreeTab() === "changes"}>
                      <Tabs.Content value="changes" class="bg-background-stronger px-3 py-0">
                        <Switch>
                          <Match when={props.hasReview() || !props.diffsReady()}>
                            <Show
                              when={props.diffsReady()}
                              fallback={
                                <div class="px-2 py-2 text-12-regular text-text-weak">
                                  <WebLoading fill />
                                </div>
                              }
                            >
                              <FileTree
                                path=""
                                class="pt-3"
                                allowed={diffFiles()}
                                kinds={kinds()}
                                draggable={false}
                                active={props.activeDiff}
                                onFileClick={(node) => props.focusReviewDiff(node.path)}
                              />
                            </Show>
                          </Match>
                        </Switch>
                      </Tabs.Content>
                    </Show>
                    <Show when={fileTreeTab() === "all"}>
                      <Tabs.Content value="all" class="bg-background-stronger px-3 py-0">
                        <Switch>
                          <Match when={nofiles()}>{empty(language.t("session.files.empty"))}</Match>
                          <Match when={true}>
                            <FileTree
                              path=""
                              class="pt-3"
                              modified={diffFiles()}
                              kinds={kinds()}
                              onFileClick={(node) => openTab(file.tab(node.path))}
                            />
                          </Match>
                        </Switch>
                      </Tabs.Content>
                    </Show>
                  </Tabs>
                </div>
                <Show when={fileOpen()}>
                  <div onPointerDown={() => props.size.start()}>
                    <ResizeHandle
                      direction="horizontal"
                      edge="start"
                      size={layout.fileTree.width()}
                      min={200}
                      max={480}
                      onResize={(width) => {
                        props.size.touch()
                        layout.fileTree.resize(width)
                      }}
                    />
                  </div>
                </Show>
              </div>
            </Show>
          </div>
        </Show>
      </aside>
    </Show>
  )
}
