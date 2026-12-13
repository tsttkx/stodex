import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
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
  const language = useLanguage()
  const zh = () => language.locale().startsWith("zh")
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
    const { WebCommandDialog } = await import("@/components/web-command-dialog")
    owner.run(() =>
      dialog.show(() => (
        <WebCommandDialog title={zh() ? "定时执行" : "Recurring prompts"}>
          <div data-component="web-loop">
            <p class="web-command-description">
              {zh() ? "重复执行任务或命令。默认每 10 分钟一次，最短间隔 1 分钟。" : "Repeat a prompt or slash command every 10 minutes by default. The minimum interval is one minute."}
            </p>
            <pre>{zh() ? "/loop [间隔] <任务>" : "Usage: /loop [interval] <prompt>"}</pre>
            <p class="web-command-description">
              {zh() ? "时间单位支持秒（s）、分钟（m）、小时（h）和天（d）。" : "Use s for seconds, m for minutes, h for hours or d for days."}
            </p>
            <h3>{zh() ? "示例" : "Examples"}</h3>
            <code>{zh() ? "/loop 5m 检查部署进度" : "/loop 5m check the deploy"}</code>
            <code>/loop 1h /standup 1</code>
            <code>{zh() ? "/loop 查看测试结果" : "/loop check the test results"}</code>
            <code>{zh() ? "/loop 检查部署进度 every 20m" : "/loop check the deploy every 20m"}</code>
          </div>
        </WebCommandDialog>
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
            title: zh() ? "定时执行" : "Schedule a recurring prompt",
            slash: "loop",
            description: zh() ? "[间隔] <任务>" : "[interval] <prompt>",
            onSelect: () => {
              void loop("")
            },
            onSlash: loop,
          },
          {
            id: "web.insights",
            title: zh() ? "生成会话分析报告" : "Generate session insights",
            slash: "insights",
            disabled: !params.id,
            onSelect: () => {
              void insights()
            },
            onSlash: insights,
          },
          {
            id: "web.keybindings",
            title: zh() ? "自定义键盘快捷键" : "Customize Web keyboard shortcuts",
            slash: "keybindings",
            onSelect: shortcuts,
            onSlash: shortcuts,
          },
        ],
  )
}
