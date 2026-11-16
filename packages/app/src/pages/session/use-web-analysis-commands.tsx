import { useCommand } from "@/context/command"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSettingsDialog } from "@/components/settings-dialog"
import { parseWebLoopCommand } from "@/utils/web-loop-command"
import { createSessionOwnership } from "./session-ownership"
import { useSessionLayout } from "./session-layout"

export function useWebAnalysisCommands() {
  const platform = usePlatform()
  const command = useCommand()
  const dialog = useDialog()
  const sdk = useSDK()
  const server = useServerSDK()
  const sync = useServerSync()
  const { params, sessionKey } = useSessionLayout()
  const ownership = createSessionOwnership(sessionKey)
  const shortcuts = useSettingsDialog("shortcuts", () => {
    const owner = ownership.capture()
    const directorySDK = sdk()
    const captured = server()
    return {
      sessionID: params.id,
      directory: directorySDK.directory,
      sdk: captured,
      sync: sync(),
      current: () => owner.current() && sdk() === directorySDK && server() === captured,
    }
  })
  const loop = async (args: string) => {
    const result = parseWebLoopCommand(`/loop ${args}`)
    if (result?.kind === "prompt") return result.text
    const owner = ownership.capture()
    const { Dialog } = await import("@stodex-ai/ui/dialog")
    owner.run(() =>
      dialog.show(() => (
        <Dialog title="/loop">
          <pre class="whitespace-pre-wrap px-5 pb-5">{result?.text}</pre>
        </Dialog>
      )),
    )
  }
  const insights = async () => {
    const sessionID = params.id
    if (!sessionID) return
    const owner = ownership.capture()
    const target = sdk()
    const { DialogWebInsights } = await import("@/components/dialog-web-insights")
    owner.run(() =>
      dialog.show(() => (
        <DialogWebInsights sdk={target} sessionID={sessionID} current={() => owner.current() && sdk() === target} />
      )),
    )
  }
  command.register("web.analysis", () =>
    !isWebInterface(platform)
      ? []
      : [
          {
            id: "web.loop",
            title: "Schedule a recurring prompt",
            slash: "loop",
            description: "[interval] <prompt>",
            onSelect: () => {
              void loop("")
            },
            onSlash: loop,
          },
          {
            id: "web.insights",
            title: "Generate session insights",
            slash: "insights",
            disabled: !params.id,
            onSelect: () => {
              void insights()
            },
            onSlash: insights,
          },
          {
            id: "web.keybindings",
            title: "Customize Web keyboard shortcuts",
            slash: "keybindings",
            onSelect: shortcuts,
            onSlash: shortcuts,
          },
        ],
  )
}
