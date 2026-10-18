import { onMount, Show, type ParentProps } from "solid-js"
import { checksum } from "@stodex-ai/core/util/encode"
import { createStore } from "solid-js/store"
import { FileLinkContext, type FileLinkInput } from "@stodex-ai/session-ui/context/file-link"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { fileExtension, localFileLink, previewMime } from "@/utils/web-file-link"
import { showToast } from "@/utils/toast"
import "./web-file-card.css"

export function WebFileLinksProvider(props: ParentProps<{ enabled: boolean; onOpen: (path: string) => void }>) {
  const sdk = useSDK()
  return (
    <FileLinkContext.Provider
      value={
        props.enabled
          ? {
              matches: (href) =>
                !!localFileLink(href, sdk().directory) ||
                /^data:(?:application\/pdf|text\/[\w.+-]+);base64,/i.test(href),
              render: (input) => <WebFileCard input={input} directory={sdk().directory} onOpen={props.onOpen} />,
            }
          : undefined
      }
    >
      {props.children}
    </FileLinkContext.Provider>
  )
}

export function filePreviewBlob(path: string, content: { content: string; encoding?: "base64"; mimeType?: string }) {
  const bytes =
    content.encoding === "base64"
      ? Uint8Array.from(atob(content.content), (value) => value.charCodeAt(0))
      : content.content
  return new Blob([bytes], { type: previewMime(path, content.mimeType) })
}

function WebFileCard(props: { input: FileLinkInput; directory: string; onOpen: (path: string) => void }) {
  const file = useFile()
  const language = useLanguage()
  const [state, setState] = createStore({ busy: false })
  const attached = () => props.input.href.startsWith("data:")
  const name = () => props.input.title || props.input.href.split(/[\\/]/).at(-1) || "file"
  const path = () =>
    attached()
      ? `__attachments__/${props.input.id ?? checksum(props.input.href)}/${name().replace(/[\\/]/g, "_")}`
      : localFileLink(props.input.href, props.directory)!
  const type = () => {
    const extension = fileExtension(path())
    if (extension === "pdf") return language.t("web.fileCard.pdf")
    if (["txt", "log"].includes(extension)) return language.t("web.fileCard.text")
    if (["md", "markdown"].includes(extension)) return "Markdown"
    return `${extension.toUpperCase()} ${language.t("web.fileCard.file")}`
  }
  const load = () =>
    file.preview(
      path(),
      attached()
        ? {
            type: "binary",
            encoding: "base64",
            mimeType: props.input.mime ?? props.input.href.slice(5, props.input.href.indexOf(";")),
            content: props.input.href.slice(props.input.href.indexOf(",") + 1),
          }
        : undefined,
    )
  const open = () => {
    void load()
    props.onOpen(path())
  }
  onMount(() => {
    if (attached() && file.isPreview(path())) void load()
  })
  const exportFile = async (download: boolean) => {
    if (state.busy) return
    // Reserve the tab synchronously so a file load cannot trigger a popup blocker.
    const target = download ? undefined : window.open("about:blank", "_blank")
    if (target) target.opener = null
    setState("busy", true)
    await Promise.resolve()
      .then(load)
      .then(() => {
        const current = file.get(path())
        if (current?.error) throw new Error(current.error)
        if (!current?.content) throw new Error(language.t("web.fileCard.unavailable"))
        const url = URL.createObjectURL(filePreviewBlob(path(), current.content))
        if (download) {
          const link = document.createElement("a")
          link.href = url
          link.download = path().split("/").at(-1) ?? name()
          link.click()
        } else if (target) target.location.replace(url)
        // A new viewer/download may still be reading this URL after the card unmounts.
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      })
      .catch((error: unknown) => {
        target?.close()
        showToast({
          variant: "error",
          title: language.t("web.fileCard.unavailable"),
          description: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => setState("busy", false))
  }
  return (
    <Show
      when={!props.input.inline}
      fallback={
        <button
          type="button"
          class="web-file-link"
          data-component="web-file-link"
          title={language.t("web.fileCard.sidebar")}
          onClick={open}
        >
          {name()}
        </button>
      }
    >
      <span class="web-file-card" data-component="web-file-card">
        <button type="button" class="web-file-card-main" onClick={open} title={name()}>
          <span class="web-file-card-icon" aria-hidden="true">
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" />
              <path d="M14 3v5h5M8 12h8M8 16h6" />
            </svg>
          </span>
          <span class="web-file-card-label">
            <span class="web-file-card-name">{name()}</span>
            <span class="web-file-card-type">{type()}</span>
          </span>
        </button>
        <MenuV2 placement="bottom-end" gutter={4}>
          <MenuV2.Trigger class="web-file-card-open" disabled={state.busy}>
            {language.t("web.fileCard.openWith")}
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="m4 6 4 4 4-4" />
            </svg>
          </MenuV2.Trigger>
          <MenuV2.Portal>
            <MenuV2.Content>
              <MenuV2.Item onSelect={open}>{language.t("web.fileCard.sidebar")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => void exportFile(false)}>{language.t("web.fileCard.newTab")}</MenuV2.Item>
              <MenuV2.Item onSelect={() => void exportFile(true)}>{language.t("web.fileCard.download")}</MenuV2.Item>
            </MenuV2.Content>
          </MenuV2.Portal>
        </MenuV2>
      </span>
    </Show>
  )
}
