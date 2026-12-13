import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { showToast } from "@/utils/toast"
import {
  collectWebCopyTexts,
  selectWebCopyText,
  webCopyCodeBlocks,
  webCopyError,
  writeWebClipboard,
} from "@/utils/web-copy"
import { useSessionLayout } from "./session-layout"
import { createSessionOwnership } from "./session-ownership"
import { useQueryClient } from "@tanstack/solid-query"

export function useWebCopyBackgroundCommands() {
  const command = useCommand()
  const language = useLanguage()
  const dialog = useDialog()
  const platform = usePlatform()
  const sdk = useSDK()
  const sync = useSync()
  const { params, sessionKey } = useSessionLayout()
  const ownership = createSessionOwnership(sessionKey)
  const queries = useQueryClient()
  const pending = new Set<string>()

  const copy = async (argument?: string) => {
    const owner = ownership.capture()
    const key = `${owner.key}:copy`
    if (pending.has(key)) return
    pending.add(key)
    const client = sdk().client
    const target = sync()
    const sessionID = params.id
    await Promise.resolve()
      .then(async () => {
        if (!sessionID) throw new Error("No assistant message to copy")
        await target.session.sync(sessionID)
        const texts = () =>
          collectWebCopyTexts({
            messages: target.data.message[sessionID] ?? [],
            parts: target.data.part,
            revert: target.session.get(sessionID)?.revert,
          })
        while (owner.current() && texts().length < 20 && target.session.history.more(sessionID)) {
          if (target.session.history.loading(sessionID)) await new Promise((resolve) => setTimeout(resolve, 25))
          if (owner.current() && !target.session.history.loading(sessionID))
            await target.session.history.loadMore(sessionID)
        }
        if (!owner.current()) return
        const selected = selectWebCopyText(texts(), argument)
        if (selected.error) throw new Error(selected.error)
        if (selected.text === undefined) return
        const text = selected.text
        const blocks = webCopyCodeBlocks(text)
        const config = blocks.length ? await client.global.config.get({ throwOnError: true }) : undefined
        if (!owner.current()) return
        if (blocks.length && config?.data?.copyFullResponse !== true) {
          const { DialogWebCopy } = await import("@/components/dialog-web-copy")
          owner.run(() =>
            dialog.show(() => (
              <DialogWebCopy
                text={text}
                current={owner.current}
                savePreference={async () => {
                  if (!owner.current()) return
                  await client.global.config.update({ config: { copyFullResponse: true } }, { throwOnError: true })
                }}
              />
            )),
          )
          return
        }
        await writeWebClipboard(text, owner.current)
        owner.run(() =>
          showToast({ title: `Copied to clipboard (${text.length} characters, ${text.split("\n").length} lines)` }),
        )
      })
      .catch((error: unknown) => {
        if (owner.current()) throw new Error(webCopyError(error))
      })
      .finally(() => pending.delete(key))
  }

  const background = async () => {
    const owner = ownership.capture()
    const key = `${owner.key}:background`
    if (pending.has(key)) return
    const sessionID = params.id
    if (!sessionID) return command.trigger("web.agents.open")
    const target = sdk()
    const client = target.client
    pending.add(key)
    await client.v2.agentView
      .background({ sessionID }, { throwOnError: true })
      .then(() => {
        void queries.invalidateQueries({ queryKey: [target.scope, "web-agent-view"] })
        owner.run(() => command.trigger("web.agents.open"))
      })
      .catch((error: unknown) => {
        if (owner.current()) throw new Error(webCopyError(error))
      })
      .finally(() => pending.delete(key))
  }

  const failure = (error: unknown) =>
    showToast({ title: "Request failed", description: webCopyError(error), variant: "error" })

  command.register("web.copy-background", () =>
    !isWebInterface(platform)
      ? []
      : [
          {
            id: "web.copy",
            title: language.t("web.slash.copy"),
            description: language.t("web.slash.copy.description"),
            slash: "copy",
            onSelect: () => void copy().catch(failure),
            onSlash: copy,
          },
          ...["bg", "background"].map((slash) => ({
            id: `web.${slash}`,
            title: language.t("web.slash.background"),
            slash,
            onSelect: () => void background().catch(failure),
            onSlash: background,
          })),
        ],
  )
}
