import { For, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { AppIcon } from "@stodex-ai/ui/app-icon"
import { Icon } from "@stodex-ai/ui/icon"
import { useSDK } from "@/context/sdk"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"
import { useSessionLayout } from "@/pages/session/session-layout"
import { SESSION_OPEN_FILE_TAB } from "@/context/layout-tabs"
import { showToast } from "@/utils/toast"
import { writeWebClipboard } from "@/utils/web-copy"
import { relativeFilePath } from "@/context/file/path"
import { filePreviewBlob } from "./web-file-card"
import { WebReviewToolbarButton, WebReviewToolbarIcon } from "./web-review-toolbar-icon"
import { WebFileEditorToolbar } from "./web-file-editor-toolbar"
import "./web-file-workbench.css"

type SaveFileWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>
      close: () => Promise<void>
      abort: () => Promise<void>
    }>
  }>
}

export function WebFileWorkbench(props: {
  path: string
  preview?: boolean
  onPreview?: (value: boolean) => void
  children: JSX.Element
}) {
  const sdk = useSDK()
  const file = useFile()
  const language = useLanguage()
  const command = useCommand()
  const session = useSessionLayout()
  const [editorToolbar, setEditorToolbar] = createStore({ mount: undefined as HTMLDivElement | undefined })
  const label = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const absolute = () =>
    /^[a-z]:[\\/]|^\//i.test(props.path)
      ? props.path.replaceAll("\\", "/")
      : `${sdk().directory.replace(/[\\/]$/, "")}/${props.path}`.replaceAll("\\", "/")
  const segments = () => absolute().split("/").filter(Boolean)
  const relative = () => relativeFilePath(sdk().directory, props.path)
  const current = () => file.get(props.path)
  // Older SDKs offer the directory picker but no native file actions.
  const fileActions = () => {
    const native = sdk().client.native
    if (!("file" in native) || !native.file || typeof native.file !== "object") return
    if ("open" in native.file && typeof native.file.open === "function") return native.file.open.bind(native.file)
  }
  const local = () =>
    !!fileActions() &&
    [sdk().url, window.location.href].every((input) =>
      /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(new URL(input).hostname),
    ) &&
    !props.path.startsWith("__attachments__/")
  const failure = (error: unknown) =>
    showToast({
      variant: "error",
      title: language.t("web.fileCard.unavailable"),
      description: error instanceof Error ? error.message : String(error),
    })
  const open = (action: "open" | "reveal") => Promise.resolve(fileActions()?.({ path: absolute(), action })).catch(failure)
  const copy = (value: string) => writeWebClipboard(value).catch(failure)
  const download = async (saveAs = false) => {
    const path = props.path
    const directory = sdk().directory
    const name = segments().at(-1) ?? "file"
    // Open the system picker during the click's user activation, before loading bytes.
    const handle = saveAs
      ? await (window as SaveFileWindow).showSaveFilePicker?.({
          suggestedName: name,
        })
      : undefined
    if (sdk().directory !== directory) return
    await file.load(path)
    if (sdk().directory !== directory) return
    const selected = file.get(path)
    if (selected?.error) throw new Error(selected.error)
    const content = selected?.content
    if (!content)
      return showToast({
        variant: "error",
        title: language.t("web.fileCard.unavailable"),
        description: selected?.error,
      })
    const blob = filePreviewBlob(path, {
      ...content,
      content: content.type === "text" ? (selected?.draft ?? content.content) : content.content,
    })
    if (handle) {
      const writer = await handle.createWritable()
      await writer
        .write(blob)
        .then(() => writer.close())
        .catch(async (error: unknown) => {
          await writer.abort().catch(() => undefined)
          throw error
        })
      return
    }
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  const saveAs = () =>
    download(true).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return
      failure(error)
    })
  const showFiles = () => {
    session.tabs().open(SESSION_OPEN_FILE_TAB)
    session.view().reviewPanel.open()
    queueMicrotask(() => session.tabs().setActive(SESSION_OPEN_FILE_TAB))
  }
  return (
    <section class="web-file-workbench" data-component="web-file-workbench">
      <div class="web-file-workbench-toolbar" role="toolbar" aria-label={label("文件操作", "File actions")}>
        <div
          class="web-file-breadcrumb"
          role="group"
          aria-label={absolute()}
          title={absolute()}
        >
          <div class="web-file-path-line" aria-hidden="true">
            <For each={segments().reverse()}>
              {(segment, index) => (
                <span class="web-file-crumb" data-current={index() === 0 || undefined}>
                  {segment}
                  <Show when={index() > 0}><Icon name="chevron-right" size="small" /></Show>
                </span>
              )}
            </For>
          </div>
        </div>
        <div class="web-file-toolbar-actions">
          <div class="web-file-toolbar-group">
            <WebReviewToolbarButton
              label={label("复制文件路径", "Copy file path")}
              onClick={() => void copy(absolute())}
            >
              <Icon name="copy" size="small" />
            </WebReviewToolbarButton>
            <MenuV2 placement="bottom-end" gutter={6}>
              <MenuV2.Trigger class="web-file-menu-arrow" aria-label={label("复制选项", "Copy options")}>
                <Icon name="chevron-down" size="small" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-file-actions-menu">
                  <MenuV2.Item onSelect={() => void copy(absolute())}>
                    {label("复制绝对路径", "Copy absolute path")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    disabled={relative() === undefined}
                    onSelect={() => {
                      const path = relative()
                      if (path !== undefined) void copy(path)
                    }}
                  >
                    {label("复制相对路径", "Copy relative path")}
                  </MenuV2.Item>
                  <MenuV2.Item
                    disabled={current()?.content?.type !== "text"}
                    onSelect={() => void copy(current()?.draft ?? current()?.content?.content ?? "")}
                  >
                    {label("复制文件内容", "Copy file contents")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
          </div>
          <div class="web-file-toolbar-group">
            <MenuV2 placement="bottom-end" gutter={6}>
              <MenuV2.Trigger class="web-file-icon-button" aria-label={label("更多文件操作", "More file actions")}>
                <WebReviewToolbarIcon kind="more" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-file-actions-menu">
                  <MenuV2.Item onSelect={() => command.trigger("file.open")}>
                    {label("跳转到文件", "Go to file")}
                  </MenuV2.Item>
                  <Show when={props.onPreview}>
                    <MenuV2.Item onSelect={() => props.onPreview?.(!props.preview)}>
                      {language.t(props.preview ? "web.file.source" : "web.file.preview")}
                    </MenuV2.Item>
                  </Show>
                  <MenuV2.Item onSelect={() => void file.load(props.path, { force: true })}>
                    {label("重新加载文件", "Reload file")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={() => void download().catch(failure)}>
                    {language.t("web.fileCard.download")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
          </div>
          <div class="web-file-toolbar-group">
            <MenuV2 placement="bottom-end" gutter={6}>
              <MenuV2.Trigger class="web-file-open-button" aria-label={label("打开文件", "Open file")}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 3h4l1.5 1.5H14V13H2Z" fill="#f2ce69" />
                  <path d="M2 6h12v7H2Z" fill="#ffdf82" />
                  <path d="M4 8h7v5H4Z" fill="#a6d3e8" />
                  <path d="M5 9h5v4H5Z" fill="#fff" />
                </svg>
                <span>{label("打开", "Open")}</span>
                <Icon name="chevron-down" size="small" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content class="web-file-actions-menu web-file-open-menu">
                  <MenuV2.Item disabled={!local()} onSelect={() => void open("open")}>
                    <span class="web-file-default-app-icon" aria-hidden="true">
                      <AppIcon id="file-explorer" />
                    </span>
                    Default app
                  </MenuV2.Item>
                  <MenuV2.Separator />
                  <MenuV2.Item disabled={!local()} onSelect={() => void open("reveal")}>
                    {label("打开所在文件夹", "Open containing folder")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={() => void saveAs()}>{label("另存为…", "Save as…")}</MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
          </div>
          <div class="web-file-toolbar-group">
            <WebReviewToolbarButton label={label("显示文件", "Show files")} onClick={showFiles}>
              <WebReviewToolbarIcon kind="folder" />
            </WebReviewToolbarButton>
          </div>
          <div class="web-file-editor-actions" ref={(element) => setEditorToolbar("mount", element)} />
        </div>
      </div>
      <div class="web-file-workbench-content">
        <WebFileEditorToolbar.Provider value={() => editorToolbar.mount}>
          {props.children}
        </WebFileEditorToolbar.Provider>
      </div>
    </section>
  )
}
