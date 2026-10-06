import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, AgentConfig } from "@stodex-ai/sdk/v2"
import { Dialog } from "@stodex-ai/ui/dialog"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { useLanguage } from "@/context/language"
import { normalizeAgentList } from "@/context/global-sync/utils"
import "./dialog-web-agent-manager.css"

// Same definitions and navigation as the CLI AgentsPanel, backed by the directory SDK.
const staticNames = ["intake", "architect", "scheduler", "worker", "reviewer"]
const builtInOrder = ["general", "compaction", "title", "summary", "explore", "plan"]
const displayNames: Record<string, string> = {
  general: "general-purpose",
  compaction: "compact",
  title: "terminalTitleGenerator",
  summary: "summaryGenerator",
  explore: "Explore",
  plan: "Plan",
}
const displayName = (agent: Agent) => (Object.hasOwn(displayNames, agent.name) ? displayNames[agent.name] : agent.name)
type Page = "list" | "menu" | "model" | "definition" | "name" | "description" | "prompt" | "create-model" | "memory"

export function DialogWebAgentManager() {
  const sdk = useSDK()()
  const sync = useSync()()
  const local = useLocal()
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({
    page: "list" as Page,
    selected: "",
    loading: true,
    saving: false,
    error: "",
    query: "",
    name: "",
    description: "",
    prompt: "",
    model: "inherit",
    alive: true,
  })
  let content: HTMLDivElement | undefined
  createEffect(() => {
    state.page
    state.loading
    queueMicrotask(() => {
      if (!state.alive) return
      const restored =
        state.page === "list" && state.selected
          ? Array.from(content?.querySelectorAll<HTMLButtonElement>("[data-agent-name]") ?? []).find(
              (button) => button.dataset.agentName === state.selected,
            )
          : undefined
      const target = restored ?? content?.querySelector<HTMLElement>("input, textarea, button:not(:disabled)")
      ;(target ?? content)?.focus()
    })
  })
  onCleanup(() => setState("alive", false))
  const agents = createMemo(() => sync.data.agent.filter((agent) => !["main", "build"].includes(agent.name)))
  const selected = createMemo(() => agents().find((agent) => agent.name === state.selected))
  const models = () => local.model.list()
  const label = (agent: Agent) => {
    if (!agent.model)
      return `${local.model.current()?.name ?? language.t("web.agents.manager.default")} (${language.t("web.agents.manager.inherited")})`
    return (
      models().find((model) => model.provider.id === agent.model?.providerID && model.id === agent.model.modelID)
        ?.name ?? `${agent.model.providerID}/${agent.model.modelID}`
    )
  }
  const refresh = async () => {
    const result = await sdk.client.app.agents({}, { throwOnError: true })
    sync.set("agent", normalizeAgentList(result.data))
  }
  onMount(() => {
    void refresh()
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (state.alive) setState("loading", false)
      })
  })
  const go = (page: Page) => setState({ page, error: "", query: "" })
  const back = () => {
    if (state.saving) return
    if (state.page === "list") return dialog.close()
    if (["model", "definition"].includes(state.page)) return go("menu")
    if (state.page === "memory") return go("create-model")
    if (state.page === "create-model") return go("prompt")
    if (state.page === "prompt") return go("description")
    if (state.page === "description") return go("name")
    go("list")
  }
  const save = async (name: string, patch: AgentConfig) => {
    if (state.saving) return
    setState({ saving: true, error: "" })
    await sdk.client.config
      .update({ config: { agent: { [name]: patch } } }, { throwOnError: true })
      .then(refresh)
      .then(() => {
        if (state.alive) setState({ selected: name, page: "menu" })
      })
      .catch((error: unknown) => {
        if (state.alive) setState("error", error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (state.alive) setState("saving", false)
      })
  }
  const create = (memory?: "user" | "project" | "local") =>
    save(state.name.trim(), {
      description: state.description.trim(),
      prompt: state.prompt.trim(),
      mode: "subagent",
      ...(state.model !== "inherit" ? { model: state.model } : {}),
      ...(memory ? { memory } : {}),
    })
  const chooseModel = (model: string) => {
    if (state.page === "model") return void save(state.selected, { model })
    setState("model", model)
    if (sync.data.config.autoMemoryEnabled === false) return void create()
    go("memory")
  }
  const groups = createMemo(() => [
    {
      title: language.t("web.agents.manager.project"),
      items: agents()
        .filter((agent) => !agent.native && !staticNames.includes(agent.name))
        .toSorted((a, b) => a.name.localeCompare(b.name)),
    },
    {
      title: language.t("web.agents.manager.builtin"),
      items: agents()
        .filter((agent) => agent.native && !staticNames.includes(agent.name))
        .toSorted(
          (a, b) =>
            (builtInOrder.indexOf(a.name) < 0 ? 100 : builtInOrder.indexOf(a.name)) -
            (builtInOrder.indexOf(b.name) < 0 ? 100 : builtInOrder.indexOf(b.name)),
        ),
    },
    {
      title: language.t("web.agents.manager.static"),
      items: agents()
        .filter((agent) => staticNames.includes(agent.name))
        .toSorted((a, b) => staticNames.indexOf(a.name) - staticNames.indexOf(b.name)),
    },
  ])
  const title = () =>
    state.page === "list"
      ? language.t("web.agents.manager.title")
      : ["menu", "model", "definition"].includes(state.page)
        ? selected()
          ? displayName(selected()!)
          : state.selected
        : language.t("web.agents.manager.create")
  const submitField = () => {
    const page = state.page
    if (page !== "name" && page !== "description" && page !== "prompt") return
    if (!state[page].trim()) return setState("error", language.t("web.agents.manager.required"))
    if (
      page === "name" &&
      (!/^[a-zA-Z0-9_-]+$/.test(state.name.trim()) ||
        ["main", "build"].includes(state.name.trim().toLowerCase()) ||
        sync.data.agent.some((agent) => agent.name.toLowerCase() === state.name.trim().toLowerCase()))
    ) {
      return setState("error", language.t("web.agents.manager.invalidName"))
    }
    go(page === "name" ? "description" : page === "description" ? "prompt" : "create-model")
  }
  return (
    <Dialog title={title()}>
      <div
        ref={content}
        tabindex={-1}
        class="web-agent-manager"
        data-component="web-agent-manager"
        data-kb-top-layer
        onKeyDown={(event) => {
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && event.target instanceof HTMLButtonElement) {
            const buttons = Array.from(content?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
            const index = buttons.indexOf(event.target)
            if (index < 0) return
            event.preventDefault()
            const next = buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]
            next?.focus()
            next?.scrollIntoView({ block: "nearest" })
            return
          }
          if (event.key !== "Escape" || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          back()
        }}
      >
        <p class="web-agent-manager-directory">{sdk.directory}</p>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={state.loading}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
        <div class="web-agent-manager-content" aria-busy={state.saving}>
          <Show when={state.page === "list"}>
            <button
              autofocus
              disabled={state.loading}
              onClick={() => {
                setState({ name: "", description: "", prompt: "", model: "inherit" })
                go("name")
              }}
            >
              {language.t("web.agents.manager.create")}
            </button>
            <Show when={!state.loading && !groups()[0].items.length}>
              <p>{language.t("web.agents.manager.empty")}</p>
            </Show>
            <For each={groups()}>
              {(group) => (
                <Show when={group.items.length}>
                  <section>
                    <h3>{group.title}</h3>
                    <For each={group.items}>
                      {(agent) => (
                        <button
                          data-agent-name={agent.name}
                          onClick={() => {
                            setState("selected", agent.name)
                            go("menu")
                          }}
                        >
                          <span>{displayName(agent)}</span>
                          <span class="web-agent-manager-model">{label(agent)}</span>
                        </button>
                      )}
                    </For>
                  </section>
                </Show>
              )}
            </For>
          </Show>
          <Show when={state.page === "menu" && selected()}>
            {(agent) => (
              <>
                <p>
                  {language.t("web.agents.manager.current")}: {label(agent())}
                </p>
                <button onClick={() => go("model")}>{language.t("web.agents.manager.editModel")}</button>
                <button onClick={() => go("definition")}>{language.t("web.agents.manager.definition")}</button>
              </>
            )}
          </Show>
          <Show when={state.page === "definition" && selected()}>
            {(agent) => (
              <dl>
                <dt>{language.t("web.agents.manager.description")}</dt>
                <dd>{agent().description || "—"}</dd>
                <dt>{language.t("web.agents.manager.current")}</dt>
                <dd>{label(agent())}</dd>
                <dt>{language.t("web.agents.manager.prompt")}</dt>
                <dd>{agent().prompt || language.t("web.agents.manager.standardPrompt")}</dd>
                <Show when={agent().memory}>
                  <dt>{language.t("web.agents.manager.memory")}</dt>
                  <dd>{agent().memory}</dd>
                </Show>
              </dl>
            )}
          </Show>
          <Show when={["name", "description", "prompt"].includes(state.page)}>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                submitField()
              }}
            >
              <label for="agent-manager-field">
                {state.page === "name"
                  ? language.t("web.agents.manager.name")
                  : state.page === "description"
                    ? language.t("web.agents.manager.description")
                    : language.t("web.agents.manager.prompt")}
              </label>
              <Show
                when={state.page === "prompt"}
                fallback={
                  <input
                    id="agent-manager-field"
                    value={state.page === "name" ? state.name : state.description}
                    onInput={(event) =>
                      setState(state.page === "name" ? "name" : "description", event.currentTarget.value)
                    }
                  />
                }
              >
                <textarea
                  id="agent-manager-field"
                  rows={7}
                  value={state.prompt}
                  onInput={(event) => setState("prompt", event.currentTarget.value)}
                />
              </Show>
              <button type="submit">{language.t("web.agents.manager.continue")}</button>
            </form>
          </Show>
          <Show when={state.page === "model" || state.page === "create-model"}>
            <input
              aria-label={language.t("dialog.model.search.placeholder")}
              placeholder={language.t("dialog.model.search.placeholder")}
              value={state.query}
              onInput={(event) => setState("query", event.currentTarget.value)}
            />
            <button disabled={state.saving} onClick={() => chooseModel("inherit")}>
              {language.t("web.agents.manager.inherit")}
            </button>
            <For
              each={models().filter((model) =>
                `${model.name} ${model.provider.name} ${model.id}`.toLowerCase().includes(state.query.toLowerCase()),
              )}
            >
              {(model) => (
                <button disabled={state.saving} onClick={() => chooseModel(`${model.provider.id}/${model.id}`)}>
                  <span>{model.name}</span>
                  <span class="web-agent-manager-model">{model.provider.name}</span>
                </button>
              )}
            </For>
          </Show>
          <Show when={state.page === "memory"}>
            <p>{language.t("web.agents.manager.memory")}</p>
            <button disabled={state.saving} onClick={() => void create("project")}>
              {language.t("web.agents.manager.memoryProject")}
            </button>
            <button disabled={state.saving} onClick={() => void create()}>
              {language.t("web.agents.manager.memoryNone")}
            </button>
            <button disabled={state.saving} onClick={() => void create("user")}>
              {language.t("web.agents.manager.memoryUser")}
            </button>
            <button disabled={state.saving} onClick={() => void create("local")}>
              {language.t("web.agents.manager.memoryLocal")}
            </button>
          </Show>
        </div>
        <Show when={state.saving}>
          <p role="status">{language.t("web.agents.manager.saving")}</p>
        </Show>
        <Show when={state.page !== "list"}>
          <button class="web-agent-manager-back" disabled={state.saving} onClick={back}>
            {language.t("web.agents.manager.back")}
          </button>
        </Show>
      </div>
    </Dialog>
  )
}
