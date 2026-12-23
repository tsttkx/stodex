import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createMemo, createResource, on, onCleanup, onMount, Show, type ParentProps } from "solid-js"
import { checksum } from "@stodex-ai/core/util/encode"
import { createStore } from "solid-js/store"
import { FileLinkContext, type FileLinkInput } from "@stodex-ai/session-ui/context/file-link"
import { libraryItemID } from "@stodex-ai/session-ui/message-file"
import { useSearchParams } from "@solidjs/router"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { Tooltip } from "@kobalte/core/tooltip"
import { HoverCard } from "@kobalte/core/hover-card"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { libraryFileIcon, WorkbenchIcon } from "./workbench/icon"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { fileExtension, knownFileLink, localFileLink, personalLibraryLocation, previewBytes, previewMime } from "@/utils/web-file-link"
import { showToast } from "@/utils/toast"
import "./web-file-card.css"

export function WebFileLinksProvider(
  props: ParentProps<{ enabled: boolean; sessionID?: string; references?: readonly string[]; onOpen: (path: string) => void }>,
) {
  const sdk = useSDK()
  const lookups = createMemo(on([() => props.sessionID, () => sdk().scope, () => sdk().directory], () => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return {
      references: new Map<string, Promise<string | undefined>>(),
      pending: Promise.resolve<string | undefined>(undefined),
      signal: controller.signal,
    }
  }))
  const resolve = (text: string) => {
    const queue = lookups()
    const cached = queue.references.get(text)
    if (cached) return cached
    const target = localFileLink(text, sdk().directory)!
    const client = sdk().client
    // File decorations share one connection and release it when the reader switches chats.
    const request = queue.pending.then(() => queue.signal.aborted ? undefined :
      client.find.files({ query: target, dirs: "false", limit: 100 }, { signal: queue.signal })
      .then(
        (response) => {
          const candidates = [
            ...new Set(
              (response.data ?? []).filter(
                (path) =>
                  path.replace(/\\/g, "/") === target ||
                  (!target.includes("/") && path.replace(/\\/g, "/").split("/").at(-1) === target),
              ),
            ),
          ]
          return candidates.length === 1 ? candidates[0] : undefined
        },
        () => undefined,
      ))
    queue.pending = request
    queue.references.set(text, request)
    return request
  }
  return (
    <FileLinkContext.Provider
      value={
        props.enabled
          ? {
              references: () => props.references,
              matchesCode: (text, kind) =>
                !!(
                  localFileLink(text, sdk().directory) || knownFileLink(text, props.references ?? [], sdk().directory)
                ) &&
                (kind === "path" || /\.(?:md|markdown|pdf|txt|docx?|xlsx?|pptx?|csv|zip)$/i.test(text)),
              renderCode: (text) => (
                <WebCodeFileLink
                  text={text}
                  known={knownFileLink(text, props.references ?? [], sdk().directory)}
                  resolve={resolve}
                  directory={sdk().directory}
                  onOpen={props.onOpen}
                />
              ),
              matches: (href) =>
                !!libraryItemID(href) ||
                /^https?:\/\//i.test(href) ||
                !!localFileLink(href, sdk().directory) ||
                /^data:(?:application\/pdf|text\/[\w.+-]+);base64,/i.test(href),
              render: (input) =>
                libraryItemID(input.href) ? (
                  <WebLibraryCard input={input} />
                ) : /^https?:\/\//i.test(input.href) ? (
                  <WebPageLink input={input} />
                ) : (
                  <WebFileCard input={input} directory={sdk().directory} onOpen={props.onOpen} />
                ),
            }
          : undefined
      }
    >
      {props.children}
    </FileLinkContext.Provider>
  )
}

function WebCodeFileLink(props: {
  text: string
  known?: string
  resolve: (text: string) => Promise<string | undefined>
  directory: string
  onOpen: (path: string) => void
}) {
  const [path] = createResource(
    () => !props.known && ([props.directory, props.text] as const),
    ([, text]) => props.resolve(text),
  )
  return (
    <Show when={props.known ?? (path.state === "ready" && path())} fallback={
      <span class="web-file-link web-code-file-pending"><code>{props.text}</code></span>
    }>
      {(href) => (
        <WebFileCard
          input={{ href: href(), title: props.text, inline: true, code: true }}
          resolvedPath={href()}
          directory={props.directory}
          onOpen={props.onOpen}
        />
      )}
    </Show>
  )
}

function WebLibraryCard(props: { input: FileLinkInput }) {
  const language = useLanguage()
  const [, setSearchParams] = useSearchParams()
  const location = createMemo(() => personalLibraryLocation(props.input.href))
  const experience = () => location()?.activity === "experience"
  const open = () => {
    const query = location()
    if (query) setSearchParams(query, { scroll: false })
  }
  return <span class="web-file-card" data-component="web-library-card">
    <button type="button" class="web-file-card-main" onClick={open} title={props.input.title}>
      <span class="web-file-card-icon" aria-hidden="true"><InterfaceIcon name={experience() ? "book-open" : "folder-open"} size={22} /></span>
      <span class="web-file-card-label">
        <span class="web-file-card-name">{props.input.title}</span>
        <span class="web-file-card-type">{language.t(experience() ? "web.workspace.experience" : "web.workspace.library")}</span>
      </span>
    </button>
  </span>
}

function WebPageLink(props: { input: FileLinkInput }) {
  const language = useLanguage()
  const url = () => URL.parse(props.input.href)
  const [state, setState] = createStore({ iconFailed: false })
  return (
    <HoverCard openDelay={250} closeDelay={150} placement="top-start" gutter={6}>
      <HoverCard.Trigger class="web-page-link external-link" href={props.input.href} target="_blank" rel="noopener noreferrer">
        <Show when={props.input.code} fallback={props.input.title}>
          <code>{props.input.title}</code>
        </Show>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content class="web-link-preview">
          <span class="web-link-preview-site">
            <span class="web-link-preview-icon" aria-hidden="true">
              <WebSessionCardIcon kind="preview" />
              <Show when={url()}>
                <img
                  src={`${url()!.origin}/favicon.ico?stodex-preview=1`}
                  alt=""
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  style={{ visibility: state.iconFailed ? "hidden" : "visible" }}
                  onLoad={() => setState("iconFailed", false)}
                  onError={() => setState("iconFailed", true)}
                />
              </Show>
            </span>
            <span>{url()?.hostname ?? props.input.href}</span>
          </span>
          <a class="external-link" href={props.input.href} target="_blank" rel="noopener noreferrer">
            {language.t("web.link.open")}
            <InterfaceIcon name="external-link" size={14} />
          </a>
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard>
  )
}

export function filePreviewBlob(path: string, content: { content: string; encoding?: "base64"; mimeType?: string }) {
  const bytes =
    content.encoding === "base64"
      ? previewBytes(content.content)
      : content.content
  return new Blob([bytes], { type: previewMime(path, content.mimeType) })
}

function WebFileCard(props: {
  input: FileLinkInput
  resolvedPath?: string
  directory: string
  onOpen: (path: string) => void
}) {
  const file = useFile()
  const language = useLanguage()
  const [state, setState] = createStore({ busy: false, tooltip: false, keyboardFocus: false })
  const attached = () => props.input.href.startsWith("data:")
  const name = () => props.input.title || props.input.href.split(/[\\/]/).at(-1) || "file"
  const path = () =>
    attached()
      ? `__attachments__/${props.input.id ?? checksum(props.input.href)}/${name().replace(/[\\/]/g, "_")}`
      : (props.resolvedPath ?? localFileLink(props.input.href, props.directory)!)
  const icon = createMemo(() => {
    const extension = fileExtension(path())
    if (extension === "md" || extension === "markdown") return "markdown"
    if (extension === "txt" || extension === "log") return "text"
    return libraryFileIcon(path())
  })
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
        <Tooltip
          placement="top-start"
          openDelay={350}
          closeDelay={0}
          gutter={6}
          open={state.tooltip || state.keyboardFocus}
          onOpenChange={(open) => setState("tooltip", open)}
        >
          <Tooltip.Trigger
            as="button"
            type="button"
            class="web-file-link"
            data-component="web-file-link"
            onFocus={(event) => {
              // Focus can scroll this link into view. Kobalte hides on that
              // scroll, so retain keyboard disclosure until blur, Escape or activation.
              const target = event.currentTarget
              queueMicrotask(() => {
                if (document.activeElement === target && target.matches(":focus-visible"))
                  setState("keyboardFocus", true)
              })
            }}
            onBlur={() => setState({ tooltip: false, keyboardFocus: false })}
            onPointerDown={() => setState("keyboardFocus", false)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setState({ tooltip: false, keyboardFocus: false })
            }}
            onClick={() => {
              setState({ tooltip: false, keyboardFocus: false })
              open()
            }}
          >
            <Show
              when={props.input.code}
              fallback={
                <>
                  <InterfaceIcon name={fileExtension(path()) === "pdf" ? "file-text" : ["zip", "tar", "gz", "7z"].includes(fileExtension(path())) ? "file-archive" : "file"} size={14} />
                  <span>{name()}</span>
                </>
              }
            >
              <code>{name()}</code>
            </Show>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content class="web-file-path-tooltip">
              {attached()
                ? name()
                : (/^(?:[a-z]:\/|\/)/i.test(path())
                    ? path()
                    : `${props.directory.replace(/[\\/]$/, "")}/${path()}`
                  ).replaceAll("/", props.directory.includes("\\") ? "\\" : "/")}
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip>
      }
    >
      <span class="web-file-card" data-component="web-file-card">
        <button type="button" class="web-file-card-main" onClick={open} title={name()}>
          <span class="web-file-card-icon" data-icon={icon()} aria-hidden="true">
            <Show when={icon() === "text"} fallback={<WorkbenchIcon name={icon() === "markdown" ? "experience" : libraryFileIcon(path())} size={22} />}>
              <InterfaceIcon name="text-align-start" size={22} />
            </Show>
          </span>
          <span class="web-file-card-label">
            <span class="web-file-card-name">{name()}</span>
            <span class="web-file-card-type">{type()}</span>
          </span>
        </button>
        <MenuV2 placement="bottom-end" gutter={4}>
          <MenuV2.Trigger class="web-file-card-open" disabled={state.busy}>
            {language.t("web.fileCard.openWith")}
            <InterfaceIcon name="chevron-down" size={12} />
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
