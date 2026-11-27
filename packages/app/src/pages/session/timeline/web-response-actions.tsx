import { createMemo, createSignal, on, Show, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Popover } from "@kobalte/core/popover"
import type { UserMessageActionState } from "@stodex-ai/session-ui/message-part"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useLanguage } from "@/context/language"
import { Persist, persisted } from "@/utils/persist"
import type { ServerScope } from "@/utils/server-scope"
import { downloadWebCopy, webCopyError, writeWebClipboard } from "@/utils/web-copy"
import { showToast } from "@/utils/toast"

type Rating = "up" | "down"

export function WebUserMessageActions(props: UserMessageActionState) {
  const language = useLanguage()
  const copyLabel = () => language.t(props.copied() ? "ui.message.copied" : "ui.message.copyMessage")
  return <div class="web-response-actions web-user-actions" data-slot="user-message-copy-wrapper">
    <button type="button" class="web-response-action" aria-label={copyLabel()} title={copyLabel()}
      onMouseDown={event => event.preventDefault()} onClick={event => void props.copy(event.currentTarget)}>
      <InterfaceIcon name={props.copied() ? "check" : "reply-copy"} />
    </button>
    <Show when={props.canRevert()}>
      <button type="button" class="web-response-action" disabled={props.reverting()}
        aria-label={language.t("ui.message.revertMessage")} title={language.t("ui.message.revertMessage")}
        onClick={props.revert}><InterfaceIcon name="undo-2" /></button>
    </Show>
    <Show when={props.meta()}>
      <Popover placement="bottom-end" gutter={5}>
        <Popover.Trigger class="web-response-action" aria-label={language.t("common.moreOptions")} title={language.t("common.moreOptions")}>
          <InterfaceIcon name="ellipsis" />
        </Popover.Trigger>
        <Popover.Portal><Popover.Content class="web-message-details" aria-label={language.t("common.moreOptions")}>
          {props.meta()}
        </Popover.Content></Popover.Portal>
      </Popover>
    </Show>
  </div>
}

export function createResponseFeedback(server: Accessor<ServerScope>, directory: Accessor<string>, session: Accessor<string | undefined>) {
  const storage = createMemo(on([server, directory, session] as const, ([scope, path, id]) => {
    if (!id) return
    return persisted(Persist.serverSession(scope, path, id, "response-feedback"),
      createStore({ ratings: {} as Record<string, Rating | undefined> }))
  }))
  return {
    ready: () => storage()?.[3]() ?? false,
    rating: (id: string) => storage()?.[0].ratings[id],
    toggle(id: string, rating: Rating) {
      const result = storage()
      if (result?.[3]()) result[1]("ratings", id, result[0].ratings[id] === rating ? undefined : rating)
    },
  }
}

export function WebResponseActions(props: {
  text: () => string
  meta: string
  timestamp?: number
  copied: boolean
  onCopy: (target: HTMLElement) => Promise<void>
  anchor: string
  ready: boolean
  rating?: Rating
  onRate: (rating: Rating) => void
}) {
  const language = useLanguage()
  const [sharing, setSharing] = createSignal(false)
  const copy = (value: string) => writeWebClipboard(value)
    .then(() => showToast({ title: language.t("ui.message.copied") }))
    .catch((error) => showToast({ title: language.t("common.requestFailed"), description: webCopyError(error) }))
  const share = () => {
    const data = { text: props.text() }
    if (!navigator.share || (navigator.canShare && !navigator.canShare(data))) return setSharing(true)
    void navigator.share(data).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) setSharing(true)
    })
  }
  const copyLabel = () => language.t(props.copied ? "ui.message.copied" : "ui.message.copyResponse")
  return <div class="web-response-actions" data-slot="text-part-copy-wrapper">
    <button type="button" class="web-response-action" aria-label={copyLabel()} title={copyLabel()}
      onMouseDown={(event) => event.preventDefault()} onClick={(event) => void props.onCopy(event.currentTarget)}>
      <InterfaceIcon name={props.copied ? "check" : "reply-copy"} />
    </button>
    <button type="button" class="web-response-action" aria-label={language.t("web.response.like")} title={language.t("web.response.like")}
      aria-pressed={props.rating === "up"} disabled={!props.ready} onClick={() => props.onRate("up")}><InterfaceIcon name="thumbs-up" /></button>
    <button type="button" class="web-response-action" aria-label={language.t("web.response.dislike")} title={language.t("web.response.dislike")}
      aria-pressed={props.rating === "down"} disabled={!props.ready} onClick={() => props.onRate("down")}><InterfaceIcon name="thumbs-down" /></button>
    <MenuV2 open={sharing()} onOpenChange={(open) => open ? share() : setSharing(false)} placement="top-start" gutter={5}>
      <MenuV2.Trigger class="web-response-action" aria-label={language.t("web.response.share")} title={language.t("web.response.share")}>
        <InterfaceIcon name="reply-share" />
      </MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content>
        <MenuV2.Item onSelect={() => void copy(props.text())}>{language.t("ui.message.copyResponse")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => downloadWebCopy(props.text(), "response.md")}>{language.t("web.response.download")}</MenuV2.Item>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
    <MenuV2 placement="top-end" gutter={5}>
      <MenuV2.Trigger class="web-response-action" aria-label={language.t("common.moreOptions")} title={language.t("common.moreOptions")}><InterfaceIcon name="ellipsis" /></MenuV2.Trigger>
      <MenuV2.Portal><MenuV2.Content>
        <Show when={props.meta}>
          <MenuV2.Group><MenuV2.GroupLabel>{props.meta}</MenuV2.GroupLabel></MenuV2.Group>
          <MenuV2.Separator />
        </Show>
        <MenuV2.Item onSelect={() => {
          const link = new URL(window.location.href)
          link.hash = props.anchor
          void copy(link.href)
        }}>{language.t("web.response.copyLocation")}</MenuV2.Item>
        <MenuV2.Item onSelect={() => downloadWebCopy(props.text(), "response.md")}>{language.t("web.response.download")}</MenuV2.Item>
      </MenuV2.Content></MenuV2.Portal>
    </MenuV2>
    <Show when={props.timestamp !== undefined}>
      <time dateTime={new Date(props.timestamp!).toISOString()}>
        {new Intl.DateTimeFormat(language.intl(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(props.timestamp)}
      </time>
    </Show>
  </div>
}
