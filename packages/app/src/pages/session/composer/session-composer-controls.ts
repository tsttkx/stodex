import { webDirectoryAllowsChat, webDirectoryStatus } from "@/utils/web-directory-status"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { createQuery } from "@tanstack/solid-query"
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router"
import { type Accessor, createComponent, createMemo, onCleanup } from "solid-js"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { PromptInputControls } from "@/components/prompt-input"
import type { PromptProjectControls } from "@/components/prompt-project-selector"
import { useDirectoryPicker } from "@/components/directory-picker"
import { useGlobal } from "@/context/global"
import { useLayout } from "@/context/layout"
import { useLocal } from "@/context/local"
import type { QueryOptionsApi } from "@/context/server-sync"
import { useServerSDK } from "@/context/server-sdk"
import { serverName, ServerConnection, useServer } from "@/context/server"
import { useSDK } from "@/context/sdk"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useTabs } from "@/context/tabs"
import { useProviders } from "@/hooks/use-providers"
import { pathKey } from "@/utils/path-key"
import { projectMetadata } from "@/utils/project-metadata"
import { usePlatform } from "@/context/platform"
import { localWebDirectoryPicker } from "@/components/directory-picker-native"

export function createPromptInputController(input: {
  sessionKey: Accessor<string>
  sessionID: Accessor<string | undefined>
  queryOptions: Pick<QueryOptionsApi, "agents" | "providers">
}) {
  const layout = useLayout()
  const local = useLocal()
  const providers = useProviders()
  const settings = useSettings()
  const sync = useSync()
  const sdk = useSDK()
  const platform = usePlatform()
  const directoryReady = () =>
    platform.platform !== "web" || (input.sessionID()
      ? webDirectoryAllowsChat(sync().data.path, sdk().directory)
      : webDirectoryStatus(sync().data.path, sdk().directory) === "available")
  const view = layout.view(input.sessionKey)
  const agentsQuery = createQuery(() => ({
    ...input.queryOptions.agents(pathKey(sdk().directory)),
    enabled: directoryReady(),
  }))
  const globalProvidersQuery = createQuery(() => input.queryOptions.providers(null))
  const providersQuery = createQuery(() => ({
    ...input.queryOptions.providers(pathKey(sdk().directory)),
    enabled: directoryReady(),
  }))

  return createMemo<PromptInputControls>(() => ({
    agents: {
      available: sync().data.agent,
      options: local.agent.list().map((agent) => agent.name),
      current: local.agent.current()?.name ?? "",
      loading: agentsQuery.isLoading,
      visible: settings.visibility.customAgents(),
      select: local.agent.set,
    },
    model: {
      selection: local.model,
      paid: providers.paid().length > 0,
      loading: agentsQuery.isLoading || providersQuery.isLoading || globalProvidersQuery.isLoading,
    },
    session: {
      id: input.sessionID(),
      tabs: layout.tabs(input.sessionKey),
      reviewPanel: view.reviewPanel,
    },
    newLayoutDesigns: settings.general.newLayoutDesigns(),
  }))
}

export function createPromptProjectControls() {
  const dialog = useDialog()
  const platform = usePlatform()
  const location = useLocation()
  const navigate = useNavigate()
  const layout = useLayout()
  const server = useServer()
  const serverSDK = useServerSDK()
  const sdk = useSDK()
  const tabs = useTabs()
  const global = useGlobal()
  const pickDirectory = useDirectoryPicker()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const [search] = useSearchParams<{ draftId?: string }>()
  const projectServer = () => serverSDK().server
  const projectServerCtx = createMemo(() => global.ensureServerCtx(projectServer()))
  const projects = createMemo<PromptProjectControls["available"]>(() => {
    const listed: PromptProjectControls["available"] =
      server.list.length <= 1
        ? search.draftId
          ? projectServerCtx().projects.list()
          : layout.projects.list()
        : server.list.flatMap((conn) => {
            const item = { key: ServerConnection.key(conn), name: serverName(conn) }
            return global
              .ensureServerCtx(conn)
              .projects.list()
              .map((project) => ({ ...project, server: item }))
          })
    const key = ServerConnection.key(projectServer())
    const ordered =
      platform.platform === "web"
        ? [
            ...listed.filter((project) => !project.server || project.server.key === key),
            ...listed.filter((project) => project.server && project.server.key !== key),
          ]
        : listed
    // Local CLI hosts share projects; their ephemeral ports are not separate projects.
    const seen = new Set<string>()
    const available =
      platform.platform === "web"
        ? ordered.filter((project) => {
            const conn =
              server.list.find((conn) => ServerConnection.key(conn) === project.server?.key) ?? projectServer()
            const identity = `${localWebDirectoryPicker(conn, window.location.href) ? "local" : ServerConnection.key(conn)}:${pathKey(project.worktree)}`
            if (seen.has(identity)) return false
            seen.add(identity)
            return true
          })
        : listed
    const directory = sdk().directory
    if (!search.draftId || !directory) return available
    if (
      available.some(
        (project) =>
          (!project.server || project.server.key === key) &&
          (pathKey(project.worktree) === pathKey(directory) ||
            project.sandboxes?.some((sandbox) => pathKey(sandbox) === pathKey(directory))),
      )
    )
      return available
    // A deep-linked draft can own a directory absent from opened projects.
    // Display that scope without reopening a project the user has closed.
    const context = projectServerCtx()
    const [child] = context.sync.child(directory, { bootstrap: false })
    const metadata = projectMetadata(directory, context.sync.data.project, child.project)
    return [
      {
        ...metadata,
        name: child.projectMeta?.name ?? metadata?.name,
        worktree: directory,
        icon: child.icon ? { ...metadata?.icon, override: child.icon } : metadata?.icon,
        server: server.list.length > 1 ? { key, name: serverName(projectServer()) } : undefined,
      },
      ...available,
    ]
  })
  const selectProject = (worktree: string, serverKey?: string) => {
    const conn = serverKey ? server.list.find((conn) => ServerConnection.key(conn) === serverKey) : projectServer()
    if (search.draftId) {
      if (!conn) return
      const target = global.ensureServerCtx(conn)
      target.projects.open(worktree)
      target.projects.touch(worktree)
      tabs.updateDraft(search.draftId, { server: ServerConnection.key(conn), directory: worktree, worktree: undefined })
      return
    }

    if (!serverKey) {
      layout.projects.open(worktree)
      server.projects.touch(worktree)
      navigate(`/${base64Encode(worktree)}/session`)
      return
    }

    if (!conn) return
    const target = global.ensureServerCtx(conn)
    target.projects.open(worktree)
    target.projects.touch(worktree)
    server.setActive(ServerConnection.key(conn))
    navigate(`/${base64Encode(worktree)}/session`)
  }

  const addProject = (title: string, serverKey?: string) => {
    const conn = serverKey ? server.list.find((conn) => ServerConnection.key(conn) === serverKey) : projectServer()
    if (!conn) return
    const target = {
      pathname: location.pathname,
      search: location.search,
      server: ServerConnection.key(projectServer()),
    }
    const current = () =>
      !disposed &&
      location.pathname === target.pathname &&
      location.search === target.search &&
      ServerConnection.key(projectServer()) === target.server
    if (platform.platform === "web") {
      void import("@/components/dialog-web-create-project").then(({ DialogWebCreateProject }) => {
        if (!current()) return
        const context = global.ensureServerCtx(conn)
        dialog.show(() =>
          createComponent(DialogWebCreateProject, {
            server: context.sdk,
            start: sdk().directory,
            current,
            save: async (directory, name) => {
              if (!current()) return
              context.sync.project.meta(directory, { name })
              selectProject(directory, ServerConnection.key(conn))
            },
          }),
        )
      })
      return
    }
    pickDirectory({
      server: conn,
      title,
      onSelect: (result) => {
        if (
          disposed ||
          location.pathname !== target.pathname ||
          location.search !== target.search ||
          ServerConnection.key(projectServer()) !== target.server
        )
          return
        const directory = Array.isArray(result) ? result[0] : result
        if (directory) selectProject(directory, serverKey)
      },
    })
  }

  return createMemo<PromptProjectControls>(() => ({
    web: platform.platform === "web",
    available: projects(),
    directory: sdk().directory,
    server: server.list.length > 1 ? ServerConnection.key(projectServer()) : undefined,
    select: selectProject,
    add: addProject,
  }))
}
