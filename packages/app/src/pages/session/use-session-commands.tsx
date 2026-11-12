import { webDirectoryStatus } from "@/utils/web-directory-status"
import { useNavigate } from "@solidjs/router"
import { useCommand, type CommandOption } from "@/context/command"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { previewSelectedLines } from "@stodex-ai/session-ui/pierre/selection-bridge"
import { useFile, selectionFromLines, type FileSelection, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { usePlatform } from "@/context/platform"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useTerminal } from "@/context/terminal"
import { showToast } from "@/utils/toast"
import { findLast } from "@stodex-ai/core/util/array"
import { createSessionTabs } from "@/pages/session/helpers"
import { extractPromptFromParts } from "@/utils/prompt"
import { UserMessage } from "@stodex-ai/sdk/v2"
import { useSessionLayout } from "@/pages/session/session-layout"
import { createSessionOwnership } from "./session-ownership"
import { webSessionRuntime } from "@/utils/web-session-runtime"
import { Identifier } from "@/utils/id"
import { createEffect, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { nextRevertedUser, revertedMessageIDs, visibleRevertParts } from "@/utils/session-revert"
import { formatServerError } from "@/utils/server-errors"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { webSessionExport } from "@/utils/web-session-export"

export type SessionCommandContext = {
  navigateMessageByOffset: (offset: number) => void
  setActiveMessage: (message: UserMessage | undefined) => void
  focusInput: () => void
  review?: () => boolean
  fileBrowser?: () => boolean
  workbenchTerminals?: () => boolean
}

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useSessionCommands = (actions: SessionCommandContext) => {
  const command = useCommand()
  const dialog = useDialog()
  const file = useFile()
  const language = useLanguage()
  const local = useLocal()
  const permission = usePermission()
  const platform = usePlatform()
  const prompt = usePrompt()
  const sdk = useSDK()
  const server = useServerSDK()
  const serverSync = useServerSync()
  const settings = useSettings()
  const sync = useSync()
  const terminal = useTerminal()
  const directoryReady = () =>
    platform.platform !== "web" || webDirectoryStatus(sync().data.path, sdk().directory) === "available"
  const layout = useLayout()
  const navigate = useNavigate()
  const { params, sessionKey, tabs, view } = useSessionLayout()
  const sessionOwnership = createSessionOwnership(sessionKey)
  const [compaction, setCompaction] = createStore({ session: undefined as string | undefined })
  const [reverting, setReverting] = createSignal(false)
  createEffect(() => {
    sessionKey()
    setReverting(false)
  })
  const openDialog = async <T,>(load: () => Promise<T>, show: (value: T) => void) => {
    const owner = sessionOwnership.capture()
    const value = await load()
    owner.run(() => show(value))
  }
  const runCommand = async <T,>(input: {
    owner: ReturnType<ReturnType<typeof createSessionOwnership>["capture"]>
    prompt: T
    request: () => Promise<unknown>
    updatePrompt: (prompt: T) => void
    updateViewport: () => void
  }) => {
    await input.request()
    input.updatePrompt(input.prompt)
    input.owner.run(input.updateViewport)
  }

  const info = () => {
    const id = params.id
    if (!id) return
    return sync().session.get(id)
  }
  const hasReview = () => !!params.id
  const normalizeTab = (tab: string) => {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: actions.review,
    hasReview,
    fileBrowser: actions.fileBrowser,
  })
  const activeFileTab = tabState.activeFileTab
  const closableTab = () =>
    platform.platform === "web" && tabState.activeTab() === "review" && tabs().showReviewTab()
      ? "review"
      : tabState.closableTab()
  const shown = settings.visibility.fileTree

  const messages = () => {
    const id = params.id
    if (!id) return []
    return sync().data.message[id] ?? []
  }
  const userMessages = () =>
    (messages().filter((m) => m.role === "user") as UserMessage[]).toSorted((a, b) => a.time.created - b.time.created)
  const visibleUserMessages = () => {
    const revert = info()?.revert?.messageID
    if (!revert) return userMessages()
    if (platform.platform === "web") {
      const hidden = revertedMessageIDs(messages(), info()?.revert)
      return userMessages().filter((message) => !hidden.has(message.id))
    }
    return userMessages().filter((m) => m.id < revert)
  }
  const canRewind = () =>
    visibleUserMessages().length > 0 ||
    (platform.platform === "web" && !!params.id && sync().session.history.more(params.id))

  const showAllFiles = () => {
    if (layout.fileTree.tab() !== "changes") return
    layout.fileTree.setTab("all")
  }

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addSelectionToContext = (path: string, selection: FileSelection) => {
    const preview = selectionPreview(path, selection)
    prompt.context.add({ type: "file", path, selection, preview })
  }

  const canAddSelectionContext = () => {
    const tab = activeFileTab()
    if (!tab) return false
    const path = file.pathFromTab(tab)
    if (!path) return false
    return file.selectedLines(path) != null
  }

  const navigateMessageByOffset = actions.navigateMessageByOffset
  const setActiveMessage = actions.setActiveMessage
  const focusInput = actions.focusInput

  const sessionCommand = withCategory(language.t("command.category.session"))
  const fileCommand = withCategory(language.t("command.category.file"))
  const contextCommand = withCategory(language.t("command.category.context"))
  const viewCommand = withCategory(language.t("command.category.view"))
  const terminalCommand = withCategory(language.t("command.category.terminal"))
  const mcpCommand = withCategory(language.t("command.category.mcp"))
  const permissionsCommand = withCategory(language.t("command.category.permissions"))

  const isAutoAcceptActive = () => {
    const sessionID = params.id
    if (platform.platform === "web") return permission.mode(sessionID, sdk().directory) === "auto"
    if (sessionID) return permission.isAutoAccepting(sessionID, sdk().directory)
    return permission.isAutoAcceptingDirectory(sdk().directory)
  }
  const write = async (value: string) => {
    const body = typeof document === "undefined" ? undefined : document.body
    if (body) {
      const textarea = document.createElement("textarea")
      textarea.value = value
      textarea.setAttribute("readonly", "")
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      textarea.style.pointerEvents = "none"
      body.appendChild(textarea)
      textarea.select()
      const copied = document.execCommand("copy")
      body.removeChild(textarea)
      if (copied) return true
    }

    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    if (!clipboard?.writeText) return false
    return clipboard.writeText(value).then(
      () => true,
      () => false,
    )
  }

  const copyShare = async (url: string, existing: boolean) => {
    if (!(await write(url))) {
      showToast({
        title: language.t("toast.session.share.copyFailed.title"),
        variant: "error",
      })
      return
    }

    showToast({
      title: existing ? language.t("session.share.copy.copied") : language.t("toast.session.share.success.title"),
      description: language.t("toast.session.share.success.description"),
      variant: "success",
    })
  }

  const share = async () => {
    const sessionID = params.id
    if (!sessionID) return

    const existing = info()?.share?.url
    if (existing) {
      await copyShare(existing, true)
      return
    }

    const url = await sdk()
      .client.session.share({ sessionID })
      .then((res) => res.data?.share?.url)
      .catch(() => undefined)
    if (!url) {
      showToast({
        title: language.t("toast.session.share.failed.title"),
        description: language.t("toast.session.share.failed.description"),
        variant: "error",
      })
      return
    }

    await copyShare(url, false)
  }

  const unshare = async () => {
    const sessionID = params.id
    if (!sessionID) return

    await sdk()
      .client.session.unshare({ sessionID })
      .then(() =>
        showToast({
          title: language.t("toast.session.unshare.success.title"),
          description: language.t("toast.session.unshare.success.description"),
          variant: "success",
        }),
      )
      .catch(() =>
        showToast({
          title: language.t("toast.session.unshare.failed.title"),
          description: language.t("toast.session.unshare.failed.description"),
          variant: "error",
        }),
      )
  }

  const openFile = () => {
    void openDialog(
      () => import("@/components/dialog-select-file"),
      (x) => dialog.show(() => <x.DialogSelectFile onOpenFile={showAllFiles} />),
    )
  }

  const resumeSession = () => {
    void openDialog(
      () => import("@/components/dialog-command-palette-v2"),
      ({ DialogCommandPaletteV2 }) => dialog.show(() => <DialogCommandPaletteV2 sessionsOnly />),
    )
  }

  const closeTab = () => {
    const tab = closableTab()
    if (!tab) return
    if (tab.startsWith("terminal:")) {
      if (terminal.all().length === 1) view().terminal.close()
      void terminal.close(tab.slice("terminal:".length))
    }
    tabs().close(tab)
  }

  const addSelection = () => {
    const tab = activeFileTab()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (!path) return

    const range = file.selectedLines(path) as SelectedLineRange | null | undefined
    if (!range) {
      showToast({
        title: language.t("toast.context.noLineSelection.title"),
        description: language.t("toast.context.noLineSelection.description"),
      })
      return
    }

    addSelectionToContext(path, selectionFromLines(range))
  }

  const openTerminal = () => {
    if (terminal.all().length > 0) terminal.new()
    view().terminal.open()
  }

  const closeTerminal = () => {
    const id = terminal.active()
    if (!id) return
    const last = terminal.all().length === 1
    if (last) view().terminal.close()
    void terminal.close(id)
  }

  const chooseMcp = () => {
    const owner = sessionOwnership.capture()
    void openDialog(
      () => import("@/components/dialog-select-mcp"),
      (x) => dialog.show(() => <x.DialogSelectMcp current={platform.platform === "web" ? owner.current : undefined} />),
    )
  }

  const toggleAutoAccept = () => {
    const sessionID = params.id
    if (platform.platform === "web") {
      void permission
        .setMode(isAutoAcceptActive() ? "default" : "auto", sessionID, sdk().directory)
        .catch((error: unknown) => {
          showToast({
            title: language.t("permission.mode.saveFailed"),
            description: error instanceof Error ? error.message : language.t("common.requestFailed"),
          })
        })
      return
    }
    if (sessionID) permission.toggleAutoAccept(sessionID, sdk().directory)
    else permission.toggleAutoAcceptDirectory(sdk().directory)

    const active = sessionID
      ? permission.isAutoAccepting(sessionID, sdk().directory)
      : permission.isAutoAcceptingDirectory(sdk().directory)
    showToast({
      title: active
        ? language.t("toast.permissions.autoaccept.on.title")
        : language.t("toast.permissions.autoaccept.off.title"),
      description: active
        ? language.t("toast.permissions.autoaccept.on.description")
        : language.t("toast.permissions.autoaccept.off.description"),
    })
  }

  const loadHistory = async (sessionID: string, target = sync(), current = () => true) => {
    await target.session.sync(sessionID)
    while (current() && target.session.history.more(sessionID)) {
      if (target.session.history.loading(sessionID)) await new Promise((resolve) => setTimeout(resolve, 25))
      if (current() && !target.session.history.loading(sessionID)) await target.session.history.loadMore(sessionID)
    }
  }

  const exportConversation = async (filename = "") => {
    const sessionID = params.id
    if (!sessionID) return
    const target = sync()
    const owner = sessionOwnership.capture()
    const title = info()?.title ?? "conversation"
    await openDialog(
      () => import("@/components/dialog-web-export"),
      ({ DialogWebExport }) =>
        dialog.show(() => (
          <DialogWebExport
            filename={filename || title}
            current={owner.current}
            load={async () => {
              await loadHistory(sessionID, target, owner.current)
              if (!owner.current()) throw new Error(language.t("web.command.sessionChanged"))
              const messages = target.data.message[sessionID] ?? []
              const hidden = revertedMessageIDs(messages, target.session.get(sessionID)?.revert)
              return webSessionExport(
                messages
                  .filter((message) => !hidden.has(message.id))
                  .map((message) => ({
                    info: message,
                    parts: visibleRevertParts(
                      target.data.part[message.id] ?? [],
                      message.id,
                      target.session.get(sessionID)?.revert,
                    ),
                  })),
              )
            }}
          />
        )),
    )
  }

  const addDirectory = async (initial = "") => {
    const sessionID = params.id
    if (!sessionID) return
    const client = sdk()
    const host = server()
    const owner = sessionOwnership.capture()
    await openDialog(
      () => import("@/components/dialog-web-add-directory"),
      ({ DialogWebAddDirectory }) =>
        dialog.show(() => (
          <DialogWebAddDirectory
            sdk={client}
            server={host}
            initial={initial}
            current={owner.current}
            grant={async (directory) => {
              if (!owner.current()) throw new Error(language.t("web.command.sessionChanged"))
              await permission.addDirectory(sessionID, client.directory, directory)
            }}
          />
        )),
    )
  }

  const tag = async (initial = "") => {
    const sessionID = params.id
    if (!sessionID) return
    const client = sdk()
    const owner = sessionOwnership.capture()
    await openDialog(
      () => import("@/components/dialog-web-tag"),
      ({ DialogWebTag }) =>
        dialog.show(() => (
          <DialogWebTag sdk={client} sessionID={sessionID} current={owner.current} initial={initial} />
        )),
    )
  }

  const teams = async () => {
    const sessionID = params.id
    if (!sessionID) return
    const client = sdk()
    const target = serverSync()
    const owner = sessionOwnership.capture()
    await openDialog(
      () => import("@/components/dialog-teams"),
      ({ DialogTeams }) =>
        dialog.show(() => <DialogTeams sdk={client} sync={target} sessionID={sessionID} current={owner.current} />),
    )
  }

  const webRevert = async (messageID?: string, files = true) => {
    const sessionID = params.id
    if (!sessionID || reverting()) return
    const owner = sessionOwnership.capture()
    const client = sdk()
    const target = sync()
    const promptSession = prompt.capture()
    const previous = JSON.stringify(promptSession.current())
    const restored = messageID
      ? extractPromptFromParts(target.data.part[messageID] ?? [], { directory: client.directory })
      : undefined
    setReverting(true)
    await webSessionRuntime(client.client, client.scope)
      .revert({ sessionID, messageID, files })
      .then((revert) => {
        const current = target.session.get(sessionID)
        if (current) target.session.remember({ ...current, revert })
        if (JSON.stringify(promptSession.current()) === previous) {
          if (restored) promptSession.set(restored)
          if (!restored) promptSession.reset()
        }
        owner.run(() => {
          setActiveMessage(visibleUserMessages().at(-1))
          focusInput()
        })
      })
      .finally(() => {
        if (owner.current()) setReverting(false)
      })
  }

  const rewind = () => {
    const sessionID = params.id
    if (!sessionID) return
    const owner = sessionOwnership.capture()
    const target = sync()
    void openDialog(
      () => import("@/components/dialog-web-rewind"),
      ({ DialogWebRewind }) =>
        dialog.show(() => (
          <DialogWebRewind
            load={async () => {
              await loadHistory(sessionID, target)
              if (!owner.current()) return []
              const hidden = revertedMessageIDs(
                target.data.message[sessionID] ?? [],
                target.session.get(sessionID)?.revert,
              )
              return (target.data.message[sessionID] ?? [])
                .filter((message) => message.role === "user" && !hidden.has(message.id))
                .toSorted((a, b) => a.time.created - b.time.created)
                .flatMap((message) => {
                  const parts = target.data.part[message.id] ?? []
                  const text = parts
                    .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
                    .map((part) => (part.type === "text" ? part.text : ""))
                    .join("\n")
                  return text.trim() ? [{ id: message.id, text, created: message.time.created }] : []
                })
            }}
            restore={async (messageID) => {
              if (!owner.current()) return
              await webRevert(messageID, false)
            }}
          />
        )),
    )
  }

  const historyFailure = (error: unknown) =>
    showToast({
      title: language.t("common.requestFailed"),
      description: formatServerError(error, language.t),
      variant: "error",
    })

  const undo = async () => {
    const sessionID = params.id
    if (!sessionID) return
    if (platform.platform === "web") {
      const owner = sessionOwnership.capture()
      await loadHistory(sessionID)
      if (!owner.current()) return
      const message = visibleUserMessages().at(-1)
      if (message) await webRevert(message.id)
      return
    }
    const owner = sessionOwnership.capture()
    const client = sdk().client
    const directory = sdk().directory
    const promptSession = prompt.capture()
    const revert = info()?.revert?.messageID
    const messages = userMessages()
    const message = findLast(messages, (x) => !revert || x.id < revert)
    if (!message) return
    const parts = sync().data.part[message.id]

    if (sync().data.session_working(sessionID)) {
      await client.session.abort({ sessionID }).catch(() => {})
    }

    await runCommand({
      owner,
      prompt: promptSession,
      request: () => client.session.revert({ sessionID, messageID: message.id }),
      updatePrompt: (promptSession) => {
        if (parts) promptSession.set(extractPromptFromParts(parts, { directory }))
      },
      updateViewport: () => setActiveMessage(findLast(messages, (x) => x.id < message.id)),
    })
  }

  const redo = async () => {
    const sessionID = params.id
    if (!sessionID) return
    if (platform.platform === "web") {
      const owner = sessionOwnership.capture()
      await loadHistory(sessionID)
      if (!owner.current()) return
      const revert = info()?.revert
      if (revert)
        await webRevert(nextRevertedUser(userMessages(), revert, revert.messageID)?.id, revert.restoreFiles ?? true)
      return
    }
    const owner = sessionOwnership.capture()
    const client = sdk().client
    const messages = userMessages()
    const promptSession = prompt.capture()

    const revertMessageID = info()?.revert?.messageID
    if (!revertMessageID) return

    const next = messages.find((x) => x.id > revertMessageID)
    if (!next) {
      await runCommand({
        owner,
        prompt: promptSession,
        request: () => client.session.unrevert({ sessionID }),
        updatePrompt: (promptSession) => promptSession.reset(),
        updateViewport: () => setActiveMessage(findLast(messages, (x) => x.id >= revertMessageID)),
      })
      return
    }

    await runCommand({
      owner,
      prompt: promptSession,
      request: () => client.session.revert({ sessionID, messageID: next.id }),
      updatePrompt: () => undefined,
      updateViewport: () => setActiveMessage(findLast(messages, (x) => x.id < next.id)),
    })
  }

  const compact = async (customInstructions?: string) => {
    const sessionID = params.id
    if (!sessionID) return
    if (compaction.session === sessionID || sync().data.session_compaction?.[sessionID]?.status === "running") return
    const owner = sessionOwnership.capture()

    const model = local.model.current()
    if (!model) {
      showToast({
        title: language.t("toast.model.none.title"),
        description: language.t("toast.model.none.description"),
      })
      return
    }

    if (platform.platform === "web") {
      const target = sync()
      const requestID = Identifier.ascending("message")
      setCompaction("session", sessionID)
      await webSessionRuntime(sdk().client, sdk().scope).compact({
        sessionID,
        requestID,
        model: { providerID: model.provider.id, modelID: model.id },
        variant: local.model.variant.current(),
        customInstructions: customInstructions?.trim() || undefined,
      }).then(async () => {
        if (target.data.session_compaction?.[sessionID]?.status === "running")
          await target.session.sync(sessionID, { force: true })
      }).catch((error: unknown) => {
        const message = formatServerError(error, language.t, language.t("common.requestFailed"))
        const active = target.data.session_compaction?.[sessionID]
        if (active?.status === "interrupted" && active.requestID === requestID) return
        if (active?.status === "running" && active.requestID === requestID)
          target.set("session_compaction", sessionID, { ...active, status: "failed", error: message })
        if (!owner.current()) return
        const insufficient = message.includes("Not enough messages to compact.")
        showToast({
          title: insufficient ? language.t("command.session.compact") : language.t("common.requestFailed"),
          description: insufficient ? language.t("web.compaction.notEnough") : message,
          ...(insufficient ? {} : { variant: "error" as const }),
        })
      }).finally(() => {
        if (compaction.session === sessionID) setCompaction("session", undefined)
      })
      return
    }
    await sdk().client.session.summarize({
      sessionID,
      modelID: model.id,
      providerID: model.provider.id,
    })
  }

  const fork = () => {
    void openDialog(
      () => import("@/components/dialog-fork"),
      (x) => dialog.show(() => <x.DialogFork />),
    )
  }

  const shareCmds = () => {
    if (sync().data.config.share === "disabled") return []
    return [
      sessionCommand({
        id: "session.share",
        title: info()?.share?.url ? language.t("session.share.copy.copyLink") : language.t("command.session.share"),
        description: info()?.share?.url
          ? language.t("toast.session.share.success.description")
          : language.t("command.session.share.description"),
        slash: "share",
        disabled: !params.id,
        onSelect: share,
      }),
      sessionCommand({
        id: "session.unshare",
        title: language.t("command.session.unshare"),
        description: language.t("command.session.unshare.description"),
        slash: "unshare",
        disabled: !params.id || !info()?.share?.url,
        onSelect: unshare,
      }),
    ]
  }

  const sessionCmds = () => [
    ...(platform.platform === "web"
      ? [
          sessionCommand({
            id: "session.tag",
            title: language.t("web.tag.command"),
            slash: "tag",
            disabled: !params.id,
            onSelect: () => {
              void tag().catch(historyFailure)
            },
            onSlash: tag,
          }),
          sessionCommand({
            id: "session.teams",
            title: language.t("web.teams.command"),
            slash: "teams",
            disabled: !params.id,
            onSelect: () => {
              void teams().catch(historyFailure)
            },
            onSlash: teams,
          }),
          sessionCommand({
            id: "session.export",
            title: language.t("web.export.title"),
            slash: "export",
            disabled: !params.id,
            onSelect: () => {
              void exportConversation().catch(historyFailure)
            },
            onSlash: exportConversation,
          }),
          sessionCommand({
            id: "session.addDirectory",
            title: language.t("web.addDirectory.title"),
            slash: "add-dir",
            disabled: !params.id,
            onSelect: () => {
              void addDirectory().catch(historyFailure)
            },
            onSlash: addDirectory,
          }),
        ]
      : []),
    ...(platform.platform === "web"
      ? ["clear", "reset"].map((slash) =>
          sessionCommand({
            id: `session.new.${slash}`,
            title: language.t("command.session.new"),
            slash,
            onSelect: (source) => command.trigger("session.new", source),
          }),
        )
      : []),
    ...(platform.platform === "web"
      ? ["resume", "sessions", "continue"].map((slash) =>
          sessionCommand({
            id: `session.resume.${slash}`,
            title: language.t("home.sessions.search.placeholder"),
            slash,
            onSelect: resumeSession,
          }),
        )
      : []),
    sessionCommand({
      id: "session.new",
      title: language.t("command.session.new"),
      keybind: "mod+shift+s",
      slash: "new",
      onSelect: (source) => {
        if (settings.general.newLayoutDesigns()) {
          command.trigger("tab.new", source)
          return
        }
        navigate(`/${params.dir}/session`)
      },
    }),
    sessionCommand({
      id: "session.undo",
      title: language.t("command.session.undo"),
      description: language.t("command.session.undo.description"),
      slash: "undo",
      disabled: !params.id || reverting() || !canRewind(),
      onSelect: () => {
        void undo().catch(historyFailure)
      },
    }),
    sessionCommand({
      id: "session.redo",
      title: language.t("command.session.redo"),
      description: language.t("command.session.redo.description"),
      slash: "redo",
      disabled: !params.id || reverting() || !info()?.revert?.messageID,
      onSelect: () => {
        void redo().catch(historyFailure)
      },
    }),
    ...(platform.platform === "web"
      ? [
          sessionCommand({
            id: "session.rewind",
            title: language.t("web.rewind.title"),
            slash: "rewind",
            disabled: !params.id || reverting() || !canRewind(),
            onSelect: rewind,
          }),
        ]
      : []),
    sessionCommand({
      id: "session.compact",
      title: language.t("command.session.compact"),
      description: language.t("command.session.compact.description"),
      slash: "compact",
      disabled: !params.id || visibleUserMessages().length === 0,
      onSelect: () => { void compact().catch(historyFailure) },
      ...(platform.platform === "web" ? { onSlash: (args: string) => { void compact(args).catch(historyFailure) } } : {}),
    }),
    sessionCommand({
      id: "session.fork",
      title: language.t("command.session.fork"),
      description: language.t("command.session.fork.description"),
      // Web /fork is the CLI AgentView background copy. Keep this message picker separately addressable.
      slash: platform.platform === "web" ? undefined : "fork",
      disabled: !params.id || visibleUserMessages().length === 0,
      onSelect: fork,
    }),
  ]

  const fileCmds = () => {
    const tab = closableTab()
    return [
      fileCommand({
        id: "file.open",
        title: language.t("command.file.open"),
        description: language.t("palette.search.placeholder"),
        keybind: "mod+k,mod+p",
        slash: "open",
        onSelect: openFile,
      }),
      tab &&
        fileCommand({
          id: "tab.close",
          title: language.t("command.tab.close"),
          keybind: "mod+w",
          onSelect: closeTab,
        }),
    ].filter((v) => !!v)
  }

  const contextCmds = () => [
    contextCommand({
      id: "context.addSelection",
      title: language.t("command.context.addSelection"),
      description: language.t("command.context.addSelection.description"),
      keybind: "mod+shift+l",
      disabled: !canAddSelectionContext(),
      onSelect: addSelection,
    }),
  ]

  const viewCmds = () => [
    viewCommand({
      id: "terminal.toggle",
      title: language.t("command.terminal.toggle"),
      keybind: "ctrl+`",
      slash: "terminal",
      onSelect: () => {
        if (!actions.workbenchTerminals?.()) return view().terminal.toggle()
        if (view().reviewPanel.opened() && tabs().active()?.startsWith("terminal:")) {
          const next = tabs().all().find((tab) => !tab.startsWith("terminal:")) ?? (tabs().showReviewTab() ? "review" : undefined)
          if (next) tabs().setActive(next)
          else view().reviewPanel.close()
          view().terminal.close()
          return
        }
        view().reviewPanel.open()
        view().terminal.open()
        const id = terminal.active()
        if (id) tabs().open(`terminal:${id}`)
      },
    }),
    viewCommand({
      id: "review.toggle",
      title: language.t("command.review.toggle"),
      keybind: "mod+shift+r",
      onSelect: () => view().reviewPanel.toggle(),
    }),
    ...(shown()
      ? [
          viewCommand({
            id: "fileTree.toggle",
            title: language.t("command.fileTree.toggle"),
            keybind: "mod+\\",
            onSelect: () => layout.fileTree.toggle(),
          }),
        ]
      : []),
    viewCommand({
      id: "input.focus",
      title: language.t("command.input.focus"),
      keybind: "ctrl+l",
      onSelect: focusInput,
    }),
  ]

  const terminalCmds = () => [
    terminalCommand({
      id: "terminal.close",
      title: language.t("terminal.close"),
      keybind: "mod+w",
      hidden: true,
      when: (event) => event.target instanceof Element && !!event.target.closest('[data-component="terminal"]'),
      onSelect: closeTerminal,
    }),
    terminalCommand({
      id: "terminal.new",
      title: language.t("command.terminal.new"),
      description: language.t("command.terminal.new.description"),
      keybind: "ctrl+alt+t",
      onSelect: openTerminal,
    }),
  ]

  const messageCmds = () => [
    sessionCommand({
      id: "message.previous",
      title: language.t("command.message.previous"),
      description: language.t("command.message.previous.description"),
      keybind: "mod+alt+[",
      disabled: !params.id,
      onSelect: () => navigateMessageByOffset(-1),
    }),
    sessionCommand({
      id: "message.next",
      title: language.t("command.message.next"),
      description: language.t("command.message.next.description"),
      keybind: "mod+alt+]",
      disabled: !params.id,
      onSelect: () => navigateMessageByOffset(1),
    }),
  ]

  const mcpCmds = () => [
    mcpCommand({
      id: "mcp.toggle",
      title: language.t("command.mcp.toggle"),
      description: language.t("command.mcp.toggle.description"),
      keybind: "mod+;",
      slash: "mcp",
      onSelect: chooseMcp,
    }),
  ]

  const permissionsCmds = () => [
    permissionsCommand({
      id: "permissions.autoaccept",
      title: isAutoAcceptActive()
        ? language.t("command.permissions.autoaccept.disable")
        : language.t("command.permissions.autoaccept.enable"),
      keybind: "mod+shift+a",
      disabled:
        permission.saving(params.id, sdk().directory) ||
        info()?.metadata?.staticWorkflow !== undefined ||
        info()?.metadata?.dynamicWorkflow !== undefined,
      onSelect: toggleAutoAccept,
    }),
  ]

  command.register("session", () =>
    [
      ...(platform.platform === "web"
        ? [
            sessionCommand({
              id: "web.agents.manager",
              title: language.t("web.agents.manager.title"),
              description: language.t("web.agents.manager.command"),
              slash: "agents",
              onSelect: () =>
                void openDialog(
                  () => import("@/components/dialog-web-agent-manager"),
                  (mod) => dialog.show(() => <mod.DialogWebAgentManager />),
                ),
            }),
          ]
        : []),
      ...sessionCmds(),
      ...shareCmds(),
      ...fileCmds(),
      ...contextCmds(),
      ...viewCmds(),
      ...terminalCmds(),
      ...messageCmds(),
      ...mcpCmds(),
      ...permissionsCmds(),
    ].filter(
      (option) =>
        directoryReady() ||
        option.id === "session.new" ||
        option.id.startsWith("session.resume.") ||
        option.id.startsWith("message.") ||
        ["session.export", "session.share", "session.unshare", "session.tag", "terminal.close"].includes(option.id),
    ),
  )
}
