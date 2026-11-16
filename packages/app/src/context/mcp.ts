import { useMutation } from "@tanstack/solid-query"
import { useLanguage } from "@/context/language"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useQueryClient } from "@tanstack/solid-query"
import { createComponent } from "solid-js"
import { runWebMcpAction, type WebMcpAction } from "@/utils/web-mcp-command"
import { showToast } from "@/utils/toast"

export function useMcpToggle() {
  const sync = useSync()
  const language = useLanguage()
  const sdk = useSDK()
  const dialog = useDialog()
  const query = useQueryClient()
  const platform = usePlatform()

  return useMutation(() => ({
    mutationFn: async (name: string) => {
      if (!isWebInterface(platform)) return sync().mcp.toggle(name)
      const owner = sdk()
      const status = sync().data.mcp[name]?.status
      if (!status) throw new Error(`MCP server "${name}" not found`)
      const action: WebMcpAction = {
        target: name,
        action:
          status === "connected"
            ? "disable"
            : status === "needs_auth"
              ? "authenticate"
              : status === "disabled"
                ? "enable"
                : "reconnect",
      }
      const refresh = async () => {
        await Promise.all(
          ["mcp", "mcpResources"].map((key) =>
            query.invalidateQueries({ queryKey: [owner.scope, owner.directory, key] }),
          ),
        )
      }
      const result = await runWebMcpAction(owner.client, action)
      await refresh()
      if (result.project.pending.length || result.project.errors.length) {
        const { DialogSelectMcp } = await import("@/components/dialog-select-mcp")
        if (sdk() !== owner) return
        dialog.show(() => createComponent(DialogSelectMcp, { client: owner.client, action, onChanged: refresh }))
        return
      }
      if (result.error) throw new Error(result.error)
    },
    onError: (error) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
      }),
  }))
}
