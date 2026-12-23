import type { Message, Session } from "@stodex-ai/sdk/v2/client"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { webDirectoryStatus } from "@/utils/web-directory-status"
import { Binary } from "@stodex-ai/core/util/binary"
import { useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { batch, createComponent, onCleanup, type Accessor } from "solid-js"
import { useTabs } from "@/context/tabs"
import { useServerSync, type ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { isWebInterface, usePlatform } from "@/context/platform"
import {
  createTabPromptState,
  type ContextItem,
  type ImageAttachmentPart,
  type Prompt,
  type usePrompt,
} from "@/context/prompt"
import { useSDK, type DirectorySDK } from "@/context/sdk"
import { useSync, type DirectorySync } from "@/context/sync"
import { Identifier } from "@/utils/id"
import { parseWebLocalCommand } from "@stodex-ai/schema/web-local-command"
import { buildContinuationPrompt } from "@stodex-ai/schema/goal-prompts"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { DialogGoalReplace } from "@/components/dialog-goal-replace"
import { useQueryClient } from "@tanstack/solid-query"
import { branchWebSession, forkWebSession, parseWebSessionCopy } from "@/utils/web-session-copy"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { buildRequestParts } from "./build-request-parts"
import { setCursorPosition } from "./editor-dom"
import { formatServerError } from "@/utils/server-errors"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"
import { createPromptSubmissionState } from "./submission-state"
import {
  prepareWebPrompt,
  transferWebSessionInput,
  WebPromptUnconfirmedError,
  type WebPromptReceipt,
  webSessionRuntime,
} from "@/utils/web-session-runtime"
import { permissionModeSystemPrompt } from "@/utils/web-permission-prompts"
import { webSubtaskPrompt } from "@/utils/web-subtask"
import { useGlobal } from "@/context/global"
import { useServerSDK } from "@/context/server-sdk"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const pending = new Map<string, PendingPrompt>()
const admitting = new WeakSet<ReturnType<ReturnType<typeof usePrompt>["capture"]>>()

export type FollowupDraft = {
  sessionID: string
  sessionDirectory: string
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  agent: string
  model: { providerID: string; modelID: string }
  variant?: string
}

export type StageSteer = (item: FollowupDraft & { id: string }) => {
  onAdmitted: (receipt: WebPromptReceipt) => void
  onCursor: (seq: number) => void
  done: VoidFunction
}

type FollowupSendInput = {
  client: DirectorySDK["client"]
  serverSync: ServerSync
  sync: DirectorySync
  draft: FollowupDraft
  messageID?: string
  optimisticBusy?: boolean
  web?: {
    scope: ServerScope
    system?: string
    delivery?: "steer" | "queue"
    connect?: () => Promise<{ client: DirectorySDK["client"]; serverSync: ServerSync; scope: ServerScope }>
  }
  before?: () => Promise<boolean> | boolean
  onAdmitted?: (receipt: WebPromptReceipt) => void
  onCursor?: (seq: number) => void
}

const draftText = (prompt: Prompt) => prompt.map((part) => ("content" in part ? part.content : "")).join("")

const draftImages = (prompt: Prompt) => prompt.filter((part): part is ImageAttachmentPart => part.type === "image")

export function prepareFollowup(draft: FollowupDraft, messageID: string) {
  const message = {
    id: messageID,
    sessionID: draft.sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: draft.agent,
    model: { ...draft.model, variant: draft.variant },
  } satisfies Message
  return {
    message,
    ...buildRequestParts({
      prompt: draft.prompt,
      context: draft.context,
      images: draftImages(draft.prompt),
      text: draftText(draft.prompt),
      sessionID: draft.sessionID,
      messageID,
      sessionDirectory: draft.sessionDirectory,
    }),
  }
}

export class WebPromptSavedError extends Error {
  constructor(cause: unknown) {
    super("Your message was saved, but connecting to its session failed. Reopen the session to continue.", { cause })
  }
}

export async function sendFollowupDraft(input: FollowupSendInput) {
  let destination = {
    client: input.client,
    serverSync: input.serverSync,
    scope: input.web?.scope,
    optimistic: input.sync.session.optimistic,
  }
  const text = draftText(input.draft.prompt)
  const subtask = input.web ? text.trim().match(/^\/subtask(?:\s+([\s\S]*))?$/i) : undefined
  if (subtask && !subtask[1]?.trim()) throw new Error("Usage: /subtask <task>")
  const setBusy = () => {
    if (!input.optimisticBusy) return
    destination.serverSync.session.set("session_status", input.draft.sessionID, { type: "busy" })
  }

  const setIdle = () => {
    if (!input.optimisticBusy) return
    destination.serverSync.session.set("session_status", input.draft.sessionID, { type: "idle" })
  }

  const wait = async () => {
    const ok = await input.before?.()
    if (ok === false) return false
    return true
  }

  const [head, ...tail] = text.split(" ")
  const cmd = head?.startsWith("/") ? head.slice(1) : undefined
  if (!subtask && cmd && input.sync.data.command.find((item) => item.name === cmd)) {
    setBusy()
    try {
      if (!(await wait())) {
        setIdle()
        return false
      }

      const command = {
        sessionID: input.draft.sessionID,
        command: cmd,
        arguments: tail.join(" "),
        agent: input.draft.agent,
        model: input.draft.model,
        variant: input.draft.variant,
        parts: draftImages(input.draft.prompt).map((attachment) => ({
          id: Identifier.ascending("part"),
          type: "file" as const,
          mime: attachment.mime,
          url: attachment.dataUrl,
          filename: attachment.filename,
        })),
      }
      if (input.web) {
        const connected = await input.web.connect?.()
        if (connected) {
          setIdle()
          destination = { ...connected, optimistic: connected.serverSync.session.optimistic }
          setBusy()
        }
        return await webSessionRuntime(destination.client, destination.scope!).command({
          ...command,
          id: input.messageID ?? Identifier.ascending("message"),
        })
      }
      await input.client.session.command({
        ...command,
        model: `${command.model.providerID}/${command.model.modelID}`,
      })
      return true
    } catch (err) {
      setIdle()
      throw err
    }
  }

  const messageID = input.messageID ?? Identifier.ascending("message")
  const { message, requestParts, optimisticParts } = prepareFollowup(input.draft, messageID)

  const add = () => {
    // A live steer is already visible in the timeline, without taking ownership
    // of the running reply or its file changes.
    if (input.web && !input.optimisticBusy) return
    destination.optimistic.add({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      message,
      parts: optimisticParts,
    })
  }

  const remove = () => {
    destination.optimistic.remove({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      messageID,
    })
    if (destination.serverSync !== input.serverSync) {
      input.sync.session.optimistic.remove({
        directory: input.draft.sessionDirectory,
        sessionID: input.draft.sessionID,
        messageID,
      })
      if (input.optimisticBusy) input.serverSync.session.set("session_status", input.draft.sessionID, { type: "idle" })
    }
  }

  batch(() => {
    setBusy()
    add()
  })

  try {
    if (!(await wait())) {
      batch(() => {
        setIdle()
        remove()
      })
      return false
    }

    if (input.web) {
      const sourceRuntime = webSessionRuntime(destination.client, destination.scope!)
      const stops = sourceRuntime.stopped(input.draft.sessionID)
      const submission = {
        sessionID: input.draft.sessionID,
        id: messageID,
        agent: input.draft.agent,
        model: input.draft.model,
        variant: input.draft.variant,
        prompt: async () => {
          const prompt = await prepareWebPrompt(destination.client, requestParts, input.web?.system)
          return subtask ? { ...prompt, ...webSubtaskPrompt(subtask[1]!.trim()) } : prompt
        },
        delivery: input.web.delivery,
        steerActive: !input.optimisticBusy && !input.web.connect && input.web.delivery !== "queue",
        onAdmitted: input.onAdmitted,
        onCursor: input.onCursor,
      }
      const saved = input.web.connect ? await sourceRuntime.submit(submission) : undefined
      if (saved === false) {
        batch(() => {
          setIdle()
          remove()
        })
        return false
      }
      const connected = await input.web.connect?.().catch((error: unknown) => {
        if (saved) throw new WebPromptSavedError(error)
        throw error
      })
      if (saved && sourceRuntime.stopped(input.draft.sessionID) !== stops) return false
      if (connected && saved)
        transferWebSessionInput(input.web.scope, connected.scope, input.draft.sessionID, messageID)
      if (connected && connected.serverSync !== destination.serverSync) {
        batch(() => {
          // Keep the source projection visible until the router has committed
          // its replacement. Both stores reconcile the same durable message ID.
          destination = { ...connected, optimistic: connected.serverSync.session.optimistic }
          add()
          setBusy()
        })
      }
      const admitted = saved ?? (await webSessionRuntime(destination.client, destination.scope!).prompt(submission))
      if (!admitted) {
        batch(() => {
          setIdle()
          remove()
        })
      }
      if (admitted && input.optimisticBusy && destination.serverSync !== input.serverSync) {
        input.serverSync.session.set("session_status", input.draft.sessionID, { type: "idle" })
      }
      return admitted
    }
    await input.client.session.promptAsync({
      sessionID: input.draft.sessionID,
      agent: input.draft.agent,
      model: input.draft.model,
      messageID,
      parts: requestParts,
      variant: input.draft.variant,
    })
    return true
  } catch (err) {
    if (err instanceof WebPromptSavedError || err instanceof WebPromptUnconfirmedError) throw err
    batch(() => {
      setIdle()
      remove()
    })
    throw err
  }
}

type PromptSubmitInput = {
  prompt: ReturnType<typeof usePrompt>
  info: Accessor<{ id: string } | undefined>
  imageAttachments: Accessor<ImageAttachmentPart[]>
  commentCount: Accessor<number>
  autoAccept: Accessor<boolean>
  mode: Accessor<"normal" | "shell">
  working: Accessor<boolean>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  promptLength: (prompt: Prompt) => number
  addToHistory: (prompt: Prompt, mode: "normal" | "shell") => void
  resetHistoryNavigation: () => void
  setMode: (mode: "normal" | "shell") => void
  setPopover: (popover: "at" | "slash" | null) => void
  newSessionWorktree?: Accessor<string | undefined>
  onNewSessionWorktreeReset?: () => void
  shouldQueue?: Accessor<boolean>
  onQueue?: (draft: FollowupDraft) => void
  stageSteer?: StageSteer
  onAbort?: () => void
  onSubmit?: () => void
}

export function createPromptSubmit(input: PromptSubmitInput) {
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const navigate = useNavigate()
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const local = useLocal()
  const permission = usePermission()
  const platform = usePlatform()
  const global = isWebInterface(platform) ? useGlobal() : undefined
  const serverSDK = isWebInterface(platform) ? useServerSDK() : undefined
  const dialog = isWebInterface(platform) ? useDialog() : undefined
  const queryClient = isWebInterface(platform) ? useQueryClient() : undefined
  const prompt = input.prompt
  const layout = useLayout()
  const language = useLanguage()
  const params = useParams()
  const [search] = useSearchParams<{ draftId?: string }>()
  const tabs = useTabs()
  const pendingKey = (sessionID: string) => ScopedKey.from(sdk().scope, sessionID)

  const errorMessage = (err: unknown) => {
    return formatServerError(err, language.t, language.t("common.requestFailed"))
  }

  let interruption = 0
  const abort = async () => {
    interruption++
    // A promoted draft keeps its composer while the router catches up.
    // The displayed session is already available through the composer controls.
    const sessionID = input.info()?.id ?? params.id
    if (!sessionID) return Promise.resolve()

    serverSync().session.set("todo", sessionID, [])

    input.onAbort?.()

    const key = pendingKey(sessionID)
    const queued = pending.get(key)
    if (queued) {
      queued.abort.abort()
      queued.cleanup()
      pending.delete(key)
      return Promise.resolve()
    }
    if (isWebInterface(platform)) {
      return webSessionRuntime(sdk().client, sdk().scope)
        .interrupt(sessionID)
        .catch((error: unknown) => {
          showToast({ title: language.t("common.requestFailed"), description: errorMessage(error), variant: "error" })
        })
    }
    return sdk()
      .client.session.abort({
        sessionID,
      })
      .catch(() => {})
  }

  const clearContext = (target: ReturnType<ReturnType<typeof usePrompt>["capture"]>) => {
    for (const item of target.context.items()) {
      target.context.remove(item.key)
    }
  }

  const seed = (server: ServerSync, dir: string, info: Session) => {
    server.session.remember(info)
    const [, setStore] = server.child(dir)
    setStore("session", (list: Session[]) => {
      const result = Binary.search(list, info.id, (item) => item.id)
      const next = [...list]
      if (result.found) {
        next[result.index] = info
        return next
      }
      next.splice(result.index, 0, info)
      return next
    })
  }

  const handleSubmit = async (event: Event) => {
    event.preventDefault()

    const target = prompt.capture()
    const submittedBeforeInterruption = interruption
    const currentSDK = sdk()
    const currentServerSDK = serverSDK?.()
    const currentSync = sync()
    const currentServerSync = serverSync()
    const initialSession = input.info()
    const draftTab = search.draftId ? { ...tabs.draft(search.draftId) } : undefined
    const submission = createPromptSubmissionState({
      target,
      prompt: target.current(),
      context: target.context.items().slice(),
    })
    const currentPrompt = submission.prompt
    const context = submission.context
    const text = currentPrompt.map((part) => ("content" in part ? part.content : "")).join("")
    const images = input.imageAttachments().slice()
    const mode = input.mode()
    if (
      isWebInterface(platform) &&
      mode === "normal" &&
      !initialSession &&
      /^\/(export|add-dir|teams|tag)(?:\s|$)/i.test(text.trim())
    ) {
      showToast({ title: language.t("common.requestFailed"), description: language.t("web.command.sessionRequired") })
      return
    }
    const subtask =
      isWebInterface(platform) && mode === "normal" ? text.trim().match(/^\/subtask(?:\s+([\s\S]*))?$/i) : undefined
    if (subtask && !subtask[1]?.trim()) {
      showToast({ title: language.t("common.requestFailed"), description: "Usage: /subtask <task>" })
      return
    }
    const localCommand = isWebInterface(platform) && mode === "normal" ? parseWebLocalCommand(text) : undefined
    const localOutput =
      localCommand && ["skills", "skill", "doctor", "reload-plugins", "cost"].includes(localCommand.name)
    const sessionCopy = isWebInterface(platform) && mode === "normal" ? parseWebSessionCopy(text) : undefined
    if (sessionCopy && !initialSession) {
      showToast({
        title: language.t("common.requestFailed"),
        description: "Start a conversation before forking or branching.",
      })
      return
    }

    if (text.trim().length === 0 && images.length === 0 && input.commentCount() === 0) {
      if (input.working()) void abort()
      return
    }

    const pendingModel =
      isWebInterface(platform) && initialSession && !localOutput
        ? webSessionRuntime(currentSDK.client, currentSDK.scope).waitForModel(initialSession.id)
        : undefined
    if (pendingModel) {
      const selected = await pendingModel.then(
        () => true,
        (err: unknown) => {
          showToast({ title: language.t("common.requestFailed"), description: errorMessage(err), variant: "error" })
          return false
        },
      )
      if (
        !selected ||
        disposed ||
        interruption !== submittedBeforeInterruption ||
        !submission.current(prompt.capture())
      )
        return
    }
    const currentModel = local.model.current()
    const currentAgent = local.agent.current()
    const variant = local.model.variant.current()
    if (!localOutput && (!currentModel || !currentAgent)) {
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }

    const projectDirectory = currentSDK.directory
    const isNewSession = !initialSession && !params.id
    const shouldAutoAccept = !isWebInterface(platform) && isNewSession && input.autoAccept()
    const permissionSettings = isWebInterface(platform) ? permission.creation(currentSDK.directory) : undefined
    const worktreeSelection = input.newSessionWorktree?.() || "main"

    if (isWebInterface(platform) && initialSession) {
      const saved = await permission.waitForMode(initialSession.id, projectDirectory).then(
        () => true,
        (error) => {
          showToast({ title: language.t("permission.mode.saveFailed"), description: errorMessage(error) })
          return false
        },
      )
      // A delayed mode save must not submit into a different conversation or erase a newer draft.
      if (!saved || disposed || interruption !== submittedBeforeInterruption ||
          !submission.current(prompt.capture()) || target.current() !== currentPrompt) return
    }
    const system = isWebInterface(platform)
      ? permissionModeSystemPrompt(permission.mode(initialSession?.id, projectDirectory))
      : undefined

    input.addToHistory(currentPrompt, mode)
    input.resetHistoryNavigation()

    let sessionDirectory = projectDirectory
    let client = currentSDK.client

    if (isNewSession) {
      if (worktreeSelection === "create") {
        const createdWorktree = await client.worktree
          .create({ directory: projectDirectory })
          .then((x) => x.data)
          .catch((err) => {
            showToast({
              title: language.t("prompt.toast.worktreeCreateFailed.title"),
              description: errorMessage(err),
            })
            return undefined
          })

        if (!createdWorktree?.directory) {
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: language.t("common.requestFailed"),
          })
          return
        }
        WorktreeState.pending(currentSDK.scope, createdWorktree.directory)
        sessionDirectory = createdWorktree.directory
      }

      if (worktreeSelection !== "main" && worktreeSelection !== "create") {
        sessionDirectory = worktreeSelection
      }

      if (sessionDirectory !== projectDirectory) {
        client = currentSDK.createClient({
          directory: sessionDirectory,
          throwOnError: true,
        })
        currentServerSync.child(sessionDirectory)
      }

      if (submission.current(prompt.capture())) input.onNewSessionWorktreeReset?.()
    }

    let session = initialSession
    if (!session && isNewSession) {
      const created = await client.session
        .create(
          isWebInterface(platform)
            ? { ...permissionSettings, metadata: { ...permissionSettings?.metadata, webSession: true } }
            : permissionSettings,
        )
        .then((x) => x.data ?? undefined)
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.sessionCreateFailed.title"),
            description: errorMessage(err),
          })
          return undefined
        })
      if (created) {
        seed(currentServerSync, sessionDirectory, created)
        session = created
        if (shouldAutoAccept) permission.enableAutoAccept(session.id, sessionDirectory)
        const active = submission.current(prompt.capture())
        if (active) {
          local.session.promote(sessionDirectory, session.id)
          layout.handoff.setTabs(base64Encode(sessionDirectory), session.id)
        }
        if (draftTab) {
          const tab = { type: "session" as const, server: draftTab.server, sessionId: session.id }
          submission.retarget(
            createTabPromptState(tabs, tab, currentSDK.scope, {
              dir: base64Encode(sessionDirectory),
              id: session.id,
            }).capture(),
          )
          tabs.promoteDraft(draftTab.draftID, { server: tab.server, sessionId: tab.sessionId })
        }
        if (!draftTab && active) {
          submission.retarget(prompt.capture({ dir: base64Encode(sessionDirectory), id: session.id }))
          navigate(`/${base64Encode(sessionDirectory)}/session/${session.id}`)
        }
      }
    }
    if (!session) {
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: language.t("prompt.toast.promptSendFailed.description"),
      })
      return
    }

    const clearInput = () => {
      const active = submission.current(prompt.capture())
      submission.clear()
      if (!active) return
      input.setMode("normal")
      input.setPopover(null)
    }

    const restoreInput = () => {
      const restored = submission.restore()
      if (!restored) return false
      restored.target.set(restored.prompt, input.promptLength(restored.prompt))
      if (!submission.current(prompt.capture())) return true
      input.setMode(mode)
      input.setPopover(null)
      requestAnimationFrame(() => {
        if (!submission.current(prompt.capture())) return
        const editor = input.editor()
        if (!editor) return
        editor.focus()
        setCursorPosition(editor, input.promptLength(currentPrompt))
        input.queueScroll()
      })
      return true
    }

    const refreshPlugins = async () => {
      if (localCommand?.name !== "reload-plugins") return
      const [commands, agents] = await Promise.all([client.command.list({}), client.app.agents({})])
      currentSync.set("command", commands.data ?? [])
      currentSync.set("agent", agents.data ?? [])
    }

    // Local inspection commands must remain usable while the model catalog is loading.
    if (localOutput && localCommand) {
      if (submission.current(prompt.capture())) input.onSubmit?.()
      clearInput()
      webSessionRuntime(client, currentSDK.scope)
        .open(session.id)
        .then(async () => {
          await client.session.command(
            {
              sessionID: session.id,
              command: localCommand.name,
              arguments: localCommand.arguments,
              runtime: "v2",
            },
            { throwOnError: true },
          )
          // Local commands persist synthetic messages without opening a model
          // turn. They need no idle event or agent/plugin refresh to be visible.
          void currentServerSync.session.sync(session.id, { force: true }).catch((error: unknown) => {
            if (!submission.current(prompt.capture())) return
            showToast({
              title: language.t("common.requestFailed"),
              description: formatServerError(error, language.t),
              variant: "error",
            })
          })
        })
        .then(refreshPlugins)
        .catch((err: unknown) => {
          showToast({
            title: language.t("prompt.toast.commandSendFailed.title"),
            description: formatServerError(err, language.t, language.t("common.requestFailed")),
          })
          restoreInput()
        })
      return
    }

    if (!currentModel || !currentAgent) return
    const model = {
      modelID: currentModel.id,
      providerID: currentModel.provider.id,
    }
    const permissionMode = isWebInterface(platform) ? permission.mode(initialSession?.id, projectDirectory) : undefined
    const agent =
      permissionMode === "plan" && local.agent.list().some((item) => item.name === "plan")
        ? "plan"
        : permissionMode &&
            permissionMode !== "plan" &&
            currentAgent.name === "plan" &&
            currentSync.session.get(session.id)?.agent === "general"
          ? "general"
          : currentAgent.name
    const draft: FollowupDraft = {
      sessionID: session.id,
      sessionDirectory,
      prompt: currentPrompt,
      context,
      agent,
      model,
      variant,
    }

    if (!localCommand && !sessionCopy && !isNewSession && mode === "normal" && input.shouldQueue?.()) {
      input.onQueue?.(draft)
      clearContext(submission.target())
      clearInput()
      return
    }

    if (submission.current(prompt.capture())) input.onSubmit?.()

    if (mode === "shell") {
      clearInput()
      const shell = { sessionID: session.id, agent, model, command: text }
      const request = isWebInterface(platform)
        ? webSessionRuntime(client, currentSDK.scope).shell({ ...shell, id: Identifier.ascending("message") })
        : client.session.shell(shell)
      request.catch((err) => {
        showToast({
          title: language.t("prompt.toast.shellSendFailed.title"),
          description: errorMessage(err),
        })
        restoreInput()
      })
      return
    }

    if ((!subtask && text.startsWith("/")) || localCommand || sessionCopy) {
      const [cmdName, ...args] = text.trim().split(/\s+/)
      const commandName = sessionCopy?.name ?? localCommand?.name ?? cmdName.slice(1)
      const customCommand = currentSync.data.command.find((c) => c.name === commandName)
      if (customCommand || localCommand || sessionCopy) {
        clearInput()
        if (sessionCopy) {
          const copy = async () => {
            if (sessionCopy.name === "fork") {
              const result = await forkWebSession(client, currentSDK.scope, session.id, sessionCopy.arguments)
              await queryClient!.invalidateQueries({ queryKey: [currentSDK.scope, "web-agent-view"] })
              showToast({
                title: "Created independent background copy",
                description: `${result.title} (${result.sessionID})`,
                actions: [
                  {
                    label: "Open conversation",
                    onClick: () => navigate(`/${base64Encode(result.directory)}/session/${result.sessionID}`),
                  },
                ],
              })
              return
            }
            const result = await branchWebSession(
              client,
              session.id,
              currentSync.session.get(session.id)?.title,
              sessionCopy.arguments,
            )
            seed(currentServerSync, result.directory, result)
            await currentServerSync.session.sync(result.id, { force: true, messageLimit: 200 })
            if (!disposed && params.id === session.id)
              navigate(`/${base64Encode(result.directory)}/session/${result.id}`)
          }
          copy().catch((err: unknown) => {
            showToast({
              title: language.t("prompt.toast.commandSendFailed.title"),
              description: formatServerError(err, language.t, language.t("common.requestFailed")),
            })
            restoreInput()
          })
          return
        }
        const command = {
          sessionID: session.id,
          command: commandName,
          arguments: localCommand?.arguments ?? args.join(" "),
          agent,
          model,
          variant,
          parts: images.map((attachment) => ({
            id: Identifier.ascending("part"),
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.dataUrl,
            filename: attachment.filename,
          })),
        }
        const goal = async (replace?: number): Promise<void> => {
          const result = (
            await client.session.goalCommand(
              {
                sessionID: session.id,
                arguments: command.arguments,
                replace,
                recordCommand: true,
              },
              { throwOnError: true },
            )
          ).data!
          if (result.needsConfirmation && result.goal) {
            const current = result.goal
            const confirmed = await new Promise<boolean>((resolve) => {
              dialog!.show(
                () =>
                  createComponent(DialogGoalReplace, {
                    goal: current,
                    objective: command.arguments,
                    onSelect: (answer) => {
                      resolve(answer)
                      dialog!.close()
                    },
                  }),
                () => resolve(false),
              )
            })
            if (confirmed) return goal(current.createdAt)
            return
          }
          if (result.shouldQuery && result.goal) {
            await webSessionRuntime(client, currentSDK.scope).prompt({
              sessionID: session.id,
              id: Identifier.ascending("message"),
              agent,
              model,
              variant,
              prompt: { text: buildContinuationPrompt(result.goal), execution: { interactive: true } },
            })
          }
        }
        const request = localCommand
          ? webSessionRuntime(client, currentSDK.scope)
              .open(session.id)
              .then(async () => {
                if (commandName === "goal") return goal()
                await client.session.command(
                  { ...command, runtime: "v2", model: `${model.providerID}/${model.modelID}` },
                  { throwOnError: true },
                )
              })
          : isWebInterface(platform)
            ? webSessionRuntime(client, currentSDK.scope).command({ ...command, id: Identifier.ascending("message") })
            : client.session.command({ ...command, model: `${model.providerID}/${model.modelID}` })
        request.then(refreshPlugins).catch((err) => {
          showToast({
            title: language.t("prompt.toast.commandSendFailed.title"),
            description: formatServerError(err, language.t, language.t("common.requestFailed")),
          })
          restoreInput()
        })
        return
      }
    }

    const submittedContext = context.filter((item) => item.type === "workspace" || !!item.comment?.trim())
    const messageID = Identifier.ascending("message")
    const optimisticBusy = sessionDirectory === projectDirectory && !input.working()

    const removeOptimisticMessage = () => {
      currentSync.session.optimistic.remove({
        directory: sessionDirectory,
        sessionID: session.id,
        messageID,
      })
    }

    for (const item of submittedContext) submission.target().context.remove(item.key)
    clearInput()

    const waitForWorktree = async () => {
      const worktree = WorktreeState.get(currentSDK.scope, sessionDirectory)
      if (!worktree || worktree.status !== "pending") return true

      if (sessionDirectory === projectDirectory) {
        currentSync.set("session_status", session.id, { type: "busy" })
      }

      const controller = new AbortController()
      const cleanup = () => {
        if (sessionDirectory === projectDirectory) {
          currentSync.set("session_status", session.id, { type: "idle" })
        }
        removeOptimisticMessage()
        if (!steer && restoreInput()) submittedContext.forEach(submission.target().context.add)
      }

      const key = ScopedKey.from(currentSDK.scope, session.id)
      const entry = { abort: controller, cleanup }
      pending.set(key, entry)

      const abortWait = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ status: "failed", message: "aborted" })
          return
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ status: "failed", message: "aborted" })
          },
          { once: true },
        )
      })

      const timeoutMs = 5 * 60 * 1000
      const timer = { id: undefined as number | undefined }
      const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        timer.id = window.setTimeout(() => {
          resolve({
            status: "failed",
            message: language.t("workspace.error.stillPreparing"),
          })
        }, timeoutMs)
      })

      const result = await Promise.race([
        WorktreeState.wait(currentSDK.scope, sessionDirectory),
        abortWait,
        timeout,
      ]).finally(() => {
        if (timer.id === undefined) return
        clearTimeout(timer.id)
      })
      if (pending.get(key) === entry) pending.delete(key)
      if (controller.signal.aborted) return false
      if (result.status === "failed") throw new Error(result.message)
      return true
    }

    const steer = !optimisticBusy && isWebInterface(platform) && initialSession
      ? input.stageSteer?.({ ...draft, id: messageID })
      : undefined
    void sendFollowupDraft({
      client,
      sync: currentSync,
      serverSync: currentServerSync,
      draft,
      messageID,
      optimisticBusy,
      before: waitForWorktree,
      onAdmitted: steer?.onAdmitted,
      onCursor: steer?.onCursor,
      web: isWebInterface(platform)
        ? {
            scope: currentSDK.scope,
            system,
            connect:
              isNewSession || webDirectoryStatus(currentSync.data.path, projectDirectory) === "missing"
                ? async () => {
                    const owner = await global!.webSessions.connect(currentServerSDK!, session.id)
                    const info = currentServerSync.session.get(session.id)
                    if (info) owner.sync.session.remember(info)
                    // Start the configured tool connections alongside runtime setup.
                    // The runner still awaits the authoritative catalog before execution.
                    if (isNewSession) void owner.sync.mcp.preload(sessionDirectory).catch(() => undefined)
                    return {
                      client: owner.sdk.createClient({ directory: sessionDirectory, throwOnError: true }),
                      serverSync: owner.sync,
                      scope: owner.sdk.scope,
                    }
                  }
                : undefined,
          }
        : undefined,
    }).catch((err) => {
      if (err instanceof WebPromptUnconfirmedError) {
        showToast({
          title: language.t("prompt.toast.promptUnconfirmed.title"),
          description: language.t("prompt.toast.promptUnconfirmed.description"),
        })
        return
      }
      if (err instanceof WebPromptSavedError) {
        showToast({
          title: language.t("prompt.toast.promptSaved.title"),
          description: language.t("prompt.toast.promptSaved.description"),
        })
        return
      }
      if (optimisticBusy) {
        currentSync.set("session_status", session.id, { type: "idle" })
      }
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: errorMessage(err),
      })
      removeOptimisticMessage()
      // A staged steer is retryable in the dock with its original message ID.
      // Restoring a second copy to the editor would allocate a new ID on Enter.
      if (!steer && restoreInput()) submittedContext.forEach(submission.target().context.add)
    }).finally(steer?.done)
  }

  return {
    abort,
    async handleSubmit(event: Event) {
      event.preventDefault()
      const target = prompt.capture()
      if (admitting.has(target)) return
      admitting.add(target)
      try {
        await handleSubmit(event)
      } finally {
        admitting.delete(target)
      }
    },
  }
}
