import { WebLoading } from "@/components/web-loading"
import { directoryIdentity, webDirectoryStatus } from "@/utils/web-directory-status"
import { WebDirectoryUnavailable } from "@/components/web-directory-unavailable"
import { Show, createEffect, createMemo, createResource, on, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useSearchParams } from "@solidjs/router"
import { Tooltip } from "@stodex-ai/ui/tooltip"
import { Icon as IconV2 } from "@stodex-ai/ui/v2/icon"
import { NewSessionDesignView } from "@/components/session"
import { PromptInput } from "@/components/prompt-input"
import { StatusPopoverV2 } from "@/components/status-popover"
import {
  PromptProjectAddButton,
  PromptProjectSelector,
  createPromptProjectController,
} from "@/components/prompt-project-selector"
import { useComments } from "@/context/comments"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { isWebInterface, usePlatform } from "@/context/platform"
import { createPromptInputController, createPromptProjectControls } from "@/pages/session/composer"
import { useSessionKey } from "@/pages/session/session-layout"
import { useComposerCommands, useComposerModelCommands } from "@/pages/session/use-composer-commands"
import { NEW_SESSION_CONTENT_WIDTH, newSessionCheckout, newSessionProjectRoot, newSessionWorkspace } from "@/pages/session/new-session-layout"
import { PromptWorkspaceSelector } from "@/components/prompt-workspace-selector"
import { useTitlebarRightMount } from "@/components/titlebar"
import { useSettingsDialog } from "@/components/settings-dialog"

const workspaceBarEnabled = import.meta.env.VITE_STODEX_CHANNEL !== "prod"

/**
 * The `/new-session` draft page. Unlike `session.tsx`, this only renders the prompt
 * composer for a brand-new session — no terminal, review pane, file tree, or message
 * timeline. Submitting promotes the draft into a real session (see prompt-input/submit).
 */
export default function NewSessionPage() {
  const prompt = usePrompt()
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const comments = useComments()
  const language = useLanguage()
  const settings = useSettings()
  const platform = usePlatform()
  const openSettings = useSettingsDialog("general")
  const route = useSessionKey()
  const [searchParams, setSearchParams] = useSearchParams<{ draftId?: string; prompt?: string }>()

  const directoryStatus = () => webDirectoryStatus(sync().data.path, sdk().directory)
  const directoryReady = () => !isWebInterface(platform) || directoryStatus() === "available"
  createEffect(
    on([() => sdk().scope, () => sdk().directory, directoryStatus], ([, directory, status]) => {
      if (!isWebInterface(platform) || status !== "available") return
      // Prepare the shared tool catalog while the user composes the first prompt.
      void serverSync()
        .mcp.preload(directory)
        .catch(() => undefined)
    }),
  )
  const DirectoryCommands = () => {
    useComposerCommands()
    return null
  }
  const ModelCommands = () => {
    useComposerModelCommands()
    return null
  }

  let inputRef: HTMLDivElement | undefined

  const inputController = createPromptInputController({
    sessionKey: route.sessionKey,
    sessionID: () => route.params.id,
    queryOptions: serverSync().queryOptions,
  })
  const projectControls = createPromptProjectControls()
  const projectController = createPromptProjectController({
    controls: projectControls,
    onDone: () => inputRef?.focus(),
  })

  const [store, setStore] = createStore<{ worktree?: string }>({})
  createEffect(
    on(
      () => sdk().directory,
      () => setStore("worktree", undefined),
      { defer: true },
    ),
  )
  const rightMount = useTitlebarRightMount()

  const checkout = createMemo(() => newSessionCheckout(sync().data.path, sdk().directory))
  const projectRoot = createMemo(() => newSessionProjectRoot(sync().project, checkout()))
  const showWorkspaceBar = createMemo(() => workspaceBarEnabled && sync().data.projectVcs === "git")
  const newSessionWorktree = createMemo(() => {
    if (!showWorkspaceBar()) return "main"
    if (store.worktree) return store.worktree
    return newSessionWorkspace(checkout(), projectRoot())
  })
  const localBranch = createMemo(() => serverSync().child(projectRoot())[0].vcs?.branch)
  const selectedBranch = createMemo(() => {
    const worktree = newSessionWorktree()
    if (worktree === "main" || worktree === "create") return localBranch()
    return serverSync().child(worktree)[0].vcs?.branch ?? localBranch()
  })

  createEffect(() => {
    if (!prompt.ready()) return
    untrack(() => {
      const text = searchParams.prompt
      if (!text) return
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearchParams({ ...searchParams, prompt: undefined })
    })
  })

  createEffect(() => {
    if (!prompt.ready()) return
    requestAnimationFrame(() => inputRef?.focus())
  })
  const ready = Promise.resolve()
  const [promptReady] = createResource(
    () => prompt.ready.promise ?? ready,
    (promise) => promise.then(() => true),
  )

  return (
    <div data-component="new-session-page" data-web={isWebInterface(platform)} class="relative size-full overflow-hidden flex flex-col">
      <Show when={isWebInterface(platform) || directoryReady()}>
        <ModelCommands />
      </Show>
      <Show when={directoryReady()}>
        <DirectoryCommands />
      </Show>
      <Show when={isWebInterface(platform) && directoryStatus() && directoryStatus() !== "available"}>
        <WebDirectoryUnavailable directory={sdk().directory} status={directoryStatus()} />
      </Show>
      <Show when={isWebInterface(platform) && sync().data.bootstrapError}>
        <WebDirectoryUnavailable
          directory={sdk().directory}
          error={sync().data.bootstrapError}
          onRetry={() => void serverSync().retryDirectory(sdk().directory)}
        />
      </Show>
      <Show when={!isWebInterface(platform) && rightMount()}>
        {(mount) => (
          <Portal mount={mount()}>
            <Show when={directoryReady() && settings.visibility.status()}>
              <Tooltip placement="bottom" value={language.t("status.popover.trigger")}>
                <StatusPopoverV2 />
              </Tooltip>
            </Show>
          </Portal>
        )}
      </Show>
      <div data-slot="new-session-body" class="flex-1 min-h-0 flex flex-col gap-2 p-2">
        <div class="@container relative flex flex-col min-h-0 h-full flex-1">
          <div data-component="session-panel" class="flex-1 min-h-0 overflow-hidden rounded-[10px]">
            <NewSessionDesignView
              web={isWebInterface(platform)}
              directory={sdk().directory}
              projectName={projectController.selected()?.name}
            >
              <div class={NEW_SESSION_CONTENT_WIDTH}>
                <Show
                  when={prompt.ready() || promptReady()}
                  fallback={
                    <div class="w-full min-h-32 md:min-h-40 rounded-md border border-border-weak-base bg-background-base/50 px-4 py-3 text-text-weak pointer-events-none">
                      <WebLoading label={language.t("prompt.loading")} />
                    </div>
                  }
                >
                  <div
                    data-component="new-session-composer-stack"
                    class="flex flex-col"
                    classList={{ "gap-8": showWorkspaceBar(), "gap-3": !showWorkspaceBar() }}
                  >
                    <PromptInput
                      controls={inputController()}
                      variant="new-session"
                      ref={(el) => {
                        inputRef = el
                      }}
                      newSessionWorktree={showWorkspaceBar() ? store.worktree ?? "main" : "main"}
                      onNewSessionWorktreeReset={() => setStore("worktree", undefined)}
                      onSubmit={() => comments.clear()}
                      toolbar={
                        <Show when={!projectController.selected()}>
                          <PromptProjectAddButton controller={projectController} />
                        </Show>
                      }
                    />
                    <Show when={projectController.selected()}>
                      <div
                        data-component="new-session-workspace"
                        data-has-workspace={showWorkspaceBar() || undefined}
                        class="flex min-h-7 min-w-0 items-center gap-0 text-v2-text-text-faint"
                        classList={{
                          "flex-col justify-center sm:flex-row": showWorkspaceBar(),
                          "justify-start": !showWorkspaceBar(),
                        }}
                      >
                        <PromptProjectSelector
                          controller={projectController}
                          placement={
                            isWebInterface(platform) ? "top-start" : showWorkspaceBar() ? "bottom" : "bottom-start"
                          }
                        />
                        <Show when={isWebInterface(platform)}>
                          <span class="web-new-session-computer">
                            <IconV2 name="monitor" />
                            {language.t("web.project.computer")}
                          </span>
                          <button
                            type="button"
                            class="web-new-session-settings"
                            aria-label={language.t("sidebar.settings")}
                            onClick={openSettings}
                          >
                            <IconV2 name="outline-dots" />
                          </button>
                        </Show>
                        <Show when={showWorkspaceBar()}>
                          <PromptWorkspaceSelector
                            value={newSessionWorktree()}
                            projectRoot={projectRoot()}
                            workspaces={sync().project?.id === "global" ? [] : sync().project?.sandboxes ?? []}
                            branch={selectedBranch()}
                            onChange={(value) =>
                              setStore(
                                "worktree",
                                value === "main" && directoryIdentity(projectRoot()) !== directoryIdentity(sdk().directory)
                                  ? projectRoot()
                                  : value,
                              )
                            }
                            onDone={() => inputRef?.focus()}
                          />
                        </Show>
                      </div>
                    </Show>
                  </div>
                </Show>
              </div>
            </NewSessionDesignView>
          </div>
        </div>
      </div>
    </div>
  )
}
