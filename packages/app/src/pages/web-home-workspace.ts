import { useGlobal } from "@/context/global"
import { useLayout } from "@/context/layout"
import { ServerConnection, useServer } from "@/context/server"
import { useSettings } from "@/context/settings"

export function useWebHomeWorkspace() {
  const global = useGlobal()
  const layout = useLayout()
  const server = useServer()
  const settings = useSettings()
  const connection = () => {
    if (!settings.general.newLayoutDesigns()) return server.current
    return server.list.find((item) => ServerConnection.key(item) === layout.home.selection().server) ?? server.current
  }
  const directory = () => {
    const target = connection()
    if (!target || !layout.ready()) return
    const context = global.ensureServerCtx(target)
    const selected = layout.home.selection()
    return (selected.server === ServerConnection.key(target) && selected.directory)
      || context.projects.last() || context.sync.data.path.directory
  }
  return { connection, directory }
}
