import { createEffect, createMemo, createResource, For, lazy, onCleanup, onMount, Show, Suspense } from "solid-js"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { Icon } from "@stodex-ai/ui/icon"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { WebLoading } from "../web-loading"
import { useWebFileActions } from "../web-file-actions"
import { useWorkbenchText } from "./copy"
import { LibraryPanelResize } from "./library-panel-resize"

const WebFilePreview = lazy(() => import("../web-file-preview"))

export function LibraryHistory(props: {
  title: string
  versions: readonly Workbench.Item[]
  revision: string
  pending: boolean
  blocked: boolean
  error: string
  onSelect: (revision: string) => void
  onRestore: () => void
  onRecord: () => void
  onRetry: () => void
  onClose: () => void
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  const selected = () => props.versions.find((version) => version.revision === props.revision)
  const older = () => selected()?.revision !== props.versions[0]?.revision ? selected() : undefined
  const missing = () => older()?.data.kind === "file" && !older()?.versionPath
  const groups = createMemo(() => {
    const days = new Map<number, Workbench.Item[]>()
    for (const version of props.versions) {
      const day = new Date(version.updatedAt).setHours(0, 0, 0, 0)
      const group = days.get(day) ?? []
      group.push(version)
      days.set(day, group)
    }
    return [...days]
  })
  const dayLabel = (day: number) => {
    const date = new Date()
    if (day === date.setHours(0, 0, 0, 0)) return language.t("home.sessions.group.today")
    if (day === date.setDate(date.getDate() - 1)) return language.t("home.sessions.group.yesterday")
    return new Intl.DateTimeFormat(language.intl(), { dateStyle: "long" }).format(day)
  }
  let heading!: HTMLHeadingElement
  onMount(() => {
    heading.focus({ preventScroll: true })
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented ||
        document.querySelector('[role="dialog"][aria-modal="true"]')) return
      event.stopPropagation()
      props.onClose()
    }
    document.addEventListener("keydown", closeOnEscape)
    onCleanup(() => document.removeEventListener("keydown", closeOnEscape))
  })
  return (
    <aside class="wb-history-dock" aria-label={t("libraryHistory")}>
      <LibraryPanelResize pane="history" />
      <div class="wb-history-actions">
        <button class="wb-secondary" type="button" onClick={props.onRestore}
          disabled={!older() || missing() || props.blocked || props.pending || !!props.error}>
          {t("libraryRestoreVersion")}
        </button>
      </div>
      <div class="wb-history-panel">
        <header>
          <div><h2 ref={heading} tabindex={-1}>{t("libraryHistory")}</h2><p title={props.title}>{props.title}</p></div>
          <button type="button" class="wb-history-close" aria-label={language.t("common.close")} title={language.t("common.close")} onClick={props.onClose}>
            <Icon name="close-small" size="small" />
          </button>
        </header>
        <div class="wb-history-list" aria-busy={props.pending}>
          <Show when={props.error}>
            <div class="wb-history-status">
              <p role="alert">{props.error}</p>
              <button class="wb-secondary" type="button" disabled={props.pending} onClick={props.onRetry}>{t("retry")}</button>
            </div>
          </Show>
          <Show when={props.pending && !props.versions.length}><WebLoading /></Show>
          <Show when={older() && props.blocked && !missing()}>
            <p class="wb-history-status" role="status">{t("libraryHistoryUnsaved")}</p>
          </Show>
          <For each={groups()}>{([day, versions]) => (
            <section class="wb-history-day">
              <h3>{dayLabel(day)}</h3>
              <ol>
                <For each={versions}>{(version) => (
                  <li>
                    <button type="button" aria-pressed={props.revision === version.revision}
                      data-current={props.versions[0]?.revision === version.revision || undefined}
                      disabled={props.pending} onClick={() => props.onSelect(version.revision)}>
                      <time dateTime={new Date(version.updatedAt).toISOString()}>
                        {new Intl.DateTimeFormat(language.intl(), { timeStyle: "short" }).format(version.updatedAt)}
                      </time>
                      <span>{t(props.versions[0]?.revision === version.revision ? "libraryCurrentVersion" :
                        version.createdAt === version.updatedAt ? "libraryCreatedVersion" : "libraryOldVersion")}</span>
                      <Show when={version.data.kind === "file" && !version.versionPath && props.versions[0]?.revision !== version.revision}>
                        <small>{t("libraryHistoryMissingSnapshot")}</small>
                      </Show>
                    </button>
                  </li>
                )}</For>
              </ol>
            </section>
          )}</For>
          <Show when={props.versions.length === 1}><p class="wb-history-status">{t("libraryHistorySingle")}</p></Show>
          <Show when={selected()?.data.kind === "file" && !older()}>
            <button class="wb-secondary wb-history-record" type="button" disabled={props.blocked || props.pending || !!props.error}
              onClick={props.onRecord}>{t("libraryRecordVersion")}</button>
          </Show>
        </div>
      </div>
    </aside>
  )
}

export function LibraryHistoryPreview(props: {
  version: Workbench.Item
  onCurrent: () => void
  onLoadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>
}) {
  const t = useWorkbenchText()
  const markdown = () => props.version.data.kind === "page" ? props.version.data.content : props.version.description
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [withImages] = createResource(
    () => (markdown().includes("data-page-library-image") || markdown().includes("data-page-library-media")) && markdown(),
    async (content) => {
      const { exportLibraryPageMarkdown } = await import("./library-page-export")
      const result = await exportLibraryPageMarkdown(content, (id) => props.onLoadAsset(id, controller.signal))
      return result.markdown
    },
  )
  return (
    <section class="wb-history-preview" aria-label={t("libraryHistoryPreview")}>
      <header>
        <div><span>{t("libraryHistoryPreview")}</span><strong>{props.version.title}</strong></div>
        <button class="wb-secondary" type="button" onClick={props.onCurrent}>{t("libraryHistoryReturn")}</button>
      </header>
      <Show when={props.version.data.kind === "file"} fallback={
        <div class="wb-history-document" data-scrollable>
          <Markdown text={withImages.latest ?? markdown()} />
        </div>
      }>
        <Show when={props.version.versionPath} keyed fallback={<p class="wb-history-status">{t("libraryHistoryMissingSnapshot")}</p>}>
          {(path) => <ArchivedFile path={path} />}
        </Show>
      </Show>
    </section>
  )
}

function ArchivedFile(props: { path: string }) {
  const file = useFile()
  const actions = useWebFileActions(() => props.path)
  createEffect(() => void file.preview(props.path))
  return (
    <Suspense fallback={<WebLoading fill />}>
      <WebFilePreview path={props.path} zoom={0} onDownload={() => void actions.download()} />
    </Suspense>
  )
}
