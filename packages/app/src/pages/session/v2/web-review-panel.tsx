import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { WebLoading } from "@/components/web-loading"
import { createVirtualizer } from "@tanstack/solid-virtual"
import {
  batch,
  createEffect,
  on,
  onMount,
  onCleanup,
  createMemo,
  createResource,
  createUniqueId,
  For,
  Index,
  Show,
} from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import { useParams } from "@solidjs/router"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { createTwoFilesPatch } from "diff"
import type { VcsReviewResult } from "@stodex-ai/sdk/v2"
import { formatServerError } from "@/utils/server-errors"
import { createStore } from "solid-js/store"
import { SessionReviewFilePreviewV2 } from "@stodex-ai/session-ui/v2/session-review-file-preview-v2"
import { getWorkerPool } from "@stodex-ai/session-ui/pierre/worker"
import { DiffChanges } from "@stodex-ai/ui/v2/diff-changes-v2"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { Icon } from "@stodex-ai/ui/icon"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import { ScrollView } from "@stodex-ai/ui/scroll-view"
import FileTreeV2 from "@/components/file-tree-v2"
import { WebResizeHandle } from "@/components/web-resize-handle"
import { webEditorUrl } from "./web-editor-url"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSessionLayout } from "../session-layout"
import { WebReviewToolbarButton, WebReviewToolbarIcon } from "@/components/web-review-toolbar-icon"
import { filterRenderableDiff, filterReviewFiles, reviewDiffNeedsLoad, type RenderDiff } from "./review-diff-kinds"
import type { ReviewPanelV2Props } from "./review-panel-v2"

export function WebReviewPanel(props: ReviewPanelV2Props) {
  // Match SessionReviewV2: initialize highlighting while review data is fetched.
  onMount(() => getWorkerPool("unified"))
  const language = useLanguage()
  const session = useSessionLayout()
  const sdk = useSDK()
  const params = useParams()
  const [state, setState] = createStore({
    diffStyle: "auto" as "unified" | "split" | "auto",
    wrap: false,
    wide: false,
    search: !!props.state.filter(),
    tree: false,
    bodyWidth: 0,
    treeWidth: undefined as number | undefined,
    treeCollapsed: false,
    fileStatus: "all" as "all" | "added" | "modified" | "deleted",
    target: undefined as string | undefined,
    reverse: false,
    extra: props.webScope?.mode,
    commit: props.webScope?.commit ?? "",
    commits: [] as VcsReviewResult["commits"][number][],
    more: false,
    historyLoading: false,
    historyLoaded: false,
    error: "",
    refreshing: false,
    refreshed: false,
  })
  const owner = () => `${sdk().scope}:${sdk().directory}:${params.id}`
  createEffect(
    on(
      session.workspaceKey,
      () =>
        setState({
          extra: undefined,
          commit: "",
          commits: [],
          more: false,
          error: "",
          historyLoading: false,
          historyLoaded: false,
          refreshing: false,
          refreshed: false,
          target: undefined,
        }),
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => [state.extra, state.commit] as const,
      ([mode, commit]) => props.onWebScopeChange?.(mode, commit),
    ),
  )
  createEffect(
    on(
      () => props.webScope?.mode,
      (mode) => {
        if (mode !== state.extra) setState({ extra: mode, commit: props.webScope?.commit ?? "" })
      },
      { defer: true },
    ),
  )
  const query = useQuery(() => ({
    queryKey: [session.workspaceKey(), "web-review", state.extra, state.commit],
    enabled: !!state.extra,
    queryFn: async ({ signal }) =>
      (
        await sdk().client.vcs.review(
          { mode: state.extra!, ...(state.extra === "commit" ? { commit: state.commit } : {}) },
          { signal, throwOnError: true },
        )
      ).data,
    retry: false,
  }))
  const diffs = createMemo(() =>
    (state.extra ? (query.isSuccess ? query.data.diffs : []) : props.diffs()).filter(filterRenderableDiff),
  )
  const ready = () => (state.extra ? !query.isPending : props.diffsReady())
  const label = (mode: string) => language.t(`web.review.mode.${mode}` as "web.review.mode.turn")
  const history = async (more = false) => {
    if (state.historyLoading || (!more && state.historyLoaded)) return
    const key = session.workspaceKey()
    setState({ historyLoading: true, error: "" })
    await sdk()
      .client.vcs.review({ mode: "history", offset: String(more ? state.commits.length : 0) }, { throwOnError: true })
      .then((result) => {
        if (key === session.workspaceKey())
          setState({
            commits: more ? [...state.commits, ...result.data.commits] : [...result.data.commits],
            more: result.data.more,
            historyLoaded: true,
          })
      })
      .catch((error: unknown) => {
        if (key === session.workspaceKey()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (key === session.workspaceKey()) setState("historyLoading", false)
      })
  }
  const copy = (text: string) =>
    void navigator.clipboard
      .writeText(text)
      .catch((error: unknown) => setState("error", formatServerError(error, language.t)))
  const toggle = (file: string) =>
    session.view().review.open().includes(file) ? session.view().review.closePath(file) : props.onSelectFile(file)
  const copyDiffs = async (selected: RenderDiff[]) => {
    const key = owner()
    const load = state.extra ? undefined : props.loadDiff
    const version = props.diffVersion
    const patches: string[] = []
    // Avoid flooding the server when copying lazily loaded patches from a large review.
    for (const original of selected.flatMap((diff) => diff.edits ?? [diff])) {
      const diff =
        load && reviewDiffNeedsLoad(original) ? await load(original.file, version).catch(() => undefined) : original
      if (key !== owner()) return
      if (!diff) {
        setState("error", language.t("web.review.copyFailed"))
        return
      }
      const patch =
        diff.patch ||
        ("before" in diff && "after" in diff && typeof diff.before === "string" && typeof diff.after === "string"
          ? createTwoFilesPatch(diff.file, diff.file, diff.before, diff.after)
          : "")
      if (!patch) {
        setState("error", language.t("web.review.copyFailed"))
        return
      }
      patches.push(patch)
    }
    copy(patches.join("\n"))
  }
  let refreshedTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(refreshedTimer))
  const refreshOwner = createMemo(() => state.extra
    ? JSON.stringify([session.workspaceKey(), state.extra, state.commit])
    : owner())
  createEffect(on(refreshOwner, () => {
    clearTimeout(refreshedTimer)
    setState({ refreshing: false, refreshed: false, error: "" })
  }, { defer: true }))
  const refresh = () => {
    if (state.refreshing) return
    const key = refreshOwner()
    clearTimeout(refreshedTimer)
    setState({ error: "", historyLoaded: false, refreshing: true, refreshed: false })
    void (state.extra ? query.refetch({ throwOnError: true }) : Promise.resolve().then(() => props.onRefresh?.()))
      .then(() => {
        if (key !== refreshOwner()) return
        setState("refreshed", true)
        refreshedTimer = setTimeout(() => setState("refreshed", false), 2000)
      })
      .catch((error: unknown) => {
        if (key === refreshOwner()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (key === refreshOwner()) setState("refreshing", false)
      })
  }

  const byFile = createMemo(() => new Map(diffs().map((diff) => [diff.file, diff])))
  const active = () => {
    const selected = session.view().review.file()
    if (selected && byFile().has(selected)) return selected
    return props.activeFile
  }
  const visible = createMemo(() => {
    const files = new Set(
      filterReviewFiles(
        diffs().map((diff) => diff.file),
        props.state.filter(),
      ),
    )
    return diffs()
      .filter(
        (diff) =>
          files.has(diff.file) && (state.fileStatus === "all" || (diff.status ?? "modified") === state.fileStatus),
      )
      .toSorted((a, b) => (state.reverse ? b.file.localeCompare(a.file) : a.file.localeCompare(b.file)))
  })
  let scroller: HTMLDivElement | undefined
  let body: HTMLDivElement | undefined
  const treeMin = () => Math.min(160, state.bodyWidth * 0.4)
  const treeMax = () => Math.max(treeMin(), state.bodyWidth - Math.min(240, state.bodyWidth * 0.5))
  const treeWidth = () =>
    Math.min(treeMax(), Math.max(treeMin(), state.treeWidth ?? Math.min(380, state.bodyWidth * 0.4)))
  let treeFilter: HTMLInputElement | undefined
  let searchFilter: HTMLInputElement | undefined
  const diffStyle = () => (state.diffStyle === "auto" ? (state.wide ? "split" : "unified") : state.diffStyle)
  const allExpanded = () =>
    props.state.expandMode() === "expand" &&
    visible().length > 0 &&
    visible().every((diff) => session.view().review.open().includes(diff.file))
  const compactToolbar = () => state.bodyWidth < 440
  const toggleExpansion = () => {
    const collapse = allExpanded()
    batch(() => {
      props.state.setExpandMode(collapse ? "collapse" : "expand")
      session.view().review.setOpen(collapse ? [] : visible().map((diff) => diff.file))
    })
  }
  const cycleLayout = () => setState("diffStyle", (style) => style === "auto" ? "unified" : style === "unified" ? "split" : "auto")
  const layoutLabel = () => language.t(state.diffStyle === "auto" ? "web.review.diffAuto" : state.diffStyle === "unified" ? "web.review.diffSplit" : "web.review.diffAutomatic")
  onMount(() => {
    const observer = new ResizeObserver(([entry]) => setState("wide", entry.contentRect.width >= 900))
    if (scroller) observer.observe(scroller)
    const container = new ResizeObserver(([entry]) => setState("bodyWidth", entry.contentRect.width))
    if (body) container.observe(body)
    onCleanup(() => {
      observer.disconnect()
      container.disconnect()
    })
  })
  const virtual = () => visible().length > 100
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLElement>({
    get count() {
      return virtual() ? visible().length : 0
    },
    getScrollElement: () => scroller ?? null,
    initialRect: { width: 0, height: 600 },
    estimateSize: () => 45,
    overscan: 8,
    get getItemKey() {
      const files = visible()
      return (index: number) => files[index]?.file ?? index
    },
  })
  const items = createMemo(() => virtualizer.getVirtualItems())
  const rendered = createMemo(() =>
    virtual() ? items().flatMap((item) => visible()[item.index]?.file ?? []) : visible().map((diff) => diff.file),
  )
  const treeID = createUniqueId()
  const select = (file: string) => {
    props.onSelectFile(file)
    if (virtual())
      virtualizer.scrollToIndex(
        visible().findIndex((diff) => diff.file === file),
        { align: "start" },
      )
    setState("target", file)
  }
  createEffect(() => {
    const target = state.target
    if (!target || !rendered().includes(target)) return
    const frame = requestAnimationFrame(() => {
      const element = Array.from(scroller?.querySelectorAll<HTMLElement>(".web-review-file") ?? []).find(
        (element) => element.dataset.file === target,
      )
      if (!element || !scroller) return
      scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      setState("target", undefined)
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  createEffect(
    on(active, (file) => {
      if (!file) return
      const index = visible().findIndex((diff) => diff.file === file)
      if (index < 0 || !virtual()) return
      queueMicrotask(() => virtualizer.scrollToIndex(index, { align: "auto" }))
    }),
  )
  return (
    <section class="web-review-panel" data-component="web-review-panel">
      <header class="web-review-toolbar">
        <div class="web-review-mode">
          <DropdownMenu>
            <DropdownMenu.Trigger class="web-review-scope" aria-label={language.t("web.review.scope")}>
              <span>{state.extra === "commit"
                ? state.commit.slice(0, 7)
                : !state.extra && props.mode === "turn" && props.selectedTurn
                  ? language.t("web.review.mode.selectedTurn")
                  : label(state.extra ?? props.mode ?? "git")}</span>
              <Icon name="chevron-down" size="small" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="web-review-scope-menu">
                <For
                  each={
                    props.noGit
                      ? (["turn", "session"] as const)
                      : (["turn", "session", "git", "unstaged", "staged"] as const)
                  }
                >
                  {(mode) => (
                    <DropdownMenu.Item
                      onSelect={() => {
                        setState("error", "")
                        if (mode === "turn" || mode === "session" || mode === "git") {
                          setState("extra", undefined)
                          props.onModeChange?.(mode)
                          return
                        }
                        setState({ extra: mode, commit: "" })
                      }}
                    >
                      {label(mode)}
                      <Show when={(state.extra ?? props.mode) === mode}>
                        <Icon name="check" size="small" />
                      </Show>
                    </DropdownMenu.Item>
                  )}
                </For>
                <Show when={!props.noGit}>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Sub>
                    <DropdownMenu.SubTrigger onPointerEnter={() => void history()} onFocus={() => void history()}>
                      {label("commit")}
                      <Icon name="chevron-right" size="small" />
                    </DropdownMenu.SubTrigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.SubContent class="web-review-commits">
                        <Show when={state.historyLoading}>
                          <p>
                            <WebLoading fill />
                          </p>
                        </Show>
                        <For each={state.commits}>
                          {(commit) => (
                            <DropdownMenu.Item
                              onSelect={() => setState({ extra: "commit", commit: commit.id, error: "" })}
                            >
                              <span title={commit.title}>{commit.title}</span>
                              <code>{commit.id.slice(0, 7)}</code>
                            </DropdownMenu.Item>
                          )}
                        </For>
                        <Show when={!state.historyLoading && !state.commits.length}>
                          <p>{language.t("web.review.noCommits")}</p>
                        </Show>
                        <Show when={state.more}>
                          <DropdownMenu.Item closeOnSelect={false} onSelect={() => void history(true)}>
                            {language.t("common.loadMore")}
                          </DropdownMenu.Item>
                        </Show>
                      </DropdownMenu.SubContent>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Sub>
                  <DropdownMenu.Item
                    onSelect={() => {
                      setState("extra", undefined)
                      props.onModeChange?.("branch")
                    }}
                  >
                    {label("branch")}
                  </DropdownMenu.Item>
                </Show>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
          <DiffChanges changes={diffs()} />
        </div>
        <div class="web-review-actions">
          <DropdownMenu>
            <DropdownMenu.Trigger aria-label={language.t("web.review.more")}>
              <WebReviewToolbarIcon kind="more" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content>
                <Show when={compactToolbar()}>
                  <DropdownMenu.CheckboxItem checked={state.wrap} onChange={value => setState("wrap", value)}>
                    {language.t("web.review.wrap")}
                    <DropdownMenu.ItemIndicator><Icon name="check" size="small" /></DropdownMenu.ItemIndicator>
                  </DropdownMenu.CheckboxItem>
                  <DropdownMenu.Item disabled={!visible().length} onSelect={toggleExpansion}>
                    {language.t(allExpanded() ? "web.review.collapseDiffs" : "web.review.expandDiffs")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item onSelect={cycleLayout}>{layoutLabel()}</DropdownMenu.Item>
                  <DropdownMenu.Separator />
                </Show>
                <DropdownMenu.Item onSelect={() => void copyDiffs(diffs())}>
                  {language.t("web.review.copyAll")}
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => setState("reverse", !state.reverse)}>
                  {language.t("web.review.sort")}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
          <WebReviewToolbarButton
            label={language.t("web.review.jumpToFile")}
            aria-expanded={state.search && !state.tree}
            onClick={() => {
              if (state.tree) {
                treeFilter?.focus()
                return
              }
              setState("search", !state.search)
              if (!state.search) props.state.setFilter("")
              if (state.search) searchFilter?.focus()
            }}
          >
            <WebReviewToolbarIcon kind="search" />
          </WebReviewToolbarButton>
          <WebReviewToolbarButton
            label={language.t("common.refresh")}
            onClick={refresh}
            disabled={state.refreshing}
            aria-busy={state.refreshing}
            data-refreshing={state.refreshing}
          >
            <Show when={state.refreshed} fallback={<WebReviewToolbarIcon kind="refresh" />}>
              <Icon name="check" size="small" />
              <span class="sr-only" role="status">
                {language.t("web.review.refreshed")}
              </span>
            </Show>
          </WebReviewToolbarButton>
          <Show when={!compactToolbar()}>
            <WebReviewToolbarButton
              label={language.t("web.review.wrap")}
              aria-pressed={state.wrap}
              onClick={() => setState("wrap", !state.wrap)}
            >
              <WebReviewToolbarIcon kind="wrap" />
            </WebReviewToolbarButton>
            <WebReviewToolbarButton
              label={language.t(allExpanded() ? "web.review.collapseDiffs" : "web.review.expandDiffs")}
              disabled={!visible().length}
              onClick={toggleExpansion}
            >
              <WebReviewToolbarIcon kind="expand" />
            </WebReviewToolbarButton>
            <WebReviewToolbarButton
              label={layoutLabel()}
              data-diff-layout={state.diffStyle}
              onClick={cycleLayout}
            >
              <WebReviewToolbarIcon kind="diff" layout={state.diffStyle} />
            </WebReviewToolbarButton>
          </Show>
          <WebReviewToolbarButton
            label={language.t("web.review.showFiles")}
            aria-expanded={state.tree}
            aria-controls={treeID}
            onClick={() => {
              setState("tree", !state.tree)
              if (!state.tree && props.state.filter()) setState("search", true)
            }}
          >
            <WebReviewToolbarIcon kind="folder" />
          </WebReviewToolbarButton>
        </div>
      </header>
      <Show when={state.error || (state.extra && query.error)}>
        <p class="web-review-error" role="alert">
          {state.error || formatServerError(query.error, language.t)}
        </p>
      </Show>
      <Show when={state.search && !state.tree}>
        <input
          ref={searchFilter}
          class="web-review-search"
          type="search"
          value={props.state.filter()}
          aria-label={language.t("web.review.search")}
          placeholder={language.t("web.review.search")}
          onInput={(event) => props.state.setFilter(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              props.state.setFilter("")
              setState("search", false)
            }
            if (event.key !== "Enter" || !visible()[0]) return
            const file = visible()[0].file
            props.state.setFilter("")
            setState("search", false)
            select(file)
          }}
        />
      </Show>
      <div class="web-review-body" ref={body}>
        <div ref={scroller} class="web-review-files" data-scrollable>
          <Show
            when={ready()}
            fallback={
              <p>
                <WebLoading fill />
              </p>
            }
          >
            <Show when={virtual()}>
              <div aria-hidden="true" style={{ height: `${items()[0]?.start ?? 0}px` }} />
            </Show>
            <For each={rendered()}>
              {(file) => {
                // A removed row can update before For disposes it during session switches.
                const diff = createMemo<RenderDiff>((previous) => byFile().get(file) ?? previous, byFile().get(file)!)
                const id = createUniqueId()
                const open = () => session.view().review.open().includes(file)
                return (
                  <section
                    class="web-review-file"
                    data-file={file}
                    data-index={visible().findIndex((diff) => diff.file === file)}
                    ref={(element) => {
                      if (virtual()) queueMicrotask(() => virtualizer.measureElement(element))
                    }}
                  >
                    <div class="web-review-file-heading">
                      <button
                        type="button"
                        class="web-review-file-toggle"
                        aria-expanded={open()}
                        aria-controls={id}
                        title={file}
                        onClick={() => toggle(file)}
                      >
                        <WebReviewFileIcon file={file} />
                        <span class="web-review-path">
                          <span>
                            <bdi dir="ltr">
                              {file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1)}
                            </bdi>
                          </span>
                          <strong>
                            <bdi dir="ltr">{file.split(/[\\/]/).at(-1)}</bdi>
                          </strong>
                        </span>
                        <DiffChanges changes={diff()} />
                      </button>
                      <Show when={props.onViewFile}>
                        <Tooltip value={language.t("web.review.openTab")} placement="top">
                          <button
                            type="button"
                            aria-label={language.t("web.review.openTab") + ": " + file}
                            onClick={() => props.onViewFile?.(file)}
                          >
                            <Icon name="square-arrow-top-right" size="small" />
                          </button>
                        </Tooltip>
                      </Show>
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          class="web-review-file-menu"
                          aria-label={language.t("web.review.more") + ": " + file}
                        >
                          <WebReviewToolbarIcon kind="more" />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content class="web-review-row-menu">
                            <DropdownMenu.Item as="a" href={webEditorUrl(sdk().directory, file)}>
                              {language.t("web.review.openEditor")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item onSelect={() => copy(file)}>
                              {language.t("web.review.copyPath")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item onSelect={() => props.onViewFile?.(file)}>
                              {language.t("web.review.openTab")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item
                              onSelect={() => {
                                if (!open()) props.onSelectFile(file)
                              }}
                            >
                              {language.t("web.review.expandFile")}
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                      </DropdownMenu>
                    </div>
                    <DisclosurePanel open={open()} id={id}>
                      <div class="web-review-detail" data-component="session-review-v2">
                        <WebReviewFile
                          {...props}
                          diffStyle={diffStyle()}
                          overflow={state.wrap ? "wrap" : "scroll"}
                          diff={diff()}
                          loadDiff={state.extra ? undefined : props.loadDiff}
                        />
                      </div>
                    </DisclosurePanel>
                  </section>
                )
              }}
            </For>
            <Show when={virtual()}>
              <div
                aria-hidden="true"
                style={{ height: `${Math.max(0, virtualizer.getTotalSize() - (items().at(-1)?.end ?? 0))}px` }}
              />
            </Show>
            <Show when={!diffs().length && !(state.extra && query.error)}>{props.empty}</Show>
            <Show when={diffs().length && !visible().length}>
              <p>{language.t("palette.empty")}</p>
            </Show>
          </Show>
        </div>
        <Show when={state.tree}>
          <aside
            id={treeID}
            class="web-review-tree"
            aria-label={language.t("web.review.fileTree")}
            style={{ "flex-basis": `${treeWidth()}px` }}
          >
            <WebResizeHandle
              label={language.t("web.review.fileTree")}
              edge="start"
              size={treeWidth()}
              min={treeMin()}
              max={treeMax()}
              onResize={(width) => setState("treeWidth", width)}
            />
            <div class="web-review-tree-search">
              <label class="web-review-tree-filter">
                <Icon name="magnifying-glass" size="small" />
                <input
                  ref={treeFilter}
                  type="search"
                  aria-label={language.t("web.review.search")}
                  placeholder={language.t("web.review.filterFiles")}
                  value={props.state.filter()}
                  onInput={(event) => props.state.setFilter(event.currentTarget.value)}
                />
              </label>
              <DropdownMenu>
                <Tooltip
                  value={language.t("web.review.filterChanges")}
                  placement="top"
                  contentClass="web-review-tooltip"
                >
                  <DropdownMenu.Trigger
                    aria-label={language.t("web.review.filterChanges")}
                    data-active={state.fileStatus !== "all"}
                  >
                    <InterfaceIcon name="funnel" />
                  </DropdownMenu.Trigger>
                </Tooltip>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content>
                    <For each={["all", "added", "modified", "deleted"] as const}>
                      {(status) => (
                        <DropdownMenu.Item onSelect={() => setState("fileStatus", status)}>
                          {language.t(`web.review.status.${status}`)}
                          <Show when={state.fileStatus === status}>
                            <Icon name="check" size="small" />
                          </Show>
                        </DropdownMenu.Item>
                      )}
                    </For>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu>
            </div>
            <button
              type="button"
              class="web-review-tree-root"
              aria-expanded={!state.treeCollapsed}
              onClick={() => setState("treeCollapsed", !state.treeCollapsed)}
            >
              <Icon name={state.treeCollapsed ? "chevron-right" : "chevron-down"} size="small" />
              {language.t("web.review.changedFiles")}
              <span class="web-review-tree-dot" aria-hidden="true" />
            </button>
            <ScrollView class="web-review-tree-files">
              <Show when={!state.treeCollapsed}>
                <Show
                  when={ready()}
                  fallback={
                    <p>
                      <WebLoading fill />
                    </p>
                  }
                >
                  <FileTreeV2
                    allowed={visible().map((diff) => diff.file)}
                    active={active()}
                    draggable={false}
                    icon={(node) => <WebReviewFileIcon file={node.path} />}
                    onFileClick={(node) => select(node.path)}
                    metadata={(path) => (
                      <Show when={byFile().get(path)}>
                        {(diff) => (
                          <>
                            <DiffChanges changes={diff()} />
                            <span class="web-review-tree-status" data-status={diff().status} aria-label={diff().status}>
                              {diff().status === "added" ? "+" : diff().status === "deleted" ? "−" : "•"}
                            </span>
                          </>
                        )}
                      </Show>
                    )}
                  />
                  <Show when={!visible().length}>
                    <p>{language.t("palette.empty")}</p>
                  </Show>
                </Show>
              </Show>
            </ScrollView>
          </aside>
        </Show>
      </div>
    </section>
  )
}

function WebReviewFileIcon(props: { file: string }) {
  return (
    <Show when={/\.(?:ts|js|css)$/i.test(props.file)} fallback={<FileIcon node={{ path: props.file, type: "file" }} />}>
      <span
        class="web-review-file-badge"
        data-extension={props.file.split(".").at(-1)?.toLowerCase()}
        aria-hidden="true"
      >
        {props.file.split(".").at(-1)?.toUpperCase()}
      </span>
    </Show>
  )
}

function WebReviewFile(props: ReviewPanelV2Props & { diff: RenderDiff; overflow: "wrap" | "scroll" }) {
  const sdk = useSDK()
  const language = useLanguage()
  const params = useParams()
  // Streaming unrelated parts can rebuild the same patches. Keep the viewer and
  // its highlighting/selection alive unless the displayed revisions change.
  const revision = createMemo(() => props.diff, undefined, { equals: sameReviewDiff })
  const owner = () => JSON.stringify([sdk().scope, sdk().directory, params.id, props.mode, revision().file])
  const source = createMemo(() => {
    if (!props.loadDiff || !reviewDiffNeedsLoad(revision())) return
    return { diff: revision(), version: props.diffVersion, load: props.loadDiff, owner: owner() }
  })
  const [loaded, { refetch }] = createResource(source, async (source) => {
    const result = await source.load(source.diff.file, source.version).catch(() => undefined)
    return { source, value: result?.file === source.diff.file ? result : undefined }
  })
  // The first lazy read can follow an already visible inline patch. Reading
  // latest while still pending would suspend that viewer and reset its scroll.
  const result = () => loaded.state === "ready" || loaded.state === "refreshing" ? loaded.latest : undefined
  const displayed = createMemo<{ owner: string; value: RenderDiff } | undefined>((previous) => {
    // A failed refresh must not remove the last good preview or clamp its scroll.
    // Include inline patches when a growing file starts requiring a separate read.
    const current = result()
    const value = !source() ? revision() : current?.source === source() ? current?.value : undefined
    if (value) return { owner: owner(), value }
    if (previous?.owner === owner()) return previous
  })
  const diff = () => displayed()?.value
  const failed = () => !!source() && result()?.source === source() && !result()?.value
  return (
    <Show
      when={!!diff() || !loaded.loading}
      fallback={
        <p>
          <WebLoading fill />
        </p>
      }
    >
      <Show when={diff() && failed()}>
        <div class="web-review-refresh-notice">
          <p class="web-review-error" role="status">
            {language.t("web.review.refreshFailed")}{" "}
            <button type="button" disabled={loaded.loading} onClick={() => void refetch()}>
              {language.t("web.settings.retry")}
            </button>
          </p>
        </div>
      </Show>
      <Show
        when={diff()}
        fallback={
          <button type="button" onClick={() => void refetch()}>
            {language.t("web.settings.retry")}
          </button>
        }
      >
        {(diff) => (
          <Index each={diff().edits ?? [diff()]}>
            {(edit) => (
              <div
                classList={{ "web-review-edit": !!diff().edits }}
                style={{ display: diff().edits ? undefined : "contents" }}
              >
                <SessionReviewFilePreviewV2
                  file={props.diff.file}
                  diff={edit()}
                  diffStyle={props.diffStyle}
                  overflow={props.overflow}
                  expandMode={props.state.expandMode()}
                  readFile={(path) =>
                    sdk()
                      .client.file.read({ path })
                      .then((result) => result.data)
                  }
                  onLineComment={props.onLineComment}
                  commentTrigger="gutter"
                  onLineCommentUpdate={props.onLineCommentUpdate}
                  onLineCommentDelete={props.onLineCommentDelete}
                  lineCommentActions={props.lineCommentActions}
                  comments={props.comments}
                  focusedComment={props.focusedComment}
                  onFocusedCommentChange={props.onFocusedCommentChange}
                />
              </div>
            )}
          </Index>
        )}
      </Show>
    </Show>
  )
}

function sameReviewDiff(left: RenderDiff | undefined, right: RenderDiff): boolean {
  if (!left) return false
  return left.file === right.file && left.patch === right.patch &&
    left.additions === right.additions && left.deletions === right.deletions && left.status === right.status &&
    ("before" in left ? left.before : undefined) === ("before" in right ? right.before : undefined) &&
    ("after" in left ? left.after : undefined) === ("after" in right ? right.after : undefined) &&
    (left.edits?.length ?? 0) === (right.edits?.length ?? 0) &&
    (left.edits ?? []).every((edit, index) => sameReviewDiff(edit, right.edits![index]))
}
import { DisclosurePanel } from "@/components/disclosure-panel"
