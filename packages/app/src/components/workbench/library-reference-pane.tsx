import { createEffect, For, lazy, Show, Suspense, type JSX } from "solid-js"
import { Tabs } from "@stodex-ai/ui/tabs"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { getFilename } from "@stodex-ai/core/util/path"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { previewMediaMime } from "@/utils/web-file-link"
import { WebLoading } from "../web-loading"
import { WebReviewToolbarButton } from "../web-review-toolbar-icon"
import { useWebFileActions } from "../web-file-actions"
import { useWorkbenchText } from "./copy"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import { LibraryPanelResize } from "./library-panel-resize"
import { createLibraryMediaPreview, LibraryMediaPreview } from "./library-media-preview"

const WebFilePreview = lazy(() => import("../web-file-preview"))

export type LibraryReferenceTab = {
  id: string
  kind: "page" | "file" | "new"
  title: string
  path?: string
  key?: string
  error?: string
  loading?: boolean
  saving?: boolean
  toolbar?: HTMLElement
}

export function LibraryReferencePane(props: {
  hidden: boolean
  tabs: readonly LibraryReferenceTab[]
  active: string
  title: (tab: LibraryReferenceTab) => string
  onActivate: (id: string) => void
  onClose: (id: string) => void
  tools: () => JSX.Element
  onAdd: () => void
  onRetry: (id: string) => void
  render: (tab: LibraryReferenceTab) => JSX.Element
}) {
  const t = useWorkbenchText()
  const language = useLanguage()
  return (
    <aside class="wb-reference-pane" hidden={props.hidden} aria-label={t("libraryRightPane")}>
      <LibraryPanelResize pane="reference" />
      <Tabs value={props.active} onChange={(id) => props.onActivate(id)}>
        <header class="wb-reference-tabs">
          <Tabs.List aria-label={t("libraryRightPane")}>
            <For each={props.tabs}>{(tab) => (
              <Tabs.Trigger value={tab.id} title={props.title(tab)} onMiddleClick={() => props.onClose(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  event.stopPropagation()
                  props.onClose(tab.id)
                }}
                closeButton={<IconButton icon="close-small" variant="ghost"
                  aria-label={language.t("common.closeTab")} title={language.t("common.closeTab")}
                  onClick={() => props.onClose(tab.id)} />}>
                <WorkbenchIcon name={tab.kind === "new" ? "site" : libraryFileIcon(tab.path)} size={15} />
                <span>{props.title(tab)}</span>
              </Tabs.Trigger>
            )}</For>
          </Tabs.List>
          <IconButton icon="plus-small" variant="ghost" aria-label={t("libraryOpenReference")} title={t("libraryOpenReference")}
            onClick={props.onAdd} />
          <div class="wb-pane-window-tools">{props.tools()}</div>
        </header>
        <For each={props.tabs}>{(tab) => (
          <Tabs.Content value={tab.id} forceMount hidden={props.active !== tab.id} class="wb-reference-content">
            <Show when={tab.error}>
              <div class="wb-sync-notice" role="alert">
                <span>{tab.error}</span>
                <Show when={!tab.key && !tab.loading}><button type="button" onClick={() => props.onRetry(tab.id)}>{t("retry")}</button></Show>
              </div>
            </Show>
            <Show when={!tab.loading} fallback={<WebLoading fill />}>{props.render(tab)}</Show>
          </Tabs.Content>
        )}</For>
      </Tabs>
    </aside>
  )
}

export function LibraryReferenceFile(props: {
  path: string
  onOpen: () => void
  onVersionHistory?: (trigger: HTMLButtonElement) => void
  historyOpen?: boolean
}) {
  const file = useFile()
  const actions = useWebFileActions(() => props.path)
  const t = useWorkbenchText()
  const language = useLanguage()
  const media = createLibraryMediaPreview(() => props.path)
  createEffect(() => { if (!previewMediaMime(props.path)) void file.preview(props.path) })
  return (
    <>
      <div class="wb-reference-tools">
        <Show when={props.onVersionHistory}>
          {(onHistory) => (
            <WebReviewToolbarButton label={t("libraryHistory")} class="wb-history-tool"
              aria-expanded={!!props.historyOpen} onClick={(event) => onHistory()(event.currentTarget)}>
              <WorkbenchIcon name="history" size={16} />
            </WebReviewToolbarButton>
          )}
        </Show>
        <IconButton icon="download" variant="ghost" aria-label={language.t("web.fileCard.download")} title={language.t("web.fileCard.download")}
          onClick={() => void actions.download()} />
        <IconButton icon="open-file" variant="ghost" aria-label={t("libraryOpenInMain")} title={t("libraryOpenInMain")} onClick={props.onOpen} />
      </div>
      <Suspense fallback={<WebLoading fill />}>
        <Show when={previewMediaMime(props.path)} fallback={
          <WebFilePreview path={props.path} zoom={0} onDownload={() => void actions.download()}
            onOpen={actions.local() ? () => void actions.open("open") : undefined} />
        }>
          <LibraryMediaPreview preview={media} path={props.path} title={getFilename(props.path)}
            onOpen={actions.local() ? () => void actions.open("open") : undefined} onDownload={() => void actions.download()} />
        </Show>
      </Suspense>
    </>
  )
}
