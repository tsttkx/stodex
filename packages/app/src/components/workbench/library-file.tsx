import { createEffect, createMemo, createSignal, For, lazy, on, Show, Suspense, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { getFilename } from "@stodex-ai/core/util/path"
import { Icon } from "@stodex-ai/ui/icon"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { fileExtension, previewMediaMime } from "@/utils/web-file-link"
import { WebReviewToolbarButton } from "../web-review-toolbar-icon"
import { WebLoading } from "../web-loading"
import { downloadWebFile, useWebFileActions } from "../web-file-actions"
import WebFilePreview from "../web-file-preview"
import type { MarkdownEditorAttributes } from "../web-markdown-preview"
import type { LibraryAutosave } from "./library-autosave"
import type { MarkdownFileCommands } from "./library-markdown-editor"
import { showToast } from "@/utils/toast"
import { useWorkbenchText } from "./copy"
import { libraryFileIcon, WorkbenchIcon } from "./icon"
import { LibraryMenu, type LibraryAction } from "./library-menu"
import { WorkbenchSheet } from "./sheet"
import { createLibraryMediaPreview, LibraryMediaPreview } from "./library-media-preview"

const LibrarySlides = lazy(() => import("./library-slides"))
const LibraryWorkbookEditor = lazy(() => import("./library-workbook-editor"))
const LibraryMarkdownEditor = lazy(() => import("./library-markdown-editor"))

export default function LibraryFile(props: {
  path: string
  title: string
  itemID?: string
  saved: boolean
  dirty: boolean
  saving: boolean
  busy: boolean
  favorite?: boolean
  historyOpen?: boolean
  statusControl?: JSX.Element
  onLibraryAction?: (action: LibraryAction) => void
  onVersionHistory?: (trigger: HTMLButtonElement) => void
  onBack: () => void
  onAdd: () => void
  onRename?: (title: string) => void
  onAutosave?: (handle?: LibraryAutosave) => void
  onSaveContents?: (document: Blob, path: string, acknowledged?: (path: string) => void) => Promise<boolean>
  onContentsDirtyChange?: (dirty: boolean) => void
  confirmDiscard: () => Promise<boolean>
  onReload?: () => void
  onUse?: () => void
  onSource?: () => void
}) {
  const file = useFile()
  const language = useLanguage()
  const t = useWorkbenchText()
  const actions = useWebFileActions(() => props.path)
  const [state, set] = createStore({
    zoom: 0, rename: undefined as string | undefined, info: false,
    toolbar: undefined as HTMLElement | undefined, saveToolbar: undefined as HTMLElement | undefined,
  })
  const path = createMemo(() => props.path)
  const media = createLibraryMediaPreview(path)
  // A save creates a new asset path. Keep the live editor and its selection on
  // its loaded snapshot, but write subsequent versions against the latest path.
  const [editorPath, setEditorPath] = createSignal(props.path)
  let acknowledged: string | undefined
  createEffect(on([path, () => props.itemID], ([next, id], previous) => {
    if (next !== acknowledged || id !== previous?.[1]) setEditorPath(next)
    acknowledged = undefined
  }))
  const writeContents = (blob: Blob) => props.onSaveContents!(blob, path(), (next) => { acknowledged = next })
  let titleButton: HTMLButtonElement | undefined
  let renameInput: HTMLInputElement | undefined
  const closeRename = () => {
    set("rename", undefined)
    titleButton?.focus({ preventScroll: true })
  }
  const filename = () => getFilename(props.path)
  const extension = () => (filename().lastIndexOf(".") > 0 ? fileExtension(filename()) : "")
  const markdown = () => ["md", "markdown"].includes(extension())
  const editableMarkdown = () => markdown() && file.get(editorPath())?.content?.type === "text"
  const [markdownCommands, setMarkdownCommands] = createSignal<MarkdownFileCommands>()
  const markdownText = () => {
    const controls = markdownCommands()
    return controls ? controls.text() : file.get(editorPath())?.content?.content
  }
  const markdownFile = (text: string) => new File([text], filename(), { type: "text/markdown" })
  const zoomItems = () => <>
    <MenuV2.Item onSelect={() => set("zoom", 0)}>{language.t("web.fileCard.fitWidth")}</MenuV2.Item>
    <For each={[0.5, 0.75, 1, 1.25, 1.5, 2]}>
      {(zoom) => <MenuV2.Item onSelect={() => set("zoom", zoom)}>{zoom * 100}%</MenuV2.Item>}
    </For>
  </>
  const icon = () => libraryFileIcon(props.path) === "site" ? "code" : libraryFileIcon(props.path)
  const supportedZoom = () => {
    const content = file.get(path())?.content
    if (["pdf", "html", "htm"].includes(extension()) || content?.mimeType === "application/pdf" || previewMediaMime(path())) return false
    return ["docx", "pptx", "xlsx"].includes(extension()) || content?.type === "text" ||
      content?.mimeType?.startsWith("text/") || content?.mimeType?.startsWith("image/")
  }
  const title = () => {
    const suffix = extension()
    if (!suffix || !props.title.toLowerCase().endsWith(`.${suffix}`)) return props.title
    return props.title.slice(0, -(suffix.length + 1)) || props.title
  }
  const fileSize = () => {
    if (previewMediaMime(props.path)) return media.data.error ? t("fileSizeUnavailable")
      : media.data.state === "ready" ? new Intl.NumberFormat(language.intl(), { style: "unit", unit: "byte" }).format(media.data()!.bytes) : t("loading")
    const current = file.get(props.path)
    if (current?.error) return t("fileSizeUnavailable")
    if (!current?.content || current.loading) return t("loading")
    const content = current.content
    // Count decoded bytes without allocating another copy of large previews.
    const bytes = content.encoding === "base64"
      ? Math.floor(content.content.length * 3 / 4) - (content.content.match(/=+$/)?.[0].length ?? 0)
      : new Blob([content.content]).size
    return new Intl.NumberFormat(language.intl(), { style: "unit", unit: "byte" }).format(bytes)
  }
  const preview = (path: string, markdownEditor?: MarkdownEditorAttributes, markdownText?: string) => (
    <Show when={previewMediaMime(path)} fallback={
    <WebFilePreview path={path} zoom={state.zoom} markdownEditor={markdownEditor} markdownText={markdownText}
      onOpen={actions.local() ? () => void actions.open("open") : undefined} onDownload={() => void actions.download()} />
    }>
      <LibraryMediaPreview preview={media} path={path} title={props.title}
        onOpen={actions.local() ? () => void actions.open("open") : undefined} onDownload={() => void actions.download()} />
    </Show>
  )
  createEffect(on(editorPath, () => {
    set({ zoom: 0, rename: undefined, info: false })
  }))
  createEffect(() => { if (!previewMediaMime(path())) void file.preview(path()) })
  return (
    <section class="wb-library-file" aria-label={props.title} data-html={icon() === "code" ? "" : undefined}
      data-markdown={markdown() ? "" : undefined}>
      <header class="wb-library-toolbar">
        <div class="wb-library-back">
          <WebReviewToolbarButton label={t("back")} onClick={props.onBack}>
            <WorkbenchIcon name="back" />
          </WebReviewToolbarButton>
        </div>
        <MenuV2 placement="bottom-start" gutter={6}>
          <MenuV2.Trigger ref={titleButton} class="wb-library-filename" title={props.title} aria-label={props.title}>
            <WorkbenchIcon name={icon()} size={16} />
            <span>{title()}</span>
            <Icon name="chevron-down" size="small" />
          </MenuV2.Trigger>
          <MenuV2.Portal>
            <MenuV2.Content class="web-file-actions-menu wb-library-menu wb-library-title-menu" onCloseAutoFocus={(event) => {
              if (state.rename === undefined) return
              event.preventDefault()
              renameInput?.focus({ preventScroll: true })
              renameInput?.select()
            }}>
              <MenuV2.Group>
                <MenuV2.GroupLabel class="wb-library-menu-filename" title={filename()}>
                  <WorkbenchIcon name={icon()} size={16} />
                  <span>{filename()}</span>
                </MenuV2.GroupLabel>
                <MenuV2.Separator />
                <Show when={markdown()}>
                  {markdownCommands()?.menu()}
                  <MenuV2.Sub>
                    <MenuV2.SubTrigger><InterfaceIcon name="zoom-in" />{t("zoom")}</MenuV2.SubTrigger>
                    <MenuV2.Portal><MenuV2.SubContent class="web-file-actions-menu wb-library-menu">{zoomItems()}</MenuV2.SubContent></MenuV2.Portal>
                  </MenuV2.Sub>
                  <Show when={!props.saved}>
                    <MenuV2.Item onSelect={props.onAdd}><InterfaceIcon name="library" />{t("addToLibrary")}</MenuV2.Item>
                  </Show>
                  <MenuV2.Item onSelect={() => void actions.copy(props.path)}><InterfaceIcon name="link" />{t("copyPath")}</MenuV2.Item>
                  <MenuV2.Item onSelect={() => void actions.download(true)}><InterfaceIcon name="download" />{t("saveFileAs")}</MenuV2.Item>
                  <MenuV2.Separator />
                </Show>
                <MenuV2.Item onSelect={() => set("info", true)}>
                  <WorkbenchIcon name="info" size={16} />
                  {t("fileInfo")}
                </MenuV2.Item>
                <Show when={props.onLibraryAction}>
                  {(onAction) => <LibraryMenu saved={props.saved} favorite={!!props.favorite} disabled={props.busy || props.saving}
                    onAction={(action) => {
                      if (markdown() && action === "history" && titleButton && props.onVersionHistory) return props.onVersionHistory(titleButton)
                      onAction()(action)
                    }} />}
                </Show>
                <MenuV2.Separator />
                <MenuV2.Item onSelect={props.onBack}><InterfaceIcon name="arrow-left" />{t("back")}</MenuV2.Item>
                <Show when={actions.local()}>
                  <MenuV2.Item onSelect={() => void actions.open("open")}><InterfaceIcon name="external-link" />{t("openWithDefault")}</MenuV2.Item>
                  <MenuV2.Item onSelect={() => void actions.open("reveal")}><InterfaceIcon name="folder-open" />{t("openContainingFolder")}</MenuV2.Item>
                </Show>
                <MenuV2.Item onSelect={() => {
                  if (previewMediaMime(path())) return void media.reload()
                  if (props.onReload) return props.onReload()
                  void file.load(props.path, { force: true })
                }}><InterfaceIcon name="refresh-cw" />{t("reloadFile")}</MenuV2.Item>
                <Show when={props.onRename}>
                  <MenuV2.Item onSelect={() => set("rename", props.title)}><InterfaceIcon name="pencil" />{t("renameItem")}</MenuV2.Item>
                </Show>
                <Show when={props.onSource}>
                  <MenuV2.Item onSelect={() => props.onSource?.()}><InterfaceIcon name="file-input" />{t("openSource")}</MenuV2.Item>
                </Show>
              </MenuV2.Group>
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
        {props.statusControl}
        <Show when={props.onSaveContents && (["pptx", "xlsx"].includes(extension()) || editableMarkdown())}>
          <span class="wb-saving-slot" role="status" aria-live="polite">
            <Show when={props.saving}>
              <Tooltip placement="top" openDelay={100} value={t("saving")} contentClass="wb-saving-tooltip">
                <span class="wb-saving-ring" tabIndex={0}><span class="sr-only">{t("saving")}</span></span>
              </Tooltip>
            </Show>
          </span>
        </Show>
        <Show when={extension() === "pptx" && props.onSaveContents}>
          <div class="wb-editor-tools-mount" ref={(element) => set("toolbar", element)} />
        </Show>
        <Show when={markdown()} fallback={
        <div class="wb-library-tools">
          <Show when={props.onSaveContents && ["pptx", "xlsx"].includes(extension())}>
            <div class="wb-editor-tools-mount" ref={(element) => set("saveToolbar", element)} />
          </Show>
          <Show when={supportedZoom()}>
            <MenuV2 placement="bottom-end" gutter={6}>
              <MenuV2.Trigger class="wb-secondary wb-library-zoom" aria-label={t("zoom")}>
                {state.zoom ? `${Math.round(state.zoom * 100)}%` : language.t("web.fileCard.fitWidth")}
                <Icon name="chevron-down" size="small" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                  {zoomItems()}
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
          </Show>
          <Show when={props.onVersionHistory}>
            {(onHistory) => (
              <WebReviewToolbarButton label={t("libraryHistory")} aria-expanded={!!props.historyOpen} data-library-history=""
                disabled={props.busy || props.saving} onClick={(event) => onHistory()(event.currentTarget)}>
                <WorkbenchIcon name="history" size={16} />
              </WebReviewToolbarButton>
            )}
          </Show>
          <WebReviewToolbarButton
            label={language.t("web.fileCard.download")}
            onClick={() => void actions.download()}
          ><Icon name="download" size="small" /></WebReviewToolbarButton>
          <MenuV2 placement="bottom-end" gutter={6}>
            <MenuV2.Trigger class="wb-secondary wb-library-file-actions" aria-label={t("fileActions")} title={t("fileActions")}>
              <InterfaceIcon name="ellipsis" size={16} />
              <span>{t("fileActions")}</span>
            </MenuV2.Trigger>
            <MenuV2.Portal>
              <MenuV2.Content class="web-file-actions-menu wb-library-menu">
                <Show when={!props.saved || props.dirty}>
                  <MenuV2.Item disabled={props.saving || props.busy} onSelect={props.onAdd}>
                    {props.saved ? t("save") : t("addToLibrary")}
                  </MenuV2.Item>
                </Show>
                <Show when={props.onUse}>
                  <MenuV2.Item disabled={props.busy} onSelect={() => props.onUse?.()}>{t("useChat")}</MenuV2.Item>
                </Show>
                <MenuV2.Item onSelect={() => void actions.copy(props.path)}>{t("copyPath")}</MenuV2.Item>
                <MenuV2.Item onSelect={() => void actions.download(true)}>{t("saveFileAs")}</MenuV2.Item>
              </MenuV2.Content>
            </MenuV2.Portal>
          </MenuV2>
        </div>
        }>
          <div class="wb-md-actions">
            <div class="wb-md-history-mount" ref={(element) => set("saveToolbar", element)} />
            <div class="wb-md-delivery">
              <WebReviewToolbarButton label={language.t("web.fileCard.download")} disabled={markdownText() === undefined}
                onClick={() => {
                  const text = markdownText()
                  if (text !== undefined) downloadWebFile(markdownFile(text), filename())
                }}><Icon name="download" size="small" /></WebReviewToolbarButton>
              <MenuV2 placement="bottom-end" gutter={5}>
                <MenuV2.Trigger><Icon name="share" size="small" />{language.t("session.share.action.share")}</MenuV2.Trigger>
                <MenuV2.Portal><MenuV2.Content class="web-file-actions-menu wb-library-menu">
                  <MenuV2.Item disabled={markdownText() === undefined} onSelect={() => {
                    const text = markdownText()
                    if (text !== undefined) void actions.copy(text)
                  }}>{t("libraryTableCopyMarkdown")}</MenuV2.Item>
                  <Show when={navigator.canShare?.({ files: [markdownFile("")] })}>
                    <MenuV2.Item disabled={markdownText() === undefined} onSelect={() => {
                      const text = markdownText()
                      if (text === undefined) return
                      void navigator.share({ files: [markdownFile(text)] }).catch((error: Error) => {
                        if (error.name !== "AbortError") showToast({ variant: "error", title: error.message })
                      })
                    }}>{t("shareFile")}</MenuV2.Item>
                  </Show>
                  <Show when={props.onUse}>
                    <MenuV2.Item disabled={props.busy} onSelect={() => props.onUse?.()}>{t("useChat")}</MenuV2.Item>
                  </Show>
                </MenuV2.Content></MenuV2.Portal>
              </MenuV2>
            </div>
          </div>
        </Show>
      </header>
      <Show when={state.info}>
        <WorkbenchSheet
          title={t("fileInfo")}
          closeLabel={language.t("common.close")}
          returnFocus={titleButton}
          onClose={() => set("info", false)}
        >
          <dl class="wb-library-file-info">
            <dt>{t("fileName")}</dt>
            <dd>{filename()}</dd>
            <dt>{t("fileFormat")}</dt>
            <dd>{extension().toUpperCase() || t("fileFormatUnknown")}</dd>
            <dt>{t("fileSize")}</dt>
            <dd aria-live="polite">{fileSize()}</dd>
            <dt>{t("filePath")}</dt>
            <dd>{actions.absolute()}</dd>
          </dl>
        </WorkbenchSheet>
      </Show>
      <Show when={state.rename !== undefined}>
        <form class="wb-library-rename" onKeyDown={(event) => {
          if (event.key !== "Escape" || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          closeRename()
        }} onSubmit={(event) => {
          event.preventDefault()
          const title = state.rename?.trim()
          if (!title || props.busy || props.saving) return
          if (title !== props.title) props.onRename?.(title)
          closeRename()
        }}>
          <input ref={renameInput} aria-label={t("title")} value={state.rename ?? ""}
            onInput={(event) => set("rename", event.currentTarget.value)} />
          <button class="wb-secondary" type="button" onClick={closeRename}>{t("cancel")}</button>
          <button class="wb-primary" type="submit" disabled={!state.rename?.trim() || props.saving || props.busy}>{t("done")}</button>
        </form>
      </Show>
      <Show when={extension() === "pptx" && props.onSaveContents && (props.itemID || path())} keyed fallback={
        <Show when={extension() === "xlsx" && props.onSaveContents && props.itemID} keyed fallback={
          <Show when={editableMarkdown() && props.onSaveContents && props.itemID} keyed fallback={
            <Show when={path()} keyed>{(previewPath) => preview(previewPath)}</Show>
          }>{(_itemID) => (
            <Suspense fallback={preview(path())}>
              <LibraryMarkdownEditor path={editorPath()} filename={filename()} disabled={props.busy}
                saveToolbar={state.saveToolbar} onFileCommands={(commands) => setMarkdownCommands(commands)}
                preview={(editor, text) => preview(editorPath(), editor, text)} confirmDiscard={props.confirmDiscard}
                onSave={writeContents} onAutosave={props.onAutosave} onDirtyChange={props.onContentsDirtyChange} />
            </Suspense>
          )}</Show>
        }>{(_itemID) => (
          <Suspense fallback={<WebLoading fill />}>
            <LibraryWorkbookEditor path={editorPath()} zoom={state.zoom} disabled={props.busy} saveToolbar={state.saveToolbar}
              preview={() => preview(path())} onSave={writeContents} onAutosave={props.onAutosave}
              onDirtyChange={props.onContentsDirtyChange} />
          </Suspense>
        )}</Show>
      }>
        {(_document) => (
          <Suspense fallback={<WebLoading fill />}>
            <LibrarySlides path={editorPath()} zoom={state.zoom} disabled={props.busy}
              toolbar={state.toolbar} saveToolbar={state.saveToolbar}
              onSave={writeContents} onAutosave={props.itemID ? props.onAutosave : undefined} onDirtyChange={props.onContentsDirtyChange} />
          </Suspense>
        )}
      </Show>
    </section>
  )
}
