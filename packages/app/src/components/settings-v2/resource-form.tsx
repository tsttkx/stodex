import { For, Show, createSignal, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { StodexClient } from "@stodex-ai/sdk/v2/client"
import { Schema } from "effect"
import { ConfigMCPV1 } from "@stodex-ai/core/v1/config/mcp"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { formatServerError } from "@/utils/server-errors"
import { webHookEvents, type WebHook } from "@/utils/web-hooks"
import { confirmMcpResources, type Resource } from "./mcp-confirmation"

export type ResourceKind = "mcp" | "skill" | "command" | "hook"
const events = Object.keys(webHookEvents) as WebHook["event"][]
export function ResourceForm(props: {
  kind: ResourceKind
  title: string
  importing: boolean
  scope: "global" | "project"
  client: StodexClient
  directory?: string
  close: () => void
  saved: () => void
  signal: AbortSignal
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const [form, set] = createStore({
    name: "",
    description: "",
    body: "",
    args: "",
    matcher: "",
    transport: "local" as "local" | "remote" | "websocket",
    action: "command" as WebHook["config"]["type"],
    event: "SessionStart" as WebHook["event"],
    shell: "" as "" | "powershell" | "bash",
  })
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [stored, setStored] = createSignal(false)
  let closed = false
  onCleanup(() => {
    closed = true
  })
  let file!: HTMLInputElement
  const pickDirectory = async () => {
    if (platform.platform !== "desktop") return
    const selected = await platform.openDirectoryPickerDialog({
      title: l("选择包含 SKILL.md 的目录", "Choose the folder containing SKILL.md"),
    })
    if (!props.signal.aborted && selected) set("body", Array.isArray(selected) ? selected[0] : selected)
  }
  const readFile = async (picked?: File) => {
    if (!picked || picked.size > 1_000_000) {
      setError(l("请选择小于 1 MB 的配置文件。", "Choose a configuration file under 1 MB."))
      return
    }
    const text = await picked.text()
    if (props.signal.aborted) return
    set({ body: text, name: picked.name.replace(/\.md$/i, "") })
    setError("")
  }
  const inputs = (): Resource[] => {
    const name = form.name.trim()
    if (props.importing && props.kind === "skill") return [{ kind: "skill-directory", directory: form.body.trim() }]
    if (props.importing && props.kind === "command") return [{ kind: "command-markdown", name, content: form.body }]
    if (props.kind === "mcp" && props.importing) {
      const document = JSON.parse(form.body)
      const servers: unknown = document.mcpServers ?? document.mcp?.servers ?? document.mcp
      if (!servers || typeof servers !== "object" || Array.isArray(servers) || !Object.keys(servers).length)
        throw new Error(
          l("请选择包含 mcpServers 或 mcp 的配置。", "Choose a configuration containing mcpServers or mcp."),
        )
      return Object.entries(servers).map(([name, raw]) => {
        const config =
          typeof raw?.command === "string"
            ? {
                ...raw,
                type: "local",
                command: [raw.command, ...(raw.args ?? [])],
                environment: raw.env ?? raw.environment,
              }
            : raw?.url && (!raw.type || ["http", "sse", "streamable-http"].includes(raw.type))
              ? { ...raw, type: "remote", transport: raw.type === "sse" ? "sse" : "http" }
              : raw
        return { kind: "mcp", name, config: Schema.decodeUnknownSync(ConfigMCPV1.Info)(config) }
      })
    }
    if (props.kind === "mcp")
      return [
        {
          kind: "mcp",
          name,
          config:
            form.transport === "local"
              ? {
                  type: "local",
                  command: [form.body.trim(), ...form.args.split(/\r?\n/).filter((value) => value.trim())],
                }
              : { type: form.transport, url: form.body.trim() },
        },
      ]
    if (props.kind === "hook") {
      const config =
        form.action === "command"
          ? { type: "command" as const, command: form.body.trim(), ...(form.shell && { shell: form.shell }) }
          : form.action === "http"
            ? { type: "http" as const, url: form.body.trim() }
            : { type: form.action, prompt: form.body.trim() }
      if (
        config.type === "http" &&
        (!URL.canParse(config.url) || !["http:", "https:"].includes(new URL(config.url).protocol))
      )
        throw new Error(l("请输入 HTTP 或 HTTPS 地址。", "Enter an HTTP or HTTPS URL."))
      return [
        { kind: "hook", event: form.event, matcher: webHookEvents[form.event] ? form.matcher.trim() : "", config },
      ]
    }
    return [{ kind: props.kind, name, description: form.description.trim(), content: form.body }]
  }
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    const signal = props.signal
    if (busy() || stored() || !props.directory || signal.aborted) return
    const client = props.client
    const scope = props.scope
    const directory = props.directory
    const active = () =>
      !closed && !signal.aborted && props.signal === signal && props.scope === scope && props.directory === directory
    setBusy(true)
    setError("")
    try {
      const resources = inputs()
      await client.plugin.createResources({ scope, resources }, { signal, throwOnError: true }).catch(async (e: unknown) => {
        if (!active()) return
        if (!resources.every(row => row.kind === "mcp") ||
          !(e instanceof Error && (e instanceof TypeError || ["AbortError", "TimeoutError", "NetworkError"].includes(e.name) ||
            /signal is aborted|failed to fetch|network error|timed? ?out/i.test(e.message)))) throw e
        setChecking(true)
        const status = await confirmMcpResources(client, scope, resources, signal).catch(() => "unknown")
        if (!active()) return
        if (status === "confirmed") return
        if (status === "unverified" && scope === "global") {
          setStored(true)
          throw new Error(l("配置已保存，连接状态尚未确认。请返回列表查看，无需重复创建。", "Configuration saved. Check connection status in the list instead of creating it again."))
        }
        throw new Error(l("连接中断，暂时无法确认保存结果。请先返回列表刷新，确认没有同名服务器后再试。", "Connection interrupted. Refresh the list and check for an existing server before retrying."))
      })
      if (active()) props.saved()
    } catch (e) {
      if (active()) setError(e instanceof Error ? e.message : formatServerError(e))
    } finally {
      if (!closed) {
        setChecking(false)
        setBusy(false)
      }
    }
  }
  const Choice = <T extends string>(p: {
    value: T
    choices: readonly T[]
    name: string
    change: (value: T) => void
    text?: (value: T) => string
  }) => (
    <MenuV2>
      <MenuV2.Trigger type="button" class="resource-choice" aria-label={p.name}>
        {p.text?.(p.value) ?? p.value}
        <InterfaceIcon name="chevron-down" />
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content class="resource-options">
          <For each={p.choices}>
            {(v) => <MenuV2.Item onSelect={() => p.change(v)}>{p.text?.(v) ?? v}</MenuV2.Item>}
          </For>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
  return (
    <form class="resource-form" onSubmit={save} data-component="resource-form" data-kb-top-layer
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!busy()) props.close()
      }}>
      <header>
        <button type="button" class="resource-icon" aria-label={l("返回", "Back")} onClick={props.close}>
          <InterfaceIcon name="arrow-left" />
        </button>
        <h2>
          {props.importing ? l("导入", "Import ") : l("新建", "New ")}
          {props.title}
        </h2>
      </header>
      <p class="resource-form-scope">
        {props.scope === "global" ? l("本机 · 用户", "This computer · User") : props.directory}
      </p>
      <Show when={(!props.importing || props.kind === "command") && props.kind !== "hook"}>
        <label>
          {l("名称", "Name")}
          <input
            autofocus
            required
            maxlength={96}
            value={form.name}
            onInput={(e) => set("name", e.currentTarget.value)}
          />
        </label>
      </Show>
      <Show when={!props.importing && (props.kind === "skill" || props.kind === "command")}>
        <label>
          {l("说明", "Description")}
          <input
            required={props.kind === "skill"}
            value={form.description}
            onInput={(e) => set("description", e.currentTarget.value)}
          />
        </label>
      </Show>
      <Show when={props.kind === "mcp" && !props.importing}>
        <label>
          {l("连接方式", "Transport")}
          <Choice
            name={l("连接方式", "Transport")}
            value={form.transport}
            choices={["local", "remote", "websocket"]}
            change={(v) => set("transport", v)}
            text={(v) =>
              v === "local" ? l("本地程序（stdio）", "Local program (stdio)") : v === "remote" ? "HTTP" : "WebSocket"
            }
          />
        </label>
      </Show>
      <Show when={props.kind === "hook"}>
        <label>
          {l("事件", "Event")}
          <Choice name={l("事件", "Event")} value={form.event} choices={events} change={(v) => set("event", v)} />
        </label>
        <Show when={webHookEvents[form.event]}>
          <label>
            {l("匹配规则（选填）", "Matcher (optional)")}
            <input value={form.matcher} onInput={(e) => set("matcher", e.currentTarget.value)} />
          </label>
        </Show>
        <label>
          {l("动作", "Action")}
          <Choice
            name={l("动作", "Action")}
            value={form.action}
            choices={["command", "prompt", "http", "agent"]}
            change={(v) => set("action", v)}
          />
        </label>
        <Show when={form.action === "command"}>
          <label>
            Shell
            <Choice
              name="Shell"
              value={form.shell}
              choices={["", "powershell", "bash"]}
              change={(v) => set("shell", v)}
              text={(v) => v || l("默认", "Default")}
            />
          </label>
        </Show>
      </Show>
      <Show when={props.importing && props.kind !== "skill"}>
        <button type="button" class="resource-button" onClick={() => file.click()}>
          <InterfaceIcon name="folder-open" />
          {l("选择文件", "Choose file")}
        </button>
        <input
          ref={file}
          hidden
          type="file"
          accept={props.kind === "mcp" ? ".json" : ".md"}
          onChange={(e) => void readFile(e.currentTarget.files?.[0])}
        />
      </Show>
      <label>
        {props.importing && props.kind === "skill"
          ? l("技能目录（包含 SKILL.md）", "Skill folder (containing SKILL.md)")
          : props.importing && props.kind === "mcp"
            ? l("MCP 配置 JSON", "MCP configuration JSON")
            : props.kind === "mcp"
              ? form.transport === "local"
                ? l("可执行程序", "Executable")
                : "URL"
              : props.kind === "skill"
                ? l("技能指令", "Skill instructions")
                : props.kind === "command"
                  ? l("命令模板", "Command template")
                  : form.action === "command"
                    ? l("执行命令", "Shell command")
                    : form.action === "http"
                      ? "URL"
                      : l("提示词", "Prompt")}
        <textarea
          required
          rows={(props.kind === "mcp" && !props.importing) || (props.kind === "skill" && props.importing) ? 1 : 6}
          value={form.body}
          onInput={(e) => set("body", e.currentTarget.value)}
        />
      </label>
      <Show when={props.importing && props.kind === "skill" && platform.platform === "desktop"}>
        <button type="button" class="resource-button" onClick={() => void pickDirectory()}>
          {l("选择目录", "Choose folder")}
        </button>
      </Show>
      <Show when={props.kind === "mcp" && !props.importing && form.transport === "local"}>
        <label>
          {l("参数（每行一个，选填）", "Arguments (one per line, optional)")}
          <textarea rows={3} value={form.args} onInput={(e) => set("args", e.currentTarget.value)} />
        </label>
      </Show>
      <Show when={error()}>
        <p role="alert" class="resource-error">
          {error()}
        </p>
      </Show>
      <footer>
        <button class="resource-button" type="button" onClick={props.close}>
          {l("取消", "Cancel")}
        </button>
        <Show when={!stored()} fallback={<button type="button" class="resource-primary" onClick={props.saved}>{l("返回列表", "Back to list")}</button>}>
          <button disabled={busy() || !props.directory || !form.body.trim()} class="resource-primary">
            {checking() ? l("正在核对…", "Checking…") : busy() ? l("正在保存…", "Saving…") : props.importing ? l("导入", "Import") : l("创建", "Create")}
          </button>
        </Show>
      </footer>
    </form>
  )
}
