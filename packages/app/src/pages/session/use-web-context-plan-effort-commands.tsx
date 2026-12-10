import { useCommand } from "@/context/command"
import { useLocation, useSearchParams } from "@solidjs/router"
import { useLocal } from "@/context/local"
import { useSDK } from "@/context/sdk"
import { usePermission } from "@/context/permission"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { ModelEffort } from "@stodex-ai/schema/model-effort"
import { showToast } from "@/utils/toast"
import { webSessionRuntime } from "@/utils/web-session-runtime"
import { resolveWebEffort } from "@/utils/web-effort-command"
import { webPlanAction } from "@/utils/web-plan-command"
import { useSessionLayout } from "./session-layout"
import { createSessionOwnership } from "./session-ownership"
import { requestWebComposerSurface, webComposerRoute } from "@/components/prompt-input/web-composer-surface"

export function useWebContextPlanEffortCommands(scope: "context-plan" | "effort" = "context-plan") {
  const command = useCommand()
  const local = useLocal()
  const sdk = useSDK()
  const permission = usePermission()
  const platform = usePlatform()
  const location = useLocation()
  const dialog = useDialog()
  const { params, sessionKey } = useSessionLayout()
  const [search] = useSearchParams<{ draftId?: string }>()
  const ownership = createSessionOwnership(() => JSON.stringify([sessionKey(), params.id ? undefined : search.draftId]))
  const execute = async (name: "context" | "plan" | "effort", args = ""): Promise<string | void> => {
    const owner = ownership.capture()
    const client = sdk()
    const sessionID = params.id
    const model = local.model.current()
    if (name === "context") {
      const { DialogWebContext } = await import("@/components/dialog-web-context")
      owner.run(() =>
        dialog.show(() => (
          <DialogWebContext
            sdk={client}
            sessionID={sessionID}
            providerID={model?.provider.id}
            modelID={model?.id}
            detailed={args.trim() === "all"}
            active={owner.current}
          />
        )),
      )
      return
    }
    if (name === "plan") {
      const action = webPlanAction(permission.mode(sessionID, client.directory), args)
      if (action.type === "enable") {
        await permission.setMode("plan", sessionID, client.directory)
        if (!owner.current()) return
        showToast({ title: "Enabled plan mode" })
        return action.prompt
      }
      if (!sessionID) {
        showToast({ title: "Already in plan mode. No plan written yet." })
        return
      }
      const { DialogWebPlan } = await import("@/components/dialog-web-plan")
      owner.run(() =>
        dialog.show(() => (
          <DialogWebPlan sdk={client} sessionID={sessionID} editing={action.type === "edit"} active={owner.current} />
        )),
      )
      return
    }
    const variant = local.model.variant.current()
    const result = resolveWebEffort(model, variant, model?.provider.options, args)
    if (result.type === "error") throw new Error(result.message)
    if (result.type === "message") {
      showToast({ title: result.message })
      return
    }
    const choose = async (requested: string) => {
      if (!owner.current()) return
      const selection = resolveWebEffort(model, variant, model?.provider.options, requested)
      if (selection.type !== "set")
        throw new Error(selection.type === "error" ? selection.message : "Select an effort level")
      if (!model) throw new Error("No configured model is available")
      const confirmed = async () => {
        if (!owner.current()) return
        // A second selection in the same session also invalidates this captured picker.
        const current = local.model.current()
        if (current?.id !== model.id || current.provider.id !== model.provider.id) return
        local.model.variant.set(selection.variant)
        showToast({ title: selection.message })
      }
      if (sessionID) {
        await webSessionRuntime(client.client, client.scope).switchModel(
          { sessionID, model: { providerID: model.provider.id, id: model.id, variant: selection.variant } },
          confirmed,
        )
        return
      }
      await confirmed()
    }
    if (result.type === "set") {
      await choose(args)
      return
    }
    if (requestWebComposerSurface("effort", sessionID, webComposerRoute(location.pathname, location.search))) return
    const { DialogWebEffort } = await import("@/components/dialog-web-effort")
    owner.run(() =>
      dialog.show(() => (
        <DialogWebEffort
          model={model?.name ?? "No model"}
          current={result.current}
          options={ModelEffort.modelEffortLevels(model)}
          active={() =>
            owner.current() &&
            local.model.current()?.id === model?.id &&
            local.model.current()?.provider.id === model?.provider.id
          }
          onSelect={async (value) => {
            await choose(value)
            if (owner.current()) dialog.close()
          }}
        />
      )),
    )
  }
  command.register(`web.${scope}`, () =>
    !isWebInterface(platform)
      ? []
      : [
          {
            name: "context",
            slash: "context",
            description: "Visualize current context usage; /context all expands details",
          },
          { name: "context", slash: "ctx_viz", description: "Visualize current context usage" },
          { name: "plan", slash: "plan", description: "Enable plan mode or view the current plan [open|description]" },
          { name: "effort", slash: "effort", description: "Set model effort [low|medium|high|max|auto]" },
        ].filter((item) => scope === "effort" ? item.name === "effort" : item.name !== "effort").map((item) => ({
          id: `web.${item.slash}`,
          title: item.slash === "ctx_viz" ? "Context usage" : item.name[0]!.toUpperCase() + item.name.slice(1),
          description: item.description,
          category: "Session",
          slash: item.slash,
          onSlash: (args: string) => execute(item.name as "context" | "plan" | "effort", args),
          onSelect: () =>
            void execute(item.name as "context" | "plan" | "effort").catch((error: unknown) =>
              showToast({
                title: "Command failed",
                description: error instanceof Error ? error.message : String(error),
                variant: "error",
              }),
            ),
        })),
  )
  return { execute }
}
