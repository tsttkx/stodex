import { useCommand } from "@/context/command"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSessionLayout } from "./session-layout"
import { createSessionOwnership } from "./session-ownership"

// Both saved sessions and drafts have the composer context; management does not create a session.
export function useWebManagementCommands(options?: { onOpenWorkflows?: () => void }) {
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
    !isWebInterface(platform)
      ? []
      : [
          {
            id: "web.memory",
            title: language.t("web.memory.title"),
            category: language.t("command.category.session"),
            slash: "memory",
            onSelect: () => {
              const client = sdk()
              const owner = ownership.capture()
              void openDialog(
                () => import("@/components/dialog-web-memory"),
                (mod) => dialog.show(() => <mod.DialogWebMemory sdk={client} current={owner.current} />),
              )
            },
          },
          {
            id: "web.hooks",
            title: language.t("web.hooks.title"),
            description: language.t("web.hooks.command"),
            category: language.t("command.category.session"),
            slash: "hooks",
            onSelect: () => {
              const client = sdk()
              const owner = ownership.capture()
              void openDialog(
                () => import("@/components/dialog-web-hooks"),
                (mod) => dialog.show(() => <mod.DialogWebHooks sdk={client} current={owner.current} />),
              )
            },
          },
          {
            id: "web.files",
            title: language.t("web.files.title"),
            description: language.t("web.files.command"),
            category: language.t("command.category.session"),
            slash: "files",
            onSelect: () => {
              const client = sdk()
              const sessionID = params.id
              const owner = ownership.capture()
              void openDialog(
                () => import("@/components/dialog-web-files"),
                (mod) =>
                  dialog.show(() => <mod.DialogWebFiles sdk={client} sessionID={sessionID} current={owner.current} />),
              )
            },
          },
          {
            id: "web.stats",
            title: language.t("web.stats.title"),
            category: language.t("command.category.session"),
            slash: "stats",
            onSelect: () => command.trigger("web.activity.stats"),
          },
          ...(["tasks", "usage"] as const).map((slash) => ({
            id: `web.${slash}`,
            title: language.t(`web.activity.${slash}`),
            category: language.t("command.category.session"),
            slash,
            onSelect: () =>
              command.trigger(slash === "tasks" && params.id ? "web.activity.session-tasks" : `web.activity.${slash}`),
          })),
          {
            id: "web.skills",
            title: "Skills",
            description: language.t("web.skills.command"),
            category: language.t("command.category.session"),
            slash: "skills",
            onSelect: () => {
              const sessionID = params.id
              const directory = sdk().directory
              const owner = ownership.capture()
              const capabilityScope = {
                current: owner.current,
                directory,
                client: serverSDK().createClient({ directory, throwOnError: true }),
                sync: serverSync(),
              }
              void openDialog(
                () => import("@/components/settings-v2/dialog-settings-v2"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogSettings sessionID={sessionID} defaultValue="skills" capabilityScope={capabilityScope} skillModes />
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
              const owner = ownership.capture()
              const currentSDK = sdk()
              const currentServer = serverSDK()
              void openDialog(
                () => import("@/components/dialog-web-permissions"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebPermissions sdk={currentSDK} server={currentServer} current={owner.current} />
                  )),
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
              if (slash === "marketplace") return command.trigger("web.activity.plugins")
              const owner = ownership.capture()
              const currentSDK = sdk()
              const currentSync = serverSync()
              void openDialog(
                () => import("@/components/dialog-web-plugins"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebPlugins
                      sdk={currentSDK}
                      current={owner.current}
                      sync={currentSync}
                      initialTab="installed"
                    />
                  )),
              )
            },
          })),
          {
            id: "web.activity.workflow-detail",
            title: language.t("web.workflow.title"),
            hidden: true,
            onSlash: async (runID: string) => {
              if (!params.id || !runID) return
              const owner = ownership.capture()
              const client = sdk()
              const sync = serverSync()
              const sessionID = params.id
              const { DialogWebWorkflows } = await import("@/components/dialog-web-workflows")
              owner.run(() =>
                dialog.show(() => (
                  <DialogWebWorkflows
                    sdk={client}
                    sync={sync}
                    sessionID={sessionID}
                    initialRunID={runID}
                    current={owner.current}
                  />
                )),
              )
            },
          },
          {
            id: "web.workflow",
            title: language.t("web.workflow.title"),
            description: language.t("web.workflow.command"),
            category: language.t("command.category.session"),
            slash: "workflow",
            onSelect: () => {
              if (params.id && options?.onOpenWorkflows) return options.onOpenWorkflows()
              const owner = ownership.capture()
              const currentSDK = sdk()
              const currentSync = serverSync()
              const sessionID = params.id
              void openDialog(
                () => import("@/components/dialog-web-workflows"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebWorkflows
                      sdk={currentSDK}
                      sync={currentSync}
                      sessionID={sessionID}
                      current={owner.current}
                    />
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
              const owner = ownership.capture()
              const currentSDK = sdk()
              const sessionID = params.id
              const model = local.model.current()
              const selectedModel = model ? `${model.provider.id}/${model.id}` : undefined
              void openDialog(
                () => import("@/components/dialog-web-status"),
                (mod) =>
                  dialog.show(() => (
                    <mod.DialogWebStatus
                      sdk={currentSDK}
                      sessionID={sessionID}
                      selectedModel={selectedModel}
                      current={owner.current}
                    />
                  )),
              )
            },
          },
        ],
  )
}
