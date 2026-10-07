import { useCommand } from "@/context/command"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSessionLayout } from "./session-layout"
import { createSessionOwnership } from "./session-ownership"

// Both saved sessions and drafts have the composer context; management does not create a session.
export function useWebManagementCommands() {
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const platform = usePlatform()
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const { params, sessionKey } = useSessionLayout()
  const ownership = createSessionOwnership(sessionKey)
  const openDialog = async <T,>(load: () => Promise<T>, show: (value: T) => void) => {
    const owner = ownership.capture()
    const value = await load()
    owner.run(() => show(value))
  }

  command.register("web.management", () =>
    platform.platform !== "web"
      ? []
      : [
          {
            id: "web.skills",
            title: "Skills",
            description: language.t("web.skills.command"),
            category: language.t("command.category.session"),
            slash: "skills",
            onSelect: () => {
              const sessionID = params.id
              const directory = sdk().directory
              const capabilityScope = {
                directory,
                client: serverSDK().createClient({ directory, throwOnError: true }),
                sync: serverSync(),
              }
              void openDialog(
                () => import("@/components/settings-v2/dialog-settings-v2"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogSettings sessionID={sessionID} defaultValue="skills" capabilityScope={capabilityScope} />
                  )),
              )
            },
          },
          ...["permissions", "allowed-tools"].map((slash) => ({
            id: `web.${slash}`,
            title: language.t("web.permissions.title"),
            description: language.t("web.permissions.command"),
            category: language.t("command.category.session"),
            slash,
            onSelect: () => {
              const currentSDK = sdk()
              const currentServer = serverSDK()
              void openDialog(
                () => import("@/components/dialog-web-permissions"),
                (mod) => dialog.show(() => <mod.DialogWebPermissions sdk={currentSDK} server={currentServer} />),
              )
            },
          })),
          ...["plugin", "plugins", "marketplace"].map((slash) => ({
            id: `web.${slash}`,
            title: language.t("web.plugins.title"),
            description: language.t("web.plugins.command"),
            category: language.t("command.category.session"),
            slash,
            onSelect: () => {
              const currentSDK = sdk()
              const currentSync = serverSync()
              void openDialog(
                () => import("@/components/dialog-web-plugins"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebPlugins
                      sdk={currentSDK}
                      sync={currentSync}
                      initialTab={slash === "marketplace" ? "marketplaces" : "discover"}
                    />
                  )),
              )
            },
          })),
          {
            id: "web.workflow",
            title: language.t("web.workflow.title"),
            description: language.t("web.workflow.command"),
            category: language.t("command.category.session"),
            slash: "workflow",
            onSelect: () => {
              const currentSDK = sdk()
              const currentSync = serverSync()
              const sessionID = params.id
              void openDialog(
                () => import("@/components/dialog-web-workflows"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebWorkflows sdk={currentSDK} sync={currentSync} sessionID={sessionID} />
                  )),
              )
            },
          },
          {
            id: "web.status",
            title: language.t("web.status.title"),
            description: language.t("web.status.command"),
            category: language.t("command.category.session"),
            slash: "status",
            onSelect: () => {
              const currentSDK = sdk()
              const sessionID = params.id
              const model = local.model.current()
              const selectedModel = model ? `${model.provider.id}/${model.id}` : undefined
              void openDialog(
                () => import("@/components/dialog-web-status"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebStatus sdk={currentSDK} sessionID={sessionID} selectedModel={selectedModel} />
                  )),
              )
            },
          },
        ],
  )
}
