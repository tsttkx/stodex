import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { IconButton } from "@stodex-ai/ui/icon-button"
import { FileIcon } from "@stodex-ai/ui/file-icon"
import { useFile } from "@/context/file"
import { availableWebSessionDeliverables, type webSessionDeliverables } from "@/utils/web-session-deliverables"
import type { BackgroundShell } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { Persist, persisted } from "@/utils/persist"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { DisclosurePanel } from "./disclosure-panel"
import { WebSessionCardSection } from "./web-session-card-section"

export function localPreviewURL(value: string) {
  const input = value.trim()
  const href = /^https?:\/\//i.test(input) ? input : `http://${input}`
  if (!URL.canParse(href)) return
  const url = new URL(href)
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return
  if (!/^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/.test(url.hostname)) return
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1"
  return url.href
}

export function WebSessionOutputs(props: {
  sdk: DirectorySDK
  sessionID: string
  visible: boolean
  shells: BackgroundShell[]
  adding: boolean
  files: ReturnType<typeof webSessionDeliverables>["files"]
  onOpenFile: (path: string) => void
  onAddingChange: (value: boolean) => void
}) {
  const language = useLanguage()
  const file = useFile()
  const [state, setState] = createStore({ url: "", invalid: false, expanded: false })
  const available = useQuery(() => ({
    queryKey: [
      props.sdk.scope,
      props.sdk.directory,
      "web-output-files",
      props.files.map((file) => [file.path, !!file.data]),
    ],
    enabled: props.visible && props.files.length > 0,
    staleTime: 30000,
    retry: false,
    queryFn: ({ signal }) =>
      availableWebSessionDeliverables(
        props.files,
        props.sdk.directory,
        async (path) => (await props.sdk.client.file.list({ path }, { signal, throwOnError: true })).data ?? [],
      ),
  }))
  const files = () => (available.isSuccess ? available.data : available.isError ? props.files : [])
  const duplicates = createMemo(() => {
    const counts = new Map<string, number>()
    files().forEach((item) => counts.set(item.name, (counts.get(item.name) ?? 0) + 1))
    return counts
  })
  const [saved, setSaved] = persisted(
    Persist.serverSession(props.sdk.scope, props.sdk.directory, props.sessionID, "web-preview-urls"),
    createStore({ urls: [] as string[] }),
  )
  const ids = createMemo(() =>
    props.shells
      .filter((shell) => shell.status === "running")
      .map((shell) => shell.id)
      .sort(),
  )
  const detected = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-session-previews", props.sessionID, ids()],
    enabled: props.visible && ids().length > 0,
    placeholderData: [] as string[],
    queryFn: async ({ signal }) => {
      const urls: string[] = []
      const tasks = ids()
      for (let offset = 0; offset < tasks.length; offset += 4) {
        const outputs = await Promise.all(
          tasks
            .slice(offset, offset + 4)
            .map((taskID) =>
              props.sdk.client.v2.session.shellOutput(
                { sessionID: props.sessionID, taskID },
                { signal, throwOnError: true },
              ),
            ),
        )
        urls.push(
          ...outputs.flatMap((output) =>
            [
              ...output.data.content.matchAll(
                /(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]):\d{1,5}(?:\/[^\s<>"'`\x1b]*)?/gi,
              ),
            ].flatMap((match) => {
              const url = localPreviewURL(match[0])
              return url ? [url] : []
            }),
          ),
        )
      }
      return [...new Set(urls)]
    },
    refetchInterval: props.visible && ids().length ? 5000 : false,
    retry: false,
  }))
  const urls = createMemo(() => [...new Set([...saved.urls, ...(detected.isSuccess ? detected.data : [])])])
  const fileRow = (item: ReturnType<typeof files>[number]) => (
    <button
      class="web-session-card-row"
      data-action="session-card-output-file"
      data-duplicate-name={duplicates().get(item.name)! > 1 ? "" : undefined}
      aria-label={duplicates().get(item.name)! > 1 ? item.path : item.name}
      title={item.path}
      onClick={() => {
        void file.preview(
          item.path,
          item.data
            ? {
                type: "binary",
                encoding: "base64",
                mimeType: item.mime,
                content: item.data.slice(item.data.indexOf(",") + 1),
              }
            : undefined,
        )
        props.onOpenFile(item.path)
      }}
    >
      <FileIcon node={{ path: item.name, type: "file" }} />
      <span class="web-source-lines">
        <span class="web-source-name">{item.name}</span>
        <Show when={duplicates().get(item.name)! > 1}>
          <span class="web-source-path">{item.path.slice(0, item.path.lastIndexOf("/")) || "."}</span>
        </Show>
      </span>
    </button>
  )
  return (
    <WebSessionCardSection
      name="outputs"
      title={language.t("web.sessionCard.outputs")}
      when={files().length > 0 || urls().length > 0 || props.adding}
      reveal={props.adding}
      actions={
        <IconButton
          icon="plus-small"
          variant="ghost"
          aria-label={language.t("web.sessionCard.addPreview")}
          aria-expanded={props.adding}
          onClick={() => {
            props.onAddingChange(!props.adding)
            setState("invalid", false)
          }}
        />
      }
    >
      <For each={files().slice(0, 3)}>{fileRow}</For>
      <DisclosurePanel open={state.expanded}><For each={files().slice(3)}>{fileRow}</For></DisclosurePanel>
      <Show when={files().length > 3}>
        <button
          type="button"
          class="web-session-card-row web-session-card-all"
          data-action="session-card-output-more"
          aria-expanded={state.expanded}
          onClick={() => setState("expanded", (value) => !value)}
        >
          {language.t(state.expanded ? "web.sessionCard.showLess" : "web.sessionCard.showAll")}
        </button>
      </Show>
      <For each={urls()}>
        {(url) => (
          <a
            class="web-session-card-row"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            title={url}
            data-action="session-card-preview"
          >
            <WebSessionCardIcon kind="preview" />
            <span>{language.t("web.sessionCard.localPreview")}</span>
          </a>
        )}
      </For>
      <DisclosurePanel open={props.adding}>
        <form
          class="web-session-preview-form"
          onSubmit={(event) => {
            event.preventDefault()
            const url = localPreviewURL(state.url)
            if (!url) return setState("invalid", true)
            setSaved("urls", (urls) => [...new Set([...urls, url])])
            props.onAddingChange(false)
            setState({ url: "", invalid: false })
          }}
        >
          <input
            autofocus
            aria-label={language.t("web.sessionCard.previewAddress")}
            placeholder="http://localhost:3000"
            value={state.url}
            onInput={(event) => setState({ url: event.currentTarget.value, invalid: false })}
            aria-invalid={state.invalid}
          />
          <button type="submit">{language.t("web.sessionCard.add")}</button>
          <Show when={state.invalid}>
            <p role="alert">{language.t("web.sessionCard.invalidPreview")}</p>
          </Show>
        </form>
      </DisclosurePanel>
    </WebSessionCardSection>
  )
}
