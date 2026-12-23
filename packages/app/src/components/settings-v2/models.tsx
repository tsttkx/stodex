import { batch, createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Config, Model, ProviderConfig } from "@stodex-ai/sdk/v2/client"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { DialogConnectProvider, useProviderConnectController } from "../dialog-connect-provider"
import { ProviderIcon } from "@stodex-ai/ui/provider-icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useLanguage } from "@/context/language"
import { useModels } from "@/context/models"
import { popularProviders } from "@/hooks/use-providers"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { formatContextTokens } from "@/utils/web-context-format"
import { formatServerError } from "@/utils/server-errors"
import Box from "lucide-solid/icons/box"
import Plus from "lucide-solid/icons/plus"
import RotateCw from "lucide-solid/icons/rotate-cw"
import Ellipsis from "lucide-solid/icons/ellipsis"
import Eye from "lucide-solid/icons/eye"
import EyeOff from "lucide-solid/icons/eye-off"
import Info from "lucide-solid/icons/info"
import Pencil from "lucide-solid/icons/pencil"
import SlidersHorizontal from "lucide-solid/icons/sliders-horizontal"
import Plug from "lucide-solid/icons/plug"
import Unplug from "lucide-solid/icons/unplug"
import Check from "lucide-solid/icons/check"
import X from "lucide-solid/icons/x"
import { legacyFormat, localID, modelConnections, modelPatch } from "./model-patch"
import { ModelEditor } from "./model-editor"
import { ModelDiscoveryDialog } from "./model-discovery-dialog"
import { MediaGeneration } from "@stodex-ai/schema/media-generation"
import type { ProviderDiscoverResponse } from "@stodex-ai/sdk/v2/client"
import Download from "lucide-solid/icons/download"
import { modelTask } from "@/utils/model-task"
import "./models.css"

const formats = {
  "@ai-sdk/openai-compatible": "OpenAI Chat Completions (/v1/chat/completions)",
  "@ai-sdk/openai": "OpenAI Responses (/v1/responses)",
  "@ai-sdk/anthropic": "Anthropic Messages (/v1/messages)",
}
type Definition = NonNullable<ProviderConfig["models"]>[string]
type Legacy = NonNullable<Config["models"]>[number]

export function SettingsModelsV2(props: { newProvider?: boolean }) {
  const dialog = useDialog()
  const connector = useProviderConnectController()
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const server = useServerSDK()
  const sync = useServerSync()
  const models = useModels()
  let configVersion = 0
  let confirmedConfig: Config | undefined
  const [settings, { refetch: refetchSettings, mutate: mutateSettings }] = createResource(server, async (s) => {
    const version = configVersion
    return s.client.global.config.get({ throwOnError: true, headers: { "Cache-Control": "no-cache" } })
      .then(
        (result) => ({ config: version === configVersion ? result.data : confirmedConfig, error: undefined }),
        (error: unknown) => version === configVersion
          ? { config: undefined, error }
          : { config: confirmedConfig, error: undefined },
      )
  })
  const refetch = () => Promise.all([refetchSettings(), sync().providerCatalog.refresh()])
  const data = {
    get loading() { return settings.loading || sync().providerCatalog.loading },
    get error() { return settings.latest?.error || sync().providerCatalog.error },
  }
  const settingsSnapshot = createMemo<Config | undefined>((previous) => settings.latest?.config ?? previous)
  const snapshot = createMemo(() => {
    const config = settingsSnapshot()
    if (!config) return
    const catalog = sync().providerCatalog.data
    return { config, providers: catalog?.all ?? [], connected: catalog?.connected ?? [] }
  })
  const [selected, select] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [rename, setRename] = createSignal<string>()
  const [advanced, setAdvanced] = createSignal(false)
  const [shown, setShown] = createSignal(false)
  const [search, setSearch] = createSignal("")
  const [page, setPage] = createSignal(30)
  const [editor, setEditor] = createSignal<{ id?: string }>()
  const [discovering, setDiscovering] = createSignal(false)
  const [draft, setDraft] = createStore({
    id: "",
    name: "",
    url: "",
    npm: "",
    key: "",
    pending: {} as Record<string, Definition>,
    enabled: true,
    headers: "",
    changed: false,
  })
  const config = () => snapshot()?.config
  const providers = createMemo(() => new Map((snapshot()?.providers ?? []).map((p) => [p.id, p])))
  const apis = createMemo(() => Map.groupBy(config()?.models ?? [], (m) => localID(m.providerName)))
  const configs = () => config()?.provider ?? {}
  const ids = createMemo(() => [
    ...new Set([...Object.keys(configs()), ...apis().keys(), ...(snapshot()?.connected ?? []), ...providers().keys()]),
  ])
  const isCustom = (id: string) =>
    apis().has(id) ||
    (!!configs()[id] && (!providers().has(id) || configs()[id].env?.length === 0 || !!configs()[id].npm))
  const group = (custom: boolean) => {
    if (custom) return ids().filter(isCustom)
    const configured = ids().filter(
      (key) => !isCustom(key) && (snapshot()?.connected.includes(key) || Object.hasOwn(configs(), key)),
    )
    return configured.length
      ? configured
      : popularProviders.filter((key) => providers().has(key) && !isCustom(key)).slice(0, 3)
  }
  const id = () => selected() || snapshot()?.connected[0] || group(true)[0] || group(false)[0] || ""
  const adding = () => id() === ":new"
  const legacy = () => apis().get(id()) ?? []
  const connections = createMemo(() => modelConnections(legacy(), configs()[id()]))
  const conflict = () => l(
    "无法确定使用哪个连接。请检查同名供应商的服务地址、API 格式和密钥。",
    "Cannot determine a unique connection. Check the Base URL, API format and key for providers with this name.",
  )
  const provider = () => providers().get(id())
  const name = (key: string) =>
    configs()[key]?.name ?? apis().get(key)?.[0]?.providerName ?? providers().get(key)?.name ?? key
  const firstModel = () => Object.values(provider()?.models ?? {})[0]
  const url = () =>
    connections()[0]?.baseUrl ?? configs()[id()]?.options?.baseURL ?? configs()[id()]?.api ??
      (legacy().length ? "" : firstModel()?.api?.url ?? "")
  const format = () =>
    connections()[0]
      ? legacyFormat[connections()[0].apiFormat]
      : (configs()[id()]?.npm ?? firstModel()?.api?.npm ?? "@ai-sdk/openai-compatible")
  const cfgDisabled = () => config()?.disabled_providers ?? []
  const enabled = (key: string) =>
    !cfgDisabled().includes(key) && (!config()?.enabled_providers || config()!.enabled_providers!.includes(key))
  const connected = (key: string) => enabled(key) && snapshot()?.connected.includes(key)
  const stored = (key: string) => (adding() ? draft.pending[key] : configs()[id()]?.models?.[key])
  const taskLabel = (key: string) => ({
    chat: undefined,
    image: l("图片生成", "Image generation"),
    video: l("视频生成", "Video generation"),
    speech: l("文字转语音", "Text to speech"),
    transcription: l("语音转文字", "Speech to text"),
  })[modelTask(stored(key), provider()?.models[key])]
  const entries = createMemo(() => [
    ...new Set(
      adding()
        ? Object.keys(draft.pending)
        : [
            ...Object.keys(configs()[id()]?.models ?? {}),
            ...legacy().map((x) => x.model),
            ...Object.keys(provider()?.models ?? {}),
          ],
    ),
  ])
  const exists = (key: string) => entries().includes(key) ||
    legacy().some((item) => item.model.trim().toLowerCase() === key.toLowerCase())
  const filtered = createMemo(() =>
    entries().filter((k) =>
      (k + " " + (stored(k)?.name ?? provider()?.models[k]?.name ?? ""))
        .toLowerCase()
        .includes(search().trim().toLowerCase()),
    ),
  )
  const lookup = (key: string): Model | undefined => {
    const here = provider()?.models[key]
    if (here) return here
    const hits = [...providers().values()].flatMap((p) => (Object.hasOwn(p.models, key) ? [p.models[key]] : []))
    return hits.length === 1 ? hits[0] : undefined
  }
  const choose = (key: string) => {
    select(key)
    setRename(undefined)
    setAdvanced(false)
    setShown(false)
    setNotice("")
    setEditor(undefined)
    setDiscovering(false)
    setSearch("")
    setPage(30)
    setDraft({ id: "", name: "", key: "", url: "", npm: "", pending: {}, enabled: true, headers: "", changed: false })
  }
  createEffect(() => {
    if (props.newProvider) choose(":new")
  })
  const connect = (key: string) => {
    connector.select(key)
    void dialog.push(
      () => (
        <DialogConnectProvider
          controller={connector}
          onCustom={() => {
            dialog.close()
            choose(":new")
          }}
        />
      ),
      () => {
        void refetch()
      },
    )
  }
  const update = async (patch: Config) => {
    const result = await sync().updateConfig(patch)
    if (result.error || !result.data) throw result.error ?? new Error(l("保存失败。", "Could not save."))
    configVersion++
    confirmedConfig = result.data
    mutateSettings({ config: result.data, error: undefined })
  }
  const action = async (run: () => Promise<void>) => {
    if (busy()) return
    setBusy(true)
    setNotice("")
    try {
      await run()
    } catch (e) {
      setNotice(formatServerError(e, language.t))
    } finally {
      setBusy(false)
    }
  }
  const toggle = (key: string) =>
    action(async () => {
      select(key)
      const turnOn = !enabled(key)
      await update({
        disabled_providers: turnOn ? cfgDisabled().filter((p) => p !== key) : [...new Set([...cfgDisabled(), key])],
        ...(turnOn &&
          config()?.enabled_providers && { enabled_providers: [...new Set([...config()!.enabled_providers!, key])] }),
      })
    })
  const edit = (field: "name" | "url" | "npm" | "key", value: string) => {
    if (!draft.changed)
      setDraft({
        name: adding() ? draft.name : name(id()),
        url: adding() ? draft.url : url(),
        npm: adding() ? "@ai-sdk/openai-compatible" : format(),
        changed: true,
      })
    setDraft(field, value)
  }
  const beginRename = () => {
    setRename(name(id()))
  }
  const saveName = (event: SubmitEvent) => {
    event.preventDefault()
    const key = id()
    const title = rename()?.trim()
    if (!title || adding()) return
    void action(async () => {
      select(key)
      if (title !== name(key)) await update({ provider: { [key]: { name: title } } })
      setRename(undefined)
    })
  }
  const saveProvider = async (event: SubmitEvent) => {
    event.preventDefault()
    await action(async () => {
      const isNew = adding()
      const addr = (draft.changed || isNew ? draft.url : url()).trim()
      const endpoint = URL.parse(addr)
      if (
        !endpoint ||
        !["https:", "http:"].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.hash ||
        endpoint.search
      )
        throw new Error(l("请填写有效的 HTTP 或 HTTPS 服务地址。", "Enter a valid HTTP or HTTPS endpoint."))
      const base = endpoint.hostname.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")
      const generated =
        isNew && !draft.id.trim()
          ? Array.from({ length: ids().length + 1 }, (_, i) => (i ? base + "-" + (i + 1) : base)).find(
              (candidate) => !ids().includes(candidate),
            )
          : undefined
      const key = isNew ? draft.id.trim() || generated || "" : id()
      if ((isNew && !/^[a-z0-9][a-z0-9_-]*$/.test(key)) || ["__proto__", "constructor", "prototype"].includes(key))
        throw new Error(
          l(
            "供应商 ID 只能使用小写字母、数字、连字符和下划线。",
            "Use a lowercase provider ID with letters, numbers, hyphens or underscores.",
          ),
        )
      if (isNew && ids().includes(key)) throw new Error(l("这个供应商 ID 已存在。", "This provider ID already exists."))
      if (
        !isNew &&
        url() &&
        URL.parse(url())?.origin !== endpoint.origin &&
        !draft.key.trim() &&
        (connected(key) || configs()[key]?.options?.apiKey || legacy().some((m) => m.apiKey))
      )
        throw new Error(l("服务地址已更换，请填写新地址使用的密钥。", "Enter a key for the new service address."))
      const npm = draft.npm || (isNew ? "@ai-sdk/openai-compatible" : format())
      const changedUrl = isNew || addr !== url()
      const changedFormat = isNew || npm !== format()
      const matching = isNew ? [] : connections()
      if (!isNew && legacy().length && !matching.length) throw new Error(conflict())
      const protocol = (Object.keys(legacyFormat) as Legacy["apiFormat"][]).find((k) => legacyFormat[k] === npm)
      const rewriteLegacy = matching.length > 0 && (changedUrl || changedFormat || !!draft.key.trim())
      const headers: unknown = isNew && draft.headers.trim() ? JSON.parse(draft.headers) : undefined
      if (
        headers !== undefined &&
        (!headers ||
          typeof headers !== "object" ||
          Array.isArray(headers) ||
          Object.values(headers).some((value) => typeof value !== "string"))
      )
        throw new Error(l("请求头应为键和值都是字符串的 JSON 对象。", "Use a JSON object with string header values."))
      const envKey = draft.key
        .trim()
        .match(/^\{env:([^}]+)\}$/)?.[1]
        ?.trim()
      const options = {
        ...(headers && { headers }),
        ...(changedUrl && { baseURL: addr }),
        ...(draft.key.trim() && { apiKey: draft.key.trim() }),
      }
      await update({
        provider: {
          [key]: {
            ...(isNew && { name: draft.name.trim() || key, env: envKey ? [envKey] : [], models: draft.pending }),
            ...(changedUrl && { api: addr }),
            ...((changedFormat || (changedUrl && !configs()[key]?.npm)) && { npm }),
            ...(Object.keys(options).length && { options }),
          },
        },
        ...(rewriteLegacy && {
          models: config()!.models!.map((m) =>
            !matching.includes(m)
              ? m
              : {
                  ...m,
                  ...(changedUrl && { baseUrl: addr }),
                  ...(changedFormat && protocol && { apiFormat: protocol }),
                  ...(draft.key.trim() && { apiKey: draft.key.trim() }),
                },
          ),
        }),
        ...(isNew && !draft.enabled && { disabled_providers: [...cfgDisabled(), key] }),
        ...(isNew &&
          config()?.enabled_providers && { enabled_providers: [...new Set([...config()!.enabled_providers!, key])] }),
      })
      choose(key)
    })
  }
  const saveModel = async (key: string, definition: Definition) => {
    if (adding()) {
      setDraft("pending", key, definition)
      return
    }
    const providerID = id()
    const existingModel = entries().includes(key)
    await update(modelPatch(config()!, providerID, { [key]: definition }, conflict()))
    if (!existingModel) models.setVisibility({ providerID, modelID: key }, true)
  }
  const fetchModels = async (signal: AbortSignal) => {
    const connection = connections()[0]
    if (!adding() && legacy().length && !connection) throw new Error(conflict())
    const edited = adding() || draft.changed && (draft.url !== url() || !!draft.key || draft.npm !== format())
    const independent = connection && connection !== legacy()[0]
    if (independent && !connection.apiKey.trim()) throw new Error(conflict())
    if (connection && edited) throw new Error(l("请先保存供应商修改。", "Save provider changes first."))
    const params = edited ? {
      ...(!adding() && { providerID: id() }),
      baseURL: draft.url.trim(),
      apiFormat: (Object.keys(legacyFormat) as Legacy["apiFormat"][]).find(key => legacyFormat[key] === draft.npm) ?? "openai_chat",
      ...(draft.key.trim() && { apiKey: draft.key.trim() }),
      ...(adding() && draft.headers.trim() ? { headers: JSON.parse(draft.headers) as Record<string,string> } : {}),
    } : independent ? {
      providerID: id(), baseURL: connection.baseUrl, apiFormat: connection.apiFormat, apiKey: connection.apiKey,
    } : { providerID: id() }
    const result = await server().client.provider.discover(params, { signal, throwOnError: true })
    return result.data
  }
  const addDiscovered = async (items: ProviderDiscoverResponse) => {
    const knownInputs = ["text","image","audio","video"] as const
    const definitions = Object.fromEntries(items.filter(row => !exists(row.id)).map(row => {
      const nativeTask = MediaGeneration.miniMaxTask(row.id)
      const task = nativeTask ?? (row.outputModalities?.includes("video") ? "video" : row.outputModalities?.includes("image") ? "image" : undefined)
      const inputs = knownInputs.filter(kind => kind === "text" || (row.inputModalities?.includes(kind) ??
        (nativeTask ? MediaGeneration.availableRoles(row.id, nativeTask).some(role => MediaGeneration.roleKind(role) === kind) : false)))
      const outputs = knownInputs.filter(kind => row.outputModalities?.includes(kind))
      const definition: Definition = { name: row.name || row.id,
        ...(row.context && row.output && row.output <= row.context ? { limit: { context: row.context, output: row.output } } : {}),
        ...(task || row.inputModalities || outputs.length ? { modalities: { input: inputs, output: outputs.length ? outputs : [task ?? "text"] } } : {}),
        ...(task ? {compat: {stodexTask: task}} : {}),
        ...(row.tools !== undefined ? {tool_call: row.tools} : {}),
        ...(row.reasoning !== undefined && !task ? {reasoning: row.reasoning} : {}) }
      return [row.id, definition] as const
    }))
    if (!Object.keys(definitions).length) return
    if (adding()) { setDraft("pending", current => ({...current, ...definitions})); return }
    const key = id()
    await update(modelPatch(config()!, key, definitions, conflict()))
    batch(() => Object.keys(definitions).forEach(modelID => models.setVisibility({ providerID: key, modelID }, true)))
  }
  const face = (key: string) =>
    isCustom(key) || key === ":new" ? <Box size={17} /> : <ProviderIcon id={key} width={18} height={18} />
  return (
    <section class="model-settings">
      <h2>{l("模型设置", "Model settings")}</h2>
      <div class="model-intro">
        <p>
          {l("管理自定义模型供应商，配置后可在聊天时选择使用。", "Manage providers and choose their models in chat.")}
        </p>
        <div>
          <button
            type="button"
            class="model-icon model-outline"
            disabled={data.loading || busy()}
            aria-label={l("刷新供应商", "Refresh providers")}
            onClick={() =>
              void action(async () => {
                await refetch()
              })
            }
          >
            <RotateCw size={15} />
          </button>
          <button type="button" class="model-primary" disabled={!snapshot() || busy()} onClick={() => choose(":new")}>
            <Plus size={15} />
            {l("添加供应商", "Add provider")}
          </button>
        </div>
      </div>
      <Show when={data.error}>
        <p role="alert" class="model-error">
          {formatServerError(data.error, language.t)}
        </p>
      </Show>
      <Show
        when={snapshot()}
        fallback={
          <Show when={!data.error}>
            <p role="status">{l("正在读取模型…", "Loading models…")}</p>
          </Show>
        }
      >
        <div class="model-split">
          <nav aria-label={l("选择供应商", "Select provider")}>
            <For each={[false, true]}>
              {(custom) => (
                <Show when={group(custom).length || (custom && adding())}>
                  <h3>{custom ? l("自定义供应商", "Custom providers") : l("模型供应商", "Providers")}</h3>
                  <For each={group(custom)}>
                    {(key) => (
                      <button
                        type="button"
                        aria-current={id() === key ? "true" : undefined}
                        disabled={busy()}
                        onClick={() => choose(key)}
                      >
                        {face(key)}
                        <span>{name(key)}</span>
                        <i
                          data-connected={connected(key) || false}
                          title={connected(key) ? l("已连接", "Connected") : l("未连接", "Disconnected")}
                        />
                      </button>
                    )}
                  </For>
                  <Show when={custom && adding()}>
                    <button type="button" aria-current="true">
                      <Box size={17} />
                      <span>{draft.name || l("新供应商", "New provider")}</span>
                      <i />
                    </button>
                  </Show>
                </Show>
              )}
            </For>
          </nav>
          <div class="model-detail">
            <Show when={id()} fallback={<p>{l("添加供应商以配置模型。", "Add a provider to configure models.")}</p>}>
              <div class="model-detail-head">
                {face(id())}
                <Show
                  when={rename() !== undefined}
                  fallback={
                    <h3>
                      <Show when={!adding()} fallback={draft.name || l("新供应商", "New provider")}>
                        <button
                          class="model-name-button"
                          type="button"
                          disabled={busy()}
                          aria-label={l("重命名供应商", "Rename provider")}
                          title={name(id())}
                          onClick={beginRename}
                        >
                          <span>{name(id())}</span>
                          <Pencil size={13} />
                        </button>
                      </Show>
                    </h3>
                  }
                >
                  <form class="model-name-editor" data-kb-top-layer onSubmit={saveName}>
                    <input
                      aria-label={l("供应商名称", "Provider name")}
                      required
                      value={rename() ?? ""}
                      ref={(input) => queueMicrotask(() => {
                        input.focus()
                        input.select()
                      })}
                      onInput={(e) => setRename(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.isComposing || e.key !== "Escape") return
                        e.preventDefault()
                        e.stopPropagation()
                        if (!busy()) setRename(undefined)
                      }}
                    />
                    <button
                      type="submit"
                      class="model-icon"
                      disabled={busy() || !rename()?.trim()}
                      aria-label={l("保存名称", "Save name")}
                      title={l("保存名称", "Save name")}
                    ><Check size={15} /></button>
                    <button
                      type="button"
                      class="model-icon"
                      disabled={busy()}
                      onClick={() => setRename(undefined)}
                      aria-label={l("取消重命名", "Cancel rename")}
                      title={l("取消重命名", "Cancel rename")}
                    ><X size={15} /></button>
                  </form>
                </Show>
                <button
                  type="button"
                  class="model-switch"
                  role="switch"
                  aria-label={l("启用供应商", "Enable provider")}
                  aria-checked={adding() ? draft.enabled : enabled(id())}
                  disabled={busy()}
                  onClick={() => (adding() ? setDraft("enabled", !draft.enabled) : void toggle(id()))}
                />
                <MenuV2 placement="bottom-end" gutter={5}>
                  <MenuV2.Trigger
                    type="button"
                    class="model-icon"
                    aria-label={l("供应商选项", "Provider options")}
                    disabled={busy()}
                  >
                    <Ellipsis size={17} />
                  </MenuV2.Trigger>
                  <MenuV2.Portal>
                    <MenuV2.Content
                      class="model-provider-menu"
                      data-kb-top-layer
                      onCloseAutoFocus={(event) => {
                        if (rename() !== undefined || dialog.active) event.preventDefault()
                      }}
                    >
                      <MenuV2.Item
                        onSelect={() => {
                          if (!adding()) return beginRename()
                          setAdvanced(!advanced())
                        }}
                      >
                        <Show when={adding()} fallback={<Pencil size={15} aria-hidden="true" />}>
                          <SlidersHorizontal size={15} aria-hidden="true" />
                        </Show>
                        <span>{adding() ? l("高级选项", "Advanced options") : l("修改名称", "Rename")}</span>
                      </MenuV2.Item>
                      <Show when={!adding() && !isCustom(id())}>
                        <MenuV2.Item onSelect={() => connect(id())}>
                          <Plug size={15} aria-hidden="true" />
                          <span>{connected(id()) ? l("重新连接账户", "Reconnect account") : l("连接此账户", "Connect this account")}</span>
                        </MenuV2.Item>
                      </Show>
                      <Show
                        when={
                          !adding() &&
                          connected(id()) &&
                          provider() &&
                          (!("source" in provider()!) || Reflect.get(provider()!, "source") !== "env")
                        }
                      >
                        <MenuV2.Separator />
                        <MenuV2.Item
                          class="model-provider-disconnect"
                          onSelect={() =>
                            void action(async () => {
                              const target = id()
                              await server().client.auth.remove({ providerID: target }, { throwOnError: true })
                              await update({ disabled_providers: [...new Set([...cfgDisabled(), target])] })
                            })
                          }
                        >
                          <Unplug size={15} aria-hidden="true" />
                          <span>{l("断开连接", "Disconnect")}</span>
                        </MenuV2.Item>
                      </Show>
                    </MenuV2.Content>
                  </MenuV2.Portal>
                </MenuV2>
              </div>
              <form onSubmit={saveProvider} class="model-connection">
                <Show when={adding()}>
                  <label class="model-field">
                    {l("供应商名称", "Provider name")}
                    <input
                      value={draft.name}
                      placeholder={l("输入供应商名称", "Enter a provider name")}
                      ref={(input) => queueMicrotask(() => input.focus())}
                      onInput={(e) => edit("name", e.currentTarget.value)}
                    />
                  </label>
                </Show>
                <Show when={adding() && advanced()}>
                  <label class="model-field">
                    {l("供应商 ID", "Provider ID")}
                    <input
                      value={draft.id}
                      placeholder={l("默认按服务地址生成", "Generated from Base URL")}
                      onInput={(e) => setDraft("id", e.currentTarget.value)}
                    />
                  </label>
                  <label class="model-field">
                    {l("自定义请求头", "Custom headers")}
                    <textarea
                      value={draft.headers}
                      placeholder="{}"
                      onInput={(e) => setDraft("headers", e.currentTarget.value)}
                    />
                  </label>
                </Show>
                <label class="model-field">
                  Base URL
                  <input
                    required
                    type="url"
                    spellcheck={false}
                    value={adding() || draft.changed ? draft.url : url()}
                    placeholder="https://api.example.com/v1"
                    onInput={(e) => edit("url", e.currentTarget.value)}
                  />
                </label>
                <label class="model-field">
                  {l("API 格式", "API format")}
                  <select
                    class="model-api-format"
                    value={draft.npm || (adding() ? "@ai-sdk/openai-compatible" : format())}
                    onPointerDown={(e) => {
                      if (e.button === 0) makeFormatPickerRoom(e.currentTarget)
                    }}
                    onKeyDown={(e) => {
                      if ([" ", "Enter", "ArrowDown", "ArrowUp", "F4"].includes(e.key)) makeFormatPickerRoom(e.currentTarget)
                    }}
                    onChange={(e) => edit("npm", e.currentTarget.value)}
                  >
                    <Show when={!adding() && !(format() in formats)}>
                      <option value={format()}>{format()}</option>
                    </Show>
                    <For each={Object.entries(formats)}>{([key, label]) => <option value={key}>{label}</option>}</For>
                  </select>
                </label>
                <label class="model-field">
                  API Key
                  <span class="model-secret">
                    <input
                      type={shown() ? "text" : "password"}
                      autocomplete="new-password"
                      spellcheck={false}
                      value={draft.key}
                      onInput={(e) => edit("key", e.currentTarget.value)}
                      placeholder={
                        !adding() &&
                        (configs()[id()]?.options?.apiKey || legacy().some((m) => !!m.apiKey) || connected(id()))
                          ? l("保留当前凭据，可输入新密钥", "Keep current credentials or enter a new key")
                          : l("输入 API Key", "Enter API key")
                      }
                    />
                    <button
                      type="button"
                      class="model-icon"
                      aria-label={shown() ? l("隐藏密钥", "Hide key") : l("显示输入的密钥", "Show entered key")}
                      onClick={() => setShown(!shown())}
                    >
                      {shown() ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </span>
                </label>
                <Show when={draft.changed || adding()}>
                  <div class="model-connection-actions">
                    <button type="button" disabled={busy()} onClick={() => choose(adding() ? "" : id())}>
                      {l("取消", "Cancel")}
                    </button>
                    <button type="submit" class="model-primary" disabled={busy()}>
                      {l("保存供应商", "Save provider")}
                    </button>
                  </div>
                </Show>
              </form>
              <div class="model-list-head">
                <h4>{l("模型列表", "Models")}</h4>
                <div class="model-list-actions">
                <button type="button" class="model-outline" disabled={busy() || (adding() && !draft.url.trim())} onClick={() => setDiscovering(true)}>
                  <Download size={14} />{l("拉取模型", "Fetch models")}
                </button>
                <button type="button" class="model-soft" disabled={busy()} onClick={() => setEditor({})}>
                  <Plus size={14} />
                  {l("添加模型", "Add model")}
                </button>
                </div>
              </div>
              <Show
                when={entries().length}
                fallback={
                  <div class="model-empty">
                    <Info size={16} />
                    {l("当前没有配置模型，添加模型后可在聊天中使用。", "Add a model to use it in chat.")}
                  </div>
                }
              >
                <Show when={entries().length > 8}>
                  <input
                    class="model-search"
                    type="search"
                    aria-label={l("搜索模型", "Search models")}
                    placeholder={l("搜索模型", "Search models")}
                    value={search()}
                    onInput={(e) => {
                      setSearch(e.currentTarget.value)
                      setPage(30)
                    }}
                  />
                </Show>
                <div class="model-entries model-scroll-list" role="region" tabindex={filtered().length > 8 ? 0 : undefined} aria-label={l("已配置模型", "Configured models")}>
                  <For each={filtered().slice(0, page())}>
                    {(key) => (
                      <div class="model-entry">
                        <button type="button" title={key} onClick={() => setEditor({ id: key })}>
                          <span>{key}</span>
                          <Show when={taskLabel(key)}>{(label) => <small>{label()}</small>}</Show>
                          <Show when={stored(key)?.limit?.context ?? provider()?.models[key]?.limit?.context}>
                            {(limit) => (
                              <small title={String(limit())}>{formatContextTokens(limit()).toUpperCase()}</small>
                            )}
                          </Show>
                          <Show
                            when={
                              stored(key)?.modalities?.input?.includes("image") ??
                              provider()?.models[key]?.capabilities?.input?.image
                            }
                          >
                            <small>{l("视觉", "Vision")}</small>
                          </Show>
                        </button>
                        <button
                          type="button"
                          class="model-icon"
                          aria-label={l("编辑模型 ", "Edit model ") + key}
                          onClick={() => setEditor({ id: key })}
                        >
                          <Pencil size={14} />
                        </button>
                        <Show when={!adding()}>
                          <button
                            type="button"
                            class="model-switch"
                            role="switch"
                            aria-label={l("在聊天中显示 ", "Show in chat ") + key}
                            aria-checked={models.visible({ providerID: id(), modelID: key })}
                            onClick={() =>
                              models.setVisibility(
                                { providerID: id(), modelID: key },
                                !models.visible({ providerID: id(), modelID: key }),
                              )
                            }
                          />
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
                <Show when={page() < filtered().length}>
                  <button class="model-soft" type="button" onClick={() => setPage(page() + 30)}>
                    {l("显示更多模型", "Show more models")}
                  </button>
                </Show>
                <Show when={!filtered().length}>
                  <p class="model-empty">{l("没有匹配的模型。", "No matching models.")}</p>
                </Show>
              </Show>
            </Show>
            <Show when={notice()}>
              <p class="model-error" role="alert">
                {notice()}
              </p>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={discovering()}>
        <ModelDiscoveryDialog fetch={fetchModels} miniMax={["api.minimax.cn","api.minimax.io","api.minimaxi.com","api.minimax.chat"].includes(URL.parse(adding() || draft.changed ? draft.url : url())?.hostname ?? "")}
          exists={exists} add={addDiscovered} close={() => setDiscovering(false)} />
      </Show>
      <Show when={editor()} keyed>
        {(item) => (
          <ModelEditor
            id={item.id}
            stored={item.id ? stored(item.id) : undefined}
            exists={exists}
            lookup={lookup}
            save={saveModel}
            close={() => setEditor(undefined)}
          />
        )}
      </Show>
    </section>
  )
}

// Leave room below the native picker even in a short desktop window.
function makeFormatPickerRoom(select: HTMLSelectElement) {
  if (select.matches(":open")) return
  const panel = select.closest<HTMLElement>('[role="tabpanel"]')
  if (!panel) return
  const bottom = Math.min(panel.getBoundingClientRect().bottom, window.innerHeight)
  const missing = select.getBoundingClientRect().bottom + select.options.length * 30 + 16 - bottom
  if (missing > 0) panel.scrollBy({ top: Math.ceil(missing), behavior: "instant" })
}
