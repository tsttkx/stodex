import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { useSearchParams } from "@solidjs/router"
import { useQuery } from "@tanstack/solid-query"
import type { SkillMode } from "@stodex-ai/sdk/v2"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useTabs } from "@/context/tabs"
import { formatServerError } from "@/utils/server-errors"
import { webHookContent } from "@/utils/web-hooks"
import { publicWebSkills, webSkillDisplayName } from "@/utils/web-skill-catalog"
import { runWebMcpAction, type WebMcpAction } from "@/utils/web-mcp-command"
import type { WebCapabilityScope } from "./capabilities"
import { ResourceForm, type ResourceKind } from "./resource-form"
import { pluginMark } from "../plugin-market/catalog"
import { Tile } from "../plugin-market/tile"
import "./resource-library.css"

type Scope = "global" | "project"
type Row = {
  id: string
  name: string
  description: string
  group: string
  scope?: Scope
  path?: string
  detail?: string
  hint?: string
  status?: string
  mode?: SkillMode
}
const normalized = (file: string) =>
  /^[a-z]:[\\/]|^\\\\/i.test(file) ? file.replaceAll("\\", "/").toLowerCase() : file.replaceAll("\\", "/")
const inside = (file: string, dir: string) =>
  normalized(file) === normalized(dir) || normalized(file).startsWith(normalized(dir).replace(/\/$/, "") + "/")

export function ResourceLibrary(props: {
  openSkillModes: (owner: WebCapabilityScope) => void
  kind: ResourceKind
  sessionID?: string
  projectDirectory?: string
  capabilityScope?: WebCapabilityScope
}) {
  const language = useLanguage()
  const sdk = useServerSDK()
  const sync = useServerSync()
  const tabs = useTabs()
  const dialogs = useDialog()
  const [params] = useSearchParams<{ draftId?: string }>()
  const [scope, setScope] = createSignal<Scope>(props.capabilityScope?.scope ?? (props.capabilityScope ? "project" : "global"))
  const project = createMemo(() => {
    if (props.capabilityScope && props.capabilityScope.scope !== "global") return props.capabilityScope.directory
    if (props.projectDirectory) return props.projectDirectory
    const draft = tabs.store.find((row) => row.type === "draft" && row.draftID === params.draftId)
    return props.sessionID
      ? sync().session.get(props.sessionID)?.directory
      : draft?.type === "draft"
        ? draft.directory
        : undefined
  })
  const directory = createMemo(() => scope() === "global" ? sync().data.path.config || undefined : project())
  const client = createMemo(
    () => scope() === "project" && props.capabilityScope?.scope !== "global" && props.capabilityScope ? props.capabilityScope.client : sdk().createClient({ directory: directory(), throwOnError: true }),
  )
  const lifecycle = createMemo(on([client, () => sdk().scope, () => props.kind], () => {
    const ctrl = new AbortController()
    onCleanup(() => ctrl.abort())
    return ctrl
  }))
  const [search, setSearch] = createSignal("")
  const [selected, select] = createSignal("")
  const [form, setForm] = createSignal<"new" | "import">()
  const [failure, setFailure] = createSignal("")
  const [pending, setPending] = createSignal("")
  createEffect(on(lifecycle, () => {
    setForm(undefined)
    select("")
    setFailure("")
    setPending("")
  }, { defer: true }))
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const title = () =>
    ({
      mcp: l("MCP 服务器", "MCP servers"),
      skill: l("技能", "Skills"),
      command: l("命令", "Commands"),
      hook: l("钩子", "Hooks"),
    })[props.kind]
  const glyph = () => (({ mcp: "server", skill: "sparkles", command: "terminal", hook: "anchor" }) as const)[props.kind]
  const query = useQuery(() => ({
    queryKey: ["settings-resources", sdk().scope, scope(), directory() ?? "", props.kind, language.locale()] as const,
    enabled: !!directory(),
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<Row[]> => {
      const api = client()
      const kind = props.kind
      const options = { signal, throwOnError: true as const }
      const [origins, paths] = await Promise.all([api.plugin.resourceOrigins({}, options), api.path.get({}, options)])
      const refs = origins.data
      const source = (name: string, path?: string): Pick<Row, "scope" | "path" | "group"> => {
        const exact = path ? undefined : refs.findLast((row) => row.kind === kind && row.name === name)
        const file = path || exact?.path
        const owner = file && refs.find((row) => row.kind === "plugin" && inside(file, row.path))
        if (owner) return { scope: owner.scope, path: file, group: owner.name }
        if (exact) return { scope: exact.scope, path: file, group: exact.plugin ?? "" }
        if (file && file !== "<built-in>" && !/^[/\\]builtin[/\\]/.test(file)) {
          const parent = refs
            .filter((row) => row.kind === "directory" && inside(file, row.path))
            .sort((a, b) => b.path.length - a.path.length)[0]
          return {
            scope:
              parent?.scope ??
              (directory() && inside(file, directory()!) && !inside(file, paths.data.config) ? "project" : "global"),
            path: file,
            group: parent?.plugin ?? "",
          }
        }
        return { group: name === "computer-control" ? l("电脑控制", "Computer control") : "Stodex" }
      }
      if (kind === "skill") {
        const result = await api.v2.skill.list({ location: { directory: directory() } }, options)
        return publicWebSkills(result.data.data, result.data.data).map((item) => ({
          id: item.name,
          name: webSkillDisplayName(item.name, language.locale()),
          description: item.description ?? "",
          mode: item.mode ?? "on",
          ...source(item.name, item.location),
        }))
      }
      if (kind === "command") {
        const result = await api.command.list({}, options)
        return result.data
          .filter((item) => item.source !== "skill")
          .map((item) => ({
            id: item.name,
            name: "/" + item.name,
            description: item.description ?? "",
            hint: item.hints?.join(" "),
            detail: item.template,
            ...source(item.name),
          }))
      }
      if (kind === "hook") {
        const result = await api.webHooks.list({}, options)
        return result.data.hooks.map((item, index) => ({
          id: item.event + ":" + index,
          name: item.event,
          description: webHookContent(item),
          hint: item.matcher,
          detail: JSON.stringify(item.config, null, 2),
          status: result.data.disabled ? "disabled" : undefined,
          ...source(item.event, item.path),
        }))
      }
      const result = await api.mcp.status({}, options)
      return Object.entries(result.data).filter(([name]) => name !== "computer-control" || scope() === "project").map(([name, data]) => ({
        id: name,
        name,
        status: data.status,
        detail: "error" in data ? data.error : undefined,
        description: {
          connected: l("MCP 服务器已连接，可供会话使用。", "Connected and available to chats."),
          disabled: l("已停用", "Disabled"),
          needs_auth: l("需要授权", "Authorization required"),
          failed: l("连接失败", "Connection failed"),
          needs_client_registration: l("需要客户端注册", "Client registration required"),
        }[data.status],
        ...source(name),
      }))
    },
  }))
  const owned = createMemo(() => (query.data ?? []).filter((row) => !row.scope || row.scope === scope()))
  const visible = createMemo(() =>
    owned().filter((row) =>
      [row.id, row.name, row.description, row.group, row.hint].some((v) =>
        v?.toLowerCase().includes(search().trim().toLowerCase()),
      ),
    ),
  )
  const ungrouped = createMemo(() => visible().filter(row => !row.group))
  const groups = createMemo(() => [
    ...new Set(
      visible()
        .map((row) => row.group)
        .filter(Boolean),
    ),
  ])
  const error = (e: unknown) => (e instanceof Error ? e.message : formatServerError(e))
  const act = async (row: Row, action: SkillMode | "reconnect" | "enable" | "disable" | "authenticate") => {
    if (pending()) return
    const api = client()
    const signal = lifecycle().signal
    const sessionCurrent = props.capabilityScope?.current
    const current = () => !signal.aborted && sessionCurrent?.() !== false
    if (!current()) return
    const owner = scope() === "project" && props.capabilityScope?.scope !== "global" && props.capabilityScope
      ? props.capabilityScope.sync : sync()
    const commandDirectory = scope() === "global" ? undefined : directory()
    setPending(row.id)
    setFailure("")
    try {
      if (props.kind === "skill") {
        await api.v2.skill.updateMode(
          { name: row.id, mode: action as SkillMode, scope: scope(), location: { directory: directory() } },
          { signal, throwOnError: true },
        )
        if (current()) await owner.refreshCommands({ directory: commandDirectory, signal })
      } else {
        const request = { target: row.name, action } as WebMcpAction
        const result = await runWebMcpAction(api, request, { signal, current })
        if (!current()) return
        if (result.project.pending.length || result.project.errors.length) {
          const { DialogSelectMcp } = await import("@/components/dialog-select-mcp")
          // Approval replaces Settings. Keep the originating session guard across the dialog change.
          if (current())
            dialogs.show(() => (
              <DialogSelectMcp
                client={api}
                current={sessionCurrent}
                action={request}
                onChanged={() => {
                  if (current()) void query.refetch()
                }}
              />
            ))
        }
        if (result.error) throw new Error(result.error)
      }
    } catch (e) {
      if (current()) setFailure(error(e))
    } finally {
      if (current()) {
        setPending("")
        void query.refetch()
      }
    }
  }
  const start = (kind: "new" | "import") => {
    if (!directory()) return
    setFailure("")
    setForm(kind)
  }
  const New = () => (
    <button class="resource-primary" disabled={!directory()} onClick={() => start("new")}>
      <InterfaceIcon name="plus" />
      {l("新建", "New")}
    </button>
  )
  const Import = () => (
    <button class="resource-button" disabled={!directory()} onClick={() => start("import")}>
      <InterfaceIcon name="download" />
      {l("导入", "Import")}
    </button>
  )
  const Rows = (p: { rows: Row[] }) => (
    <div class="resource-rows">
      <For each={p.rows}>
        {(row) => (
          <div class="resource-row" data-resource={row.id}>
            <button
              class="resource-summary"
              aria-expanded={selected() === row.id}
              onClick={() => select(selected() === row.id ? "" : row.id)}
            >
              <span class="resource-mark" data-kind={props.kind}>
                <Show when={row.group || props.kind === "skill"} fallback={<InterfaceIcon name={glyph()} />}>
                  <Tile item={row.name === "computer-control" ? { icon: "monitor", color: "slate", builtin: "computer-control" } :
                    row.group === "Stodex" ? { icon: "package", color: "slate", letters: "S" } : pluginMark(row.group || row.name)} />
                </Show>
                <Show when={props.kind === "mcp"}>
                  <i data-status={row.status} />
                </Show>
              </span>
              <span class="resource-text">
                <span>
                  <strong>{row.name}</strong>
                  <Show when={row.hint}>
                    <small>{row.hint}</small>
                  </Show>
                </span>
                <span title={row.description}>{row.description}</span>
              </span>
            </button>
            <Show when={selected() === row.id}>
              <div class="resource-expanded">
                <Show when={row.path}>
                  <p>{row.path}</p>
                </Show>
                <Show when={row.detail}>
                  <pre>{row.detail}</pre>
                </Show>
                <Show when={row.mode}>
                  <MenuV2>
                    <MenuV2.Trigger class="resource-button">
                      {language.t(("web.skills.mode." + row.mode) as "web.skills.mode.on")}
                      <InterfaceIcon name="chevron-down" />
                    </MenuV2.Trigger>
                    <MenuV2.Portal>
                      <MenuV2.Content>
                        <For each={["on", "name-only", "user-only", "off"] as const}>
                          {(mode) => (
                            <MenuV2.Item disabled={!!pending()} onSelect={() => void act(row, mode)}>
                              {language.t(`web.skills.mode.${mode}`)}
                            </MenuV2.Item>
                          )}
                        </For>
                      </MenuV2.Content>
                    </MenuV2.Portal>
                  </MenuV2>
                </Show>
                <Show when={props.kind === "mcp"}>
                  <button
                    class="resource-button"
                    disabled={!!pending()}
                    onClick={() => void act(row, row.status === "disabled" ? "enable" : "disable")}
                  >
                    {row.status === "disabled" ? l("启用", "Enable") : l("停用", "Disable")}
                  </button>
                  <Show when={row.status !== "disabled" && row.status !== "connected"}>
                    <button
                      class="resource-button"
                      disabled={!!pending()}
                      onClick={() => void act(row, row.status === "needs_auth" ? "authenticate" : "reconnect")}
                    >
                      {row.status === "needs_auth" ? l("授权", "Authorize") : l("重新连接", "Reconnect")}
                    </button>
                  </Show>
                </Show>
              </div>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
  return (
    <section class="resource-library" data-component="settings-resource-library" data-kind={props.kind}>
      <Show
        when={!form()}
        fallback={
          <ResourceForm
            kind={props.kind}
            title={title()}
            importing={form() === "import"}
            scope={scope()}
            client={client()}
            directory={directory()}
            signal={lifecycle().signal}
            close={() => setForm(undefined)}
            saved={() => {
              setSearch("")
              select("")
              setForm(undefined)
              void query.refetch()
              const dir = directory()
              if (dir && (props.kind === "skill" || props.kind === "command")) {
                const signal = lifecycle().signal
                void client().command.list({}, { signal, throwOnError: true }).then(result => {
                  if (!signal.aborted) (props.capabilityScope?.sync ?? sync()).child(dir)[1]("command", result.data)
                }).catch(e => { if (!signal.aborted) setFailure(error(e)) })
              }
            }}
          />
        }
      >
        <h1>{title()}</h1>
        <div class="resource-toolbar">
          <div>
            <MenuV2>
              <MenuV2.Trigger class="resource-scope">
                <InterfaceIcon name="monitor" />
                {scope() === "global" ? l("本机 · 用户", "This computer · User") : l("当前项目", "Current project")}
                <InterfaceIcon name="chevron-down" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content>
                  <MenuV2.Item onSelect={() => setScope("global")}>
                    {l("本机 · 用户", "This computer · User")}
                  </MenuV2.Item>
                  <MenuV2.Item disabled={!project()} onSelect={() => setScope("project")}>
                    {l("当前项目", "Current project")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
            <span class="resource-total">
              {props.kind === "mcp" ? "MCP" : title()} {owned().length}
            </span>
          </div>
          <label class="resource-search">
            <InterfaceIcon name="search" />
            <input
              type="search"
              aria-label={l("搜索", "Search ") + title()}
              placeholder={l("搜索", "Search ") + title() + "…"}
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
        </div>
        <Show when={failure() || query.isError}>
          <p role="alert" class="resource-error">
            {failure() || error(query.error)}
          </p>
        </Show>
        <header class="resource-grouphead">
          <h2>
            {search().trim() ? l("搜索结果", "Search results") : l("已安装", "Installed")} <small>{search().trim() ? visible().length : ungrouped().length}</small>
          </h2>
          <div>
            <Show when={props.kind !== "hook"}>
              <MenuV2 placement="bottom-end">
                <MenuV2.Trigger class="resource-icon" aria-label={l("更多操作", "More actions")}>
                  <InterfaceIcon name="ellipsis" />
                </MenuV2.Trigger>
                <MenuV2.Portal>
                  <MenuV2.Content>
                    <Show when={props.kind === "skill"}>
                      <MenuV2.Item disabled={!directory()} onSelect={() => {
                        const dir = directory()
                        if (dir) props.openSkillModes({ client: client(), directory: dir, scope: scope(), sync: sync() })
                      }}>{l("管理技能使用模式", "Manage skill modes")}</MenuV2.Item>
                    </Show>
                    <MenuV2.Item disabled={!directory()} onSelect={() => start("import")}>
                      <InterfaceIcon name="download" />
                      {l("导入", "Import")}
                    </MenuV2.Item>
                  </MenuV2.Content>
                </MenuV2.Portal>
              </MenuV2>
            </Show>
            <button
              class="resource-icon"
              aria-label={l("刷新", "Refresh")}
              disabled={!directory() || query.isFetching}
              onClick={() => void query.refetch()}
            >
              <InterfaceIcon name="refresh-cw" />
            </button>
            <New />
          </div>
        </header>
        <Show
          when={visible().length}
          fallback={
            <div class="resource-empty" role="status">
              <strong>
                {query.isPending
                  ? language.t("common.loading")
                  : query.isError
                    ? l("读取失败", "Could not load resources")
                    : search()
                      ? l("没有匹配项", "No matching items")
                      : l("尚未安装", "No installed ") + title()}
              </strong>
              <Show when={!query.isPending && !query.isError && !search()}>
                <p>
                  {
                    {
                      mcp: l(
                        "手动新建服务器，或导入已有配置。",
                        "Create a server or import an existing configuration.",
                      ),
                      skill: l(
                        "新建技能，或从已有的技能目录导入。",
                        "Create a skill or import an existing skill folder.",
                      ),
                      command: l("新建可在会话中使用的斜杠命令。", "Create a slash command to use in chats."),
                      hook: l("新建钩子，在选定的生命周期事件运行。", "Create a hook to run at a lifecycle event."),
                    }[props.kind]
                  }
                </p>
                <div>
                  <New />
                  <Show when={props.kind === "skill" || props.kind === "mcp"}>
                    <Import />
                  </Show>
                </div>
              </Show>
            </div>
          }
        >
          <Show when={ungrouped().length}><Rows rows={ungrouped()} /></Show>
        </Show>
        <For each={groups()}>
          {(group) => (
            <section class="resource-group">
              <h2>
                {group} <small>{visible().filter((row) => row.group === group).length}</small>
              </h2>
              <Rows rows={visible().filter((row) => row.group === group)} />
            </section>
          )}
        </For>
      </Show>
    </section>
  )
}
