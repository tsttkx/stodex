import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import type { SkillMode, SkillV2Info } from "@stodex-ai/sdk/v2"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { useLayout } from "@/context/layout"
import { SessionRouteKey, SessionStateKey } from "@/utils/server-scope"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { uuid } from "@/utils/uuid"
import { ServerSDKProvider, type ServerSDK } from "@/context/server-sdk"
import { ServerSyncProvider } from "@/context/server-sync"
import { Persist, persisted } from "@/utils/persist"
import { formatServerError } from "@/utils/server-errors"
import { webSkillSource } from "@/utils/web-skill-source"
import { marketRepository, officialSource, sources, sourceSpec, type Catalog, type MarketDefinition, type Source } from "@stodex-ai/core/plugin/market-source"
import { writeWebClipboard } from "@/utils/web-copy"
import { browserPluginQuery } from "@/utils/browser-plugin"
import { runWebMcpAction } from "@/utils/web-mcp-command"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "../directory-picker-native"
import { localPackageDirectory, marketSpecKey, pluginMark, type MarketGroup, type MarketItem } from "./catalog"
import { Tile } from "./tile"
import { publishedContributions, type Contributions } from "./contributions"
import "./page.css"

type Plugins = NonNullable<Awaited<ReturnType<ServerSDK["client"]["plugin"]["list"]>>["data"]>
type Listing = { spec: string; name: string; description: string }
type InstallReceipt = { id: string; files: string[] }
type Sheet = "import" | "install" | "add-market" | "settings" | "preview" | "submission"

export default function PluginMarket(props: { connection?: ServerConnection.Any; directory?: string }) {
  const language = useLanguage()
  const global = useGlobal()
  const dialogs = useDialog()
  const platform = usePlatform()
  const tabs = useTabs()
  const layout = useLayout()
  const queries = useQueryClient()
  const [query, setQuery] = useSearchParams<{ marketPlugin?: string; marketView?: string }>()
  const managing = () => query.marketView === "manage"
  const location = useLocation<{ fromMarketList?: boolean }>()
  const navigate = useNavigate()
  const zh = () => language.locale().startsWith("zh")
  const label = (chinese: string, english: string) => zh() ? chinese : english
  const context = createMemo(() => props.connection && global.ensureServerCtx(props.connection))
  const preferences = createMemo(on(context, (ctx) => {
    if (ctx) return persisted(Persist.serverGlobal(ctx.sdk.scope, "plugin-market"), createStore({
      listings: [] as Listing[],
      scope: "global" as "global" | "project",
      skillModes: {} as Record<string, SkillMode>,
    }))
  }))
  const owner = createMemo(() => {
    const ctx = context()
    if (!ctx) return
    const directory = preferences()?.[0].scope === "project" && props.directory ? props.directory : ctx.sync.data.path.config
    if (!directory) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return { ctx, directory, client: ctx.sdk.ensureDirSdkContext(directory).client, signal: controller.signal }
  })
  const desktop = createMemo(() => {
    const ctx = context()
    const directory = props.directory
    if (!ctx || !directory) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return { ctx, directory, client: ctx.sdk.ensureDirSdkContext(directory).client, signal: controller.signal }
  })
  const [state, set] = createStore({
    markets: {} as Partial<Record<Source, typeof Catalog.Type & { loading?: boolean }>>,
    data: undefined as Plugins | undefined, skills: [] as SkillV2Info[], loading: false, skillsLoading: false,
    error: "", skillError: "", actionError: "", pending: "", receipt: undefined as InstallReceipt | undefined, notice: "", tab: "public" as "public" | "community" | "personal", query: "",
    expanded: {} as Partial<Record<MarketGroup, boolean>>, sheet: undefined as Sheet | undefined,
    name: "", spec: "", description: "", formError: "", previewActive: true, acknowledged: false, custom: [] as MarketDefinition[],
    desktopStatus: undefined as string | undefined, manageQuery: "", force: false, installScope: "global" as "global" | "project",
  })
  let dialog!: HTMLDialogElement
  let search!: HTMLInputElement
  let viewport!: HTMLElement
  let opener: HTMLElement | undefined
  let listScroll = 0
  const message = (error: unknown) => error instanceof Error ? error.message : formatServerError(error)
  const sourceIDs = () => [...Object.keys(sources), ...state.custom.map(market => market.id)]
  const readSources = async (target: NonNullable<ReturnType<typeof owner>>) => {
    try {
      const result = await target.client.plugin.markets({}, { throwOnError: true, signal: target.signal })
      if (target.signal.aborted || !Array.isArray(result.data)) return
      set("custom", reconcile(result.data))
      for (const source of result.data) void loadSource(source.id, false, target)
    } catch (error) {
      if (!target.signal.aborted) set("actionError", message(error))
    }
  }
  const browser = useQuery(() => {
    const ctx = context()
    return ctx ? browserPluginQuery(ctx.sdk.client, ctx.sdk.scope) : { queryKey: ["builtin-browser-plugin", ""] as const, enabled: false, queryFn: async () => false }
  })
  const loadSource = async (source: Source, force = false, target = owner()) => {
    if (!target || state.markets[source]?.loading) return
    set("markets", source, previous => ({ entries: [], ...previous, loading: true }))
    try {
      const result = await target.client.plugin.market({ source, ...(force ? { refresh: "true" as const } : {}) }, { throwOnError: true, signal: target.signal })
      if (!Array.isArray(result.data?.entries)) throw new Error(label("服务器未返回市场清单。", "No marketplace manifest returned."))
      if (target.signal.aborted) return
      set("markets", source, reconcile({ ...result.data, loading: false }))
      if (!force && !result.data.error && result.data.updatedAt && Date.now() - result.data.updatedAt > 3_600_000)
        void loadSource(source, true, target)
    } catch (error) {
      if (!target.signal.aborted) set("markets", source, previous => ({ entries: [], ...previous, loading: false, error: message(error), failedAt: Date.now() }))
    }
  }
  const entryID = (entry: Plugins["entries"][number]) =>
    typeof entry.options?.marketplace === "string" ? entry.options.marketplace : marketSpecKey(entry.spec)
  let listVersion = 0
  const read = async (target: NonNullable<ReturnType<typeof owner>>) => {
    const version = ++listVersion
    const current = () => !target.signal.aborted && version === listVersion
    set({ loading: true, error: "" })
    try {
      const signal = AbortSignal.any([target.signal, AbortSignal.timeout(20_000)])
      const response = await target.client.plugin.list({}, { signal, throwOnError: true })
      if (!Array.isArray(response.data?.entries)) throw new Error(label("服务器未返回插件清单。", "The server did not return a plugin list."))
      if (!current()) return
      const receipt = state.receipt
      set("data", reconcile(response.data))
      if (!receipt) return
      const confirmed = receipt.files.every(file => response.data.entries.some(entry =>
        entryID(entry) === receipt.id && marketSpecKey(entry.source) === marketSpecKey(file),
      ))
      if (!confirmed) throw new Error(label("安装位置尚未出现在插件清单中，请刷新核对。", "The installation is missing from the plugin list. Refresh to check again."))
      set("receipt", undefined)
      set("notice", label("已安装", "Installed"))
    } catch (error) {
      if (current()) set("error", error instanceof Error && error.name === "TimeoutError"
        ? label("读取插件清单超时，请刷新重试。", "Loading the plugin list timed out. Refresh to retry.")
        : message(error))
    } finally {
      if (current()) set("loading", false)
    }
  }
  const refresh = (target = owner()) => {
    if (!target) return
    set({ skillsLoading: true, skillError: "", actionError: "", notice: "" })
    void read(target)
    void target.client.v2.skill.list({ location: { directory: target.directory } }, { signal: target.signal, throwOnError: true })
      .then((res) => {
        if (target.signal.aborted) return
        if (!Array.isArray(res.data?.data)) throw new Error(label("服务器未返回技能清单。", "The server did not return a skill list."))
        set("skills", reconcile(res.data.data))
      })
      .catch((error: unknown) => { if (!target.signal.aborted) set("skillError", message(error)) })
      .finally(() => { if (!target.signal.aborted) set("skillsLoading", false) })
  }
  createEffect(on(owner, (target) => {
    if (dialog?.open) dialog.close()
    set({ data: undefined, skills: [], pending: "", receipt: undefined, notice: "", error: "", skillError: "", actionError: "", loading: false, skillsLoading: false })
    set("markets", reconcile({}))
    refresh(target)
    set("custom", [])
    for (const source of Object.keys(sources)) void loadSource(source, false, target)
    if (!target) return
    void readSources(target)
    onCleanup(target.ctx.sdk.event.listen(({ details }) => {
      if (details.type !== "message.part.updated") return
      const part = details.properties.part
      if (part.type === "tool" && part.tool === "publish_plugin" && part.state.status === "completed") void read(target)
    }))
  }))
  createEffect(on(() => state.notice, (notice) => {
    if (!notice) return
    const timer = window.setTimeout(() => set("notice", ""), 2600)
    onCleanup(() => window.clearTimeout(timer))
  }))
  const groups = createMemo<Record<MarketGroup, string>>(() => ({
    stodex: sources.stodex.title,
    ...Object.fromEntries(state.custom.map(market => [market.id, market.title])),
    development: label("内置", "Built in"), personal: label("个人插件", "Personal plugins"),
  }))
  const origins = createMemo(() => {
    const byID = new Map<string, Plugins["entries"]>()
    for (const entry of state.data?.entries ?? []) {
      const id = entryID(entry)
      const group = byID.get(id)
      if (group) group.push(entry)
      else byID.set(id, [entry])
    }
    return byID
  })
  const items = createMemo(() => {
    const output = new Map<string, MarketItem>()
    // The browser tab ships with the client; it has no npm or Skill API entry.
    const browser: MarketItem = {
      id: "builtin:browser-control", builtin: "browser-control", group: "development", icon: "app-window", color: "blue",
      name: label("浏览器控制", "Browser control"),
      description: label("在会话侧栏中打开网页、点击链接和填写表单。", "Open webpages, follow links and fill out forms in the conversation sidebar."),
    }
    const addPersonal = (spec: string, name: string, description: string) => {
      const id = marketSpecKey(spec)
      if (!output.has(id)) output.set(id, { id, spec, name, description, group: "personal", ...pluginMark(name) })
    }
    for (const skill of state.skills) {
      const builtin = webSkillSource(skill, "", state.data?.directory ?? "") === "builtin"
      if (builtin && skill.name !== "computer-control") continue
      if ([...origins()].some(([key, entries]) => key.startsWith("market:") && entries.some(entry =>
        ["/source/skills/", "/skills/"].some(relative => marketSpecKey(skill.location).startsWith(marketSpecKey(entry.spec) + relative))))) continue
      if (state.data?.personal?.some((row) => skill.name.startsWith(row.id + ":") && marketSpecKey(skill.location).startsWith(marketSpecKey(row.spec) + "/skills/"))) continue
      const id = "skill:" + skill.name
      output.set(id, {
        id, skill: skill.name, builtin: builtin ? "computer-control" : undefined,
        name: builtin ? label("电脑控制", "Computer control") : skill.name,
        description: builtin ? label("通过鼠标、键盘和界面元素操作桌面应用。", "Operate desktop apps with the mouse, keyboard and interface controls.") : skill.description || skill.name,
        group: builtin ? "development" : "personal", ...(builtin ? { icon: "monitor" as const, color: "slate" as const } : pluginMark(skill.name)),
      })
    }
    output.set(browser.id, browser)
    for (const source of sourceIDs()) for (const entry of state.markets[source]?.entries ?? []) {
      const id = sourceSpec(source, entry.name)
      output.set(id, {
        id, spec: id, name: entry.displayName || entry.name, description: zh() && entry.chinese || entry.description, group: source,
        ...pluginMark(entry.name), image: entry.icon, publisher: entry.publisher, version: entry.version,
        remote: { source, community: entry.directory?.startsWith("community/"), name: entry.name, url: entry.url, category: entry.category, requirements: entry.requirements },
      })
    }
    for (const row of state.data?.personal ?? []) addPersonal(row.spec, row.name, row.description)
    for (const row of preferences()?.[0].listings ?? []) addPersonal(row.spec, row.name, row.description || row.spec)
    for (const [id, entries] of origins()) {
      if (output.has(id)) continue
      if (id.startsWith("market:")) {
        const name = id.slice(id.indexOf("/") + 1)
        output.set(id, { id, spec: entries[0].spec, name, description: id, group: "personal", ...pluginMark(name) })
      } else addPersonal(entries[0].spec, id.startsWith("/") || id.includes(":/") ? id.split("/").at(-1) || id : id, entries[0].spec)
    }
    return output
  })
  const isInstalled = (item: MarketItem) => !!item.builtin || !!item.skill || state.receipt?.id === item.id || origins().has(item.id)
  const installed = createMemo(() => [...items().values()].filter(isInstalled))
  const detailID = () => query.marketPlugin ?? ""
  const selected = () => items().get(detailID())
  const filtered = createMemo(() => {
    const query = state.query.trim().toLowerCase()
    return [...items().values()].filter(item => {
      if (state.tab === "personal") return item.group === "personal" || !!item.remote && !officialSource(item.remote.source)
      if (state.tab === "community") return item.remote?.source === "stodex" && item.remote.community
      return item.builtin || item.remote?.source === "stodex" && !item.remote.community
    }).filter(item => [item.name, item.id, item.description, groups()[item.group] ?? ""].some(field => field.toLowerCase().includes(query)))
  })
  const listings = () => preferences()?.[0].listings ?? []
  const authored = () => state.data?.personal?.find((row) => marketSpecKey(row.spec) === detailID())
  const canSubmit = () => {
    const row = authored()
    return row && localPackageDirectory(row.spec)?.split("/").at(-1) === "pkg-" + row.id ? row : undefined
  }
  const submission = useQuery(() => {
    const target = owner()
    const row = canSubmit()
    return {
      queryKey: ["market-submission", target?.ctx.sdk.scope, row?.id, row?.revision],
      enabled: !!row && !!target && state.sheet === "submission", retry: false,
      queryFn: async ({ signal }) => (await target!.client.plugin.submission({ id: row!.id }, { signal, throwOnError: true })).data,
    }
  })
  const personal = () => authored() || listings().some((row) => marketSpecKey(row.spec) === detailID())
  const ready = () => !!owner() && !!state.data && !state.error && !state.loading && !state.pending && !!preferences()?.[3]()
  // Personal listings are restored before the server confirms their installation.
  const checkingInstall = () => !state.error && (!owner() || !state.data || state.loading || !preferences()?.[3]())
  const installLabel = (id: string) => {
    if (state.pending === id) return label("安装中", "Installing")
    if (state.error) return language.t("common.unknown")
    if (checkingInstall()) return language.t("common.loading")
    return label("安装", "Install")
  }
  const scope = () => props.directory ? preferences()?.[0].scope ?? "global" : "global"
  createEffect(on(desktop, target => {
    set("desktopStatus", undefined)
    if (!target) return
    void target.client.mcp.status({}, { signal: target.signal, throwOnError: true }).then(result => {
      if (!target.signal.aborted) set("desktopStatus", result.data?.["computer-control"]?.status)
    }).catch(() => { if (!target.signal.aborted) set("desktopStatus", undefined) })
  }))
  const chatDirectory = () => props.directory || context()?.sync.data.path.home
  const authorInChat = () => {
    const connection = props.connection
    const directory = chatDirectory()
    if (!connection || !directory) return
    tabs.newDraft({ server: ServerConnection.key(connection), directory },
      label("帮我创建一个个人插件，功能是", "Create a personal plugin that "), { fresh: true })
  }
  const open = (sheet: Sheet) => {
    set({ sheet, name: "", spec: "", description: "", formError: "", actionError: "", previewActive: true, acknowledged: false, force: false, installScope: scope() })
    if (!dialog.open) dialog.showModal()
  }
  const showDetail = (id: string, trigger: HTMLElement) => {
    listScroll = viewport.scrollTop
    opener = trigger
    if (dialog.open) dialog.close()
    set({ sheet: undefined, actionError: "", notice: "" })
    setQuery({ marketPlugin: id }, { scroll: false, state: { fromMarketList: true } })
  }
  const backToList = () => {
    if (location.state?.fromMarketList) return navigate(-1)
    setQuery({ marketPlugin: undefined }, { replace: true, scroll: false })
  }
  createEffect(on(detailID, (id, previous) => {
    if (!id && !previous) return
    if (dialog?.open) dialog.close()
    if (id) {
      const onEscape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || dialog.open || dialogs.active) return
        event.preventDefault()
        backToList()
      }
      window.addEventListener("keydown", onEscape)
      onCleanup(() => window.removeEventListener("keydown", onEscape))
    }
    const frame = requestAnimationFrame(() => {
      viewport.scrollTop = id ? 0 : listScroll
      if (id) {
        viewport.querySelector<HTMLElement>(".market-back")?.focus({ preventScroll: true })
        return
      }
      const key = CSS.escape(previous ?? "")
      const replacement = `.market-row[data-plugin-id="${key}"] .market-summary`
      const column = viewport.querySelector<HTMLElement>(managing() ? ".market-manager" : ".market-column:not([hidden])")
      const target = opener?.isConnected && column?.contains(opener) ? opener : column?.querySelector<HTMLElement>(replacement) ?? column?.querySelector<HTMLInputElement>('input[type="search"]')
      target?.focus({ preventScroll: true })
    })
    onCleanup(() => cancelAnimationFrame(frame))
  }))
  const localFolder = () => localPackageDirectory(origins().get(detailID())?.[0]?.spec ?? selected()?.spec)
  const remoteDetails = useQuery(() => {
    const target = owner()
    const remote = selected()?.remote
    return {
      queryKey: ["market-remote-details", target?.ctx.sdk.scope, remote?.source, remote?.name, remote && state.markets[remote.source]?.updatedAt],
      enabled: !!target && !!remote && !localFolder(), retry: false, staleTime: 300_000,
      queryFn: async ({ signal }) => {
        if (!target || !remote) return null
        const result = await target.client.plugin.marketDetails({ source: remote.source, name: remote.name }, { signal, throwOnError: true })
        return result.data
      },
    }
  })
  const localDetails = useQuery(() => {
    const sdk = context()?.sdk
    const folder = localFolder()
    return {
      queryKey: ["market-package-details", sdk?.scope, folder, authored()?.revision],
      enabled: !!sdk && !!folder,
      staleTime: 60_000,
      retry: false,
      queryFn: async ({ signal }) => {
        if (!sdk || !folder) return null
        const result = await sdk.client.plugin.details({ folder }, { signal, throwOnError: true })
        return result.data
      },
    }
  })
  const contributions = createMemo<Contributions>(() => {
    const item = selected()
    if (!item) return {}
    if (item.skill) {
      const skill = state.skills.find((row) => row.name === item.skill)
      return { mcp: item.builtin === "computer-control" ? [{ name: "computer-control" }] : undefined,
        skills: [{ name: item.skill, description: item.builtin ? item.description : skill?.description }] }
    }
    if (localFolder()) return localDetails.isSuccess ? localDetails.data?.contributions ?? {} : {}
    if (item.remote) {
      const details = remoteDetails.data
      return { mcp: details?.servers?.map(server => ({ name: server.name, description: server.target })), skills: details?.skills.map(name => ({ name })), commands: details?.commands.map(name => ({ name })), agents: details?.agents.map(name => ({ name })) }
    }
    return publishedContributions(item.id, zh())
  })
  const sections = createMemo(() => [
    { key: "mcp", name: label("MCP 服务器", "MCP servers"), icon: "server" },
    { key: "skills", name: label("技能", "Skills"), icon: "sparkles" },
    { key: "prompts", name: label("提示词", "Prompts"), icon: "message-circle" },
    { key: "commands", name: label("命令", "Commands"), icon: "terminal" },
    { key: "agents", name: label("子智能体", "Subagents"), icon: "bot" },
  ] as const)
  const saveListing = (event: SubmitEvent) => {
    event.preventDefault()
    const prefs = preferences()
    const spec = state.spec.trim()
    const name = state.name.trim()
    if (!prefs?.[3]() || !name || !spec) return
    if (!/^(?:file:\/\/|[a-z]:[\\/]|\/|\\\\)/i.test(spec) && !/^(?:@[\w.-]+\/)?[\w.-]+(?:@[^\s/]+)?$/.test(spec)) {
      set("formError", label("请输入 npm 包名或插件所在的绝对路径。", "Enter an npm package name or an absolute plugin path."))
      return
    }
    if (items().has(marketSpecKey(spec))) {
      set("formError", label("这个来源已经在广场中。", "This source already exists in the marketplace."))
      return
    }
    prefs[1]("listings", (rows) => [...rows, { name, spec, description: state.description.trim() }])
    set({ tab: "personal", query: "", notice: label("已添加个人插件", "Personal plugin added") })
    dialog.close()
  }
  const change = async (item: MarketItem, entry?: Plugins["entries"][number]) => {
    const target = owner()
    if (!target || !ready() || !item.spec || entry && !entry.editable) return
    set({ pending: item.id, actionError: "", notice: "" })
    const options = { signal: target.signal, throwOnError: true as const }
    try {
      if (entry) {
        await target.client.plugin.uninstall({ spec: entry.spec, source: entry.source }, options)
        if (target.signal.aborted) return
        if (state.data) set("data", "entries", (rows) => rows.filter((row) => row.source !== entry.source || row.spec !== entry.spec))
      } else {
        if (item.remote && !remoteDetails.data?.installable) return
        const result = await target.client.plugin.install({ spec: item.spec, scope: scope(), ...(item.remote && { revision: remoteDetails.data?.revision }) }, options)
        if (target.signal.aborted) return
        if (!result.data?.items?.length) throw new Error(label("未收到安装位置，请刷新核对。", "No installation locations returned. Refresh to check."))
        set("receipt", { id: item.id, files: result.data.items.map((row) => row.file) })
      }
      if (entry) set("notice", label("已从所选配置移除", "Removed from the selected configuration"))
      if (detailID() === item.id && !selected()) backToList()
      // Keep the receipt visible until the exact configured locations are confirmed.
      void read(target)
    } catch (error) {
      if (!target.signal.aborted) set("actionError", message(error))
    } finally {
      if (!target.signal.aborted) set("pending", "")
    }
  }
  const installPackage = async (event: SubmitEvent) => {
    event.preventDefault()
    const target = desktop() ?? owner()
    if (!target || !ready() || !state.spec.trim()) return
    const input = { spec: state.spec.trim(), scope: state.installScope, force: state.force }
    set({ pending: "install", actionError: "", notice: "" })
    try {
      await target.client.plugin.install(input, { signal: target.signal, throwOnError: true })
      if (target.signal.aborted) return
      dialog.close()
      browse(true)
      if (scope() === input.scope) refresh()
      else preferences()?.[1]("scope", input.scope)
      set("notice", label("已安装", "Installed"))
    } catch (error) {
      if (!target.signal.aborted) set("actionError", message(error))
    } finally {
      if (!target.signal.aborted) set("pending", "")
    }
  }
  const reloadPlugins = async () => {
    const target = desktop() ?? owner()
    if (!target || !ready()) return
    set({ pending: "reload", actionError: "", notice: "" })
    const options = { signal: target.signal, throwOnError: true as const }
    try {
      await target.client.config.reloadPlugins({}, options)
      if (target.signal.aborted) return
      const [commands, agents] = await Promise.all([
        target.client.command.list({}, options),
        target.client.app.agents({}, options),
      ])
      if (target.signal.aborted) return
      const [, setDirectory] = target.ctx.sync.child(target.directory)
      setDirectory("command", reconcile(commands.data))
      setDirectory("agent", reconcile(agents.data))
      refresh()
      set("notice", label("已重新加载插件", "Plugins reloaded"))
    } catch (error) {
      if (!target.signal.aborted) set("actionError", message(error))
    } finally {
      if (!target.signal.aborted) set("pending", "")
    }
  }
  const removeListing = async () => {
    const target = owner()
    if (!target || !ready()) return
    const id = detailID()
    const row = authored()
    set({ pending: id, actionError: "" })
    try {
      if (row) {
        await target.client.plugin.unlist({ id: row.id, revision: row.revision }, { signal: target.signal, throwOnError: true })
        if (target.signal.aborted) return
        set("data", "personal", (items) => items?.filter((item) => item.id !== row.id))
      }
      preferences()?.[1]("listings", (rows) => rows.filter((item) => marketSpecKey(item.spec) !== id))
      if (detailID() === id) backToList()
    } catch (error) {
      if (!target.signal.aborted) set("actionError", message(error))
    } finally {
      if (!target.signal.aborted) set("pending", "")
    }
  }
  const openSkillSettings = async (item: MarketItem) => {
    const target = item.builtin === "computer-control" ? desktop() : owner()
    const connection = props.connection
    if (!target || !connection) return
    const { DialogSettings } = await import("../settings-v2/dialog-settings-v2")
    if (target.signal.aborted) return
    dialogs.show(() => <ServerSDKProvider server={() => connection}><ServerSyncProvider server={() => connection}>
      <DialogSettings defaultValue={item.builtin === "computer-control" ? "computer-control" : "skills"} capabilityScope={{
        directory: target.directory, client: target.client, sync: target.ctx.sync,
        scope: item.builtin === "computer-control" ? "project" : scope(), current: () => !target.signal.aborted,
      }} />
    </ServerSyncProvider></ServerSDKProvider>)
  }
  const searching = () => !!state.query.trim()
  const busy = () => state.loading || state.skillsLoading
  const sourcing = () => sourceIDs().some(source => state.markets[source]?.loading)
  const failedSources = () => sourceIDs().filter(source => state.markets[source]?.error)
  const browse = (manage: boolean) => {
    setQuery({ marketView: manage ? "manage" : undefined, marketPlugin: undefined }, { scroll: false })
    viewport.scrollTop = 0
  }
  const addMarket = async (event: SubmitEvent) => {
    event.preventDefault()
    const target = owner()
    if (!target || !state.acknowledged || !state.spec.trim() || state.pending) return
    set({ pending: "add-market", formError: "" })
    try {
      const result = await target.client.plugin.addMarket({ location: state.spec.trim(), acknowledged: true }, { throwOnError: true, signal: target.signal })
      if (target.signal.aborted) return
      set("custom", rows => [...rows.filter(row => row.id !== result.data.id), result.data])
      set({ tab: "personal", query: "" })
      void loadSource(result.data.id, true, target)
      dialog.close()
      browse(false)
    } catch (error) { if (!target.signal.aborted) set("formError", message(error)) }
    finally { if (!target.signal.aborted) set("pending", "") }
  }
  const removeSource = async (id: string) => {
    const target = owner()
    if (!target || state.pending) return
    set({ pending: id, actionError: "" })
    try {
      await target.client.plugin.removeMarket({ id }, { throwOnError: true, signal: target.signal })
      if (!target.signal.aborted) set("custom", rows => rows.filter(row => row.id !== id))
    } catch (error) { if (!target.signal.aborted) set("actionError", message(error)) }
    finally { if (!target.signal.aborted) set("pending", "") }
  }
  const pickSource = async () => {
    const target = owner()
    if (!target) return
    const title = label("选择插件市场目录", "Choose marketplace folder")
    try {
      const picked = platform.platform === "desktop" ? await platform.openDirectoryPickerDialog({ title }) :
        props.connection && localWebDirectoryPicker(props.connection, window.location.href) ? await pickNativeWebDirectory(target.client, { title }) : undefined
      if (target.signal.aborted || state.sheet !== "add-market") return
      if (picked === undefined) set("formError", label("请填写服务器上的文件或目录路径。", "Enter the path to a file or folder on this server."))
      const path = Array.isArray(picked) ? picked[0] : picked
      if (path) set({ spec: path, formError: "" })
    } catch (error) { if (!target.signal.aborted) set("formError", message(error)) }
  }
  const inScope = (item: MarketItem) => {
    const entries = origins().get(item.id)
    if (entries) return entries.some(row => row.scope === scope())
    if (item.builtin || !item.skill) return true
    const skill = state.skills.find(row => row.name === item.skill)
    if (!skill) return false
    const source = webSkillSource(skill, context()?.sync.data.path.config ?? "", state.data?.directory ?? props.directory ?? "")
    return scope() === (source === "project" ? "project" : "global")
  }
  const inScopeInstalled = createMemo(() => installed().filter(inScope))
  const managed = createMemo(() => inScopeInstalled().filter(item =>
    [item.name, item.description, ...(origins().get(item.id)?.filter(row => row.scope === scope()).map(row => row.source) ?? [])]
      .some(text => text.toLowerCase().includes(state.manageQuery.trim().toLowerCase()))))
  type Origin = Plugins["entries"][number]
  const enabled = (item: MarketItem, entry?: Origin) => {
    if (entry) return entry.enabled !== false
    if (item.builtin === "browser-control") return browser.data
    if (item.builtin === "computer-control") return state.desktopStatus ? state.desktopStatus !== "disabled" : undefined
    if (item.skill) return state.skills.find(row => row.name === item.skill)?.mode !== "off"
  }
  const toggle = async (item: MarketItem, entry?: Origin) => {
    const target = owner()
    const before = enabled(item, entry)
    if (!target || before === undefined || state.pending || entry && !entry.editable) return
    const next = !before
    const options = { throwOnError: true as const, signal: target.signal }
    set({ pending: item.id, actionError: "" })
    try {
      if (entry) {
        await target.client.plugin.toggle({ spec: entry.spec, source: entry.source, enabled: next }, options)
        if (!target.signal.aborted && state.data) set("data", "entries", row => row.source === entry.source && row.spec === entry.spec, "enabled", next)
      } else if (item.builtin === "computer-control") {
        const project = desktop()
        if (!project) return
        const result = await runWebMcpAction(project.client, { action: next ? "enable" : "disable", target: "computer-control" }, { current: () => !project.signal.aborted, signal: project.signal })
        if (project.signal.aborted || target.signal.aborted) return
        set("desktopStatus", result.statuses["computer-control"]?.status)
        if (result.project.pending.length || result.project.errors.length) throw new Error(label("请先在设置的 MCP 页面核实项目配置。", "Review pending project configuration in MCP settings first."))
        if (result.error) throw new Error(result.error)
      } else if (item.builtin === "browser-control") {
        const result = await target.client.plugin.setBrowser({ enabled: next }, options)
        queries.setQueryData(browserPluginQuery(target.ctx.sdk.client, target.ctx.sdk.scope).queryKey, result.data)
      } else if (item.skill) {
        const row = state.skills.find(skill => skill.name === item.skill)
        const key = JSON.stringify([target.directory ?? state.data?.directory, item.skill])
        const prefs = preferences()
        if (!prefs || !row) return
        if (!next) prefs[1]("skillModes", key, row.mode ?? "on")
        const mode = next ? prefs[0].skillModes[key] ?? "on" : "off"
        const result = await target.client.v2.skill.updateMode({ location: { directory: target.directory }, name: item.skill, mode, scope: scope() }, options)
        if (!target.signal.aborted) set("skills", reconcile(result.data.data))
      }
    } catch (error) { if (!target.signal.aborted) set("actionError", message(error)) }
    finally { if (!target.signal.aborted) set("pending", "") }
  }
  const PluginSwitch = (props: { item: MarketItem; entry?: Origin }) => <button type="button" class="market-switch" role="switch"
    aria-label={props.item.name + (props.entry ? " · " + props.entry.kind : "")} aria-checked={enabled(props.item, props.entry) === true}
    disabled={!!state.pending || enabled(props.item, props.entry) === undefined || props.entry?.editable === false}
    aria-busy={state.pending === props.item.id} onClick={() => void toggle(props.item, props.entry)}><span /></button>
  const openPlugin = async (item: MarketItem, trigger: HTMLElement) => {
    if (item.builtin === "computer-control") return openSkillSettings(item)
    if (item.builtin !== "browser-control") return showDetail(item.id, trigger)
    const target = owner()
    const directory = chatDirectory()
    if (!target || !directory || !props.connection || !browser.data) return
    const draft = tabs.newDraft({ directory, server: ServerConnection.key(props.connection) })
    const key = SessionStateKey.from(target.ctx.sdk.scope, SessionRouteKey.fromRoute(base64Encode(directory), draft))
    const tab = "browser:" + uuid()
    await layout.tabs(key).open(tab)
    layout.view(key).reviewPanel.open()
    layout.tabs(key).setActive(tab)
  }
  const InstallStatus = (props: { id: string }) => <span class="market-install-state" role="status">
    <Show when={state.receipt?.id === props.id} fallback={<><InterfaceIcon name="check"/>{label("已安装", "Installed")}</>}>
      <Show when={!state.loading && state.error} fallback={label("正在核对…", "Checking…")}>
        <button type="button" class="market-open" onClick={() => { const target = owner(); if (target) void read(target) }}>
          {label("重新核对", "Check again")}
        </button>
      </Show>
    </Show>
  </span>
  const InstalledActions = (props: { item: MarketItem; entry?: Origin }) => <>
    <Show when={state.receipt?.id === props.item.id}><InstallStatus id={props.item.id} /></Show>
    <button class="market-open" disabled={props.item.builtin === "browser-control" && !browser.data} onClick={e => void openPlugin(props.item, e.currentTarget)}>
      {props.item.builtin ? label("打开", "Open") : label("详情", "Details")}
    </button>
    <Show when={props.entry || props.item.builtin || props.item.skill}><PluginSwitch item={props.item} entry={props.entry} /></Show>
  </>
  const AddMenu = () => <MenuV2 placement="bottom-end">
    <MenuV2.Trigger class={managing() ? "market-primary" : "market-secondary"}>{label("添加", "Add")}<InterfaceIcon name="chevron-down" /></MenuV2.Trigger>
    <MenuV2.Portal><MenuV2.Content class="web-workbench-menu">
      <MenuV2.Item disabled={!chatDirectory()} onSelect={authorInChat}><InterfaceIcon name="sparkles" />{label("创建插件", "Create plugin")}</MenuV2.Item>
      <MenuV2.Item disabled={!ready()} onSelect={() => open("install")}><InterfaceIcon name="download" />{language.t("web.plugins.install")}</MenuV2.Item>
      <MenuV2.Item disabled={!owner()} onSelect={() => open("add-market")}><InterfaceIcon name="plus" />{label("添加本地市场", "Add local marketplace")}</MenuV2.Item>
    </MenuV2.Content></MenuV2.Portal>
  </MenuV2>
  const RefreshButton = () => <button class="market-square market-refresh" aria-label={label("刷新插件", "Refresh plugins")} title={label("刷新插件", "Refresh plugins")}
    aria-busy={busy() || sourcing()} disabled={!owner() || busy() || sourcing() || !!state.pending} onClick={() => {
      refresh()
      const target = owner()
      if (target) void readSources(target)
      void browser.refetch()
      for (const source of sourceIDs()) void loadSource(source, true)
    }}><InterfaceIcon name="refresh-cw" /></button>
  return <section ref={viewport} class="plugin-market" data-component="plugin-market" aria-label={language.t("web.market.title")} data-scrollable>
    <div class="market-column" hidden={!!detailID() || managing()}>
      <header class="market-topline"><h1>{language.t("web.market.title")}</h1>
        <div class="market-actions"><RefreshButton />
          <button class="market-square" aria-label={label("市场源", "Market sources")} title={label("市场源", "Market sources")} onClick={() => open("settings")}><InterfaceIcon name="store" /></button>
          <AddMenu /><button class="market-primary" onClick={() => browse(true)}>{label("插件管理", "Manage plugins")}</button>
        </div>
      </header>
      <Show when={state.error || state.skillError || !state.sheet && state.actionError}><p class="market-error" role="alert">{state.error || state.skillError || state.actionError}</p></Show>
      <div class="market-filterbar">
        <nav class="market-tabs" aria-label={label("插件来源", "Plugin source")}>
          <For each={["public", "community", "personal"] as const}>{(tab) => <button aria-pressed={state.tab === tab} onClick={() => set("tab", tab)}>
            {tab === "public" ? "Stodex" : tab === "community" ? label("社区", "Community") : label("个人", "Personal")}
          </button>}</For>
        </nav>
        <label class="market-search"><InterfaceIcon name="search" /><input ref={search} type="search" value={state.query} aria-label={language.t("web.plugins.search")}
          placeholder={language.t("web.plugins.search")} onInput={(e) => set("query", e.currentTarget.value)} />
          <Show when={state.query}><button type="button" aria-label={label("清除搜索", "Clear search")} onClick={() => { set("query", ""); search.focus() }}><InterfaceIcon name="x" /></button></Show>
        </label>
      </div>
      <For each={["development", ...sourceIDs(), "personal"]}>{(group) => {
        const entries = createMemo(() => filtered().filter((item) => item.group === group))
        const visible = () => searching() || state.expanded[group] ? entries() : entries().slice(0, 6)
        return <Show when={entries().length}><section class="market-category" data-group={group}>
          <h2>{groups()[group]}</h2>
          <div class="market-grid"><For each={visible()}>{(item) => <div class="market-row" data-plugin-id={item.id}>
            <button class="market-summary" onClick={(e) => showDetail(item.id, e.currentTarget)}>
              <Tile item={item}/><span class="market-text"><strong>{item.name}</strong><span title={item.description}>{item.description}</span></span>
            </button>
            <Show when={isInstalled(item)} fallback={<Show when={item.remote} fallback={<button class="market-install" onClick={() => void change(item)} disabled={!ready()} aria-busy={checkingInstall() || state.pending === item.id}>
              {installLabel(item.id)}
            </button>}><button class="market-install" aria-label={label("查看详情", "View details") + " · " + item.name} onClick={(e) => showDetail(item.id, e.currentTarget)}>{label("详情", "Details")}</button></Show>}>
              <InstalledActions item={item} entry={origins().get(item.id)?.find(row => row.scope === scope()) ?? origins().get(item.id)?.[0]} />
            </Show>
          </div>}</For></div>
          <Show when={!searching() && entries().length > 6}><button class="market-expand" aria-expanded={!!state.expanded[group]} onClick={() => set("expanded", group, !state.expanded[group])}>
            <Show when={!state.expanded[group]}><span class="market-minis"><For each={entries().slice(6, 9)}>{(item) => <Tile item={item} />}</For></span></Show>
            {state.expanded[group] ? label("收起", "Show less") : label("查看更多插件", "See more plugins") + " (" + (entries().length - 6) + ")"}
            <InterfaceIcon name={state.expanded[group] ? "chevron-up" : "chevron-down"} />
          </button></Show>
        </section></Show>
      }}</For>
      <Show when={!filtered().length}><p class="market-empty" role="status">{state.tab !== "personal" && sourcing() ? label("正在读取市场源…", "Loading marketplaces…") : searching() ? label("没有找到匹配的插件", "No matching plugins") : state.tab === "personal" ? label("还没有个人插件", "No personal plugins yet") : state.tab === "community" ? label("尚无社区插件", "No community plugins yet") : label("暂无公开插件", "No public plugins available")}</p></Show>
      <Show when={state.tab !== "personal" && failedSources().length}><button class="market-secondary" onClick={() => open("settings")}>{label("查看刷新失败的市场源", "View unavailable marketplaces")} ({failedSources().length})</button></Show>
    </div>
    <Show when={managing() && !detailID()}><article class="market-column market-manager" data-component="plugin-management">
      <header class="market-manager-title"><button class="market-close" aria-label={label("返回插件广场", "Back to marketplace")} onClick={() => browse(false)}><InterfaceIcon name="arrow-left" /></button>
        <h1>{label("插件管理", "Manage plugins")}</h1></header>
      <div class="market-filterbar">
        <div class="market-scope-line"><MenuV2><MenuV2.Trigger class="market-scope-button"><InterfaceIcon name="monitor" />
          {scope() === "global" ? label("本机 · 用户", "This computer · User") : label("当前项目", "Current project")}<InterfaceIcon name="chevron-down" /></MenuV2.Trigger>
          <MenuV2.Portal><MenuV2.Content><For each={["global","project"] as const}>{value => <MenuV2.Item disabled={value === "project" && !props.directory} onSelect={() => preferences()?.[1]("scope", value)}>
            {value === "global" ? label("本机 · 用户", "This computer · User") : label("当前项目", "Current project")}</MenuV2.Item>}</For></MenuV2.Content></MenuV2.Portal>
        </MenuV2><span>{label("插件", "Plugins")} {inScopeInstalled().length}</span></div>
        <label class="market-search"><InterfaceIcon name="search" /><input type="search" aria-label={language.t("web.plugins.search")} placeholder={language.t("web.plugins.search")}
          value={state.manageQuery} onInput={e => set("manageQuery", e.currentTarget.value)} /></label>
      </div>
      <Show when={state.error || state.skillError || !state.sheet && state.actionError}><p class="market-error" role="alert">{state.error || state.skillError || state.actionError}</p></Show>
      <div class="market-manager-tools">
        <button class="market-secondary" onClick={() => open("settings")}><InterfaceIcon name="store" />{label("市场源与加载问题", "Market sources and load errors")}
          <Show when={state.data?.errors.length}> ({state.data?.errors.length})</Show>
        </button>
        <button class="market-secondary" disabled={!ready()} aria-busy={state.pending === "reload"} onClick={() => void reloadPlugins()}>
          <InterfaceIcon name="refresh-cw" />{language.t("web.plugins.reload")}
        </button>
      </div>
      <For each={[false,true]}>{builtin => {
        const rows = () => managed().filter(item => !!item.builtin === builtin)
        return <section class="market-managed-group" data-built-in={builtin}>
          <header><h2>{builtin ? label("内置", "Built in") : language.t("web.plugins.installed")} <span>{rows().length}</span></h2>
            <Show when={!builtin}><div class="market-actions"><RefreshButton /><button class="market-secondary" onClick={() => browse(false)}>{label("浏览插件市场", "Browse marketplace")}</button><AddMenu /></div></Show>
          </header>
          <For each={rows()} fallback={<div class="market-manage-empty">{state.error ? language.t("common.unknown") : busy() || checkingInstall() ? language.t("common.loading") : state.manageQuery ? label("没有找到匹配的插件", "No matching plugins") : label("尚未安装插件", "No plugins installed")}
            <Show when={!builtin && !state.manageQuery && !busy()}><button class="market-primary" onClick={() => browse(false)}>{label("浏览插件市场", "Browse marketplace")}</button></Show></div>}>
            {item => <For each={origins().get(item.id)?.filter(row => row.scope === scope()) ?? [undefined]}>{entry => <div class="market-row" data-plugin-id={item.id}>
              <button class="market-summary" onClick={e => showDetail(item.id, e.currentTarget)}><Tile item={item} /><span class="market-text"><strong>{item.name}</strong>
                <span>{origins().get(item.id)?.filter(row => row.scope === scope()).length! > 1 && entry ? entry.source : item.description}</span></span></button>
              <InstalledActions item={item} entry={entry} />
            </div>}</For>}
          </For>
        </section>
      }}</For>
    </article></Show>
    <Show when={detailID()}>
      <nav class="market-breadcrumb" aria-label={label("面包屑导航", "Breadcrumb")}>
        <button class="market-back" type="button" onClick={backToList} aria-label={label("返回插件广场", "Back to marketplace")}>{managing() ? label("插件管理", "Manage plugins") : language.t("web.market.title")}</button>
        <Show when={selected()}>{(item) => <><InterfaceIcon name="chevron-right" /><span aria-current="page">{item().name}</span></>}</Show>
      </nav>
      <article class="market-detail-page" data-component="plugin-detail" aria-labelledby="market-detail-title">
      <Show when={state.error || state.skillError || state.actionError}><p role="alert" class="market-error">{state.error || state.skillError || state.actionError}</p></Show>
      <Show when={selected()} fallback={<p class="market-detail-empty" role="status">{busy() || !preferences()?.[3]()
        ? language.t("common.loading") : label("广场中找不到这个插件。", "This plugin is no longer in the marketplace.")}</p>}>{(item) => {
        const pkg = () => localFolder() && localDetails.isSuccess ? localDetails.data : undefined
        const publisher = () => pkg()?.publisher ?? item().publisher ?? (item().builtin ? "Stodex" : undefined)
        const version = () => pkg()?.version ?? remoteDetails.data?.version ?? item().version ?? (item().builtin ? platform.version : undefined)
        return <>
          <div class="market-detail-hero">
            <Tile item={item()} />
            <div class="market-title-row">
              <div class="market-title-group"><h1 id="market-detail-title">{item().name}</h1>
                <Show when={item().builtin}><span class="market-builtin">{label("内置", "Built in")}</span></Show>
              </div>
              <div class="market-detail-actions">
                <Show when={item().skill}><button class="market-detail-action" disabled={!state.data} onClick={() => void openSkillSettings(item())}>{label("打开设置", "Open settings")}</button></Show>
                <Show when={item().spec && !isInstalled(item()) && (!item().remote || remoteDetails.data?.installable)}><button class="market-detail-action" disabled={!ready()} aria-busy={checkingInstall() || state.pending === item().id} onClick={() => void change(item())}>{installLabel(item().id)}</button></Show>
                <Show when={item().spec && isInstalled(item())}><InstallStatus id={item().id} /></Show>
              </div>
            </div>
            <p class="market-detail-intro">{item().description || remoteDetails.data?.description}</p>
            <Show when={item().remote}>{(remote) => <>
              <Show when={!localFolder() && remoteDetails.isPending}><p class="market-detail-empty" role="status">{label("正在检查插件兼容性…", "Checking compatibility…")}</p></Show>
              <Show when={!localFolder() && remoteDetails.isError}><div class="market-detail-failure" role="alert"><span>{message(remoteDetails.error)}</span><button class="market-secondary" onClick={() => void remoteDetails.refetch()}>{label("重试", "Retry")}</button></div></Show>
              <Show when={remote().requirements?.length}><p class="market-detail-empty">{label("使用条件", "Requirements")} · {remote().requirements?.join(" · ")}</p></Show>
              <Show when={remote().url}><button class="market-source-link" onClick={() => platform.openLink(remote().url)}>{label("查看插件来源", "View upstream plugin")} <InterfaceIcon name="external-link" /></button></Show>
            </>}</Show>
          </div>
          <For each={sections()}>{(section) => {
            const rows = () => contributions()[section.key] ?? []
            return <Show when={rows().length > 0}><section class="market-detail-section" data-contribution={section.key} aria-labelledby={"market-section-" + section.key}>
              <h2 id={"market-section-" + section.key}>{section.name}<span>{rows().length}</span></h2>
              <ul><For each={rows()}>{(row) => <li>
                <span class="market-feature-icon"><InterfaceIcon name={section.icon}/></span>
                <div><strong>{authored() && section.key === "prompts" ? "/" : ""}{row.name}</strong><Show when={row.description}><p title={row.description}>{row.description}</p></Show></div>
              </li>}</For></ul>
            </section></Show>
          }}</For>
          <Show when={localFolder() && localDetails.isPending}><p class="market-detail-empty" role="status">{label("正在读取插件信息…", "Reading plugin details…")}</p></Show>
          <Show when={localFolder() && localDetails.isError}><div class="market-detail-failure" role="alert">
            <span>{label("无法读取本地插件信息。", "Could not read local plugin details.")}</span><button class="market-secondary" onClick={() => void localDetails.refetch()}>{label("重试", "Retry")}</button>
          </div></Show>
          <section class="market-detail-section market-info" aria-labelledby="market-info-title">
            <h2 id="market-info-title">{label("信息", "Information")}</h2>
            <dl>
              <Show when={publisher()}>{(value) => <div><dt>{item().id === "opencode-wakatime" || item().id === "opencode-zellij-namer" ? label("维护者", "Maintainer") : label("开发者", "Developer")}</dt><dd>{value()}</dd></div>}</Show>
              <div><dt>{label("类别", "Category")}</dt><dd>{item().remote?.category ?? groups()[item().group]}</dd></div>
              <Show when={version()}>{(value) => <div><dt>{item().version ? label("目录版本", "Catalog version") : label("版本", "Version")}</dt><dd>{value()}</dd></div>}</Show>
              <Show when={item().spec}><div><dt>{localFolder() ? label("本地路径", "Local path") : label("插件来源", "Plugin source")}</dt><dd>{localFolder() ?? (item().remote ? groups()[item().group] : item().spec)}</dd></div></Show>
              <Show when={item().builtin === "browser-control"}><div><dt>{label("使用位置", "Available in")}</dt><dd>{label("会话侧栏 › ＋ › 浏览器", "Conversation sidebar › + › Browser")}</dd></div></Show>
            </dl>
          </section>
          <Show when={origins().has(item().id) || state.receipt?.id === item().id}><section class="market-detail-section" aria-labelledby="market-origin-title">
            <h2 id="market-origin-title">{label("安装位置", "Installation locations")}</h2>
            <Show when={state.receipt?.id === item().id && state.receipt}>{(receipt) => <div class="market-origin">
              <div><strong>{label("已写入配置", "Configuration saved")}</strong><For each={receipt().files}>{(file) => <p>{file}</p>}</For></div>
            </div>}</Show>
            <For each={origins().get(item().id)}>{(entry) => <div class="market-origin">
              <div><strong>{language.t(`web.plugins.${entry.scope}`)} · {entry.kind}</strong><p>{entry.source}</p>
                <Show when={entry.options}><pre class="market-origin-options">{JSON.stringify(entry.options, null, 2)}</pre></Show>
              </div>
              <Show when={entry.editable} fallback={<span class="market-muted">{label("只读", "Read only")}</span>}><button class="market-secondary" disabled={!ready()} onClick={() => void change(item(), entry)}>{label("移除", "Remove")}</button></Show>
            </div>}</For>
          </section></Show>
          <Show when={item().builtin === "computer-control"}><button class="market-secondary market-detail-extra" onClick={() => open("preview")}>{label("预览操控效果", "Preview computer control")}</button></Show>
          <Show when={canSubmit()}><button class="market-secondary market-detail-extra" onClick={() => open("submission")}><InterfaceIcon name="upload" />{label("投稿到 Stodex 市场", "Submit to the Stodex market")}</button></Show>
          <Show when={personal() && !isInstalled(item()) && !checkingInstall() && !state.error}><button class="market-secondary market-detail-extra" disabled={!ready()} onClick={() => void removeListing()}>{label("从个人列表删除", "Delete listing")}</button></Show>
        </>
      }}</Show>
    </article></Show>
    <span class="market-notice" role="status">{state.notice}</span>
    <dialog ref={dialog} class="market-dialog" data-preview={state.sheet === "preview"} aria-labelledby="market-sheet-title" onClose={() => { if (!dialog.open) set("sheet", undefined) }}
      onClick={(e) => { if (e.target === dialog) dialog.close() }}>
      <div class="market-dialog-body">
        <header><h2 id="market-sheet-title">{state.sheet === "preview" ? label("电脑操控预览", "Computer control preview") : state.sheet === "install" ? language.t("web.plugins.install") : state.sheet === "import" ? label("导入已有插件", "Import existing plugin")
          : state.sheet === "add-market" ? label("添加本地市场", "Add local marketplace") : state.sheet === "submission" ? label("投稿到 Stodex 市场", "Submit to the Stodex market") : label("市场源", "Market sources")}</h2>
          <button class="market-close" aria-label={language.t("common.close")} onClick={() => dialog.close()}><InterfaceIcon name="x" /></button></header>
        <Show when={state.sheet === "install"}><form onSubmit={installPackage}>
          <label>{language.t("web.plugins.spec")}<input autofocus required disabled={!!state.pending} value={state.spec}
            onInput={event => set("spec", event.currentTarget.value)} /></label>
          <fieldset class="market-scope"><legend>{language.t("web.plugins.scope")}</legend>
            <For each={["global", "project"] as const}>{value => <label><input type="radio" name="install-scope" value={value}
              checked={state.installScope === value} disabled={!!state.pending || value === "project" && !props.directory}
              onChange={() => set("installScope", value)} />{language.t(`web.plugins.${value}`)}</label>}</For>
          </fieldset>
          <label class="market-ack"><input type="checkbox" checked={state.force} disabled={!!state.pending}
            onChange={event => set("force", event.currentTarget.checked)} />{language.t("web.plugins.force")}</label>
          <footer><button type="button" class="market-secondary" disabled={!!state.pending} onClick={() => dialog.close()}>{label("取消", "Cancel")}</button>
            <button class="market-primary" disabled={!ready() || !state.spec.trim()}>{language.t("web.plugins.install")}</button></footer>
        </form></Show>
        <Show when={state.sheet === "import"}><form onSubmit={saveListing}>
          <label>{label("名称", "Name")}<input autofocus required value={state.name} onInput={(e) => set("name", e.currentTarget.value)}/></label>
          <label>{language.t("web.plugins.spec")}<input required placeholder={label("npm 包名或插件的绝对路径", "npm package name or absolute plugin path")} value={state.spec} onInput={(e) => set("spec", e.currentTarget.value)}/></label>
          <label>{label("简介（选填）", "Description (optional)")}<textarea rows="2" value={state.description} onInput={(e) => set("description", e.currentTarget.value)}/></label>
          <Show when={state.formError}><p class="market-error" role="alert">{state.formError}</p></Show>
          <footer><button type="button" class="market-secondary" onClick={() => dialog.close()}>{label("取消", "Cancel")}</button>
            <button class="market-primary" type="submit">{label("导入", "Import")}</button></footer>
        </form></Show>
        <Show when={state.sheet === "submission"}>
          <Show when={submission.data} fallback={<p role="status">{submission.isError ? message(submission.error) : language.t("common.loading")}</p>}>{manifest => {
            const file = () => "community/" + manifest().name + "/plugin.json"
            const body = () => JSON.stringify(manifest(), null, 2) + "\n"
            return <div class="market-submission"><p>{label("检查将要公开的内容，再复制到 GitHub 创建投稿。", "Review the public contents, then copy them to GitHub to open a pull request.")}</p>
              <label>{file()}<textarea readOnly rows="9" value={body()} /></label>
              <Show when={state.formError}><p role="status">{state.formError}</p></Show>
              <footer><button class="market-secondary" onClick={() => void writeWebClipboard(body()).then(() => set("formError", label("已复制清单", "Manifest copied")), error => set("formError", message(error)))}>{label("复制清单", "Copy manifest")}</button>
                <button class="market-primary" onClick={() => platform.openLink(marketRepository + "/new/main?filename=" + encodeURIComponent(file()))}>GitHub <InterfaceIcon name="external-link" /></button></footer></div>
          }}</Show>
        </Show>
        <Show when={state.sheet === "settings"}>
          <div class="market-source-list"><For each={sourceIDs()}>{source => {
            const value = () => state.markets[source]
            const date = (time: number) => new Date(time).toLocaleString(language.locale(), { hour12: false })
            return <div class="market-source-row" data-market-source={source} data-count={value()?.entries.length ?? 0}>
              <div><strong>{groups()[source]}</strong><p>{value()?.updatedAt ? value()!.entries.length + label(" 个可用插件 · 更新于 ", " available plugins · Updated ") + date(value()!.updatedAt!) : value()?.loading ? label("正在读取…", "Loading…") : label("尚未同步", "Not synced yet")}</p>
                <Show when={source === "stodex"}><button class="market-source-link" onClick={() => platform.openLink(marketRepository + "/blob/main/CONTRIBUTING.md")}>{label("投稿指南", "Submission guide")} <InterfaceIcon name="external-link" /></button></Show>
                <Show when={value()?.error}>{error => <p class="market-source-error" role="alert">{label("刷新失败", "Refresh failed")} {value()?.failedAt && date(value()!.failedAt!)} · {error()}</p>}</Show>
              </div>
              <Show when={!officialSource(source)}><button class="market-close market-source-remove" disabled={!!state.pending} aria-label={label("移除市场源", "Remove marketplace") + " " + groups()[source]} onClick={() => void removeSource(source)}><InterfaceIcon name="x" /></button></Show>
              <button class="market-source-refresh" title={label("刷新", "Refresh") + " " + groups()[source]} aria-label={label("刷新", "Refresh") + " " + groups()[source]} aria-busy={!!value()?.loading} disabled={!owner() || value()?.loading} onClick={() => void loadSource(source, true)}><InterfaceIcon name="refresh-cw" /></button>
            </div>
          }}</For></div>
          <div class="market-source-actions">
            <button class="market-secondary" onClick={() => open("add-market")}><InterfaceIcon name="plus" />{label("添加本地市场", "Add local marketplace")}</button>
            <button class="market-secondary" disabled={!preferences()?.[3]()} onClick={() => open("import")}><InterfaceIcon name="download" />{label("导入已有插件", "Import existing plugin")}</button>
          </div>
          <fieldset class="market-scope"><legend>{label("安装到", "Install to")}</legend>
            <For each={["global", "project"] as const}>{(value) => <label><input type="radio" name="market-scope" value={value} checked={scope() === value}
              disabled={!preferences()?.[3]() || !!state.pending || value === "project" && !props.directory}
              onChange={() => preferences()?.[1]("scope", value)} />{value === "global" ? label("所有项目", "All projects") : label("当前项目", "Current project")}</label>}</For>
          </fieldset>
          <Show when={scope() === "project"}><p class="market-path">{props.directory}</p></Show>
          <section class="market-load-errors" aria-label={language.t("web.plugins.errors")}>
            <h3>{language.t("web.plugins.errors")}</h3>
            <For each={state.data?.errors} fallback={<p class="market-muted">{language.t("web.plugins.noErrors")}</p>}>{error => <p class="market-error">{error}</p>}</For>
          </section>
        </Show>
        <Show when={state.sheet === "add-market"}><form class="market-add-source" onSubmit={addMarket}
          onDragOver={e => e.preventDefault()} onDrop={e => {
            e.preventDefault()
            const file = e.dataTransfer?.files[0]
            const value = file && platform.getPathForFile?.(file) || e.dataTransfer?.getData("text/uri-list")?.split(/\\r?\\n/).find(line => line && !line.startsWith("#")) || e.dataTransfer?.getData("text/plain")
            if (value) set({ spec: value, formError: "" })
            else set("formError", label("请使用「选择目录」或填写完整路径。", "Choose a folder or enter its full path."))
          }}>
          <p class="market-source-warning">{label("选择本机上的 Stodex 原生插件市场。", "Select a local Stodex plugin catalog.")}</p>
          <input autofocus required aria-label={label("市场位置", "Marketplace location")} placeholder={label("本地 marketplace.json 文件或所在目录", "Local marketplace.json file or folder")}
            value={state.spec} disabled={!!state.pending} onInput={e => set("spec", e.currentTarget.value)} />
          <p class="market-drop-hint">{label("拖入文件或文件夹，或选择目录。", "Drop a file or folder, or choose a directory.")}</p>
          <label class="market-ack"><input type="checkbox" checked={state.acknowledged} disabled={!!state.pending} onChange={e => set("acknowledged", e.currentTarget.checked)} />{label("我已了解风险，并已核实来源。", "I understand the risks and have verified the source.")}</label>
          <Show when={state.formError}><p class="market-error" role="alert">{state.formError}</p></Show>
          <footer><button type="button" class="market-secondary" disabled={!!state.pending} onClick={() => void pickSource()}><InterfaceIcon name="folder-open" />{label("选择目录", "Choose folder")}</button>
            <button class="market-primary" disabled={!state.spec.trim() || !state.acknowledged || !!state.pending}><InterfaceIcon name="plus" />{state.pending ? label("正在添加…", "Adding…") : label("添加本地市场", "Add local marketplace")}</button></footer>
        </form></Show>
        <Show when={state.sheet === "preview"}>
          <div class="market-screen" data-active={state.previewActive}>
            <div class="market-demo-window"><div><InterfaceIcon name="app-window" />{label("工作清单", "Work checklist")}</div>
              <section><h3>{label("本周安排", "This week")}</h3>
                <p><InterfaceIcon name="circle-check" />{label("整理会议记录", "Organize meeting notes")}</p>
                <p><InterfaceIcon name="circle" />{label("确认下周日程", "Confirm next week’s schedule")}</p>
                <p><InterfaceIcon name="circle" />{label("发送清单", "Send the checklist")}</p>
              </section>
            </div>
            <Show when={state.previewActive}><span class="market-demo-cursor"><InterfaceIcon name="mouse-pointer-2" /><span>Stodex</span></span></Show>
          </div>
          <footer class="market-demo-controls"><span role="status">{state.previewActive ? label("Stodex 正在操作", "Stodex is in control") : label("你已接管", "You are in control")}</span>
            <button class="market-secondary" onClick={() => set("previewActive", !state.previewActive)}>{state.previewActive ? label("接管控制", "Take control") : label("重新演示", "Replay preview")}</button></footer>
        </Show>
        <Show when={state.actionError}><p class="market-error" role="alert">{state.actionError}</p></Show>
      </div>
    </dialog>
  </section>
}
