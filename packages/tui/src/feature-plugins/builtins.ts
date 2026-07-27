import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import HomeFooter from "./home/footer"
import DiffViewer from "./system/diff-viewer"
import Notifications from "./system/notifications"
import PluginManager from "./system/plugins"
import WhichKey from "./system/which-key"

export type BuiltinTuiPlugin = Omit<TuiPluginModule, "id"> & {
  id: string
  tui: TuiPlugin
  enabled?: boolean
}

export function createBuiltinPlugins(options: { experimentalEventSystem: boolean }): BuiltinTuiPlugin[] {
  return [
    HomeFooter,
    // HomeTips 已按 Claude Code 风格移除：首屏不放 tips（用户显式要求）
    // 会话侧边栏（context/mcp/lsp/todo/files/footer 六个 slot 插件）已整体删除：
    // 转录流 + 输入框 + 状态行的单栏布局，不再保留任何侧栏渲染点
    Notifications,
    PluginManager,
    WhichKey,
    DiffViewer,
  ]
}
