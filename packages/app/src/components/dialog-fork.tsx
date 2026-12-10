import { WebLoading } from "@/components/web-loading"
import { Component, createEffect, createMemo, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useNavigate, useParams } from "@solidjs/router"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { usePrompt } from "@/context/prompt"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { WebCommandDialog } from "./web-command-dialog"
import { DialogSelectionList } from "./dialog-selection-list"
import { showToast } from "@/utils/toast"
import { extractPromptFromParts } from "@/utils/prompt"
import type { TextPart } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { useSettings } from "@/context/settings"
import { sessionHref, legacySessionHref } from "@/utils/session-route"
import { webTaskNotification } from "@/utils/web-task-notification"

interface ForkableMessage {
  id: string
  text: string
  time: string
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { timeStyle: "short" })
}

export const DialogFork: Component = () => {
  const params = useParams()
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const prompt = usePrompt()
  const dialog = useDialog()
  const language = useLanguage()
  const server = useServerSDK()
  const settings = useSettings()
  const [state, setState] = createStore({ loading: false, failed: false })
  const more = () => !!params.id && sync().session.history.more(params.id)
  const loading = () => state.loading || (!!params.id && sync().session.history.loading(params.id))
  const loadEarlier = async () => {
    const id = params.id
    if (!id || loading() || !more()) return
    setState({ loading: true, failed: false })
    await sync()
      .session.history.loadMore(id)
      .catch((error: unknown) => {
        setState("failed", true)
        showToast({
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => setState("loading", false))
  }

  const messages = createMemo((): ForkableMessage[] => {
    const sessionID = params.id
    if (!sessionID) return []

    const msgs = sync().data.message[sessionID] ?? []
    const result: ForkableMessage[] = []

    for (const message of msgs) {
      if (message.role !== "user") continue

      const parts = sync().data.part[message.id] ?? []
      if (webTaskNotification(message, parts)) continue
      const textPart = parts.find((x): x is TextPart => x.type === "text" && !x.synthetic && !x.ignored)
      if (!textPart) continue

      result.push({
        id: message.id,
        text: textPart.text.replace(/\n/g, " ").slice(0, 200),
        time: formatTime(new Date(message.time.created)),
      })
    }

    return result.reverse()
  })

  createEffect(() => {
    // Recent history may contain only background notifications. Reach a real
    // user message before claiming that there is nothing to fork.
    if (!messages().length && more() && !loading() && !state.failed) void loadEarlier()
  })

  const handleSelect = (item: ForkableMessage | undefined) => {
    if (!item) return

    const sessionID = params.id
    if (!sessionID) return

    const parts = sync().data.part[item.id] ?? []
    const restored = extractPromptFromParts(parts, {
      directory: sdk().directory,
      attachmentName: language.t("common.attachment"),
    })
    const dir = base64Encode(sdk().directory)
    const directory = sdk().directory
    const serverKey = ServerConnection.key(server().server)
    const canonical = settings.general.newLayoutDesigns()

    sdk()
      .client.session.fork({ sessionID, messageID: item.id })
      .then((forked) => {
        if (!forked.data) {
          showToast({ title: language.t("common.requestFailed") })
          return
        }
        dialog.close()
        prompt.set(restored, undefined, { dir, id: forked.data.id })
        navigate(canonical ? sessionHref(serverKey, forked.data.id) : legacySessionHref(directory, forked.data.id))
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description: message })
      })
  }

  return (
    <WebCommandDialog title={language.t("command.session.fork")}>
      <DialogSelectionList
        loadingMessage={<WebLoading />}
        class="flex-1 px-3 min-h-0 [&_[data-slot=list-scroll]]:flex-1 [&_[data-slot=list-scroll]]:min-h-0"
        search={{ placeholder: language.t("common.search.placeholder"), autofocus: true }}
        emptyMessage={loading() ? <WebLoading /> : language.t("dialog.fork.empty")}
        key={(x) => x.id}
        items={messages}
        filterKeys={["text"]}
        onSelect={handleSelect}
      >
        {(item) => (
          <div class="w-full flex items-center gap-2">
            <span class="truncate flex-1 min-w-0 text-left font-normal">{item.text}</span>
            <span class="text-text-weak shrink-0 font-normal">{item.time}</span>
          </div>
        )}
      </DialogSelectionList>
      <Show when={more()}>
        <div class="px-3 pb-3">
          <ButtonV2 variant="ghost" disabled={loading()} onClick={() => void loadEarlier()}>
            {loading() ? (
              <WebLoading label={language.t("session.messages.loadingEarlier")} />
            ) : (
              language.t("session.messages.loadEarlier")
            )}
          </ButtonV2>
        </div>
      </Show>
    </WebCommandDialog>
  )
}
