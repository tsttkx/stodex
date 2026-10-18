import { createVirtualizer } from "@tanstack/solid-virtual"
import { createEffect, on, onCleanup, createMemo, createResource, createUniqueId, For, Show } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import { useParams } from "@solidjs/router"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { createTwoFilesPatch } from "diff"
import type { VcsReviewResult } from "@stodex-ai/sdk/v2"
import { formatServerError } from "@/utils/server-errors"
import { createStore } from "solid-js/store"
import { SessionReviewFilePreviewV2 } from "@stodex-ai/session-ui/v2/session-review-file-preview-v2"
import { DiffChanges } from "@stodex-ai/ui/v2/diff-changes-v2"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { Icon } from "@stodex-ai/ui/icon"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import { ScrollView } from "@stodex-ai/ui/scroll-view"
import FileTreeV2 from "@/components/file-tree-v2"
import { webEditorUrl } from "./web-editor-url"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSessionLayout } from "../session-layout"
import { filterRenderableDiff, filterReviewFiles, reviewDiffNeedsLoad, type RenderDiff } from "./review-diff-kinds"
import type { ReviewPanelV2Props } from "./review-panel-v2"

export function WebReviewPanel(props: ReviewPanelV2Props) {
  const language = useLanguage()
  const session = useSessionLayout()
  const sdk = useSDK()
  const params = useParams()
  const [state, setState] = createStore({
    diffStyle: "unified" as "unified" | "split",
    search: !!props.state.filter(),
    tree: false,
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
      owner,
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
  const query = useQuery(() => ({
    queryKey: [owner(), "web-review", state.extra, state.commit],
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
    const key = owner()
    setState({ historyLoading: true, error: "" })
    await sdk()
      .client.vcs.review({ mode: "history", offset: String(more ? state.commits.length : 0) }, { throwOnError: true })
      .then((result) => {
        if (key === owner())
          setState({
            commits: more ? [...state.commits, ...result.data.commits] : [...result.data.commits],
            more: result.data.more,
            historyLoaded: true,
          })
      })
      .catch((error: unknown) => {
        if (key === owner()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (key === owner()) setState("historyLoading", false)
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
  const refresh = () => {
    if (state.refreshing) return
    const key = owner()
    clearTimeout(refreshedTimer)
    setState({ error: "", historyLoaded: false, refreshing: true, refreshed: false })
    void (state.extra ? query.refetch({ throwOnError: true }) : Promise.resolve().then(() => props.onRefresh?.()))
      .then(() => {
        if (key !== owner()) return
        setState("refreshed", true)
        refreshedTimer = setTimeout(() => setState("refreshed", false), 2000)
      })
      .catch((error: unknown) => {
        if (key === owner()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (key === owner()) setState("refreshing", false)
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
      .filter((diff) => files.has(diff.file))
      .toSorted((a, b) => (state.reverse ? b.file.localeCompare(a.file) : a.file.localeCompare(b.file)))
  })
  let scroller: HTMLDivElement | undefined
  let treeFilter: HTMLInputElement | undefined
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
              {state.extra === "commit" ? state.commit.slice(0, 7) : label(state.extra ?? props.mode ?? "git")}
              <Icon name="chevron-down" size="small" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="web-review-scope-menu">
                <For each={["turn", "git", "unstaged", "staged"] as const}>
                  {(mode) => (
                    <DropdownMenu.Item
                      onSelect={() => {
                        setState("error", "")
                        if (mode === "turn" || mode === "git") {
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
                <DropdownMenu.Separator />
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger onPointerEnter={() => void history()} onFocus={() => void history()}>
                    {label("commit")}
                    <Icon name="chevron-right" size="small" />
                  </DropdownMenu.SubTrigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.SubContent class="web-review-commits">
                      <Show when={state.historyLoading}>
                        <p role="status">{language.t("common.loading")}</p>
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
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
          <DiffChanges changes={diffs()} />
        </div>
        <div class="web-review-actions">
          <DropdownMenu>
            <DropdownMenu.Trigger aria-label={language.t("web.review.more")}>
              <span aria-hidden="true">···</span>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content>
                <DropdownMenu.Item onSelect={() => void copyDiffs(diffs())}>
                  {language.t("web.review.copyAll")}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
          <button
            type="button"
            aria-label={language.t("web.review.search")}
            title={language.t("web.review.search")}
            aria-expanded={state.search || state.tree}
            onClick={() => {
              if (state.tree) {
                treeFilter?.focus()
                return
              }
              setState("search", !state.search)
              if (!state.search) props.state.setFilter("")
            }}
          >
            <Icon name="magnifying-glass" size="small" />
          </button>
          <button
            type="button"
            aria-label={language.t("common.refresh")}
            title={language.t("common.refresh")}
            onClick={refresh}
            disabled={state.refreshing}
            aria-busy={state.refreshing}
            data-refreshing={state.refreshing}
          >
            <Show
              when={state.refreshed}
              fallback={
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M13 6A5.2 5.2 0 1 0 13 10M13 2.5V6H9.5" />
                </svg>
              }
            >
              <Icon name="check" size="small" />
              <span class="sr-only" role="status">
                {language.t("web.review.refreshed")}
              </span>
            </Show>
          </button>
          <button
            type="button"
            aria-label={language.t("web.review.collapseAll")}
            title={language.t("web.review.collapseAll")}
            disabled={!session.view().review.open().length}
            onClick={() =>
              session
                .view()
                .review.open()
                .forEach((file) => session.view().review.closePath(file))
            }
          >
            <Icon name="arrow-up" size="small" />
          </button>
          <button
            type="button"
            aria-label={language.t("web.review.sort")}
            title={language.t("web.review.sort")}
            aria-pressed={state.reverse}
            disabled={visible().length < 2}
            onClick={() => setState("reverse", !state.reverse)}
          >
            <Icon name="selector" size="small" />
          </button>
          <button
            type="button"
            aria-label={language.t("web.review.diffStyle")}
            title={language.t("web.review.diffStyle")}
            aria-pressed={state.diffStyle === "split"}
            onClick={() => setState("diffStyle", (style) => (style === "split" ? "unified" : "split"))}
          >
            <Icon name="layout-right" size="small" />
          </button>
          <button
            type="button"
            aria-label={language.t("web.review.fileTree")}
            title={language.t("web.review.fileTree")}
            aria-expanded={state.tree}
            aria-controls={treeID}
            onClick={() => {
              setState("tree", !state.tree)
              if (!state.tree && props.state.filter()) setState("search", true)
            }}
          >
            <Icon name="folder" size="small" />
          </button>
        </div>
      </header>
      <Show when={state.error || (state.extra && query.error)}>
        <p class="web-review-error" role="alert">
          {state.error || formatServerError(query.error, language.t)}
        </p>
      </Show>
      <Show when={state.search && !state.tree}>
        <input
          class="web-review-search"
          type="search"
          value={props.state.filter()}
          aria-label={language.t("web.review.search")}
          placeholder={language.t("web.review.search")}
          onInput={(event) => props.state.setFilter(event.currentTarget.value)}
        />
      </Show>
      <div class="web-review-body">
        <div ref={scroller} class="web-review-files" data-scrollable>
          <Show when={ready()} fallback={<p role="status">{language.t("common.loading")}</p>}>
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
                        <Show
                          when={/\.(?:ts|js|css)$/i.test(file)}
                          fallback={<FileIcon node={{ path: file, type: "file" }} />}
                        >
                          <span
                            class="web-review-file-badge"
                            data-extension={file.split(".").at(-1)?.toLowerCase()}
                            aria-hidden="true"
                          >
                            {file.split(".").at(-1)?.toUpperCase()}
                          </span>
                        </Show>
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
                      <Tooltip value={language.t("web.review.openEditor")} placement="top">
                        <a
                          href={webEditorUrl(sdk().directory, file)}
                          aria-label={language.t("web.review.openEditor") + ": " + file}
                        >
                          <span aria-hidden="true">‹/›</span>
                        </a>
                      </Tooltip>
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          class="web-review-file-menu"
                          aria-label={language.t("web.review.more") + ": " + file}
                        >
                          <span aria-hidden="true">···</span>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content class="web-review-row-menu">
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
                    <Show when={open()}>
                      <div id={id} class="web-review-detail" data-component="session-review-v2">
                        <WebReviewFile
                          {...props}
                          diffStyle={state.diffStyle}
                          diff={diff()}
                          loadDiff={state.extra ? undefined : props.loadDiff}
                        />
                      </div>
                    </Show>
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
          <aside id={treeID} class="web-review-tree" aria-label={language.t("web.review.fileTree")}>
            <label class="web-review-tree-filter">
              <Icon name="magnifying-glass" size="small" />
              <input
                ref={treeFilter}
                type="search"
                aria-label={language.t("web.review.search")}
                placeholder={language.t("web.review.search")}
                value={props.state.filter()}
                onInput={(event) => props.state.setFilter(event.currentTarget.value)}
              />
            </label>
            <ScrollView class="web-review-tree-files">
              <Show when={ready()} fallback={<p role="status">{language.t("common.loading")}</p>}>
                <FileTreeV2
                  allowed={visible().map((diff) => diff.file)}
                  active={active()}
                  draggable={false}
                  onFileClick={(node) => select(node.path)}
                  metadata={(path) => (
                    <Show when={byFile().get(path)}>{(diff) => <DiffChanges changes={diff()} />}</Show>
                  )}
                />
                <Show when={!visible().length}>
                  <p>{language.t("palette.empty")}</p>
                </Show>
              </Show>
            </ScrollView>
          </aside>
        </Show>
      </div>
    </section>
  )
}

function WebReviewFile(props: ReviewPanelV2Props & { diff: RenderDiff }) {
  const sdk = useSDK()
  const language = useLanguage()
  const source = createMemo(() => {
    if (!props.loadDiff || !reviewDiffNeedsLoad(props.diff)) return
    return { diff: props.diff, version: props.diffVersion, load: props.loadDiff }
  })
  const [loaded, { refetch }] = createResource(source, async (source) => ({
    source: source.diff,
    version: source.version,
    value: await source.load(source.diff.file, source.version).catch(() => undefined),
  }))
  const diff = () => {
    if (!source()) return props.diff
    if (loaded.state !== "ready") return
    const result = loaded()
    if (result?.source === props.diff && result.version === props.diffVersion) return result.value
  }
  return (
    <Show when={!loaded.loading} fallback={<p role="status">{language.t("common.loading")}</p>}>
      <Show
        when={diff()}
        fallback={
          <button type="button" onClick={() => void refetch()}>
            {language.t("web.settings.retry")}
          </button>
        }
      >
        {(diff) => (
          <For each={diff().edits ?? [diff()]}>
            {(edit) => (
              <div
                classList={{ "web-review-edit": !!diff().edits }}
                style={{ display: diff().edits ? undefined : "contents" }}
              >
                <SessionReviewFilePreviewV2
                  file={props.diff.file}
                  diff={edit}
                  diffStyle={props.diffStyle}
                  expandMode={props.state.expandMode()}
                  readFile={(path) =>
                    sdk()
                      .client.file.read({ path })
                      .then((result) => result.data)
                  }
                  onLineComment={props.onLineComment}
                  onLineCommentUpdate={props.onLineCommentUpdate}
                  onLineCommentDelete={props.onLineCommentDelete}
                  lineCommentActions={props.lineCommentActions}
                  comments={props.comments}
                  focusedComment={props.focusedComment}
                  onFocusedCommentChange={props.onFocusedCommentChange}
                />
              </div>
            )}
          </For>
        )}
      </Show>
    </Show>
  )
}
