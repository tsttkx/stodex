import { WebLoading } from "@/components/web-loading"
import { createMemo, createSignal, onCleanup, For, Show } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { ImagePreview } from "@stodex-ai/ui/image-preview"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { FilePart } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import { useSDK } from "@/context/sdk"
import { personalLibraryLocation, previewImageSource } from "@/utils/web-file-link"
import { useSearchParams } from "@solidjs/router"
import { decodeFilePath } from "@/context/file/path"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { createWebSessionArchive } from "@/pages/session/web-session-changes"
import { webSessionDeliverables } from "@/utils/web-session-deliverables"
import { formatServerError } from "@/utils/server-errors"

type Source = Pick<FilePart, "url" | "mime" | "filename" | "source">
type SourceContext = { sdk: DirectorySDK; sync: ServerSync; sessionID: string }

export function createWebSources(props: SourceContext, all: () => boolean, visible: () => boolean) {
  const archive = createWebSessionArchive({
    sdk: () => props.sdk,
    id: () => props.sessionID,
    info: () => props.sync.session.get(props.sessionID),
    enabled: all,
  })
  const messages = () => (visible() ? (props.sync.session.data.message[props.sessionID] ?? []) : [])
  const saved = () => all() && archive.isSuccess ? archive.data : undefined
  const files = createMemo(() => {
    const seen = new Set<string>()
    return [
      ...messages()
        .toReversed()
        .filter((m) => m.role === "user")
        .flatMap((m) => props.sync.session.parts(m.id))
        .filter((p): p is FilePart => p.type === "file"),
      ...(saved()?.sources ?? []),
    ].filter((s) => {
      if (seen.has(s.url)) return false
      seen.add(s.url)
      return true
    })
  })
  const deliverables = createMemo(() => {
    const recent = webSessionDeliverables(
      messages()
        .filter((m) => m.role === "assistant")
        .flatMap((m) => props.sync.session.parts(m.id)),
      props.sdk.directory,
    )
    const files = new Map<string, (typeof recent.files)[number]>()
    for (const file of [...recent.files, ...(saved()?.outputs ?? [])]) {
      if (!files.has(file.path)) files.set(file.path, file)
    }
    return {
      files: [...files.values()],
      tools: [...new Set([...recent.tools, ...(saved()?.tools ?? [])])],
    }
  })
  return { files, deliverables, archive }
}

export function WebSourceRow(props: { item: Source; detailed?: boolean; onOpenFile: (path: string) => void }) {
  const [, setSearchParams] = useSearchParams()
  const library = () => props.item.mime === "application/x-stodex-library" && personalLibraryLocation(props.item.url)
  const language = useLanguage()
  const dialog = useDialog()
  const path = () => {
    const file = props.item
    if (file.source && "path" in file.source) return file.source.path
    if (file.url.startsWith("file://") && URL.canParse(file.url)) {
      const url = new URL(file.url)
      const pathname = url.pathname.replace(/^\/([a-z]:)/i, "$1")
      const decoded = decodeFilePath(pathname)
      if (url.host) return "\\\\" + url.host + decoded.replaceAll("/", "\\")
      return /^[a-z]:/i.test(decoded) ? decoded.replaceAll("/", "\\") : decoded
    }
    if (/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(file.filename ?? "")) return file.filename
  }
  const name = () => (props.item.filename || path())?.split(/[\\/]/).at(-1) || language.t("common.attachment")
  const image = () =>
    props.item.mime.startsWith("image/") && /^(?:data:image\/|https?:\/\/|blob:)/i.test(props.item.url)
  const content = () => (
    <>
      <Show
        when={image()}
        fallback={
          <Show
            when={props.item.url.startsWith("file://") && props.item.mime.startsWith("image/") && path()}
            fallback={<FileIcon node={{ path: name(), type: "file" }} />}
          >
            {(target) => <LocalSourceThumbnail path={target()} />}
          </Show>
        }
      >
        <img loading="lazy" src={props.item.url} alt="" />
      </Show>
      <span class="web-source-lines">
        <span class="web-source-name">{name()}</span>
        <Show when={props.detailed}>
          <Show when={path()}>
            {(p) => (
              <span class="web-source-path" title={p()}>
                {p()}
              </span>
            )}
          </Show>
          <span class="web-source-status">{language.t("web.sessionCard.attached")}</span>
        </Show>
      </span>
    </>
  )
  const cls = () => (props.detailed ? "web-source-list-row" : "web-session-card-row web-source-preview-row")
  return (
    <Show
      when={library() || image() || (props.item.url.startsWith("file://") && path())}
      fallback={
        <a
          class={cls()}
          href={/^(https?:|data:|blob:)/i.test(props.item.url) ? props.item.url : undefined}
          download={name()}
          aria-label={name()}
          title={name()}
        >
          {content()}
        </a>
      }
    >
      <button
        type="button"
        class={cls()}
        aria-label={name()}
        title={path() || name()}
        onClick={() => {
          const query = library()
          if (query) return setSearchParams(query, { scroll: false })
          if (image()) return dialog.push(() => <ImagePreview src={props.item.url} alt={name()} />)
          props.onOpenFile(path()!)
        }}
      >
        {content()}
      </button>
    </Show>
  )
}

function LocalSourceThumbnail(props: { path: string }) {
  const sdk = useSDK()
  const [visible, setVisible] = createSignal(false)
  const thumbnail = useQuery(() => ({
    queryKey: [sdk().scope, sdk().directory, "source-thumbnail", props.path],
    enabled: visible(),
    staleTime: 60000,
    retry: false,
    queryFn: async ({ signal }) =>
      previewImageSource((await sdk().client.file.read({ path: props.path }, { signal, throwOnError: true })).data) ??
      null,
  }))
  return (
    <span
      class="web-local-thumbnail"
      ref={(element) => {
        const observer = new IntersectionObserver((entries) => {
          if (!entries.some((item) => item.isIntersecting)) return
          setVisible(true)
          observer.disconnect()
        })
        observer.observe(element)
        onCleanup(() => observer.disconnect())
      }}
    >
      <Show when={thumbnail.data} fallback={<FileIcon node={{ path: props.path, type: "file" }} />}>
        {(src) => <img src={src()} alt="" />}
      </Show>
    </span>
  )
}

export function WebSessionSources(props: SourceContext & { onOpenFile: (path: string) => void }) {
  const language = useLanguage()
  const sources = createWebSources(
    props,
    () => true,
    () => true,
  )
  return (
    <div
      class="web-source-list"
      data-component="web-session-sources"
      aria-label={language.t("web.sessionCard.sources")}
    >
      <For each={sources.files()}>
        {(source) => <WebSourceRow item={source} detailed onOpenFile={props.onOpenFile} />}
      </For>
      <For each={sources.deliverables().tools}>
        {(tool) => (
          <div class="web-source-list-row web-source-tool">
            <WebSessionCardIcon kind={tool === "websearch" ? "preview" : "activity"} />
            <span>{tool === "websearch" ? language.t("settings.permissions.tool.websearch.title") : tool}</span>
          </div>
        )}
      </For>
      <Show when={sources.archive.isFetching}>
        <p>
          <WebLoading fill />
        </p>
      </Show>
      <Show when={sources.archive.error}>
        <p role="alert">
          {formatServerError(sources.archive.error, language.t)}{" "}
          <button onClick={() => void sources.archive.refetch()}>{language.t("web.settings.retry")}</button>
        </p>
      </Show>
    </div>
  )
}
