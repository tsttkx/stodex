import { useCommand, type CommandOption } from "@/context/command"
import { useLocation, useSearchParams } from "@solidjs/router"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { useSettings } from "@/context/settings"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { getCursorPosition, setCursorPosition } from "@/components/prompt-input/editor-dom"
import { useSessionLayout } from "./session-layout"
import { createSessionOwnership } from "./session-ownership"
import { requestWebComposerSurface, webComposerRoute } from "@/components/prompt-input/web-composer-surface"
import { useWebManagementCommands } from "./use-web-management-commands"
import { useTargetSettingsCommand } from "./use-target-settings-command"
import { useWebCopyBackgroundCommands } from "./use-web-copy-background-commands"
import { useWebContextPlanEffortCommands } from "./use-web-context-plan-effort-commands"
import { useWebAnalysisCommands } from "./use-web-analysis-commands"

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useComposerCommands = (options?: { onOpenWorkflows?: () => void }) => {
  useWebManagementCommands(options)
  useTargetSettingsCommand()
  useWebCopyBackgroundCommands()
  useWebContextPlanEffortCommands()
  useWebAnalysisCommands()
  const command = useCommand()
  const language = useLanguage()
  const local = useLocal()
  const settings = useSettings()
  const platform = usePlatform()
  const { params } = useSessionLayout()
  const agentCommand = withCategory(language.t("command.category.agent"))

  const [query, setQuery] = useSearchParams<{ activity?: string }>()
  const manageAgents = () => setQuery({ activity: "project-agents" }, { scroll: false, replace: !!query.activity })

  command.register("composer", () => [
    ...(isWebInterface(platform) && !params.id
      ? (["compact", "undo", "redo", "rewind"] as const).map((slash) => ({
          id: `session.${slash}`,
          title: slash === "rewind" ? language.t("web.rewind.title") : language.t(`command.session.${slash}`),
          category: language.t("command.category.session"),
          slash,
          disabled: true,
        }))
      : []),
    ...(isWebInterface(platform)
      ? ["agents", "agent"].map((slash) =>
          agentCommand({
            id: slash === "agents" ? "web.agents.manager" : "web.agents.manager.alias",
            title: language.t("web.agents.manager.title"),
            description: language.t("web.agents.manager.command"),
            slash,
            hidden: slash === "agent",
            onSelect: manageAgents,
          }),
        )
      : []),
    agentCommand({
      id: "agent.cycle",
      title: language.t("command.agent.cycle"),
      description: language.t("command.agent.cycle.description"),
      keybind: "mod+.",
      slash: isWebInterface(platform) ? undefined : "agent",
      disabled: !settings.visibility.customAgents(),
      onSelect: () => local.agent.move(1),
    }),
    agentCommand({
      id: "agent.cycle.reverse",
      title: language.t("command.agent.cycle.reverse"),
      description: language.t("command.agent.cycle.reverse.description"),
      keybind: "shift+mod+.",
      disabled: !settings.visibility.customAgents(),
      onSelect: () => local.agent.move(-1),
    }),
  ])
}

// Model controls are local composer UI. They must be registered while a visible
// web composer is still waiting for directory or session transport discovery.
export const useComposerModelCommands = () => {
  useWebContextPlanEffortCommands("effort")
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const platform = usePlatform()
  const location = useLocation()
  const { params, sessionKey } = useSessionLayout()
  const sessionOwnership = createSessionOwnership(sessionKey)
  const modelCommand = withCategory(language.t("command.category.model"))
  const chooseModel = async () => {
    if (isWebInterface(platform) && requestWebComposerSurface("model", params.id, webComposerRoute(location.pathname, location.search))) return
    const owner = sessionOwnership.capture()
    const editor = document.querySelector<HTMLElement>('[data-component="prompt-input"]')
    const selection = window.getSelection()
    const cursor =
      editor && selection?.rangeCount && editor.contains(selection.anchorNode) ? getCursorPosition(editor) : null
    const restoreComposer = () => {
      // Kobalte restores focus during its teardown effect; defer past it so the
      // composer keeps focus and the caret returns to where the user left it.
      requestAnimationFrame(() => {
        const editor = document.querySelector<HTMLElement>('[data-component="prompt-input"]')
        if (!editor) return
        editor.focus()
        if (cursor !== null) setCursorPosition(editor, cursor)
      })
    }
    const { DialogSelectModel } = await import("@/components/dialog-select-model")
    owner.run(() => {
      void dialog.show(() => <DialogSelectModel model={local.model} />, restoreComposer)
    })
  }

  command.register("composer.model", () => [
    modelCommand({
      id: "model.choose",
      title: language.t("command.model.choose"),
      description: language.t("command.model.choose.description"),
      keybind: "mod+'",
      slash: "model",
      onSelect: chooseModel,
    }),
    ...(isWebInterface(platform)
      ? [
          modelCommand({
            id: "model.choose.alias",
            title: language.t("command.model.choose"),
            description: language.t("command.model.choose.description"),
            slash: "models",
            onSelect: chooseModel,
          }),
        ]
      : []),
    modelCommand({
      id: "model.variant.cycle",
      title: language.t("command.model.variant.cycle"),
      description: language.t("command.model.variant.cycle.description"),
      keybind: "shift+mod+d",
      onSelect: () => local.model.variant.cycle(),
    }),
  ])
}
