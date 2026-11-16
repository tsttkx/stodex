import { WebLoading } from "@/components/web-loading"
import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQueryClient } from "@tanstack/solid-query"
import { useDialogContext } from "@kobalte/core/dialog"
import type { GlobalSession } from "@stodex-ai/sdk/v2/client"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Button } from "@stodex-ai/ui/button"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import type { ServerCtx } from "@/context/global"
import { useLanguage } from "@/context/language"
import type { ServerConnection } from "@/context/server"
import { archiveHomeSession } from "@/pages/home-session-archive"
import { formatServerError } from "@/utils/server-errors"
import { showToast } from "@/utils/toast"

export function WebSessionActions(props: {
  session: GlobalSession
  context: ServerCtx
  server: ServerConnection.Key
  onArchive: () => void
  pinned?: boolean
  onPin?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const queries = useQueryClient()
  const [state, setState] = createStore({ busy: false })
  const refresh = () => {
    void queries.invalidateQueries({ queryKey: ["web-session-history", props.server] })
    void queries.invalidateQueries({ queryKey: ["web-session-search", props.server] })
  }
  const archive = () => {
    if (state.busy) return
    setState("busy", true)
    void archiveHomeSession({
      server: props.server,
      session: props.session,
      update: async (input) => {
        const response = await props.context.sdk.client.session.update(input, { throwOnError: true })
        if (response.data) props.context.sync.session.remember(response.data)
      },
      remove: () => {
        props.onArchive()
        refresh()
      },
      onError: (error) =>
        showToast({
          title: language.t("common.requestFailed"),
          description: formatServerError(error, language.t),
        }),
    }).finally(() => setState("busy", false))
  }
  return (
    <div class="web-history-actions" data-compact={!!props.onPin}>
      <Show when={props.onPin}>
        <button
          type="button"
          class="web-history-pin"
          data-action="history-session-pin"
          aria-label={language.t(props.pinned ? "web.sidebar.unpin" : "web.sidebar.pin")}
          aria-pressed={!!props.pinned}
          onClick={props.onPin}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="m9.5 1.5 5 5-2 1-2 3-1.5 1.5-2.5-2.5-4 4 4-4-2.5-2.5L5.5 6l3-2 1-2.5Z"
              stroke="currentColor"
              stroke-linejoin="round"
              fill={props.pinned ? "currentColor" : "none"}
            />
          </svg>
        </button>
        <button
          type="button"
          class="web-history-archive"
          data-action="history-session-archive"
          aria-label={language.t("common.archive")}
          disabled={state.busy}
          onClick={archive}
        >
          <Icon name="archive" />
        </button>
      </Show>
      <MenuV2 modal={false} placement="bottom-start" open={props.open} onOpenChange={props.onOpenChange}>
        <MenuV2.Trigger
          class="web-history-menu"
          type="button"
          disabled={state.busy}
          data-action="history-session-menu"
          aria-label={`${language.t("common.moreOptions")}: ${props.session.title}`}
        >
          <Icon name="outline-dots" />
        </MenuV2.Trigger>
        <MenuV2.Portal>
          <MenuV2.Content>
            <MenuV2.Item
              onSelect={() => {
                const session = props.session
                const context = props.context
                dialog.show(() => <RenameSession session={session} context={context} onSave={refresh} />)
              }}
            >
              {language.t("common.rename")}
            </MenuV2.Item>
            <MenuV2.Item disabled={state.busy} onSelect={archive}>
              {language.t("common.archive")}
            </MenuV2.Item>
          </MenuV2.Content>
        </MenuV2.Portal>
      </MenuV2>
    </div>
  )
}

export function RenameSession(props: {
  session: Pick<GlobalSession, "id" | "directory" | "title">
  context: ServerCtx
  onSave: () => void
}) {
  const language = useLanguage()
  const modal = useDialogContext()
  const [state, setState] = createStore({ title: props.session.title, busy: false, error: "" })
  return (
    <Dialog title={language.t("common.rename")}>
      <form
        class="flex flex-col gap-4 px-5 pb-5"
        onSubmit={(event) => {
          event.preventDefault()
          const title = state.title.trim()
          if (!title || state.busy) return
          setState({ busy: true, error: "" })
          void props.context.sdk.client.session
            .update({ sessionID: props.session.id, directory: props.session.directory, title }, { throwOnError: true })
            .then((response) => {
              if (response.data) props.context.sync.session.remember(response.data)
              props.onSave()
              modal.close()
            })
            .catch((error) => setState("error", formatServerError(error, language.t)))
            .finally(() => setState("busy", false))
        }}
      >
        <input
          autofocus
          aria-label={language.t("common.rename")}
          value={state.title}
          disabled={state.busy}
          class="w-full rounded-lg border border-border-base px-3 py-2"
          onFocus={(event) => event.currentTarget.select()}
          onInput={(event) => setState("title", event.currentTarget.value)}
        />
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" type="button" onClick={() => modal.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button type="submit" disabled={state.busy || !state.title.trim()}>
            {state.busy ? <WebLoading /> : language.t("common.save")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
